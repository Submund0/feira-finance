// Oráculo da Feira para o long/short de ações tokenizadas (programa nora_perps).
//
// Modelo "pull": o preço é publicado na rede NA HORA em que alguém vai usar (abrir, fechar ou
// liquidar), sem depender de um robô ligado o tempo todo. O app chama /api/price antes de mandar a
// transação; quem estiver olhando a página também dispara /api/liquidate de vez em quando.
//
// Segurança e limites (o contrato confere os dois primeiros sozinho):
//  - Só a carteira do oráculo (ORACLE_SECRET_KEY, separada da de deploy) assina SetPrice.
//  - Cada atualização anda no máximo `maxMoveBps` (20%); saltos maiores viram vários passos.
//  - Preço da CoinGecko com mais de 10 minutos é ignorado: nunca publica dado velho como novo.
//  - Um mercado só é atualizado se o preço on-chain tiver mais de MIN_GAP_S segundos.
import fs from "node:fs";
import path from "node:path";
import { Connection, Keypair, PublicKey, Transaction, ComputeBudgetProgram, TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, asBuf } from "./token.mjs";
import { cgProxy } from "./cg.mjs";
import { b3TargetsUsd } from "./b3.mjs";

const MIN_GAP_S = 10;
const STALE_S = 3700n; // o contrato libera salto livre com mais de 3600 s; margem para diferença de relógio
const CG_MAX_AGE_S = 600;
const MARKET_SIZE = 96, POSITION_SIZE = 120;
const lastByIp = new Map();

let cfgCache = null;
function loadPerps() {
  if (!cfgCache) cfgCache = JSON.parse(fs.readFileSync(path.join(process.cwd(), "public", "devnet.json"), "utf8"));
  if (!cfgCache.perps) throw new Error("long/short ainda não configurado (sem 'perps' no devnet.json)");
  return cfgCache.perps;
}

const u8 = (v) => Buffer.from([v]);
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };

function setPriceIx(p, oracle, market, price) {
  return new TransactionInstruction({
    programId: new PublicKey(p.program),
    keys: [{ pubkey: oracle, isSigner: true, isWritable: false }, { pubkey: new PublicKey(p.vault), isSigner: false, isWritable: false }, { pubkey: market, isSigner: false, isWritable: true }],
    data: Buffer.concat([u8(4), u64(price)]),
  });
}

async function ctx(env) {
  const secret = env.ORACLE_SECRET_KEY;
  const rpc = env.RPC_URL || env.VITE_RPC_URL;
  if (!secret || !rpc) throw Object.assign(new Error("Oráculo desligado neste servidor (falta ORACLE_SECRET_KEY ou RPC_URL)."), { status: 503 });
  if (/mainnet/i.test(rpc)) throw Object.assign(new Error("Oráculo de teste não roda na mainnet."), { status: 403 });
  return { oracle: await Keypair.fromSecretKey(Uint8Array.from(Buffer.from(secret, "base64"))), conn: new Connection(rpc, "confirmed"), p: loadPerps() };
}

/** Preço novo respeitando o limite de variação por atualização do contrato. */
export function stepToward(oldP, target, maxMoveBps, stale) {
  if (stale) return target;
  const bound = (oldP * BigInt(maxMoveBps - 10)) / 10000n; // um pouco abaixo do limite, por segurança
  if (target > oldP + bound) return oldP + bound;
  if (target + bound < oldP) return oldP - bound;
  return target;
}

let queue = Promise.resolve();

/** Nada no servidor pode ficar esperando para sempre: um pedido travado (RPC ou websocket) prenderia a fila. */
export function withTimeout(p, ms, what = "tempo esgotado") {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(what)), ms); })]).finally(() => clearTimeout(t));
}

/** Confirma por consulta (sem websocket): reenvia a transação e pergunta o status até `ms`. */
export async function confirmPolling(conn, raw, sig, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const st = (await withTimeout(conn.getSignatureStatuses([sig]), 5_000, "RPC sem resposta").catch(() => null))?.value?.[0];
    if (st?.err) throw new Error("a transação falhou na rede");
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return;
    await new Promise((z) => setTimeout(z, 800));
    conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => null);
  }
  throw new Error("a rede não confirmou a atualização de preço a tempo");
}
/** Atualiza na rede os preços (de todos os mercados, ou só de `symbols`) que estiverem velhos.
 *  Pedidos simultâneos entram em fila (um depois do outro): ninguém fica sem o mercado que pediu. */
export function refreshPrices(env, symbols) {
  const go = () => withTimeout(refreshNow(env, symbols), 30_000, "o oráculo demorou demais");
  const run = queue.then(go, go);
  queue = run.catch(() => null);
  return run;
}

async function refreshNow(env, symbols) {
  {
    const { oracle, conn, p } = await ctx(env);
    const markets = p.markets.filter((m) => !symbols?.length || symbols.includes(m.symbol));
    const vaultInfo = await conn.getAccountInfo(new PublicKey(p.vault), "confirmed");
    const maxMoveBps = asBuf(vaultInfo.data).readUInt16LE(206);
    const infos = await conn.getMultipleAccountsInfo(markets.map((m) => new PublicKey(m.market)), "confirmed");
    const now = BigInt(Math.floor(Date.now() / 1000));
    // Cripto e xStocks: CoinGecko. Ações brasileiras (`b3` no config): brapi, convertida para dólar, só no pregão.
    const ids = markets.filter((m) => !m.b3 && m.cg).map((m) => m.cg).join(",");
    const cg = ids ? JSON.parse((await cgProxy("simple/price", `ids=${ids}&vs_currencies=usd&include_last_updated_at=true`, env)).body) : {};
    const b3 = await b3TargetsUsd(markets.filter((m) => m.b3).map((m) => m.b3), env).catch((e) => { console.error("b3", e); return {}; });
    const maxAgeOf = (m) => (m.b3 ? Number(env.B3_MAX_AGE_S || 3600) : CG_MAX_AGE_S);
    const ixs = [], out = {};
    markets.forEach((m, i) => {
      const d = infos[i] ? asBuf(infos[i].data) : null;
      if (!d || d.length !== MARKET_SIZE) return;
      const oldP = d.readBigUInt64LE(48), t = d.readBigUInt64LE(56);
      const q = m.b3 ? (b3[m.b3] ? { usd: b3[m.b3].usd, last_updated_at: b3[m.b3].time } : null) : cg[m.cg];
      out[m.symbol] = { price: Number(oldP) / 1e6, time: Number(t) };
      if (!q?.usd || now - BigInt(q.last_updated_at ?? 0) > BigInt(maxAgeOf(m))) return; // fonte sem dado recente (ou pregão fechado)
      if (now - t < BigInt(MIN_GAP_S)) return;
      const target = BigInt(Math.round(q.usd * 1e6));
      const next = stepToward(oldP, target, maxMoveBps, now - t > STALE_S);
      if (next <= 0n) return;
      ixs.push(setPriceIx(p, oracle.publicKey, new PublicKey(m.market), next));
      out[m.symbol] = { price: Number(next) / 1e6, time: Number(now), target: q.usd };
    });
    let sig = null;
    if (ixs.length) {
      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer: oracle.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
      await tx.sign(oracle);
      const raw = await tx.serialize();
      sig = await withTimeout(conn.sendRawTransaction(raw, { maxRetries: 3 }), 8_000, "RPC sem resposta");
      await confirmPolling(conn, raw, sig);
    }
    return { ok: true, sig, updated: ixs.length, markets: out };
  }
}

/* Mesma aritmética do contrato, para achar posições liquidáveis */
export function exitState(vault, pos, price, now) {
  vault = asBuf(vault); pos = asBuf(pos);
  const side = pos[1], coll = pos.readBigUInt64LE(72), size = pos.readBigUInt64LE(80), entry = pos.readBigUInt64LE(88), opened = pos.readBigUInt64LE(96);
  const ceil = (a, b) => (a + b - 1n) / b;
  let gain = 0n, loss = 0n;
  if (side === 1) {
    if (price > entry) { const d = price - entry; gain = d >= entry ? size : (size * d) / entry; } else loss = ceil(size * (entry - price), entry);
  } else if (price < entry) gain = (size * (entry - price)) / entry;
  else { const d = price - entry; loss = d >= entry ? size : ceil(size * d, entry); }
  if (gain > size) gain = size;
  const dt = now > opened ? now - opened : 0n;
  const fees = (size * BigInt(vault.readUInt16LE(200)) * dt) / 864000000n + (size * BigInt(vault.readUInt16LE(6))) / 10000n;
  const maint = (size * BigInt(vault.readUInt16LE(202))) / 10000n;
  return { liquidatable: coll + gain < loss + fees + maint };
}

/** Procura posições abertas que perderam a margem e liquida (a recompensa vai para o oráculo). */
export function liquidateEligible(env) {
  return withTimeout(liquidateNow(env), 45_000, "a liquidação demorou demais");
}
async function liquidateNow(env) {
  const { oracle, conn, p } = await ctx(env);
  await refreshPrices(env).catch(() => null);
  const program = new PublicKey(p.program);
  const [vaultInfo, ...mInfos] = await conn.getMultipleAccountsInfo([new PublicKey(p.vault), ...p.markets.map((m) => new PublicKey(m.market))], "confirmed");
  const price = new Map(p.markets.map((m, i) => [m.market, mInfos[i] ? asBuf(mInfos[i].data).readBigUInt64LE(48) : 0n]));
  const open = await conn.getProgramAccounts(program, { commitment: "confirmed", filters: [{ dataSize: POSITION_SIZE }, { memcmp: { offset: 0, bytes: "2" } }] }); // status 1
  const now = BigInt(Math.floor(Date.now() / 1000));
  const mint = new PublicKey(p.mint), tokProg = new PublicKey(p.tokenProgram);
  const dst = getAssociatedTokenAddressSync(mint, oracle.publicKey, false, tokProg);
  const done = [];
  for (const a of open) {
    const market = new PublicKey(a.account.data.subarray(40, 72)).toBase58();
    const px = price.get(market);
    if (!px || !exitState(vaultInfo.data, a.account.data, px, now).liquidatable) continue;
    const keys = [
      { pubkey: oracle.publicKey, isSigner: true, isWritable: false }, { pubkey: new PublicKey(p.vault), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(market), isSigner: false, isWritable: true }, { pubkey: a.pubkey, isSigner: false, isWritable: true },
      { pubkey: new PublicKey(p.pdaAuth), isSigner: false, isWritable: false }, { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: new PublicKey(p.vaultToken), isSigner: false, isWritable: true }, { pubkey: dst, isSigner: false, isWritable: true },
      { pubkey: tokProg, isSigner: false, isWritable: false },
    ];
    try {
      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer: oracle.publicKey, blockhash, lastValidBlockHeight }).add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
        createAssociatedTokenAccountIdempotentInstruction(oracle.publicKey, dst, oracle.publicKey, mint, tokProg),
        new TransactionInstruction({ programId: program, keys, data: u8(7) }),
      );
      await tx.sign(oracle);
      const raw = await tx.serialize();
      const sig = await withTimeout(conn.sendRawTransaction(raw, { maxRetries: 2 }), 8_000, "RPC sem resposta");
      await confirmPolling(conn, raw, sig);
      done.push(a.pubkey.toBase58());
    } catch { /* outra pessoa pode ter liquidado antes: tudo bem */ }
  }
  return { ok: true, checked: open.length, liquidated: done };
}

/** Erros de bibliotecas podem trazer URL do RPC (com chave): nunca devolve isso ao navegador. */
export function sanitize(msg) {
  return String(msg ?? "").replace(/https?:\/\/\S+/g, "[rpc]").replace(/api[-_]?key=\S+/gi, "api-key=[oculto]").slice(0, 200);
}

function reply(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

/** /api/price?symbols=TSLAx,NVDAx  e  /api/price?liquidate=1 */
export async function oracleHandler(req, res, env = process.env) {
  try {
    const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?").split(",")[0].trim();
    const u = new URL(req.url, "http://localhost");
    const liq = u.searchParams.get("liquidate") === "1";
    const gap = liq ? 30_000 : 3_000;
    const key = ip + (liq ? ":liq" : "");
    if (Date.now() - (lastByIp.get(key) ?? 0) < gap) return reply(res, 429, { error: "Muitos pedidos: espere alguns segundos." });
    lastByIp.set(key, Date.now());
    if (liq) return reply(res, 200, await liquidateEligible(env));
    const symbols = (u.searchParams.get("symbols") || "").split(",").filter(Boolean);
    return reply(res, 200, await refreshPrices(env, symbols));
  } catch (e) {
    console.error("oracle", e);
    return reply(res, e.status ?? 502, { error: sanitize(e?.message ?? e) });
  }
}
