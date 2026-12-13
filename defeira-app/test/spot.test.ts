/**
 * Testa o nora_spot.so real (NoraDefi/Spot.lean) com src/lib/spot.ts no LiteSVM, usando o preço
 * das contas de mercado do nora_perps.so real: compra, venda, preço velho, contas trocadas e ataques.
 *   SO_DIR=/caminho/build npx tsx test/spot.test.ts
 */
import "../src/polyfills";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, MINT_SIZE, createInitializeMint2Instruction, createMintToInstruction, createTransferInstruction,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createInitializeAccount3Instruction,
} from "../src/lib/token";
import * as fs from "fs";
import * as path from "path";
import * as X from "../src/lib/perps";
import * as S from "../src/lib/spot";
import { LiteSVM, Clock, FailedTransactionMetadata, errText } from "./svm";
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
  const perpsId = (await Keypair.generate()).publicKey, spotId = (await Keypair.generate()).publicKey;
  svm.addProgram(perpsId, fs.readFileSync(path.join(SO_DIR, "nora_perps.so")));
  svm.addProgram(spotId, fs.readFileSync(path.join(SO_DIR, "nora_spot.so")));
  setTime(T);
  const mkMint = async (dec: number) => {
    const m = (await Keypair.generate());
    await must([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, lamports: rent(MINT_SIZE), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
      createInitializeMint2Instruction(m.publicKey, dec, admin.publicKey, null, TOKEN_PROGRAM_ID)], [m], admin);
    return m.publicKey;
  };
  const usdc = await mkMint(6), tsla = await mkMint(6), btc = await mkMint(8);
  const ata = async (mint: PublicKey, owner: PublicKey, amt = 0n) => {
    const a = getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID);
    const ixs = [createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, a, owner, mint, TOKEN_PROGRAM_ID)];
    if (amt) ixs.push(createMintToInstruction(mint, a, admin.publicKey, amt, [], TOKEN_PROGRAM_ID));
    await must(ixs, [], admin); return a;
  };

  // Oráculo: cofre e mercados do long/short (o balcão lê o preço daqui)
  const iv = await X.buildInitVault({ programId: perpsId, admin: admin.publicKey, mint: usdc, tokenProgram: TOKEN_PROGRAM_ID, oracle: oracle.publicKey, rent });
  await must(iv.instructions, iv.signers, admin);
  const mk = async (sym: string, price: number) => { const im = await X.buildInitMarket(iv.keys, admin.publicKey, sym, 5, 10_000n * U, X.toMicro(price), rent); await must(im.instructions, [im.market], admin); return im.market.publicKey; };
  const TSLA_M = await mk("TSLAx", 400), NVDA_M = await mk("NVDAx", 150), BTC_M = await mk("BTC", 90_000);
  const setPrice = (m: PublicKey, p: number) => must([X.setPriceIx(iv.keys, oracle.publicKey, m, X.toMicro(p))], [], oracle);

  console.log("\n== Balcão de swap: criação ==");
  const d1 = await S.buildInitDesk({ programId: spotId, admin: admin.publicKey, usdcMint: usdc, assetMint: tsla, market: TSLA_M, tokenProgram: TOKEN_PROGRAM_ID, rent });
  await must(d1.instructions, d1.signers, admin);
  const k = d1.keys;
  let d = S.decodeDesk(data(k.desk));
  ok(d.feeBps === 30 && d.scale === 1_000_000n && d.maxPriceAge === 30n && d.market.equals(TSLA_M), "InitDesk TSLAx: taxa 0,3%, 6 casas, preço válido por 30 s, lê o mercado TSLAx");

  // Cofre de token que NÃO é do PDA do balcão: a criação falha
  {
    const desk = (await Keypair.generate()), uv = (await Keypair.generate()), av = (await Keypair.generate());
    const [pda, bump] = S.spotPda(spotId, desk.publicKey);
    const ixs = [
      SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: desk.publicKey, lamports: rent(S.DESK_SIZE), space: S.DESK_SIZE, programId: spotId }),
      SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: uv.publicKey, lamports: rent(165), space: 165, programId: TOKEN_PROGRAM_ID }),
      createInitializeAccount3Instruction(uv.publicKey, usdc, admin.publicKey, TOKEN_PROGRAM_ID),
      SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: av.publicKey, lamports: rent(165), space: 165, programId: TOKEN_PROGRAM_ID }),
      createInitializeAccount3Instruction(av.publicKey, tsla, pda, TOKEN_PROGRAM_ID),
      new TransactionInstruction({ programId: spotId, keys: [
        { pubkey: admin.publicKey, isSigner: true, isWritable: true }, { pubkey: desk.publicKey, isSigner: true, isWritable: true }, { pubkey: pda, isSigner: false, isWritable: false },
        { pubkey: usdc, isSigner: false, isWritable: false }, { pubkey: tsla, isSigner: false, isWritable: false }, { pubkey: uv.publicKey, isSigner: false, isWritable: true },
        { pubkey: av.publicKey, isSigner: false, isWritable: true }, { pubkey: TSLA_M, isSigner: false, isWritable: false }, { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false }],
        data: Buffer.concat([Buffer.from([0, bump]), Buffer.from([30, 0]), Buffer.from([30, 0, 0, 0, 0, 0, 0, 0])]) }),
    ];
    ok(!(await send(ixs, [desk, uv, av], admin)).ok, "criação recusada se o cofre de USDC não for do PDA do balcão");
  }

  // Estoque: o admin coloca 100 TSLAx e 20.000 USDC
  const adminUsdc = await ata(usdc, admin.publicKey, 1_000_000n * U), adminTsla = await ata(tsla, admin.publicKey, 1_000n * U);
  await must([createTransferInstruction(adminTsla, k.assetVault, admin.publicKey, 100n * U), createTransferInstruction(adminUsdc, k.usdcVault, admin.publicKey, 20_000n * U)], [], admin);

  const ana = (await Keypair.generate()), eve = (await Keypair.generate());
  [ana, eve].forEach((u) => svm.airdrop(u.publicKey, 2_000_000_000n));
  const anaUsdc = await ata(usdc, ana.publicKey, 5_000n * U), anaTsla = await ata(tsla, ana.publicKey);
  const eveUsdc = await ata(usdc, eve.publicKey, 5_000n * U), eveTsla = await ata(tsla, eve.publicKey);
  const total = () => ({ usdc: bal(anaUsdc) + bal(eveUsdc) + bal(k.usdcVault), tsla: bal(anaTsla) + bal(eveTsla) + bal(k.assetVault) });
  const t0 = total();
  const conserv = (m: string) => { const t = total(); ok(t.usdc === t0.usdc && t.tsla === t0.tsla, `conservação depois de ${m}: nenhum USDC ou TSLAx criado ou sumido`); };

  console.log("\n== Compra e venda pelo preço do oráculo ==");
  const q1 = S.quoteBuy(30, 1_000_000n, X.toMicro(400), 1_000n * U);
  const r1 = await must([S.tradeIx(k, ana.publicKey, anaUsdc, anaTsla, S.BUY, 1_000n * U, q1.out)], [], ana);
  ok(bal(anaTsla) === 2_492_500n && q1.out === 2_492_500n, `compra de 1.000 USDC a US$ 400: recebe 2,4925 TSLAx (taxa 3 USDC) · ${r1.cu} CU`);
  ok(bal(anaUsdc) === 4_000n * U, "o USDC da compra saiu da carteira da Ana");
  conserv("a compra");
  ok(!(await send([S.tradeIx(k, ana.publicKey, anaUsdc, anaTsla, S.BUY, 1_000n * U, q1.out + 1n)], [], ana)).ok, "proteção de preço: minOut maior que o possível é recusado");

  await setPrice(TSLA_M, 420);
  const q2 = S.quoteSell(30, 1_000_000n, X.toMicro(420), 1n * U);
  const before = bal(anaUsdc);
  await must([S.tradeIx(k, ana.publicKey, anaUsdc, anaTsla, S.SELL, 1n * U, q2.out)], [], ana);
  ok(bal(anaUsdc) - before === 418_740_000n, "venda de 1 TSLAx a US$ 420: recebe 418,74 USDC (taxa 1,26)");
  conserv("a venda");

  console.log("\n== Preço velho e contas trocadas ==");
  later(31);
  ok(!(await send([S.tradeIx(k, ana.publicKey, anaUsdc, anaTsla, S.BUY, 10n * U, 0n)], [], ana)).ok, "com o preço há mais de 30 s, a troca é recusada");
  await setPrice(TSLA_M, 421);
  ok((await send([S.tradeIx(k, ana.publicKey, anaUsdc, anaTsla, S.BUY, 10n * U, 0n)], [], ana)).ok, "depois de o oráculo atualizar, volta a funcionar");
  conserv("a troca com preço novo");

  ok(!(await send([S.tradeIx({ ...k, market: NVDA_M }, eve.publicKey, eveUsdc, eveTsla, S.BUY, 100n * U, 0n)], [], eve)).ok, "ataque: usar o preço de outro mercado (NVDA, mais barato) é recusado");
  {
    // Conta falsa com o mesmo layout de mercado, mas de outro dono e preço de US$ 1
    const fake = (await Keypair.generate());
    const buf = Buffer.from(data(TSLA_M)); buf.writeBigUInt64LE(1_000_000n, 48);
    svm.setAccount(fake.publicKey, { lamports: rent(96), data: buf, owner: SystemProgram.programId, executable: false });
    ok(!(await send([S.tradeIx({ ...k, market: fake.publicKey }, eve.publicKey, eveUsdc, eveTsla, S.BUY, 100n * U, 0n)], [], eve)).ok, "ataque: conta de mercado falsa com preço de US$ 1 é recusada");
  }
  ok(!(await send([S.tradeIx({ ...k, assetVault: eveTsla }, eve.publicKey, eveUsdc, eveTsla, S.SELL, 1n, 0n)], [], eve)).ok, "ataque: trocar o cofre do ativo pela conta do atacante é recusado");
  ok(!(await send([S.tradeIx({ ...k, usdcVault: eveUsdc }, eve.publicKey, eveUsdc, eveTsla, S.BUY, 1n * U, 0n)], [], eve)).ok, "ataque: trocar o cofre de USDC é recusado");
  ok(!(await send([S.tradeIx(k, eve.publicKey, anaUsdc, eveTsla, S.BUY, 10n * U, 0n)], [], eve)).ok, "ataque: gastar o USDC da Ana sem a assinatura dela é recusado");
  ok(!(await send([S.tradeIx(k, ana.publicKey, anaUsdc, anaTsla, S.BUY, 50_000n * U, 0n)], [], ana)).ok, "compra maior que o saldo é recusada");
  ok(!(await send([S.tradeIx(k, ana.publicKey, anaUsdc, anaTsla, S.BUY, 1n, 0n)], [], ana)).ok, "compra pequena demais (a taxa come tudo, sai 0 TSLAx) é recusada");
  ok(!(await send([S.tradeIx(k, ana.publicKey, anaUsdc, anaTsla, S.SELL, 1n * U, 422n * U)], [], ana)).ok, "proteção de preço na venda: minOut acima do possível é recusado");
  conserv("as tentativas de ataque");

  console.log("\n== Ida e volta, estoque e admin ==");
  await setPrice(TSLA_M, 421);
  const u0 = bal(eveUsdc);
  const qb = S.quoteBuy(30, 1_000_000n, X.toMicro(421), 1_000n * U);
  await must([S.tradeIx(k, eve.publicKey, eveUsdc, eveTsla, S.BUY, 1_000n * U, qb.out)], [], eve);
  await must([S.tradeIx(k, eve.publicKey, eveUsdc, eveTsla, S.SELL, bal(eveTsla), 0n)], [], eve);
  const lost = Number(u0 - bal(eveUsdc)) / 1e6;
  ok(lost > 5.9 && lost < 6.1 && bal(eveTsla) === 0n, `comprar e vender na hora ao mesmo preço custa ~0,6% (${lost.toFixed(4)} USDC): sem lucro grátis`);
  const adminTsla2 = bal(adminTsla);
  ok(!(await send([S.tradeIx(k, admin.publicKey, adminUsdc, adminTsla, S.BUY, 50_000n * U, 0n)], [], admin)).ok && bal(adminTsla) === adminTsla2, "compra maior que o estoque do balcão (~118 TSLAx de 97) é recusada inteira");
  conserv("a ida e volta");

  ok(!(await send([S.withdrawIx(k, eve.publicKey, 0, eveUsdc, 1n * U)], [], eve)).ok, "só o admin retira do balcão");
  const w0 = bal(adminUsdc);
  await must([S.withdrawIx(k, admin.publicKey, 0, adminUsdc, 100n * U)], [], admin);
  ok(bal(adminUsdc) - w0 === 100n * U, "o admin retira 100 USDC do balcão");
  ok(!(await send([S.setDeskIx(k, eve.publicKey, 0, false, 30)], [], eve)).ok, "só o admin muda a taxa ou pausa");
  await must([S.setDeskIx(k, admin.publicKey, 30, true, 30)], [], admin);
  await setPrice(TSLA_M, 421);
  ok(!(await send([S.tradeIx(k, ana.publicKey, anaUsdc, anaTsla, S.BUY, 10n * U, 0n)], [], ana)).ok, "balcão pausado não troca");
  await must([S.setDeskIx(k, admin.publicKey, 30, false, 30)], [], admin);
  ok((await send([S.tradeIx(k, ana.publicKey, anaUsdc, anaTsla, S.BUY, 10n * U, 0n)], [], ana)).ok, "despausado, volta a trocar");
  ok(!(await send([S.setDeskIx(k, admin.publicKey, 501, false, 30)], [], admin)).ok, "taxa acima de 5% é recusada");

  console.log("\n== Moeda com 8 casas (tBTC) ==");
  const d2 = await S.buildInitDesk({ programId: spotId, admin: admin.publicKey, usdcMint: usdc, assetMint: btc, market: BTC_M, tokenProgram: TOKEN_PROGRAM_ID, rent });
  await must(d2.instructions, d2.signers, admin);
  const kb = d2.keys;
  const adminBtc = await ata(btc, admin.publicKey, 10n * 100_000_000n);
  await must([createTransferInstruction(adminBtc, kb.assetVault, admin.publicKey, 2n * 100_000_000n), createTransferInstruction(adminUsdc, kb.usdcVault, admin.publicKey, 50_000n * U)], [], admin);
  await setPrice(BTC_M, 90_000);
  const anaBtc = await ata(btc, ana.publicKey);
  const qbtc = S.quoteBuy(30, 100_000_000n, X.toMicro(90_000), 1_000n * U);
  await must([S.tradeIx(kb, ana.publicKey, anaUsdc, anaBtc, S.BUY, 1_000n * U, qbtc.out)], [], ana);
  ok(bal(anaBtc) === 1_107_777n, "1.000 USDC a US$ 90.000 compram 0,01107777 tBTC (8 casas)");
  const qs = S.quoteSell(30, 100_000_000n, X.toMicro(90_000), bal(anaBtc));
  const ub = bal(anaUsdc);
  await must([S.tradeIx(kb, ana.publicKey, anaUsdc, anaBtc, S.SELL, bal(anaBtc), qs.out)], [], ana);
  ok(bal(anaUsdc) - ub === qs.out && qs.out < 997n * U, `vender de volta dá ${Number(qs.out) / 1e6} USDC (o mesmo que o app calcula)`);
  ok(!(await send([S.tradeIx({ ...kb, market: TSLA_M }, ana.publicKey, anaUsdc, anaBtc, S.BUY, 10n * U, 0n)], [], ana)).ok, "o balcão do tBTC não aceita o preço da Tesla");

  console.log(`\n${passed} verificações do swap de ações e moedas passaram.`);
})().catch((e) => { console.error(e); process.exit(1); });
