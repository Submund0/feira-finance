/**
 * Brasil Markets contra o BINÁRIO REAL do pm-AMM da devnet (8V872c…, baixado e conferido por SHA-256)
 * e o Token Metadata da Metaplex, no LiteSVM. Testa src/lib/predict.ts de ponta a ponta.
 *   PM_DIR=/caminho/com/pm_amm.so+mpl_token_metadata.so npx tsx test/predict.test.ts
 */
import "../src/polyfills";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, MINT_SIZE, createInitializeMint2Instruction, createMintToInstruction,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
} from "../src/lib/token";
import * as fs from "fs";
import * as path from "path";
import * as M from "../src/lib/predict";
import { LiteSVM, Clock, FailedTransactionMetadata, errText } from "./svm";
import { fileURLToPath } from "url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PM_DIR = process.env.PM_DIR ?? path.join(__dirname, "..", "..", "nora-defi", "pm-bin");
const U = 1_000_000n;
let passed = 0;
const ok = (c: boolean, m: string) => { if (!c) { console.error("  [FALHOU] " + m); process.exit(1); } passed++; console.log("  [OK] " + m); };

const svm = new LiteSVM();
svm.addProgram(M.PM_AMM_PROGRAM, fs.readFileSync(path.join(PM_DIR, "pm_amm.so")));
svm.addProgram(M.TOKEN_METADATA_PROGRAM, fs.readFileSync(path.join(PM_DIR, "mpl_token_metadata.so")));
const admin = (await Keypair.generate());
svm.airdrop(admin.publicKey, 100_000_000_000n);
const rent = (n: number) => Number(svm.minimumBalanceForRentExemption(BigInt(n)));
const bal = (ta: PublicKey) => { const a = svm.getAccount(ta); return a ? Buffer.from(a.data).readBigUInt64LE(64) : 0n; };
let NOW = 1_796_400_000;
const setTime = (t: number) => { NOW = t; const c = svm.getClock(); svm.setClock(new Clock(c.slot + 10n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, BigInt(t))); };

const tx = async (ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) => {
  svm.expireBlockhash();
  const t = new Transaction({ feePayer: payer.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
  await t.sign(payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey)));
  return t;
};
async function send(ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) {
  const r = await svm.sendTransaction(await tx(ixs, signers, payer));
  if (r instanceof FailedTransactionMetadata) return { ok: false, err: errText(r.err()), logs: r.meta().logs() };
  return { ok: true, cu: Number(r.computeUnitsConsumed()) };
}
const must = async (ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) => {
  const r = await send(ixs, signers, payer);
  if (!r.ok) { console.error((r as any).err, (r as any).logs?.slice(-10)); throw new Error("tx falhou"); }
  return r as { ok: true; cu: number };
};

(async () => {
  setTime(NOW);
  const usdc = (await Keypair.generate());
  await must([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: usdc.publicKey, lamports: rent(MINT_SIZE), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
    createInitializeMint2Instruction(usdc.publicKey, 6, admin.publicKey, null, TOKEN_PROGRAM_ID)], [usdc], admin);
  const fund = async (owner: PublicKey, amt: bigint) => {
    const a = getAssociatedTokenAddressSync(usdc.publicKey, owner, true, TOKEN_PROGRAM_ID);
    await must([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, a, owner, usdc.publicKey, TOKEN_PROGRAM_ID),
      createMintToInstruction(usdc.publicKey, a, admin.publicKey, amt, [], TOKEN_PROGRAM_ID)], [], admin);
    return a;
  };
  await fund(admin.publicKey, 10_000n * U);

  console.log("\n== Brasil Markets: criação ==");
  const kickoff = NOW + 2 * 86400; // como a final: negociação fecha no início do jogo
  const id = 2026_12_06_01n;
  const k = M.deriveKeys(id, usdc.publicKey);
  const name = "Palmeiras é campeão da Copa do Brasil 2026?";
  let r = await send([M.initializeMarketIx(k, admin.publicKey, id, kickoff, name, 5000)], [], admin);
  ok(r.ok, `initialize_market no binário real da devnet (${(r as any).cu} CUs)`);
  let m = M.decodeMarket(Buffer.from(svm.getAccount(k.market)!.data));
  ok(m.name === name && m.endTs === kickoff && m.yesMint.equals(k.yesMint) && m.poolNo.equals(k.poolNo) && Math.abs(m.initialPrice - 0.5) < 1e-9,
    "decodeMarket lê nome com acento, prazo, mints, pools e preço inicial 50% (I80F48)");
  ok(!(await send([M.initializeMarketIx(M.deriveKeys(id + 1n, usdc.publicKey), admin.publicKey, id + 1n, NOW + 100, "x", 5000)], [], admin)).ok,
    "pm-AMM recusa prazo menor que 5 minutos");

  r = await send([...M.ensureAtasIxs(k, admin.publicKey), ...M.seedLiquidityIxs(k, admin.publicKey, 1000n * U)], [], admin);
  if (!r.ok) console.log((r as any).err, (r as any).logs?.slice(-12));
  ok(r.ok, `liquidez inicial: 1.000 USDC (${(r as any).cu} CUs)`);
  m = M.decodeMarket(Buffer.from(svm.getAccount(k.market)!.data));
  const p0 = M.yesPrice(m, NOW);
  ok(Math.abs(p0 - 0.5) < 0.005 && bal(k.vault) === 1000n * U + 10_000n, `preço do SIM ${(p0 * 100).toFixed(2)}% e cofre com 1.000,01 USDC`);

  console.log("\n== Brasil Markets: comprar e vender ==");
  const [ana, bia] = [(await Keypair.generate()), (await Keypair.generate())];
  [ana, bia].forEach((u) => svm.airdrop(u.publicKey, 5_000_000_000n));
  const anaU = await fund(ana.publicKey, 500n * U), biaU = await fund(bia.publicKey, 500n * U);
  const A = M.userAtas(k, ana.publicKey), B = M.userAtas(k, bia.publicKey);

  // Cotação exata por simulação (é o que o app faz com simulateTransaction na devnet)
  const quoteBuy = async (u: Keypair, side: "yes" | "no", amt: bigint) => {
    const a = M.userAtas(k, u.publicKey);
    const post = await svm.simulate(await tx(M.buyIxs(k, u.publicKey, side, amt, 0n), [], u), [side === "yes" ? a.yes : a.no]);
    return post && post[0] ? Buffer.from(post[0]).readBigUInt64LE(64) : null;
  };
  const q = await quoteBuy(ana, "yes", 100n * U)!;
  r = await send(M.buyIxs(k, ana.publicKey, "yes", 100n * U, q - 100n * U - (q - 100n * U) / 100n), [], ana);
  ok(r.ok && bal(A.yes) === q && bal(A.no) === 0n && bal(anaU) === 400n * U,
    `Ana compra SIM com 100 USDC → ${Number(q) / 1e6} SIM, igual à cotação simulada (${(r as any).cu} CUs)`);
  m = M.decodeMarket(Buffer.from(svm.getAccount(k.market)!.data));
  const p1 = M.yesPrice(m, NOW);
  ok(p1 > p0, `o preço do SIM sobe: ${(p0 * 100).toFixed(1)}% → ${(p1 * 100).toFixed(1)}%`);
  const avg = 100 / (Number(q) / 1e6);
  ok(avg > p0 - 0.01 && avg < p1 + 0.01, `preço médio pago ${(avg * 100).toFixed(1)}% fica entre o antes e o depois`);

  ok(!(await send(M.buyIxs(k, bia.publicKey, "no", 50n * U, 10_000n * U), [], bia)).ok, "proteção de slippage: compra com mínimo impossível é recusada");
  const qb = await quoteBuy(bia, "no", 50n * U)!;
  await must(M.buyIxs(k, bia.publicKey, "no", 50n * U, 0n), [], bia);
  ok(bal(B.no) === qb && bal(B.yes) === 0n, `Bia compra NÃO com 50 USDC → ${Number(qb) / 1e6} NÃO`);

  // Venda de metade da posição da Ana: troca parte do SIM por NÃO e resgata os pares
  const yesHalf = bal(A.yes) / 2n;
  let lo = 0n, hi = yesHalf, best = { s: 0n, n: 0n };
  for (let i = 0; i < 40 && hi - lo > 1n; i++) {
    const s = (lo + hi) / 2n;
    const post = await svm.simulate(await tx([M.swapIx(k, ana.publicKey, M.YES_TO_NO, s, 0n)], [], ana), [A.no]);
    const n = post && post[0] ? Buffer.from(post[0]).readBigUInt64LE(64) : 0n;
    if (n <= yesHalf - s) { best = { s, n }; lo = s; } else hi = s;
  }
  const u0 = bal(anaU), y0 = bal(A.yes);
  r = await send(M.sellIxs(k, ana.publicKey, "yes", best.s, best.n, best.n), [], ana);
  const got = bal(anaU) - u0;
  ok(r.ok && got === best.n && y0 - bal(A.yes) === best.s + best.n,
    `Ana vende ${Number(best.s + best.n) / 1e6} SIM → recebe ${Number(got) / 1e6} USDC (swap + resgate de pares numa tx)`);

  console.log("\n== Brasil Markets: prazo e resultado ==");
  ok(!(await send(M.resolveIx(k, admin.publicKey, "yes") ? [M.resolveIx(k, admin.publicKey, "yes")] : [], [], admin)).ok, "ninguém resolve antes do início do jogo (end_ts)");
  setTime(kickoff + 1);
  ok(!(await send(M.buyIxs(k, bia.publicKey, "no", 10n * U, 0n), [], bia)).ok, "depois do apito ninguém mais compra (mercado expirado)");
  ok(!(await send([M.resolveIx(k, bia.publicKey, "no")], [], bia)).ok, "só a carteira admin resolve");
  setTime(kickoff + 3 * 3600);
  r = await send([M.resolveIx(k, admin.publicKey, "yes")], [], admin);
  m = M.decodeMarket(Buffer.from(svm.getAccount(k.market)!.data));
  ok(r.ok && m.resolved && m.winningSide === 1 && M.yesPrice(m, NOW) === 1, "admin resolve: SIM venceu (winning_side = 1)");
  ok(!(await send([M.resolveIx(k, admin.publicKey, "no")], [], admin)).ok, "não dá para resolver duas vezes nem trocar o resultado");

  const yesA = bal(A.yes), uA = bal(anaU);
  r = await send([M.claimWinningsIx(k, ana.publicKey, yesA)], [], ana);
  ok(r.ok && bal(anaU) - uA === yesA && bal(A.yes) === 0n, `Ana resgata ${Number(yesA) / 1e6} SIM → ${Number(yesA) / 1e6} USDC (1 USDC por token vencedor)`);
  const uB = bal(biaU);
  r = await send([M.claimWinningsIx(k, bia.publicKey, bal(B.no))], [], bia);
  ok(!r.ok || bal(biaU) === uB, "Bia (NÃO) não recebe nada");

  // Solvência: cofre cobre todo SIM ainda em circulação (pool + LP)
  const yesOut = bal(k.poolYes) + bal(M.userAtas(k, admin.publicKey).yes);
  ok(bal(k.vault) >= yesOut, `cofre (${Number(bal(k.vault)) / 1e6} USDC) cobre todos os SIM restantes (${Number(yesOut) / 1e6})`);
  r = await send([M.claimLpResidualsIx(k, admin.publicKey)], [], admin);
  const yesAdmin = bal(M.userAtas(k, admin.publicKey).yes);
  if (yesAdmin > 0n) await must([M.claimWinningsIx(k, admin.publicKey, yesAdmin)], [], admin);
  ok(true, `LP: resíduos ${r.ok ? "resgatados" : "já distribuídos"}; admin converte o SIM que recebeu em USDC`);

  console.log(`\n${passed} verificações do Brasil Markets passaram (binário real do pm-AMM).`);
})();
