// Faucet de teste self-service: qualquer pessoa (jurado, usuário do X) pega tUSDC, tBRS e um
// pouco de SOL de devnet para testar a Feira, sem depender do admin.
//
// Segurança:
//  - A carteira do faucet (FAUCET_SECRET_KEY, base64) NÃO é a carteira de deploy: ela não tem
//    autoridade sobre programas nem sobre os mints, só guarda um estoque de tokens de teste.
//  - Só roda com os mints de TESTE da devnet (devnet.json com "testMints": true).
//  - Anti-abuso sem banco de dados: só manda um token se a carteira tiver pouco dele, e cada IP
//    tem um intervalo mínimo entre pedidos.
import { withTimeout, confirmPolling } from "./oracle.mjs";
import fs from "node:fs";
import path from "node:path";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction,
} from "./token.mjs";

export const GRANT = { usdc: 100, brs: 500, sol: 0.02 };    // por pedido
const BELOW = { usdc: 25, brs: 125, sol: 0.01 };             // só manda se o saldo estiver abaixo disso
const IP_GAP_MS = 60_000;
const MAX_PER_HOUR = 40; // teto global por instância: contas falsas em massa não esvaziam o SOL do faucet de uma vez
const lastByIp = new Map();
let hourStart = 0, hourCount = 0;

const amountOf = (info) => (info && info.data.length >= 72 ? Buffer.from(info.data).readBigUInt64LE(64) : 0n);

/** Monta as instruções do faucet. `read(pk)` devolve { lamports, data } ou null (RPC ou LiteSVM). */
export async function planFaucet({ cfg, faucet, user, read }) {
  const toks = [
    ["tUSDC", "usdc", new PublicKey(cfg.mints.usdc), new PublicKey(cfg.mints.tokenProgramUsdc)],
    ["tBRS", "brs", new PublicKey(cfg.mints.brs), new PublicKey(cfg.mints.tokenProgramBrs)],
  ];
  const ixs = [];
  const gave = [];
  for (const [label, k, mint, prog] of toks) {
    const mintInfo = await read(mint);
    if (!mintInfo) throw new Error(`mint ${label} não encontrado`);
    const dec = mintInfo.data[44];
    const unit = 10n ** BigInt(dec);
    const userAta = getAssociatedTokenAddressSync(mint, user, true, prog);
    const have = amountOf(await read(userAta));
    if (have >= BigInt(BELOW[k]) * unit) continue;
    const fromAta = getAssociatedTokenAddressSync(mint, faucet, false, prog);
    const amount = BigInt(GRANT[k]) * unit;
    if (amountOf(await read(fromAta)) < amount) throw new Error(`o faucet está sem ${label}: avise o admin`);
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(faucet, userAta, user, mint, prog));
    ixs.push(createTransferCheckedInstruction(fromAta, mint, userAta, faucet, amount, dec, [], prog));
    gave.push(`${GRANT[k]} ${label}`);
  }
  const userSol = (await read(user))?.lamports ?? 0;
  if (Number(userSol) < BELOW.sol * LAMPORTS_PER_SOL) {
    ixs.push(SystemProgram.transfer({ fromPubkey: faucet, toPubkey: user, lamports: Math.round(GRANT.sol * LAMPORTS_PER_SOL) }));
    gave.push(`${GRANT.sol} SOL`);
  }
  return { ixs, gave };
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
  for await (const c of req) { chunks.push(c); if (chunks.reduce((n, x) => n + x.length, 0) > 2048) break; }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return {}; }
}

/** POST /api/faucet { address } → { ok, sig, gave } */
export async function faucetHandler(req, res, env = process.env) {
  try {
    if (req.method !== "POST") return reply(res, 405, { error: "Use POST." });
    const secret = env.FAUCET_SECRET_KEY;
    const rpc = env.RPC_URL || env.VITE_RPC_URL;
    if (!secret || !rpc) return reply(res, 503, { error: "Faucet desligado neste servidor (falta FAUCET_SECRET_KEY ou RPC_URL)." });
    const cfg = loadCfg();
    if (!cfg.testMints) return reply(res, 403, { error: "Faucet só existe com os tokens de teste." });
    if (/mainnet/i.test(rpc)) return reply(res, 403, { error: "Faucet não roda na mainnet." });

    const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?").split(",")[0].trim();
    const last = lastByIp.get(ip) ?? 0;
    if (Date.now() - last < IP_GAP_MS) return reply(res, 429, { error: "Espere um minuto antes de pedir de novo." });

    const { address } = await readBody(req);
    let user;
    try { user = new PublicKey(String(address ?? "")); } catch { return reply(res, 400, { error: "Endereço de carteira inválido." }); }
    if (!PublicKey.isOnCurve(user.toBytes())) return reply(res, 400, { error: "Use o endereço de uma carteira normal." });

    const faucet = await Keypair.fromSecretKey(Uint8Array.from(Buffer.from(secret, "base64")));
    const conn = new Connection(rpc, "confirmed");
    const read = async (pk) => {
      const a = await conn.getAccountInfo(pk, "confirmed");
      return a ? { lamports: a.lamports, data: a.data } : null;
    };
    const { ixs, gave } = await planFaucet({ cfg, faucet: faucet.publicKey, user, read });
    if (!ixs.length) return reply(res, 200, { ok: true, gave: [], note: "Você já tem tokens de teste suficientes." });

    if (Date.now() - hourStart > 3_600_000) { hourStart = Date.now(); hourCount = 0; }
    if (hourCount >= MAX_PER_HOUR) return reply(res, 429, { error: "O faucet atingiu o limite desta hora. Tente de novo mais tarde." });
    hourCount++;
    lastByIp.set(ip, Date.now());
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: faucet.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
    await tx.sign(faucet);
    const raw = await tx.serialize();
    const sig = await withTimeout(conn.sendRawTransaction(raw, { maxRetries: 3 }), 8_000, "RPC sem resposta");
    try { await confirmPolling(conn, raw, sig); }
    catch { return reply(res, 502, { error: "A transação do faucet não confirmou. Tente de novo em instantes.", sig }); }
    return reply(res, 200, { ok: true, sig, gave });
  } catch (e) {
    console.error("faucet", e);
    return reply(res, 502, { error: String(e?.message ?? e).replace(/https?:\/\/\S+/g, "[rpc]").replace(/api[-_]?key=\S+/gi, "api-key=[oculto]").slice(0, 200) });
  }
}
