/**
 * Testa o nora_perps.so real (NoraDefi/Perps.lean) com src/lib/perps.ts no LiteSVM:
 * fluxo completo, limites de risco, liquidação, emergência e ataques. Depois de cada passo
 * confere a conservação: saldo do cofre == pool + colateral dos traders.
 *   SO_DIR=/caminho/build npx tsx test/perps.test.ts
 */
import "../src/polyfills";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, MINT_SIZE, createInitializeMint2Instruction, createMintToInstruction,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
} from "../src/lib/token";
import * as fs from "fs";
import * as path from "path";
import * as X from "../src/lib/perps";
import { LiteSVM, Clock, FailedTransactionMetadata, errText } from "./svm";
// @ts-expect-error módulo JS do servidor
import { exitState, stepToward } from "../server/oracle.mjs";
import { fileURLToPath } from "url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SO_DIR = process.env.SO_DIR ?? path.join(__dirname, "..", "..", "nora-defi", "build");
const U = 1_000_000n;
let passed = 0;
const ok = (c: boolean, m: string) => { if (!c) { console.error("  [FALHOU] " + m); process.exit(1); } passed++; console.log("  [OK] " + m); };

const svm = new LiteSVM();
const admin = (await Keypair.generate()), oracle = (await Keypair.generate());
svm.airdrop(admin.publicKey, 100_000_000_000n);
svm.airdrop(oracle.publicKey, 1_000_000_000n);
const rent = (n: number) => Number(svm.minimumBalanceForRentExemption(BigInt(n)));
const data = (pk: PublicKey) => Buffer.from(svm.getAccount(pk)!.data);
const bal = (ta: PublicKey) => { const a = svm.getAccount(ta); return a ? Buffer.from(a.data).readBigUInt64LE(64) : 0n; };
let T = 1_800_000_000n;
const setTime = (t: bigint) => { T = t; const c = svm.getClock(); svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, t)); };
const later = (s: number) => setTime(T + BigInt(s));

async function send(ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) {
  svm.expireBlockhash();
  const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
  await tx.sign(payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey)));
  const r = await svm.sendTransaction(tx);
  if (r instanceof FailedTransactionMetadata) return { ok: false, err: errText(r.err()), logs: r.meta().logs(), cu: 0 };
  return { ok: true, cu: Number(r.computeUnitsConsumed()) };
}
const must = async (ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) => {
  const r = await send(ixs, signers, payer);
  if (!r.ok) { console.error((r as any).err, (r as any).logs?.slice(-8)); throw new Error("tx falhou"); }
  return r;
};

(async () => {
  const progId = (await Keypair.generate()).publicKey;
  svm.addProgram(progId, fs.readFileSync(path.join(SO_DIR, "nora_perps.so")));
  setTime(T);
  const usdc = (await Keypair.generate());
  await must([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: usdc.publicKey, lamports: rent(MINT_SIZE), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
    createInitializeMint2Instruction(usdc.publicKey, 6, admin.publicKey, null, TOKEN_PROGRAM_ID)], [usdc], admin);
  const ata = async (owner: PublicKey, amt = 0n) => {
    const a = getAssociatedTokenAddressSync(usdc.publicKey, owner, true, TOKEN_PROGRAM_ID);
    const ixs = [createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, a, owner, usdc.publicKey, TOKEN_PROGRAM_ID)];
    if (amt) ixs.push(createMintToInstruction(usdc.publicKey, a, admin.publicKey, amt, [], TOKEN_PROGRAM_ID));
    await must(ixs, [], admin); return a;
  };
  const adminUsdc = await ata(admin.publicKey, 1_000_000n * U);

  console.log("\n== Perps: cofre e mercados ==");
  const iv = await X.buildInitVault({ programId: progId, admin: admin.publicKey, mint: usdc.publicKey, tokenProgram: TOKEN_PROGRAM_ID, oracle: oracle.publicKey, rent, maxPriceAge: 60, emergencyAge: 21600 });
  await must(iv.instructions, iv.signers, admin);
  const k = iv.keys;
  let v = X.decodeVault(data(k.vault));
  ok(v.oracle.equals(oracle.publicKey) && v.openBps === 10 && v.liqBps === 250 && v.maxMoveBps === 2000, "InitVault: oráculo, taxas 0,1%, manutenção 2,5%, variação máx. 20% por atualização");
  const conserv = (m: string) => { v = X.decodeVault(data(k.vault)); ok(bal(k.vaultToken) === v.pool + v.collTotal && v.reserved <= v.pool, `conservação depois de ${m}: saldo do cofre = pool + colateral (${Number(bal(k.vaultToken)) / 1e6}) e reserva ≤ pool`); };

  const tsla0 = X.toMicro(418.07);
  const im = await X.buildInitMarket(k, admin.publicKey, "TSLAx", 5, 20_000n * U, tsla0, rent);
  await must(im.instructions, [im.market], admin);
  const TSLA = im.market.publicKey;
  let m = X.decodeMarket(data(TSLA));
  ok(m.symbol === "TSLAx" && m.price === tsla0 && m.maxLeverage === 5, "InitMarket TSLAx a US$ 418,07, até 5x");
  const im2 = await X.buildInitMarket(k, admin.publicKey, "NVDAx", 5, 20_000n * U, X.toMicro(144.12), rent);
  await must(im2.instructions, [im2.market], admin);
  const NVDA = im2.market.publicKey;

  ok(!(await send([X.fundIx(k, oracle.publicKey, adminUsdc, 10n * U)], [], oracle)).ok, "só o admin coloca liquidez no cofre");
  await must([X.fundIx(k, admin.publicKey, adminUsdc, 10_000n * U)], [], admin);
  conserv("o admin colocar 10.000 USDC");

  // Traders
  const [ana, bia, caio, dani] = [(await Keypair.generate()), (await Keypair.generate()), (await Keypair.generate()), (await Keypair.generate())];
  [ana, bia, caio, dani].forEach((u) => svm.airdrop(u.publicKey, 2_000_000_000n));
  const acc = new Map<Keypair, PublicKey>();
  for (const u of [ana, bia, caio, dani]) acc.set(u, await ata(u.publicKey, 1_000n * U)); // em sequência: cada envio renova o blockhash
  const open = async (u: Keypair, market: PublicKey, side: number, lev: number, amount: bigint, limit = 0n) => {
    const b = await X.buildOpen(k, u.publicKey, market, acc.get(u)!, side, lev, amount, limit, rent);
    const r = await send(b.instructions, [u, b.position], u);
    return { ...r, pos: b.position.publicKey };
  };
  const setPrice = (market: PublicKey, usd: number, signer = oracle) => send([X.setPriceIx(k, signer.publicKey, market, X.toMicro(usd))], [], signer);

  console.log("\n== Oráculo ==");
  ok(!(await setPrice(TSLA, 420, ana)).ok, "só o oráculo da Feira atualiza o preço");
  ok(!(await setPrice(TSLA, 418.07 * 1.25)).ok, "recusa salto de 25% numa atualização só (limite 20%)");
  ok((await setPrice(TSLA, 420)).ok, "aceita US$ 420,00 (variação pequena)");

  console.log("\n== Abrir ==");
  later(61);
  ok(!(await open(ana, TSLA, X.LONG, 5, 100n * U)).ok, "não abre com preço velho (mais de 60 s)");
  await setPrice(TSLA, 420);
  ok(!(await open(ana, TSLA, X.LONG, 6, 100n * U)).ok, "não abre acima de 5x");
  ok(!(await open(ana, TSLA, X.LONG, 5, U / 2n)).ok, "não abre abaixo do mínimo (1 USDC)");
  ok(!(await open(ana, TSLA, X.LONG, 5, 100n * U, X.toMicro(419))).ok, "proteção de preço: long não abre acima do limite");
  const a1 = await open(ana, TSLA, X.LONG, 5, 100n * U, X.toMicro(421));
  let p = X.decodePosition(data(a1.pos));
  ok(a1.ok && p.size === 500n * U && p.collateral === 99_500_000n && p.entry === X.toMicro(420),
    `Ana: LONG 5x com 100 USDC → tamanho 500, taxa 0,50, colateral 99,50, entrada US$ 420 (${a1.cu} CUs)`);
  v = X.decodeVault(data(k.vault));
  ok(v.reserved === 500n * U && v.pool === 10_000n * U + 500_000n, "o cofre reserva 500 USDC (lucro máximo da Ana) e fica com a taxa");
  conserv("abrir");
  const b1 = await open(bia, TSLA, X.SHORT, 5, 100n * U);
  ok(b1.ok, "Bia: SHORT 5x com 100 USDC");

  console.log("\n== Fechar ==");
  later(3600); await setPrice(TSLA, 462); // +10%
  ok(!(await send([X.closeIx(k, bia.publicKey, TSLA, a1.pos, acc.get(bia)!)], [bia], bia)).ok, "ninguém fecha a posição de outra pessoa");
  const qa = X.quoteExit(v, X.decodePosition(data(a1.pos)), X.toMicro(462), T);
  const anaBefore = bal(acc.get(ana)!);
  let r = await send([X.closeIx(k, ana.publicKey, TSLA, a1.pos, acc.get(ana)!)], [ana], ana);
  const anaGot = bal(acc.get(ana)!) - anaBefore;
  ok(r.ok && anaGot === qa.payout && qa.gain === 50n * U,
    `Ana fecha com +10%: lucro 50, recebe ${Number(anaGot) / 1e6} USDC (colateral + lucro − taxas), igual à prévia do app (${r.cu} CUs)`);
  ok(!(await send([X.closeIx(k, ana.publicKey, TSLA, a1.pos, acc.get(ana)!)], [ana], ana)).ok, "não fecha duas vezes");
  conserv("o lucro da Ana");
  const biaBefore = bal(acc.get(bia)!);
  const qb = X.quoteExit(v, X.decodePosition(data(b1.pos)), X.toMicro(462), T);
  await must([X.closeIx(k, bia.publicKey, TSLA, b1.pos, acc.get(bia)!)], [bia], bia);
  ok(bal(acc.get(bia)!) - biaBefore === qb.payout && qb.loss === 50n * U, `Bia fecha o short com −10%: perde 50, recebe ${Number(qb.payout) / 1e6}`);
  conserv("o prejuízo da Bia");

  console.log("\n== Liquidação ==");
  await setPrice(NVDA, 144.12);
  const c1 = await open(caio, NVDA, X.LONG, 5, 100n * U);
  later(30); await setPrice(NVDA, 144.12 * 0.9); // −10%: ainda tem margem
  ok(!(await send([X.liquidateIx(k, dani.publicKey, NVDA, c1.pos, acc.get(dani)!)], [dani], dani)).ok, "com −10% (5x) ainda não liquida");
  ok(!exitState(data(k.vault), data(c1.pos), X.toMicro(144.12 * 0.9), T).liquidatable, "o robô de liquidação do servidor concorda: −10% não liquida");
  ok(exitState(data(k.vault), data(c1.pos), X.toMicro(144.12 * 0.8), T).liquidatable && X.quoteExit(X.decodeVault(data(k.vault)), X.decodePosition(data(c1.pos)), X.toMicro(144.12 * 0.8), T).liquidatable,
    "servidor e app concordam com o contrato: −20% liquida");
  later(30); await setPrice(NVDA, 144.12 * 0.8); // −20%
  const daniBefore = bal(acc.get(dani)!), caioBefore = bal(acc.get(caio)!);
  r = await send([X.liquidateIx(k, dani.publicKey, NVDA, c1.pos, acc.get(dani)!)], [dani], dani);
  ok(r.ok && bal(acc.get(dani)!) - daniBefore === 500_000n && bal(acc.get(caio)!) === caioBefore,
    "com −20% qualquer pessoa liquida: liquidante ganha 0,50 (0,1% do tamanho), o resto do colateral fica no cofre");
  ok(X.decodePosition(data(c1.pos)).status === 3, "posição marcada como liquidada");
  conserv("a liquidação");

  console.log("\n== Limite de lucro (reserva) ==");
  await setPrice(NVDA, 115.30);
  const d1 = await open(dani, NVDA, X.LONG, 5, 100n * U);
  let px = 115.30;
  // O servidor transforma um salto grande em passos que o contrato aceita
  const target = X.toMicro(115.30 * 3);
  const step1 = stepToward(X.toMicro(115.30), target, 2000, false);
  ok(step1 < target && (await send([X.setPriceIx(k, oracle.publicKey, NVDA, step1)], [], oracle)).ok, `salto de +200%: o oráculo do servidor sobe só ${((Number(step1) / Number(X.toMicro(115.30)) - 1) * 100).toFixed(1)}% e o contrato aceita`);
  later(20);
  ok(stepToward(X.toMicro(100), X.toMicro(300), 2000, true) === X.toMicro(300), "com preço parado há mais de 1 h, o contrato aceita ir direto ao preço novo");
  px = Number(step1) / 1e6;
  for (let i = 0; i < 4; i++) { later(20); px *= 1.19; ok((await setPrice(NVDA, px)).ok, `oráculo sobe NVDAx 19% (passo ${i + 1})`); }
  const dq = X.quoteExit(v, X.decodePosition(data(d1.pos)), X.toMicro(px), T);
  const daniB = bal(acc.get(dani)!);
  await must([X.closeIx(k, dani.publicKey, NVDA, d1.pos, acc.get(dani)!)], [dani], dani);
  ok(dq.gain === 500n * U && bal(acc.get(dani)!) - daniB === dq.payout, `alta de ${(px / 115.30 * 100 - 100).toFixed(0)}%: o lucro para no limite de 500 (o tamanho), e o cofre paga exatamente isso`);
  conserv("o lucro máximo");

  console.log("\n== Riscos do cofre ==");
  await setPrice(TSLA, 462);
  v = X.decodeVault(data(k.vault));
  const free = v.pool - v.reserved;
  ok(!(await send([X.defundIx(k, admin.publicKey, adminUsdc, free + 1n)], [], admin)).ok, "admin não consegue tirar mais que a liquidez livre");
  const big = await open(caio, TSLA, X.LONG, 5, 900n * U);
  ok(big.ok, "Caio abre long de 4.500 (900 × 5)");
  v = X.decodeVault(data(k.vault));
  ok(!(await send([X.defundIx(k, admin.publicKey, adminUsdc, v.pool - v.reserved + 1n)], [], admin)).ok, "a reserva da posição do Caio fica travada: o admin não tira");
  await must([X.setMarketIx(k, admin.publicKey, TSLA, 5, false, 5_000n * U)], [], admin);
  ok(!(await open(bia, TSLA, X.LONG, 5, 900n * U)).ok, "teto de exposição: com máximo de 5.000 em longs no TSLAx, a Bia não abre mais 4.500");
  const s1 = await open(bia, TSLA, X.SHORT, 1, 10n * U);
  ok(s1.ok, "mas o lado short (que equilibra) continua aberto");
  await must([X.setMarketIx(k, admin.publicKey, TSLA, 5, true, 20_000n * U)], [], admin);
  ok(!(await open(bia, TSLA, X.SHORT, 2, 10n * U)).ok, "mercado pausado não aceita posição nova");
  const caioB = bal(acc.get(caio)!);
  ok((await send([X.closeIx(k, caio.publicKey, TSLA, big.pos, acc.get(caio)!)], [caio], caio)).ok && bal(acc.get(caio)!) > caioB, "mas fechar continua liberado com o mercado pausado");
  await must([X.setMarketIx(k, admin.publicKey, TSLA, 5, false, 20_000n * U)], [], admin);
  conserv("pausar e fechar");

  console.log("\n== Emergência (oráculo parado) ==");
  await setPrice(TSLA, 462);
  const e1 = await open(bia, TSLA, X.SHORT, 3, 50n * U);
  later(3600);
  ok(!(await send([X.emergencyIx(k, bia.publicKey, TSLA, e1.pos, acc.get(bia)!)], [bia], bia)).ok, "com o oráculo parado há 1 h ainda não vale a emergência");
  ok(!(await send([X.closeIx(k, bia.publicKey, TSLA, e1.pos, acc.get(bia)!)], [bia], bia)).ok, "e ninguém fecha com preço velho");
  later(6 * 3600);
  const biaB = bal(acc.get(bia)!);
  const lastPx = X.decodeMarket(data(TSLA)).price;
  const eq = X.quoteExit(X.decodeVault(data(k.vault)), X.decodePosition(data(e1.pos)), lastPx, T);
  ok(!(await send([X.emergencyIx(k, ana.publicKey, TSLA, e1.pos, acc.get(ana)!)], [ana], ana)).ok, "só a dona usa a saída de emergência");
  ok((await send([X.emergencyIx(k, bia.publicKey, TSLA, e1.pos, acc.get(bia)!)], [bia], bia)).ok && bal(acc.get(bia)!) - biaB === eq.payout,
    `oráculo parado há 7 h: a Bia fecha pelo ÚLTIMO preço publicado e recebe ${Number(eq.payout) / 1e6} (mesma conta do fechamento normal)`);
  await must([X.emergencyIx(k, bia.publicKey, TSLA, s1.pos, acc.get(bia)!)], [bia], bia);
  conserv("a saída de emergência");

  console.log("\n== Emergência não é opção grátis ==");
  // Ana abre long, o preço cai 15% (registrado na rede) e o oráculo para. Antes da correção ela pegaria o colateral
  // inteiro de volta; agora a emergência fecha pelo último preço e o prejuízo já registrado vale.
  ok((await setPrice(TSLA, 462)).ok, "oráculo volta a publicar (preço parado há mais de 1 h: aceita direto)");
  const g1 = await open(ana, TSLA, X.LONG, 2, 100n * U);
  later(30); ok((await setPrice(TSLA, 462 * 0.85)).ok, "o preço cai 15% e fica registrado");
  later(7 * 3600);
  const anaB2 = bal(acc.get(ana)!);
  await must([X.emergencyIx(k, ana.publicKey, TSLA, g1.pos, acc.get(ana)!)], [ana], ana);
  const got2 = bal(acc.get(ana)!) - anaB2;
  ok(got2 < 75n * U, `quem esperou o oráculo parar recebe ${Number(got2) / 1e6} (≈ 99,8 − 30% de 2x), não os 99,80 do colateral`);
  conserv("a emergência com prejuízo");

  console.log("\n== Troca da chave do oráculo ==");
  const oracle2 = (await Keypair.generate());
  svm.airdrop(oracle2.publicKey, 1_000_000_000n);
  ok(!(await send([X.setOracleIx(k, ana.publicKey, ana.publicKey)], [], ana)).ok, "só o admin troca o oráculo");
  await must([X.setOracleIx(k, admin.publicKey, oracle2.publicKey)], [], admin);
  ok(!(await setPrice(TSLA, 400)).ok, "depois da troca, a chave antiga (vazada) não publica mais");
  ok((await setPrice(TSLA, 400, oracle2)).ok, "e a nova publica normalmente");
  v = X.decodeVault(data(k.vault));
  ok(v.reserved === 0n && v.collTotal === 0n, "sem posições abertas: reserva e colateral zerados");

  console.log(`\n${passed} verificações do long/short passaram.`);
})();
