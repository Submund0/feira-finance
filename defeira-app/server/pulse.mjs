// Keeper "sob demanda" do Pulse (SOL sobe ou desce em 5 min).
//
// Em vez de um robô ligado o tempo todo, quem está olhando a página do Pulse chama /api/pulse a cada
// poucos segundos e o servidor faz o que estiver na hora: abrir a próxima rodada, travar o preço,
// liquidar ou cancelar rodadas vencidas. Tudo isso é permissionless no programa (que confere preço
// da Pyth, horários e janela): o servidor só paga as taxas e o aluguel das rodadas.
//
// Quem paga é a carteira do servidor (ORACLE_SECRET_KEY, a mesma que publica os preços do long/short).
// Para nunca deixar o oráculo sem SOL, só abre rodada nova se sobrar mais que RESERVE_LAMPORTS.
import fs from "node:fs";
import path from "node:path";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { withTimeout, confirmPolling, sanitize } from "./oracle.mjs";
import { asBuf } from "./token.mjs";

const MARKET_SIZE = 216, ROUND_SIZE = 128;
export const RESERVE_LAMPORTS = 50_000_000; // 0,05 SOL ficam sempre para o oráculo de preços
const MIN_TICK_MS = 6_000;                   // no máximo uma passada a cada 6 s (para todo mundo)
const IP_GAP_MS = 3_000;

let cfgCache = null;
function loadPulse() {
  if (!cfgCache) cfgCache = JSON.parse(fs.readFileSync(path.join(process.cwd(), "public", "devnet.json"), "utf8"));
  if (!cfgCache.pulse) throw Object.assign(new Error("Pulse não configurado (sem 'pulse' no devnet.json)."), { status: 503 });
  return cfgCache.pulse;
}

async function ctx(env) {
  const secret = env.ORACLE_SECRET_KEY;
  const rpc = env.RPC_URL || env.VITE_RPC_URL;
  if (!secret || !rpc) throw Object.assign(new Error("Pulse sem keeper neste servidor (falta ORACLE_SECRET_KEY ou RPC_URL)."), { status: 503 });
  if (/mainnet/i.test(rpc)) throw Object.assign(new Error("Pulse de teste não roda na mainnet."), { status: 403 });
  return { payer: await Keypair.fromSecretKey(Uint8Array.from(Buffer.from(secret, "base64"))), conn: new Connection(rpc, "confirmed"), p: loadPulse() };
}

/* ---------- Leitura das contas (mesmos layouts de src/lib/pulse.ts) ---------- */
export const decodeMarket = (raw, d = asBuf(raw)) => ({
  duration: d.readBigUInt64LE(168), maxDelay: d.readBigUInt64LE(176), nextOpen: d.readBigUInt64LE(192),
  roundCount: d.readBigUInt64LE(200), paused: d[208] === 1,
});
export const decodeRound = (raw, d = asBuf(raw)) => ({ status: d[1], id: d.readBigUInt64LE(40), lockTime: d.readBigUInt64LE(56), closeTime: d.readBigUInt64LE(64), expo: d.readInt32LE(88) });
export const readPyth = (raw, d = asBuf(raw)) => ({ expo: d.readInt32LE(89), publishTime: d.readBigInt64LE(93) });

/**
 * O que fazer agora (função pura, testada): mesma regra do keeper de terminal (scripts/pulse.ts).
 * rounds: [{ key, r }] · pyth: { expo, publishTime } ou null · now: segundos (bigint).
 */
export function planPulse(m, rounds, pyth, now) {
  const pub = pyth ? pyth.publishTime : -1n;
  const actions = [];
  for (const { key, r } of rounds) {
    if (r.status === 0 && now >= r.lockTime) {
      if (pub >= r.lockTime && pub <= r.lockTime + m.maxDelay) actions.push({ kind: "lock", key, id: r.id });
      else if (now > r.lockTime + m.maxDelay) actions.push({ kind: "cancel", key, id: r.id });
    } else if (r.status === 1 && now >= r.closeTime) {
      if (pub >= r.closeTime && pub <= r.closeTime + m.maxDelay && pyth.expo === r.expo) actions.push({ kind: "settle", key, id: r.id });
      else if (now > r.closeTime + m.maxDelay) actions.push({ kind: "cancel", key, id: r.id });
    }
  }
  return { actions, start: !m.paused && now >= m.nextOpen };
}

/* ---------- Instruções (mesmas de src/lib/pulse.ts) ---------- */
const w = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });
export function pulseIx(p, kind, round, payer) {
  const k = Object.fromEntries(["program", "market", "price", "pdaAuth", "mint", "vault", "treasury", "tokenProgram"].map((x) => [x, new PublicKey(p[x])]));
  const programId = k.program;
  if (kind === "lock") return new TransactionInstruction({ programId, keys: [r(k.market), w(round), r(k.price)], data: Buffer.from([3]) });
  if (kind === "settle") return new TransactionInstruction({ programId, keys: [r(k.market), w(round), r(k.price), r(k.pdaAuth), r(k.mint), w(k.vault), w(k.treasury), r(k.tokenProgram)], data: Buffer.from([4]) });
  if (kind === "cancel") return new TransactionInstruction({ programId, keys: [r(k.market), w(round)], data: Buffer.from([5]) });
  if (kind === "start") return new TransactionInstruction({ programId, keys: [r(payer, true), w(k.market), w(round, true)], data: Buffer.from([1]) });
  throw new Error("ação desconhecida");
}

async function sendTx(conn, payer, ixs, signers = []) {
  const { blockhash, lastValidBlockHeight } = await withTimeout(conn.getLatestBlockhash("confirmed"), 6_000, "RPC sem resposta");
  const tx = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
  await tx.sign(payer, ...signers);
  const raw = await tx.serialize();
  const sig = await withTimeout(conn.sendRawTransaction(raw, { maxRetries: 2 }), 8_000, "RPC sem resposta");
  await confirmPolling(conn, raw, sig, 15_000);
  return sig;
}

async function tickNow(env) {
  const { payer, conn, p } = await ctx(env);
  const market = new PublicKey(p.market), price = new PublicKey(p.price), program = new PublicKey(p.program);
  const [mInfo, pyInfo] = await withTimeout(conn.getMultipleAccountsInfo([market, price], "confirmed"), 8_000, "RPC sem resposta");
  if (!mInfo || mInfo.data.length !== MARKET_SIZE) throw new Error("mercado Pulse não encontrado");
  const m = decodeMarket(mInfo.data);
  const pyth = pyInfo ? readPyth(pyInfo.data) : null;
  // só as rodadas ainda não resolvidas (status 0 = aberta, 1 = travada)
  const found = await withTimeout(conn.getProgramAccounts(program, { commitment: "confirmed", filters: [{ dataSize: ROUND_SIZE }, { memcmp: { offset: 8, bytes: market.toBase58() } }] }), 10_000, "RPC sem resposta");
  const rounds = found.map((a) => ({ key: a.pubkey, r: decodeRound(a.account.data) })).filter((x) => x.r.status <= 1).sort((a, b) => Number(a.r.id - b.r.id));
  const slot = await withTimeout(conn.getSlot("confirmed"), 5_000, "RPC sem resposta");
  const chainNow = BigInt((await withTimeout(conn.getBlockTime(slot), 5_000, "RPC sem resposta")) ?? Math.floor(Date.now() / 1000));
  const plan = planPulse(m, rounds, pyth, chainNow);
  const done = [];
  for (const a of plan.actions) {
    try { await sendTx(conn, payer, [pulseIx(p, a.kind, a.key)]); done.push(`${a.kind} #${a.id}`); }
    catch { /* outra pessoa pode ter feito antes, ou o preço da Pyth ainda não chegou: tenta na próxima */ }
  }
  let started = null;
  if (plan.start) {
    const bal = await withTimeout(conn.getBalance(payer.publicKey, "confirmed"), 5_000, "RPC sem resposta");
    const rent = await conn.getMinimumBalanceForRentExemption(ROUND_SIZE);
    if (bal - rent > RESERVE_LAMPORTS) {
      const round = await Keypair.generate();
      try {
        await sendTx(conn, payer, [
          SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: round.publicKey, lamports: rent, space: ROUND_SIZE, programId: program }),
          pulseIx(p, "start", round.publicKey, payer.publicKey),
        ], [round]);
        started = Number(m.roundCount);
      } catch { /* outra pessoa abriu antes */ }
    } else done.push("sem SOL para abrir rodada (reserva do oráculo)");
  }
  return { ok: true, done, started, paused: m.paused };
}

let queue = Promise.resolve();
let last = { t: 0, result: null };
/** Uma passada por vez; quem chega logo depois recebe o resultado da última. */
export function pulseTick(env) {
  if (Date.now() - last.t < MIN_TICK_MS && last.result) return Promise.resolve({ ...last.result, cached: true });
  const go = () => {
    if (Date.now() - last.t < MIN_TICK_MS && last.result) return { ...last.result, cached: true };
    return withTimeout(tickNow(env), 45_000, "o keeper do Pulse demorou demais").then((res) => { last = { t: Date.now(), result: res }; return res; });
  };
  const run = queue.then(go, go);
  queue = run.catch(() => null);
  return run;
}

const lastByIp = new Map();
/** /api/pulse — avança as rodadas do Pulse se estiver na hora. */
export async function pulseHandler(req, res, env) {
  const reply = (status, body) => { res.statusCode = status; res.setHeader("content-type", "application/json; charset=utf-8"); res.setHeader("cache-control", "no-store"); res.end(JSON.stringify(body)); };
  try {
    // O jogo está fora desta versão: o keeper só roda se for ligado de propósito (PULSE_KEEPER=1).
    // Sem isso, qualquer pessoa poderia chamar /api/pulse e fazer o servidor gastar SOL abrindo rodadas.
    if (env.PULSE_KEEPER !== "1") return reply(404, { error: "Pulse desligado neste servidor." });
    const ip = String(req.headers?.["x-forwarded-for"] || req.socket?.remoteAddress || "?").split(",")[0].trim();
    if (Date.now() - (lastByIp.get(ip) ?? 0) < IP_GAP_MS) return reply(429, { error: "devagar" });
    lastByIp.set(ip, Date.now());
    if (lastByIp.size > 5000) lastByIp.clear();
    return reply(200, await pulseTick(env));
  } catch (e) {
    return reply(e?.status ?? 500, { error: sanitize(e?.message ?? e) });
  }
}
