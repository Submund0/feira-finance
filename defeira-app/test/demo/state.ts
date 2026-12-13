/**
 * Estado da demonstração na LiteSVM, com os programas REAIS (nora-defi/build/*.so) e as mesmas funções
 * de src/lib que o app usa para montar as transações (igual aos testes em test/*.test.ts).
 *
 * O que é real (executado pelos .so): mints de teste, as 3 pools com liquidez, stake de SOL/USDC/BRS com
 * período de recompensa ativo, cofre e mercados do long/short com preço do oráculo, balcões de ações
 * tokenizadas e o Cofre (nora_kofre). O que é sintético: os Prediction Markets (o programa da PREDICT não
 * está no repositório), montados como contas no layout que src/lib/predict.ts decodifica.
 */
import "../../src/polyfills";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, NATIVE_MINT, MINT_SIZE, createInitializeMint2Instruction, createMintToInstruction,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction,
} from "../../src/lib/token";
import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import * as nora from "../../src/lib/nora";
import { parseConfig } from "../../src/lib/config";
import type { FeiraConfig, PoolDef, Sym } from "../../src/lib/config";
import * as act from "../../src/lib/actions";
import * as X from "../../src/lib/perps";
import * as S from "../../src/lib/spot";
import * as K from "../../src/lib/kofre";
import * as M from "../../src/lib/predict";
import { assetAta } from "../../src/lib/useSpot";
import { LiteSVM, Clock, FailedTransactionMetadata, errText } from "../svm";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SO_DIR = process.env.SO_DIR ?? path.join(__dirname, "..", "..", "..", "nora-defi", "build");
const U = 1_000_000n;
const SOL = BigInt(LAMPORTS_PER_SOL);
const DAY = 86_400;

/** Preços de referência (US$) "agora" e há 3 dias (quando as posições foram abertas). SOL ≈ US$ 57, dólar ≈ R$ 5,74. */
export const USD_BRL = 5.74;
export const PRICES_NOW: Record<string, number> = {
  BTC: 94_120, ETH: 3_245.6, SOL: 57.1, TSLAx: 419.3, NVDAx: 183.9, AAPLx: 274.8, SPYx: 681.5, QQQx: 612.4, SPCXx: 188.6, ANTx: 309.5,
};
const PRICES_THEN: Record<string, number> = {
  BTC: 92_350, ETH: 3_180, SOL: 55.2, TSLAx: 431, NVDAx: 178.4, AAPLx: 271.2, SPYx: 676, QQQx: 607, SPCXx: 182, ANTx: 296,
};

/** Semente fixa do Cofre da carteira demo (só para a demonstração). */
export const KOFRE_SEED_HEX = createHash("sha256").update("feira-demo-cofre-v1").digest("hex");

/** Lê a semente da carteira simulada de test/demo/wallet.js (uma fonte só). */
export function demoSeed(): Uint8Array {
  const src = fs.readFileSync(path.join(__dirname, "wallet.js"), "utf8");
  const m = src.match(/DEMO_SEED_HEX\s*=\s*"([0-9a-f]{64})"/);
  if (!m) throw new Error("DEMO_SEED_HEX não encontrado em wallet.js");
  return Uint8Array.from(Buffer.from(m[1], "hex"));
}

export interface Demo {
  svm: LiteSVM;
  raw: any;
  cfg: FeiraConfig;
  wallet: Keypair;
  admin: Keypair;
  oracle: Keypair;
  /** Publica os preços atuais (com uma variação mínima) no oráculo do long/short. */
  postPrices: (symbols?: string[]) => Promise<void>;
  /** Acerta o relógio da LiteSVM com o relógio de verdade (slot sobe ~2,5 por segundo). */
  syncClock: () => void;
  slot: () => bigint;
  info: Record<string, unknown>;
}

export async function buildDemo(log = (s: string) => console.log(s)): Promise<Demo> {
  const svm = new LiteSVM();
  // O navegador busca o blockhash e assina depois: sem conferir o blockhash a troca nunca "expira" na demo.
  (svm.inner as any).withBlockhashCheck(false);
  svm.ensureNativeMint();
  const rent = (n: number) => Number(svm.minimumBalanceForRentExemption(BigInt(n)));
  const info = (pk: PublicKey) => { const a = svm.getAccount(pk)!; return { data: Buffer.from(a.data), owner: a.owner, lamports: Number(a.lamports), executable: a.executable, rentEpoch: 0 }; };

  // ── Relógio: começa 3 dias atrás (stake e posições "antigas"), depois vai para agora ──
  const BASE_SLOT = 430_000_000n;
  const t0 = Math.floor(Date.now() / 1000);
  let curSlot = BASE_SLOT;
  const setTime = (unix: number) => {
    const c = svm.getClock();
    curSlot += 1n;
    svm.setClock(new Clock(curSlot, c.epochStartTimestamp, 995n, 996n, BigInt(unix)));
  };
  const syncClock = () => {
    const now = Math.floor(Date.now() / 1000);
    const want = BASE_SLOT + BigInt(Math.floor((Date.now() / 1000 - (t0 - 3 * DAY)) * 2.5));
    if (want > curSlot) curSlot = want - 1n;
    setTime(now);
  };
  setTime(t0 - 3 * DAY);

  async function send(ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair, what = "tx") {
    svm.expireBlockhash();
    const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
    await tx.sign(payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey)));
    const r = await svm.sendTransaction(tx);
    if (r instanceof FailedTransactionMetadata) {
      console.error(errText(r.err()), r.meta().logs().slice(-8));
      throw new Error(`demo: falhou ${what}`);
    }
    return r;
  }

  const admin = await Keypair.generate();
  const oracle = await Keypair.generate();
  const wallet = await Keypair.fromSeed(demoSeed());
  svm.airdrop(admin.publicKey, 200_000n * SOL);
  svm.airdrop(oracle.publicKey, 10n * SOL);
  svm.airdrop(wallet.publicKey, 42_500_000_000n); // 42,5 SOL

  async function mint(prog: PublicKey, dec = 6) {
    const m = await Keypair.generate();
    await send([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, lamports: rent(MINT_SIZE), space: MINT_SIZE, programId: prog }),
      createInitializeMint2Instruction(m.publicKey, dec, admin.publicKey, null, prog)], [m], admin, "mint");
    return m.publicKey;
  }
  async function mintTo(m: PublicKey, prog: PublicKey, owner: PublicKey, amt: bigint) {
    const a = getAssociatedTokenAddressSync(m, owner, true, prog);
    await send([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, a, owner, m, prog), createMintToInstruction(m, a, admin.publicKey, amt, [], prog)], [], admin, "mintTo");
    return a;
  }

  // ── Programas reais ──
  const progs: Record<string, PublicKey> = {};
  for (const name of ["pool", "stake", "perps", "spot", "kofre", "guardiao"]) {
    progs[name] = (await Keypair.generate()).publicKey;
    svm.addProgram(progs[name], fs.readFileSync(path.join(SO_DIR, `nora_${name}.so`)));
  }
  log("programas carregados: " + Object.keys(progs).join(", "));

  // ── Tokens de teste ──
  const usdc = await mint(TOKEN_PROGRAM_ID), brs = await mint(TOKEN_2022_PROGRAM_ID);
  const aU = await mintTo(usdc, TOKEN_PROGRAM_ID, admin.publicKey, 20_000_000n * U);
  const aB = await mintTo(brs, TOKEN_2022_PROGRAM_ID, admin.publicKey, 100_000_000n * U);
  const aW = getAssociatedTokenAddressSync(NATIVE_MINT, admin.publicKey, true, TOKEN_PROGRAM_ID);
  await send([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, aW, admin.publicKey, NATIVE_MINT, TOKEN_PROGRAM_ID),
    SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: aW, lamports: 20_000n * SOL }),
    createSyncNativeInstruction(aW, TOKEN_PROGRAM_ID)], [], admin, "wrap");

  const raw: any = {
    cluster: "https://api.devnet.solana.com",
    testMints: true,
    createdAt: new Date().toISOString(),
    programs: { pool: progs.pool.toBase58(), stake: progs.stake.toBase58() },
    mints: { usdc: usdc.toBase58(), brs: brs.toBase58(), tokenProgramUsdc: TOKEN_PROGRAM_ID.toBase58(), tokenProgramBrs: TOKEN_2022_PROGRAM_ID.toBase58(),
      sol: NATIVE_MINT.toBase58(), tokenProgramSol: TOKEN_PROGRAM_ID.toBase58() },
    pool: {}, pools: {}, stake: {},
  };
  const acct: Record<Sym, PublicKey> = { USDC: aU, BRS: aB, SOL: aW };
  const mints: Record<Sym, PublicKey> = { USDC: usdc, BRS: brs, SOL: NATIVE_MINT };
  const toJson = (k: object) => Object.fromEntries(Object.entries(k).map(([x, v]) => [x, (v as PublicKey).toBase58()]));

  // ── Pools em preço de mercado (SOL ≈ 57 USDC, 1 USDC ≈ 5,74 BRS) ──
  const solUsd = PRICES_NOW.SOL;
  for (const [id, a, b, amtA, amtB] of [
    ["USDC-BRS", "USDC", "BRS", 48_200n * U, BigInt(Math.round(48_200 * USD_BRL)) * U],
    ["SOL-USDC", "SOL", "USDC", 1_240n * SOL, BigInt(Math.round(1_240 * solUsd)) * U],
    ["SOL-BRS", "SOL", "BRS", 515n * SOL, BigInt(Math.round(515 * solUsd * USD_BRL)) * U],
  ] as const) {
    const cp = await nora.buildCreatePool({ programId: progs.pool, payer: admin.publicKey, mintA: mints[a], mintAInfo: info(mints[a]), mintB: mints[b], mintBInfo: info(mints[b]), feeBps: 30, rent });
    await send(cp.instructions, cp.signers, admin, "createPool " + id);
    const lp = getAssociatedTokenAddressSync(cp.keys.lpMint, admin.publicKey, true, TOKEN_PROGRAM_ID);
    await send([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, lp, admin.publicKey, cp.keys.lpMint, TOKEN_PROGRAM_ID),
      nora.addLiquidityIx(cp.keys, { user: admin.publicKey, userA: acct[a], userB: acct[b], userLp: lp, maxA: amtA, maxB: amtB, minLp: 0n })], [], admin, "addLiquidity " + id);
    raw.pools[id] = toJson(cp.keys);
  }
  raw.pool = raw.pools["USDC-BRS"];

  // ── Stake: um período de recompensas de 30 dias, começado há 3 dias ──
  const stakeSetup: Record<Sym, { reward: bigint; staked: bigint }> = {
    USDC: { reward: 1_150n * U, staked: 64_000n * U },        // ~22% a.a.
    BRS: { reward: 21_000n * U, staked: 820_000n * U },       // ~31% a.a.
    SOL: { reward: 9n * SOL, staked: 1_150n * SOL },          // ~9,5% a.a.
  };
  for (const s of ["SOL", "USDC", "BRS"] as Sym[]) {
    const cs = await nora.buildCreateStakePool({ programId: progs.stake, admin: admin.publicKey, mint: mints[s], mintInfo: info(mints[s]), minStake: s === "SOL" ? 10_000_000n : U, rent });
    await send(cs.instructions, cs.signers, admin, "createStake " + s);
    await send([nora.fundIx(cs.keys, admin.publicKey, acct[s], stakeSetup[s].reward, 30n * BigInt(DAY))], [], admin, "fund " + s);
    raw.stake[s] = toJson(cs.keys);
  }
  let cfg = parseConfig(raw, "http://127.0.0.1/api/rpc");
  // Outras pessoas no stake (o APR depende do total)
  const stakers = [await Keypair.generate(), await Keypair.generate()];
  for (const u of stakers) {
    svm.airdrop(u.publicKey, 2_000n * SOL);
    await mintTo(usdc, TOKEN_PROGRAM_ID, u.publicKey, 100_000n * U);
    await mintTo(brs, TOKEN_2022_PROGRAM_ID, u.publicKey, 1_000_000n * U);
  }
  for (const s of ["SOL", "USDC", "BRS"] as Sym[]) {
    for (const [i, u] of stakers.entries()) {
      const amt = i === 0 ? (stakeSetup[s].staked * 6n) / 10n : (stakeSetup[s].staked * 4n) / 10n;
      const st = await act.buildStake(cfg, s, u.publicKey, null, amt, rent);
      await send(st.ixs, st.signers, u, "stake terceiros " + s);
    }
  }

  // ── Long/short: cofre, 10 mercados, preço do oráculo ──
  const iv = await X.buildInitVault({ programId: progs.perps, admin: admin.publicKey, mint: usdc, tokenProgram: TOKEN_PROGRAM_ID, oracle: oracle.publicKey, rent, maxPriceAge: 60 });
  await send(iv.instructions, iv.signers, admin, "initVault");
  await send([X.fundIx(iv.keys, admin.publicKey, aU, 350_000n * U)], [], admin, "fund perps");
  raw.perps = { program: progs.perps.toBase58(), vault: iv.keys.vault.toBase58(), pdaAuth: iv.keys.pdaAuth.toBase58(), mint: usdc.toBase58(),
    vaultToken: iv.keys.vaultToken.toBase58(), tokenProgram: TOKEN_PROGRAM_ID.toBase58(), oracle: oracle.publicKey.toBase58(), markets: [] };
  const marketPk: Record<string, PublicKey> = {};
  for (const st of X.STOCKS) {
    const im = await X.buildInitMarket(iv.keys, admin.publicKey, st.symbol, st.lev, 600_000n * U, X.toMicro(PRICES_THEN[st.symbol]), rent);
    await send(im.instructions, [im.market], admin, "initMarket " + st.symbol);
    marketPk[st.symbol] = im.market.publicKey;
    raw.perps.markets.push({ symbol: st.symbol, name: st.name, cg: st.cg, market: im.market.publicKey.toBase58() });
  }
  const current: Record<string, number> = { ...PRICES_THEN };
  let jitter = 0;
  const postPrices = async (symbols?: string[]) => {
    const list = (symbols?.length ? symbols : Object.keys(marketPk)).filter((s) => marketPk[s]);
    jitter++;
    // um "tique" pequeno a cada publicação (±0,03%): cada transação do oráculo sai diferente
    const ixs = list.map((s) => X.setPriceIx(iv.keys, oracle.publicKey, marketPk[s], X.toMicro(current[s] * (1 + (((jitter * 7 + s.length) % 7) - 3) * 0.0001))));
    for (let i = 0; i < ixs.length; i += 5) await send(ixs.slice(i, i + 5), [], oracle, "preço");
  };

  // ── Balcões de ações e moedas tokenizadas (preço do mercado do long/short) ──
  raw.spot = { program: progs.spot.toBase58(), tokenProgram: TOKEN_PROGRAM_ID.toBase58(), feeBps: 30, assets: [] };
  const SPOT = X.STOCKS.filter((s) => s.symbol !== "SOL");
  for (const st of SPOT) {
    const dec = st.dec;
    const am = await mint(TOKEN_PROGRAM_ID, dec);
    const d = await S.buildInitDesk({ programId: progs.spot, admin: admin.publicKey, usdcMint: usdc, assetMint: am, market: marketPk[st.symbol], tokenProgram: TOKEN_PROGRAM_ID, rent });
    await send(d.instructions, d.signers, admin, "initDesk " + st.symbol);
    const inv = Math.max(1, Math.round(400_000 / PRICES_NOW[st.symbol])); // ~US$ 400 mil de estoque
    await send([createMintToInstruction(am, d.keys.assetVault, admin.publicKey, BigInt(inv) * 10n ** BigInt(dec), [], TOKEN_PROGRAM_ID),
      createMintToInstruction(usdc, d.keys.usdcVault, admin.publicKey, 250_000n * U, [], TOKEN_PROGRAM_ID)], [], admin, "estoque " + st.symbol);
    raw.spot.assets.push({ symbol: st.symbol, token: "t" + st.symbol.replace(/x$/, ""), name: st.name, cg: st.cg, decimals: dec, mint: am.toBase58(),
      desk: d.keys.desk.toBase58(), pdaAuth: d.keys.pdaAuth.toBase58(), usdcVault: d.keys.usdcVault.toBase58(), assetVault: d.keys.assetVault.toBase58(),
      market: marketPk[st.symbol].toBase58() });
  }
  raw.kofre = { program: progs.kofre.toBase58() };
  cfg = parseConfig(raw, "http://127.0.0.1/api/rpc");
  await postPrices();

  // Outros traders (interesse aberto nos mercados)
  const traders = [await Keypair.generate(), await Keypair.generate(), await Keypair.generate()];
  for (const u of traders) { svm.airdrop(u.publicKey, 10n * SOL); await mintTo(usdc, TOKEN_PROGRAM_ID, u.publicKey, 50_000n * U); }
  const open = async (u: Keypair, sym: string, side: number, lev: number, amount: bigint) => {
    const src = getAssociatedTokenAddressSync(usdc, u.publicKey, true, TOKEN_PROGRAM_ID);
    const b = await X.buildOpen(iv.keys, u.publicKey, marketPk[sym], src, side, lev, amount, 0n, rent);
    await send(b.instructions, [u, b.position], u, `abrir ${sym}`);
  };
  await open(traders[0], "SOL", X.LONG, 10, 4_000n * U);
  await open(traders[1], "ETH", X.SHORT, 4, 6_500n * U);
  await open(traders[2], "NVDAx", X.LONG, 3, 9_000n * U);
  await open(traders[0], "BTC", X.LONG, 8, 12_000n * U);
  await open(traders[1], "TSLAx", X.SHORT, 5, 3_000n * U);
  await open(traders[2], "SPYx", X.LONG, 2, 15_000n * U);

  // ── Carteira demo: saldos, LP, stake, posições, ações tokenizadas e Cofre ──
  const me = wallet.publicKey;
  await mintTo(usdc, TOKEN_PROGRAM_ID, me, 3_000n * U);
  await mintTo(brs, TOKEN_2022_PROGRAM_ID, me, 8_400n * U);
  const P = (id: string) => cfg.pools.find((p) => p.id === id)! as PoolDef;
  {
    const st = nora.decodePool(info(P("SOL-USDC").keys.pool).data);
    const maxA = 2n * SOL;
    const needB = (maxA * st.reserveB + st.reserveA - 1n) / st.reserveA;
    const maxB = needB + (needB * 50n) / 10000n;
    const q = nora.quoteAdd(st, maxA, maxB);
    await send(act.buildAddLiquidity(cfg, P("SOL-USDC"), me, maxA, maxB, nora.withSlippage(q.lp, 50)), [], wallet, "LP demo");
  }
  {
    const st = nora.decodePool(info(P("USDC-BRS").keys.pool).data);
    const maxA = 150n * U;
    const needB = (maxA * st.reserveB + st.reserveA - 1n) / st.reserveA;
    const q = nora.quoteAdd(st, maxA, needB + needB / 200n);
    await send(act.buildAddLiquidity(cfg, P("USDC-BRS"), me, maxA, needB + needB / 200n, nora.withSlippage(q.lp, 50)), [], wallet, "LP demo 2");
  }
  for (const [s, amt] of [["USDC", 500n * U], ["SOL", 3n * SOL], ["BRS", 2_500n * U]] as [Sym, bigint][]) {
    const st = await act.buildStake(cfg, s, me, null, amt, rent);
    await send(st.ixs, st.signers, wallet, "stake demo " + s);
  }
  await open(wallet, "BTC", X.LONG, 5, 150n * U);
  await open(wallet, "TSLAx", X.SHORT, 3, 80n * U);
  for (const [tok, usdcIn] of [["tNVDA", 250n * U], ["tBTC", 400n * U]] as const) {
    const a = cfg.spot!.assets.find((x) => x.token === tok)!;
    const desk = S.decodeDesk(info(a.keys.desk).data);
    const q = S.quoteBuy(desk.feeBps, desk.scale, X.toMicro(current[a.symbol]), usdcIn);
    await send([createAssociatedTokenAccountIdempotentInstruction(me, assetAta(a, me), me, a.keys.assetMint, a.keys.tokenProgram),
      S.tradeIx(a.keys, me, act.tokenAccount(cfg, "USDC", me), assetAta(a, me), S.BUY, usdcIn, S.withSlip(q.out, 100))], [], wallet, "spot demo " + tok);
  }
  const kseed = Uint8Array.from(Buffer.from(KOFRE_SEED_HEX, "hex"));
  await send(K.depositIxs({ programId: progs.kofre, seed: kseed, mint: usdc, index: 0, tokenProgram: TOKEN_PROGRAM_ID,
    from: act.tokenAccount(cfg, "USDC", me), owner: me, amount: 250n * U, decimals: 6 }), [], wallet, "kofre USDC");
  await send(K.depositIxs({ programId: progs.kofre, seed: kseed, mint: brs, index: 0, tokenProgram: TOKEN_2022_PROGRAM_ID,
    from: act.tokenAccount(cfg, "BRS", me), owner: me, amount: 1_200n * U, decimals: 6 }), [], wallet, "kofre BRS");

  // Volume nas pools (trocas de terceiros): reservas mexem um pouco, como num dia normal
  // Trocas pequenas nos dois sentidos: o preço das pools fica perto do mercado (< 1%)
  const swaps: [number, string, Sym, bigint][] = [
    [0, "SOL-USDC", "USDC", 1_200n * U], [1, "SOL-USDC", "SOL", 20n * SOL],
    [0, "USDC-BRS", "BRS", 2_300n * U], [1, "USDC-BRS", "USDC", 380n * U],
    [0, "SOL-BRS", "SOL", 2n * SOL], [1, "SOL-BRS", "BRS", 700n * U],
  ];
  for (const [i, id, from, amt] of swaps) await send(act.buildSwap(cfg, P(id), stakers[i].publicKey, from, amt, 0n), [], stakers[i], "swap terceiros " + id);

  // ── Prediction Markets sintéticos (layout de src/lib/predict.ts; programa da PREDICT ausente) ──
  raw.markets = buildMarkets(svm, admin.publicKey, usdc, me, rent);

  // ── Guardião: a chave de atualização dos contratos (aba "Quem pode mudar as regras?") ──
  const guardState = await Keypair.generate();
  const guardAuth = (await Keypair.generate()).publicKey;
  raw.guardiao = { program: progs.guardiao.toBase58(), state: guardState.publicKey.toBase58(), authority: guardAuth.toBase58() };
  setUpgradeAuthority(svm, [progs.kofre, progs.guardiao, progs.pool, progs.stake, progs.perps, progs.spot], guardAuth, admin.publicKey);

  // ── Agora: relógio de verdade, preços de agora (as posições abertas há 3 dias têm lucro/prejuízo) ──
  Object.assign(current, PRICES_NOW);
  // o contrato aceita no máximo 20% por publicação: o salto de 3 dias é bem menor que isso
  syncClock();
  await postPrices();
  cfg = parseConfig(raw, "http://127.0.0.1/api/rpc");

  return {
    svm, raw, cfg, wallet, admin, oracle, postPrices, syncClock, slot: () => curSlot,
    info: {
      wallet: me.toBase58(), kofreSeed: KOFRE_SEED_HEX, kofreProgram: progs.kofre.toBase58(),
      mints: { USDC: usdc.toBase58(), BRS: brs.toBase58() },
    },
  };
}

/* ─────────────────────────── Prediction Markets sintéticos ─────────────────────────── */

const PREDICT_PROGRAM = M.PM_AMM_PROGRAM;

interface MkDef { slug: string; question: string; rules: string; source: string; end: string; p: number; resolved?: 0 | 1 | 2; tvl: number; yes?: number; no?: number }
const MARKETS: MkDef[] = [
  { slug: "dolar-6", question: "Dólar acima de R$ 6,00 no fim de 2026?", end: "2026-12-31T23:59:59-03:00", p: 0.21, tvl: 18_400, yes: 120,
    rules: "SIM se a última PTAX de venda do dólar publicada pelo Banco Central em 2026 for maior que R$ 6,0000. Igual ou menor dá NÃO. As negociações fecham em 31/12/2026, às 23h59 de Brasília.",
    source: "PTAX do Banco Central do Brasil (bcb.gov.br)" },
  { slug: "btc-100k-jan", question: "Bitcoin acima de US$ 100 mil em 31/01/2027?", end: "2027-01-31T21:00:00-03:00", p: 0.38, tvl: 42_750, no: 60,
    rules: "SIM se o preço do Bitcoin na CoinGecko às 21h de Brasília de 31/01/2027 for maior que US$ 100.000. As negociações fecham nesse horário.",
    source: "Preço do Bitcoin na CoinGecko (coingecko.com)" },
  { slug: "selic-jan-2027", question: "Copom corta a Selic na reunião de janeiro de 2027?", end: "2027-01-27T18:00:00-03:00", p: 0.64, tvl: 26_300,
    rules: "SIM se o comunicado do Copom da reunião de janeiro de 2027 anunciar uma Selic menor que a vigente antes da reunião. Manter ou subir dá NÃO.",
    source: "Comunicado oficial do Copom (bcb.gov.br)" },
  { slug: "ibov-150k", question: "Ibovespa fecha 2026 acima de 150 mil pontos?", end: "2026-12-30T18:00:00-03:00", p: 0.47, tvl: 15_900,
    rules: "SIM se o fechamento oficial do Ibovespa no último pregão de 2026 for maior que 150.000 pontos.",
    source: "Fechamento oficial da B3 (b3.com.br)" },
  { slug: "copa-palmeiras", question: "Palmeiras é campeão da Copa do Brasil 2026?", end: "2026-12-06T16:00:00-03:00", p: 1, resolved: 1, tvl: 31_200, yes: 85,
    rules: "Final em jogo único contra o Grêmio, 06/12/2026, no Mané Garrincha (Brasília). Vale o campeão oficial, contando prorrogação e pênaltis. As negociações fecham às 16h de Brasília, no horário do início do jogo.",
    source: "Resultado oficial da CBF (cbf.com.br)" },
  { slug: "cs-major-furia-spirit", question: "FURIA vence a Spirit nas quartas do Major de Singapura?", end: "2026-12-11T09:00:00-03:00", p: 0, resolved: 2, tvl: 12_600, yes: 40,
    rules: "Quartas de final do PGL Major Singapore 2026 (CS2), melhor de três, em 11/12/2026. SIM se a FURIA vencer a série contra a Team Spirit; NÃO se a Spirit vencer.",
    source: "Resultado oficial da PGL (pglesports.com) e HLTV (hltv.org)" },
  { slug: "cs-major-furia-campea", question: "FURIA campeã do Major de Singapura?", end: "2026-12-12T23:59:00-03:00", p: 0.1, tvl: 9_800,
    rules: "SIM se a FURIA for a campeã oficial do PGL Major Singapore 2026 (CS2). Qualquer outra campeã dá NÃO. As negociações fecham em 12/12/2026, às 23h59 de Brasília, antes da final.",
    source: "Resultado oficial da PGL (pglesports.com) e HLTV (hltv.org)" },
];

/** Inverso de Φ (normal padrão), aproximação de Acklam (só para posicionar as reservas). */
function normInv(p: number) {
  const a = [-39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269, -30.6647980661472, 2.50662827745924];
  const b = [-54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197, -13.2806815528857];
  const c = [-0.00778489400243029, -0.322396458041136, -2.40076704524374, -2.54973253934373, 4.37466414146497, 2.93816398269878];
  const d = [0.00778469570904146, 0.32246712907004, 2.445134137143, 3.75440866190742];
  const pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

const fx = (v: number) => { const x = BigInt(Math.round(v * 2 ** 48)); const b = Buffer.alloc(16); b.writeBigUInt64LE(x & ((1n << 64n) - 1n)); b.writeBigUInt64LE(x >> 64n, 8); return b; };

function mintData(authority: PublicKey, supply: bigint, decimals = 6) {
  const d = Buffer.alloc(82);
  d.writeUInt32LE(1, 0); Buffer.from(authority.toBytes()).copy(d, 4);
  d.writeBigUInt64LE(supply, 36); d[44] = decimals; d[45] = 1;
  return d;
}
function tokenAccData(mint: PublicKey, owner: PublicKey, amount: bigint) {
  const d = Buffer.alloc(165);
  Buffer.from(mint.toBytes()).copy(d, 0); Buffer.from(owner.toBytes()).copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = 1;
  return d;
}

function buildMarkets(svm: LiteSVM, authority: PublicKey, usdc: PublicKey, me: PublicKey, rent: (n: number) => number) {
  const out: Record<string, unknown> = {};
  const now = Math.floor(Date.now() / 1000);
  let id = 70_000_000_000_000_000n;
  for (const def of MARKETS) {
    id += 1_234_567n;
    const k = M.deriveKeys(id, usdc, PREDICT_PROGRAM);
    const endTs = Math.floor(Date.parse(def.end) / 1000);
    const startTs = endTs - 30 * DAY;
    const dt = Math.max(1, endTs - now);
    // Reservas que dão o preço pedido: P = Φ((y − x) / (L₀·√(T − t)))
    const base = def.tvl;
    const leff = base * 0.6;
    const lZero = leff / Math.sqrt(dt);
    const z = def.resolved ? 0 : normInv(Math.min(0.99, Math.max(0.01, def.p)));
    const resYes = base - (z * leff) / 2, resNo = base + (z * leff) / 2;
    const d = Buffer.alloc(M.MARKET_SIZE);
    Buffer.from(M.MARKET_DISC, "hex").copy(d, 0);
    Buffer.from(authority.toBytes()).copy(d, 8);
    d.writeBigUInt64LE(id, 40);
    Buffer.from(usdc.toBytes()).copy(d, 48); Buffer.from(k.yesMint.toBytes()).copy(d, 80); Buffer.from(k.noMint.toBytes()).copy(d, 112);
    Buffer.from(k.vault.toBytes()).copy(d, 144); Buffer.from(k.poolYes.toBytes()).copy(d, 176); Buffer.from(k.poolNo.toBytes()).copy(d, 208);
    d.writeBigInt64LE(BigInt(startTs), 240); d.writeBigInt64LE(BigInt(endTs), 248);
    fx(lZero).copy(d, 256); fx(resYes).copy(d, 272); fx(resNo).copy(d, 288); fx(base).copy(d, 360);
    d[376] = def.resolved ? 1 : 0; d[377] = def.resolved ?? 0;
    Buffer.from(def.question.slice(0, 60), "utf8").copy(d, 379, 0, 64);
    fx(0.5).copy(d, 443);
    const set = (pk: PublicKey, data: Buffer, owner: PublicKey) => svm.setAccount(pk, { data, owner, lamports: BigInt(rent(data.length)) });
    set(k.market, d, PREDICT_PROGRAM);
    const supply = BigInt(Math.round(base * 2)) * U;
    set(k.yesMint, mintData(k.market, supply), TOKEN_PROGRAM_ID);
    set(k.noMint, mintData(k.market, supply), TOKEN_PROGRAM_ID);
    set(k.vault, tokenAccData(usdc, k.market, BigInt(Math.round(base * 1.04)) * U), TOKEN_PROGRAM_ID);
    set(k.poolYes, tokenAccData(k.yesMint, k.market, BigInt(Math.round(resYes)) * U), TOKEN_PROGRAM_ID);
    set(k.poolNo, tokenAccData(k.noMint, k.market, BigInt(Math.round(resNo)) * U), TOKEN_PROGRAM_ID);
    const a = M.userAtas(k, me);
    if (def.yes) set(a.yes, tokenAccData(k.yesMint, me, BigInt(def.yes) * U), TOKEN_PROGRAM_ID);
    if (def.no) set(a.no, tokenAccData(k.noMint, me, BigInt(def.no) * U), TOKEN_PROGRAM_ID);
    out[def.slug] = {
      slug: def.slug, marketId: id.toString(), question: def.question, rules: def.rules, source: def.source, endTs,
      keys: Object.fromEntries(Object.entries(k).map(([x, v]) => [x, (v as PublicKey).toBase58()])),
    };
  }
  return out;
}

/* ─────────────────────── Autoridade de atualização dos programas ─────────────────────── */

const LOADER_V3 = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

/** Se a LiteSVM instalou o programa pelo instalador v3, troca a autoridade gravada na ProgramData
 *  (só o cabeçalho; o código continua igual) para a aba "Quem pode mudar as regras?" ter o que mostrar. */
function setUpgradeAuthority(svm: LiteSVM, programs: PublicKey[], guardian: PublicKey, deployer: PublicKey) {
  programs.forEach((p, i) => {
    const acc = svm.getAccount(p);
    if (!acc || !acc.owner.equals(LOADER_V3) || acc.data.length < 36 || acc.data[0] !== 2) return;
    const pd = new PublicKey(acc.data.subarray(4, 36));
    const pda = svm.getAccount(pd);
    if (!pda || pda.data.length < 45) return;
    const data = Buffer.from(pda.data);
    data[12] = 1;
    // Cofre e Guardião sob o Guardião; os outros ainda com a chave de deploy (como na devnet)
    Buffer.from((i < 2 ? guardian : deployer).toBytes()).copy(data, 13);
    svm.setAccount(pd, { data, owner: pda.owner, lamports: pda.lamports, executable: pda.executable });
  });
}
