// Saque do Kofre sem abrir a carteira: o servidor paga a taxa e envia a instrução que o próprio dono
// assinou (assinatura Winternitz, feita no navegador com a frase do cofre).
//
// Segurança:
//  - O servidor não ganha poder nenhum sobre o cofre: o saque não tem assinante, quem autoriza é a
//    assinatura pós-quântica, que cobre programa, raiz, mint, cofre, destino, troco, valor e sal.
//    Trocar qualquer byte invalida a assinatura e o contrato recusa. O servidor só pode enviar ou não enviar.
//  - Paga com a carteira do faucet (FAUCET_SECRET_KEY), que não tem autoridade sobre programas nem mints.
//  - Só os tokens de teste do app (tUSDC e tBRS), só contas no formato do app (ATA do PDA do cofre),
//    simulação antes de enviar (saque inválido não custa nada) e limite por IP e por hora.
import { withTimeout, confirmPolling } from "./oracle.mjs";
import fs from "node:fs";
import path from "node:path";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createPda,
} from "./token.mjs";

export const KOFRE_IX_SIZE = 674;
export const KOFRE_CU = 600_000;
const IP_GAP_MS = 4_000;
const MAX_PER_HOUR = 120; // por instância: um abuso não esvazia o SOL do faucet de uma vez
const lastByIp = new Map();
let hourStart = 0, hourCount = 0;

/** Erro com o tipo para o app decidir: "tx" (o saque em si é inválido) ou "server" (tente pela carteira). */
function fail(status, kind, error) { return Object.assign(new Error(error), { status, kind }); }

/**
 * Confere o pedido e monta as instruções. `exists(pk)` diz se uma conta já existe (RPC ou LiteSVM).
 * Pedido: { data: base64 (674 bytes), keys: [pda, mint, cofre, destino, troco, tokenProgram], nextPda, dstOwner? }
 */
export async function planRelay({ cfg, relayer, body, exists }) {
  if (!cfg.kofre?.program) throw fail(503, "server", "O Kofre não está configurado neste servidor.");
  const programId = new PublicKey(cfg.kofre.program);
  let data, keys, nextPda, dstOwner = null;
  try {
    data = Buffer.from(String(body?.data ?? ""), "base64");
    keys = (Array.isArray(body?.keys) ? body.keys : []).map((k) => new PublicKey(String(k)));
    nextPda = new PublicKey(String(body?.nextPda ?? ""));
    if (body?.dstOwner) dstOwner = new PublicKey(String(body.dstOwner));
  } catch { throw fail(400, "tx", "Pedido de saque inválido."); }
  if (data.length !== KOFRE_IX_SIZE || data[0] !== 1 || keys.length !== 6) throw fail(400, "tx", "Pedido de saque inválido.");
  const [pda, mint, vaultTok, dst, change, tokenProgram] = keys;
  if (!tokenProgram.equals(TOKEN_PROGRAM_ID) && !tokenProgram.equals(TOKEN_2022_PROGRAM_ID)) throw fail(400, "tx", "Programa de token desconhecido.");
  const allowed = [cfg.mints?.usdc, cfg.mints?.brs].filter(Boolean);
  if (!allowed.includes(mint.toBase58())) throw fail(400, "tx", "Este servidor só paga saques de tUSDC e tBRS.");
  // o PDA tem de sair da raiz e do bump da própria instrução, e o cofre e o troco são as ATAs dos PDAs
  let expectPda;
  try { expectPda = createPda([Buffer.from("kofr"), data.subarray(2, 34), Buffer.from([data[1]])], programId); }
  catch { throw fail(400, "tx", "Raiz ou bump do cofre inválidos."); }
  if (!expectPda.equals(pda)) throw fail(400, "tx", "A conta do cofre não confere com a raiz.");
  if (!getAssociatedTokenAddressSync(mint, pda, true, tokenProgram).equals(vaultTok)) throw fail(400, "tx", "A conta do cofre não é a do app.");
  if (!getAssociatedTokenAddressSync(mint, nextPda, true, tokenProgram).equals(change)) throw fail(400, "tx", "A conta do troco não é a do app.");
  if (dstOwner && !getAssociatedTokenAddressSync(mint, dstOwner, true, tokenProgram).equals(dst)) throw fail(400, "tx", "A conta de destino não confere com a carteira.");

  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: KOFRE_CU })];
  if (!(await exists(change))) ixs.push(createAssociatedTokenAccountIdempotentInstruction(relayer, change, nextPda, mint, tokenProgram));
  if (dstOwner && !(await exists(dst))) ixs.push(createAssociatedTokenAccountIdempotentInstruction(relayer, dst, dstOwner, mint, tokenProgram));
  ixs.push(new TransactionInstruction({
    programId,
    keys: [
      { pubkey: pda, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: vaultTok, isSigner: false, isWritable: true },
      { pubkey: dst, isSigner: false, isWritable: true },
      { pubkey: change, isSigner: false, isWritable: true },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
    data,
  }));
  return { ixs, programId };
}

/** Motivo da recusa do contrato, em português, a partir do log da simulação. */
export function explainRelay(logs = [], err = null) {
  const l = logs.join("\n");
  if (/custom program error: 0x1$/m.test(l) && !/Tokenkeg\w* failed|Tokenz\w* failed/.test(l)) return "Contas repetidas no saque.";
  if (/custom program error: 0x2$/m.test(l)) return "A assinatura passou do teto de trabalho do contrato.";
  if (/custom program error: 0x3$/m.test(l)) return "A assinatura não confere com este cofre.";
  if (/arithmetic overflow/i.test(l)) return "O cofre não tem saldo para esse valor (o saque talvez já tenha sido feito).";
  if (/insufficient funds/i.test(l)) return "Saldo insuficiente.";
  return "A rede recusou o saque" + (err ? ` (${JSON.stringify(err, (_k, x) => (typeof x === "bigint" ? Number(x) : x)).slice(0, 80)})` : "") + ".";
}

let cfgCache = null;
function loadCfg() {
  if (!cfgCache) cfgCache = JSON.parse(fs.readFileSync(path.join(process.cwd(), "public", "devnet.json"), "utf8"));
  return cfgCache;
}
function reply(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}
async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body; // Vercel já parseia JSON
  const chunks = [];
  let n = 0;
  for await (const c of req) { chunks.push(c); n += c.length; if (n > 8192) break; }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return {}; }
}

/** POST /api/kofre { data, keys, nextPda, dstOwner? } → { ok, sig } ou { error, kind } */
export async function kofreHandler(req, res, env = process.env) {
  try {
    if (req.method !== "POST") return reply(res, 405, { error: "Use POST.", kind: "server" });
    const secret = env.FAUCET_SECRET_KEY;
    const rpc = env.RPC_URL || env.VITE_RPC_URL;
    if (!secret || !rpc) return reply(res, 503, { error: "Saque pelo servidor desligado (falta FAUCET_SECRET_KEY ou RPC_URL).", kind: "server" });
    if (/mainnet/i.test(rpc)) return reply(res, 403, { error: "O servidor não paga saques na mainnet.", kind: "server" });
    const cfg = loadCfg();

    const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?").split(",")[0].trim();
    if (Date.now() - (lastByIp.get(ip) ?? 0) < IP_GAP_MS) return reply(res, 429, { error: "Espere alguns segundos.", kind: "server" });
    if (Date.now() - hourStart > 3_600_000) { hourStart = Date.now(); hourCount = 0; }
    if (hourCount >= MAX_PER_HOUR) return reply(res, 429, { error: "O servidor atingiu o limite de saques desta hora.", kind: "server" });

    const relayer = await Keypair.fromSecretKey(Uint8Array.from(Buffer.from(secret, "base64")));
    const conn = new Connection(rpc, "confirmed");
    const body = await readBody(req);
    const exists = async (pk) => !!(await withTimeout(conn.getAccountInfo(pk, "confirmed"), 6_000, "RPC sem resposta"));
    const { ixs } = await planRelay({ cfg, relayer: relayer.publicKey, body, exists });
    lastByIp.set(ip, Date.now());

    const { blockhash, lastValidBlockHeight } = await withTimeout(conn.getLatestBlockhash("confirmed"), 6_000, "RPC sem resposta");
    const tx = new Transaction({ feePayer: relayer.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
    await tx.sign(relayer);
    const sim = await withTimeout(conn.simulateTransaction(tx), 10_000, "RPC sem resposta");
    if (sim.value.err) return reply(res, 400, { error: explainRelay(sim.value.logs ?? [], sim.value.err), kind: "tx" });
    hourCount++;
    const raw = await tx.serialize();
    const sig = await withTimeout(conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 3 }), 8_000, "RPC sem resposta");
    try { await confirmPolling(conn, raw, sig, 25_000); }
    catch { return reply(res, 502, { error: "O saque foi enviado mas não confirmou a tempo. O app confere sozinho.", kind: "server", sig }); }
    return reply(res, 200, { ok: true, sig, cu: sim.value.unitsConsumed == null ? null : Number(sim.value.unitsConsumed) });
  } catch (e) {
    console.error("kofre", e?.message ?? e);
    const msg = String(e?.message ?? e).replace(/https?:\/\/\S+/g, "[rpc]").replace(/api[-_]?key=\S+/gi, "api-key=[oculto]").slice(0, 200);
    return reply(res, e?.status ?? 502, { error: msg, kind: e?.kind ?? "server" });
  }
}
