/**
 * Testa src/lib/actions.ts (o código EXATO que o app usa para montar transações) contra os
 * .so reais no LiteSVM, incluindo SOL nativo (embrulhar/desembrulhar wSOL).
 *
 *   npm run test:chain                 (procura os .so em ../nora-defi/build)
 *   SO_DIR=/caminho/build npm run test:chain
 */
import "../src/polyfills";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, NATIVE_MINT, MINT_SIZE, createInitializeMint2Instruction, createMintToInstruction,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction,
} from "../src/lib/token";
import * as fs from "fs";
import * as path from "path";
import * as nora from "../src/lib/nora";
import { parseConfig } from "../src/lib/config";
import type { FeiraConfig, PoolDef, Sym } from "../src/lib/config";
import * as act from "../src/lib/actions";
import * as X from "../src/lib/perps";
import * as S from "../src/lib/spot";
import { spotRoute, assetAta } from "../src/lib/useSpot";
import { LiteSVM, Clock, FailedTransactionMetadata, errText } from "./svm";
import { fileURLToPath } from "url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SO_DIR = process.env.SO_DIR ?? path.join(__dirname, "..", "..", "nora-defi", "build");
const U = 1_000_000n;
let passed = 0;
const ok = (c: boolean, m: string) => { if (!c) { console.error("  [FALHOU] " + m); process.exit(1); } passed++; console.log("  [OK] " + m); };

const svm = new LiteSVM();
svm.ensureNativeMint();
const admin = (await Keypair.generate());
svm.airdrop(admin.publicKey, 1000n * BigInt(LAMPORTS_PER_SOL));
const rent = (n: number) => Number(svm.minimumBalanceForRentExemption(BigInt(n)));
const info = (pk: PublicKey) => { const a = svm.getAccount(pk)!; return { data: Buffer.from(a.data), owner: a.owner, lamports: Number(a.lamports), executable: a.executable, rentEpoch: 0 }; };
const tokBal = (ta: PublicKey) => { const a = svm.getAccount(ta); return a ? Buffer.from(a.data).readBigUInt64LE(64) : 0n; };
const sol = (pk: PublicKey) => svm.getAccount(pk)?.lamports ?? 0n;

async function send(ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) {
  svm.expireBlockhash();
  const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
  await tx.sign(payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey)));
  const bytes = (await tx.serialize()).length;
  const r = await svm.sendTransaction(tx);
  if (r instanceof FailedTransactionMetadata) { console.error(errText(r.err()), r.meta().logs().slice(-6)); return { ok: false, bytes }; }
  return { ok: true, bytes };
}
async function mint(prog: PublicKey) {
  const m = (await Keypair.generate());
  await send([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, lamports: rent(MINT_SIZE), space: MINT_SIZE, programId: prog }),
    createInitializeMint2Instruction(m.publicKey, 6, admin.publicKey, null, prog)], [m], admin);
  return m.publicKey;
}
async function mintTo(m: PublicKey, prog: PublicKey, owner: PublicKey, amt: bigint) {
  const a = getAssociatedTokenAddressSync(m, owner, true, prog);
  await send([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, a, owner, m, prog), createMintToInstruction(m, a, admin.publicKey, amt, [], prog)], [], admin);
  return a;
}

(async () => {
  // ── Ambiente igual ao da devnet depois do deploy.sh + add-sol.ts ──
  const poolProg = (await Keypair.generate()).publicKey, stakeProg = (await Keypair.generate()).publicKey;
  svm.addProgram(poolProg, fs.readFileSync(path.join(SO_DIR, "nora_pool.so")));
  svm.addProgram(stakeProg, fs.readFileSync(path.join(SO_DIR, "nora_stake.so")));
  svm.setClock(new Clock(1n, 0n, 0n, 0n, 1_800_000_000n));
  const usdc = await mint(TOKEN_PROGRAM_ID), brs = await mint(TOKEN_2022_PROGRAM_ID);
  const aU = await mintTo(usdc, TOKEN_PROGRAM_ID, admin.publicKey, 1_000_000n * U);
  const aB = await mintTo(brs, TOKEN_2022_PROGRAM_ID, admin.publicKey, 5_000_000n * U);
  const aW = getAssociatedTokenAddressSync(NATIVE_MINT, admin.publicKey, true, TOKEN_PROGRAM_ID);
  await send([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, aW, admin.publicKey, NATIVE_MINT, TOKEN_PROGRAM_ID),
    SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: aW, lamports: 100n * BigInt(LAMPORTS_PER_SOL) }),
    createSyncNativeInstruction(aW, TOKEN_PROGRAM_ID)], [], admin);

  const raw: any = { programs: { pool: poolProg.toBase58(), stake: stakeProg.toBase58() },
    mints: { usdc: usdc.toBase58(), brs: brs.toBase58(), tokenProgramUsdc: TOKEN_PROGRAM_ID.toBase58(), tokenProgramBrs: TOKEN_2022_PROGRAM_ID.toBase58(),
      sol: NATIVE_MINT.toBase58(), tokenProgramSol: TOKEN_PROGRAM_ID.toBase58() }, pools: {}, stake: {}, testMints: true };
  const acct: Record<Sym, PublicKey> = { USDC: aU, BRS: aB, SOL: aW };
  const mints: Record<Sym, PublicKey> = { USDC: usdc, BRS: brs, SOL: NATIVE_MINT };
  const toJson = (k: object) => Object.fromEntries(Object.entries(k).map(([x, v]) => [x, (v as PublicKey).toBase58()]));
  for (const [id, a, b, amtA, amtB] of [
    ["USDC-BRS", "USDC", "BRS", 1000n * U, 5294n * U], ["SOL-USDC", "SOL", "USDC", 10n * BigInt(LAMPORTS_PER_SOL), 686_900_000n],
    ["SOL-BRS", "SOL", "BRS", 10n * BigInt(LAMPORTS_PER_SOL), 3_636_000_000n],
  ] as const) {
    const cp = await nora.buildCreatePool({ programId: poolProg, payer: admin.publicKey, mintA: mints[a], mintAInfo: info(mints[a]), mintB: mints[b], mintBInfo: info(mints[b]), feeBps: 30, rent });
    await send(cp.instructions, cp.signers, admin);
    const lp = getAssociatedTokenAddressSync(cp.keys.lpMint, admin.publicKey, true, TOKEN_PROGRAM_ID);
    await send([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, lp, admin.publicKey, cp.keys.lpMint, TOKEN_PROGRAM_ID),
      nora.addLiquidityIx(cp.keys, { user: admin.publicKey, userA: acct[a], userB: acct[b], userLp: lp, maxA: amtA, maxB: amtB, minLp: 0n })], [], admin);
    raw.pools[id] = toJson(cp.keys);
  }
  raw.pool = raw.pools["USDC-BRS"];
  for (const s of ["SOL", "USDC", "BRS"] as Sym[]) {
    const cs = await nora.buildCreateStakePool({ programId: stakeProg, admin: admin.publicKey, mint: mints[s], mintInfo: info(mints[s]), minStake: s === "SOL" ? 10_000_000n : U, rent });
    await send(cs.instructions, cs.signers, admin);
    await send([nora.fundIx(cs.keys, admin.publicKey, acct[s], s === "SOL" ? 3n * BigInt(LAMPORTS_PER_SOL) : 300n * U, 30n * 86400n)], [], admin);
    raw.stake[s] = toJson(cs.keys);
  }
  const cfg: FeiraConfig = parseConfig(raw, "http://localhost");
  ok(cfg.pools.length === 3 && cfg.symbols.join(",") === "SOL,USDC,BRS" && !!cfg.stake.SOL, "parseConfig lê as 3 pools e os 3 stakes do devnet.json novo");
  const P = (id: string) => cfg.pools.find((p) => p.id === id)! as PoolDef;
  const pstate = (id: string) => nora.decodePool(info(P(id).keys.pool).data);

  // ── Usuário só com SOL nativo (como quem chega com uma Phantom) ──
  console.log("\n== Ações do app com SOL nativo ==");
  const user = (await Keypair.generate());
  const me = user.publicKey;
  svm.airdrop(me, 5n * BigInt(LAMPORTS_PER_SOL));
  const wsolAta = act.tokenAccount(cfg, "SOL", me);

  // 1. Swap SOL → USDC (embrulha, troca, desembrulha)
  let amt = 1n * BigInt(LAMPORTS_PER_SOL);
  let out = nora.quoteSwap(pstate("SOL-USDC"), true, amt);
  let s0 = sol(me);
  let r = await send(act.buildSwap(cfg, P("SOL-USDC"), me, "SOL", amt, nora.withSlippage(out, 50)), [], user);
  ok(r.ok && tokBal(act.tokenAccount(cfg, "USDC", me)) === out && !svm.getAccount(wsolAta),
    `swap 1 SOL → ${(Number(out) / 1e6).toFixed(4)} USDC; conta wSOL fechada no fim (${r.bytes} bytes)`);
  ok(s0 - sol(me) >= amt && s0 - sol(me) < amt + 5_000_000n, "saiu ~1 SOL da carteira (+ taxa e aluguel da conta de USDC)");

  // 2. Swap USDC → SOL (recebe SOL nativo de volta)
  const usdcIn = 20n * U;
  out = nora.quoteSwap(pstate("SOL-USDC"), false, usdcIn);
  s0 = sol(me);
  r = await send(act.buildSwap(cfg, P("SOL-USDC"), me, "USDC", usdcIn, nora.withSlippage(out, 50)), [], user);
  ok(r.ok && sol(me) - s0 + 5000n >= out && !svm.getAccount(wsolAta), `swap 20 USDC → ${(Number(out) / 1e9).toFixed(4)} SOL nativo (${r.bytes} bytes)`);

  // 3. Swap SOL → BRS (BRS em Token-2022)
  amt = BigInt(LAMPORTS_PER_SOL) / 2n;
  out = nora.quoteSwap(pstate("SOL-BRS"), true, amt);
  r = await send(act.buildSwap(cfg, P("SOL-BRS"), me, "SOL", amt, nora.withSlippage(out, 50)), [], user);
  ok(r.ok && tokBal(act.tokenAccount(cfg, "BRS", me)) === out, `swap 0,5 SOL → ${(Number(out) / 1e6).toFixed(2)} BRS (Token-2022)`);

  // 4. Swap USDC → BRS (pool original, sem SOL)
  out = nora.quoteSwap(pstate("USDC-BRS"), true, 10n * U);
  const b0 = tokBal(act.tokenAccount(cfg, "BRS", me));
  r = await send(act.buildSwap(cfg, P("USDC-BRS"), me, "USDC", 10n * U, nora.withSlippage(out, 50)), [], user);
  ok(r.ok && tokBal(act.tokenAccount(cfg, "BRS", me)) - b0 === out, "swap USDC → BRS na pool original continua igual");

  // 5. Add liquidity na SOL/USDC, do jeito que o Pool.tsx calcula
  let st = pstate("SOL-USDC");
  const maxA = BigInt(LAMPORTS_PER_SOL) / 10n;
  const needB = (maxA * st.reserveB + st.reserveA - 1n) / st.reserveA;
  const maxB = needB + (needB * 50n) / 10000n;
  const q = nora.quoteAdd(st, maxA, maxB);
  s0 = sol(me);
  r = await send(act.buildAddLiquidity(cfg, P("SOL-USDC"), me, maxA, maxB, nora.withSlippage(q.lp, 50)), [], user);
  const lpAcc = getAssociatedTokenAddressSync(P("SOL-USDC").keys.lpMint, me, true, TOKEN_PROGRAM_ID);
  ok(r.ok && tokBal(lpAcc) === q.lp && !svm.getAccount(wsolAta), `add liquidity 0,1 SOL + ${(Number(q.amtB) / 1e6).toFixed(4)} USDC → ${Number(q.lp) / 1e6} LP (${r.bytes} bytes)`);

  // 6. Remove 100% da SOL/USDC (recebe SOL nativo)
  st = pstate("SOL-USDC");
  const qr = nora.quoteRemove(st, tokBal(lpAcc));
  s0 = sol(me);
  r = await send(act.buildRemoveLiquidity(cfg, P("SOL-USDC"), me, tokBal(lpAcc), nora.withSlippage(qr.outA, 50), nora.withSlippage(qr.outB, 50)), [], user);
  ok(r.ok && tokBal(lpAcc) === 0n && sol(me) - s0 + 10_000n >= qr.outA, `remove: voltaram ${(Number(qr.outA) / 1e9).toFixed(4)} SOL nativo + ${(Number(qr.outB) / 1e6).toFixed(4)} USDC`);

  // 7. Stake de SOL: 1º stake = cria posição + embrulha + stake + desembrulha, numa transação
  const stk = await act.buildStake(cfg, "SOL", me, null, BigInt(LAMPORTS_PER_SOL), rent);
  r = await send(stk.ixs, stk.signers, user);
  ok(r.ok && nora.decodePosition(info(stk.position).data).amount === BigInt(LAMPORTS_PER_SOL), `1º stake de 1 SOL numa transação só (${r.bytes} de 1232 bytes)`);

  const c = svm.getClock();
  svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, c.unixTimestamp + 86400n));
  const pend = nora.pendingRewards(nora.decodeStakePool(info(cfg.stake.SOL!.pool).data), nora.decodePosition(info(stk.position).data), svm.getClock().unixTimestamp);
  s0 = sol(me);
  r = await send(act.buildClaim(cfg, "SOL", me, stk.position), [], user);
  ok(r.ok && sol(me) - s0 + 5000n >= pend && pend > 0n, `claim de ${(Number(pend) / 1e9).toFixed(4)} SOL em SOL nativo (fundo de 3 SOL em 30 dias)`);

  // Re-stake: mais um dia, resgata e põe de volta no stake numa transação só (com 0,1% de folga, como o app)
  const c1 = svm.getClock();
  svm.setClock(new Clock(c1.slot + 1n, c1.epochStartTimestamp, c1.epoch, c1.leaderScheduleEpoch, c1.unixTimestamp + 86400n));
  const pend2 = nora.pendingRewards(nora.decodeStakePool(info(cfg.stake.SOL!.pool).data), nora.decodePosition(info(stk.position).data), svm.getClock().unixTimestamp);
  const rs = pend2 - pend2 / 1000n;
  s0 = sol(me);
  r = await send(act.buildRestake(cfg, "SOL", me, stk.position, rs), [], user);
  const amtAfter = nora.decodePosition(info(stk.position).data).amount;
  ok(r.ok && amtAfter === BigInt(LAMPORTS_PER_SOL) + rs && sol(me) + 10_000n >= s0, `re-stake de ${(Number(rs) / 1e9).toFixed(4)} SOL: stake ${(Number(amtAfter) / 1e9).toFixed(4)} SOL, numa transação`);

  s0 = sol(me);
  r = await send(act.buildUnstake(cfg, "SOL", me, stk.position, amtAfter), [], user);
  ok(r.ok && sol(me) - s0 + 5000n >= amtAfter, "unstake: tudo de volta em SOL nativo");

  // 8. Stake de BRS (Token-2022) pelo mesmo código
  const sb = await act.buildStake(cfg, "BRS", me, null, 10n * U, rent);
  r = await send(sb.ixs, sb.signers, user);
  ok(r.ok, "stake de BRS (Token-2022) pelo mesmo buildStake");

  // 9. Swap de ações e moedas: qualquer token ⇄ token de ação, passando pelo balcão (preço do oráculo)
  console.log("\n== Swap de ações e moedas (rotas do app) ==");
  const perpsProg = (await Keypair.generate()).publicKey, spotProg = (await Keypair.generate()).publicKey;
  svm.addProgram(perpsProg, fs.readFileSync(path.join(SO_DIR, "nora_perps.so")));
  svm.addProgram(spotProg, fs.readFileSync(path.join(SO_DIR, "nora_spot.so")));
  const oracle = (await Keypair.generate());
  svm.airdrop(oracle.publicKey, BigInt(LAMPORTS_PER_SOL));
  const iv = await X.buildInitVault({ programId: perpsProg, admin: admin.publicKey, mint: usdc, tokenProgram: TOKEN_PROGRAM_ID, oracle: oracle.publicKey, rent });
  await send(iv.instructions, iv.signers, admin);
  raw.perps = { program: perpsProg.toBase58(), vault: iv.keys.vault.toBase58(), pdaAuth: iv.keys.pdaAuth.toBase58(), mint: usdc.toBase58(), vaultToken: iv.keys.vaultToken.toBase58(), tokenProgram: TOKEN_PROGRAM_ID.toBase58(), oracle: oracle.publicKey.toBase58(), markets: [] };
  raw.spot = { program: spotProg.toBase58(), tokenProgram: TOKEN_PROGRAM_ID.toBase58(), feeBps: 30, assets: [] };
  const prices: Record<string, bigint> = {};
  for (const [sym, px, dec] of [["TSLAx", 419.13, 6], ["BTC", 92_000, 8]] as const) {
    const im = await X.buildInitMarket(iv.keys, admin.publicKey, sym, sym === "BTC" ? 20 : 10, 10_000n * U, X.toMicro(px), rent);
    await send(im.instructions, [im.market], admin);
    prices[sym] = X.toMicro(px);
    const m = (await Keypair.generate());
    await send([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, lamports: rent(MINT_SIZE), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
      createInitializeMint2Instruction(m.publicKey, dec, admin.publicKey, null, TOKEN_PROGRAM_ID)], [m], admin);
    const d = await S.buildInitDesk({ programId: spotProg, admin: admin.publicKey, usdcMint: usdc, assetMint: m.publicKey, market: im.market.publicKey, tokenProgram: TOKEN_PROGRAM_ID, rent });
    await send(d.instructions, d.signers, admin);
    await send([createMintToInstruction(m.publicKey, d.keys.assetVault, admin.publicKey, 10n ** BigInt(dec) * (sym === "BTC" ? 1n : 100n), [], TOKEN_PROGRAM_ID),
      createMintToInstruction(usdc, d.keys.usdcVault, admin.publicKey, 20_000n * U, [], TOKEN_PROGRAM_ID)], [], admin);
    raw.perps.markets.push({ symbol: sym, name: sym, cg: sym, market: im.market.publicKey.toBase58() });
    raw.spot.assets.push({ symbol: sym, token: sym === "BTC" ? "tBTC" : "tTSLA", name: sym, cg: sym, decimals: dec, mint: m.publicKey.toBase58(), desk: d.keys.desk.toBase58(), pdaAuth: d.keys.pdaAuth.toBase58(),
      usdcVault: d.keys.usdcVault.toBase58(), assetVault: d.keys.assetVault.toBase58(), market: im.market.publicKey.toBase58() });
  }
  const cfg2 = parseConfig(raw, "http://localhost");
  ok(cfg2.spot?.assets.length === 2 && cfg2.perps?.markets.length === 2, "parseConfig lê os balcões de ações e moedas");
  const pools = Object.fromEntries(cfg2.pools.map((p) => [p.id, nora.decodePool(info(p.keys.pool).data)]));
  const tsla = cfg2.spot!.assets.find((a) => a.token === "tTSLA")!, btc = cfg2.spot!.assets.find((a) => a.token === "tBTC")!;
  const tslaAta = assetAta(tsla, me), btcAta = assetAta(btc, me);
  const route = (from: string, to: string, amt: bigint) => {
    const pl = Object.fromEntries(cfg2.pools.map((p) => [p.id, nora.decodePool(info(p.keys.pool).data)]));
    return spotRoute(cfg2, pl, me, from, to, amt, prices, 100);
  };
  void pools;

  let rt = route("SOL", "tTSLA", BigInt(LAMPORTS_PER_SOL) / 4n);
  r = await send(rt.ixs, [], user);
  ok(r.ok && tokBal(tslaAta) >= rt.minOut && tokBal(tslaAta) > 0n && !svm.getAccount(wsolAta), `SOL → tTSLA numa transação (pool + balcão): ${Number(tokBal(tslaAta)) / 1e6} tTSLA, ${r.bytes} de 1232 bytes`);
  rt = route("USDC", "tBTC", 10n * U);
  r = await send(rt.ixs, [], user);
  ok(r.ok && tokBal(btcAta) === rt.out, `USDC → tBTC: ${Number(tokBal(btcAta)) / 1e8} tBTC (o app previu exatamente isso)`);
  const brs0 = tokBal(act.tokenAccount(cfg2, "BRS", me));
  rt = route("tTSLA", "BRS", tokBal(tslaAta) / 2n);
  r = await send(rt.ixs, [], user);
  ok(r.ok && tokBal(act.tokenAccount(cfg2, "BRS", me)) - brs0 >= rt.minOut, `tTSLA → BRS (balcão + pool): +${Number(tokBal(act.tokenAccount(cfg2, "BRS", me)) - brs0) / 1e6} BRS, ${r.bytes} bytes`);
  const t0 = tokBal(tslaAta);
  rt = route("tBTC", "tTSLA", tokBal(btcAta));
  r = await send(rt.ixs, [], user);
  ok(r.ok && tokBal(btcAta) === 0n && tokBal(tslaAta) - t0 === rt.out, `tBTC → tTSLA (vende num balcão, compra no outro): ${r.bytes} bytes`);
  s0 = sol(me);
  rt = route("tTSLA", "SOL", tokBal(tslaAta));
  r = await send(rt.ixs, [], user);
  ok(r.ok && tokBal(tslaAta) === 0n && sol(me) > s0 && !svm.getAccount(wsolAta), `tTSLA → SOL nativo: +${(Number(sol(me) - s0) / 1e9).toFixed(4)} SOL, conta wSOL fechada`);
  // preço velho: o balcão recusa (o app pede preço novo ao oráculo antes de enviar)
  const c2 = svm.getClock();
  svm.setClock(new Clock(c2.slot + 1n, c2.epochStartTimestamp, c2.epoch, c2.leaderScheduleEpoch, c2.unixTimestamp + 31n));
  rt = route("USDC", "tTSLA", 5n * U);
  ok(!(await send(rt.ixs, [], user)).ok, "com preço de mais de 30 s, a rota inteira é desfeita");
  await send([X.setPriceIx(iv.keys, oracle.publicKey, cfg2.perps!.markets[0].market, X.toMicro(420))], [], oracle);
  prices.TSLAx = X.toMicro(420);
  rt = route("USDC", "tTSLA", 5n * U);
  ok((await send(rt.ixs, [], user)).ok, "depois que o oráculo publica, a mesma rota passa");

  console.log(`\n${passed} verificações do app passaram.`);
})();
