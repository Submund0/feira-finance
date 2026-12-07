/**
 * Teste end-to-end do CLIENTE TypeScript contra os .so reais, no LiteSVM (Node).
 * Prova que o cliente monta as contas e os dados exatamente como os programas esperam.
 *   npx tsx test/e2e.ts
 */
import { LiteSVM, Clock, TransactionMetadata, FailedTransactionMetadata, errText } from "../src/svm";
import {
  Keypair, PublicKey, Transaction, TransactionInstruction, SystemProgram, AccountInfo,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, MINT_SIZE,
  createInitializeMint2Instruction, createMintToInstruction,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  ExtensionType, getMintLen, createInitializeTransferFeeConfigInstruction,
} from "@solana/spl-token";
import * as fs from "fs";
import * as path from "path";
import * as nora from "../src/nora";

const BUILD = path.join(__dirname, "..", "..", "build");
const U = 1_000_000n; // 6 decimais

let passed = 0;
function ok(cond: boolean, msg: string) {
  if (!cond) { console.error(`  [FALHOU] ${msg}`); process.exit(1); }
  passed++; console.log(`  [OK] ${msg}`);
}

class Env {
  svm = new LiteSVM();
  payer = Keypair.generate();
  constructor() { this.svm.airdrop(this.payer.publicKey, 100_000_000_000n); }
  rent = (n: number) => Number(this.svm.minimumBalanceForRentExemption(BigInt(n)));
  send(ixs: TransactionInstruction[], signers: Keypair[] = [], feePayer = this.payer) {
    this.svm.expireBlockhash();
    const tx = new Transaction();
    tx.recentBlockhash = this.svm.latestBlockhash();
    tx.feePayer = feePayer.publicKey;
    tx.add(...ixs);
    const uniq = [feePayer, ...signers].filter((k, i, a) => a.findIndex(x => x.publicKey.equals(k.publicKey)) === i);
    tx.sign(...uniq);
    const res = this.svm.sendTransaction(tx);
    if (res instanceof FailedTransactionMetadata) return { ok: false as const, err: errText(res.err()), logs: res.meta().logs() };
    return { ok: true as const, cu: Number((res as TransactionMetadata).computeUnitsConsumed()) };
  }
  must(ixs: TransactionInstruction[], signers: Keypair[] = [], feePayer = this.payer) {
    const r = this.send(ixs, signers, feePayer);
    if (!r.ok) { console.error(r.err, r.logs); throw new Error("transação falhou"); }
    return r.cu;
  }
  info(pk: PublicKey): AccountInfo<Buffer> {
    const a = this.svm.getAccount(pk)!;
    return { data: Buffer.from(a.data), owner: a.owner, lamports: Number(a.lamports), executable: a.executable, rentEpoch: 0 };
  }
  data = (pk: PublicKey) => this.info(pk).data;
  bal = (ta: PublicKey) => this.data(ta).readBigUInt64LE(64);
  setTime(ts: bigint) {
    const c = this.svm.getClock();
    this.svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, ts));
  }
  now = () => this.svm.getClock().unixTimestamp;

  mint(prog: PublicKey, dec = 6, feeBps?: number): PublicKey {
    const m = Keypair.generate();
    const exts = feeBps !== undefined ? [ExtensionType.TransferFeeConfig] : [];
    const len = exts.length ? getMintLen(exts) : MINT_SIZE;
    const ixs: TransactionInstruction[] = [SystemProgram.createAccount({
      fromPubkey: this.payer.publicKey, newAccountPubkey: m.publicKey, lamports: this.rent(len), space: len, programId: prog,
    })];
    if (feeBps !== undefined) {
      ixs.push(createInitializeTransferFeeConfigInstruction(m.publicKey, this.payer.publicKey, this.payer.publicKey, feeBps, 1_000_000_000n, prog));
    }
    ixs.push(createInitializeMint2Instruction(m.publicKey, dec, this.payer.publicKey, null, prog));
    this.must(ixs, [m]);
    return m.publicKey;
  }
  ata(mint: PublicKey, owner: PublicKey, prog: PublicKey, amount = 0n): PublicKey {
    const a = getAssociatedTokenAddressSync(mint, owner, true, prog);
    const ixs = [createAssociatedTokenAccountIdempotentInstruction(this.payer.publicKey, a, owner, mint, prog)];
    if (amount > 0n) ixs.push(createMintToInstruction(mint, a, this.payer.publicKey, amount, [], prog));
    this.must(ixs);
    return a;
  }
  user(): Keypair { const k = Keypair.generate(); this.svm.airdrop(k.publicKey, 10_000_000_000n); return k; }
}

async function testPool() {
  console.log("\n== Cliente TS: pool USDC/BRS ==");
  const e = new Env();
  const prog = Keypair.generate().publicKey;
  e.svm.addProgram(prog, fs.readFileSync(path.join(BUILD, "nora_pool.so")));
  const usdc = e.mint(TOKEN_PROGRAM_ID);
  const brs = e.mint(TOKEN_2022_PROGRAM_ID);

  const created = await nora.buildCreatePool({
    programId: prog, payer: e.payer.publicKey,
    mintA: usdc, mintAInfo: e.info(usdc), mintB: brs, mintBInfo: e.info(brs),
    feeBps: 30, rent: e.rent,
  });
  const cu = e.must(created.instructions, created.signers);
  const k = created.keys;
  ok(nora.decodePool(e.data(k.pool)).initialized, `buildCreatePool cria tudo numa transação (${cu} CUs no total)`);

  const alice = e.user();
  const aU = e.ata(usdc, alice.publicKey, TOKEN_PROGRAM_ID, 20_000n * U);
  const aB = e.ata(brs, alice.publicKey, TOKEN_2022_PROGRAM_ID, 200_000n * U);
  const aLp = e.ata(k.lpMint, alice.publicKey, TOKEN_PROGRAM_ID);

  let s = nora.decodePool(e.data(k.pool));
  let q = nora.quoteAdd(s, 10_000n * U, 54_000n * U);
  e.must([nora.addLiquidityIx(k, { user: alice.publicKey, userA: aU, userB: aB, userLp: aLp, maxA: 10_000n * U, maxB: 54_000n * U, minLp: q.lp })], [alice]);
  s = nora.decodePool(e.data(k.pool));
  ok(e.bal(aLp) === q.lp, `quoteAdd bate com o LP recebido (${q.lp})`);
  ok(Math.abs(nora.spotPrice(s) - 5.4) < 1e-9, `preço inicial ${nora.spotPrice(s).toFixed(4)} BRS por USDC`);

  // segundo depósito com excesso de USDC
  q = nora.quoteAdd(s, 2_000n * U, 5_400n * U);
  const uBefore = e.bal(aU);
  e.must([nora.addLiquidityIx(k, { user: alice.publicKey, userA: aU, userB: aB, userLp: aLp, maxA: 2_000n * U, maxB: 5_400n * U, minLp: q.lp })], [alice]);
  ok(uBefore - e.bal(aU) === q.amtA && q.amtA === 1_000n * U, "quoteAdd prevê a cobrança exata (1.000 USDC, o excesso fica com o usuário)");

  const bob = e.user();
  const bU = e.ata(usdc, bob.publicKey, TOKEN_PROGRAM_ID, 500n * U);
  const bB = e.ata(brs, bob.publicKey, TOKEN_2022_PROGRAM_ID);
  s = nora.decodePool(e.data(k.pool));
  const out = nora.quoteSwap(s, true, 100n * U);
  const cuSwap = e.must([nora.swapIx(k, { user: bob.publicKey, userA: bU, userB: bB, aToB: true, amountIn: 100n * U, minOut: nora.withSlippage(out, 50) })], [bob]);
  ok(e.bal(bB) === out, `quoteSwap == resultado on-chain: 100 USDC → ${(Number(out) / 1e6).toFixed(6)} BRS (${cuSwap} CUs)`);

  s = nora.decodePool(e.data(k.pool));
  const back = nora.quoteSwap(s, false, out);
  e.must([nora.swapIx(k, { user: bob.publicKey, userA: bU, userB: bB, aToB: false, amountIn: out, minOut: back })], [bob]);
  ok(e.bal(bU) === 400n * U + back && back < 100n * U, `ida e volta custa a taxa: recebe ${(Number(back) / 1e6).toFixed(4)} USDC de volta`);

  const r = e.send([nora.swapIx(k, { user: bob.publicKey, userA: bU, userB: bB, aToB: true, amountIn: 10n * U, minOut: 10_000n * U })], [bob]);
  ok(!r.ok, "minOut irreal é rejeitado (slippage)");

  s = nora.decodePool(e.data(k.pool));
  const burn = e.bal(aLp);
  const qr = nora.quoteRemove(s, burn);
  const before = e.bal(aU);
  e.must([nora.removeLiquidityIx(k, { user: alice.publicKey, userA: aU, userB: aB, userLp: aLp, lpBurn: burn, minA: qr.outA, minB: qr.outB })], [alice]);
  ok(e.bal(aU) - before === qr.outA && e.bal(aLp) === 0n, `quoteRemove bate; Alice saca tudo: ${(Number(qr.outA) / 1e6).toFixed(2)} USDC + ${(Number(qr.outB) / 1e6).toFixed(2)} BRS`);
  s = nora.decodePool(e.data(k.pool));
  ok(s.lpSupply === nora.MIN_LIQ && s.reserveA > 0n && s.reserveB > 0n, "só sobra o MIN_LIQ travado; as reservas nunca zeram");
}

async function testFeeToken() {
  console.log("\n== Cliente TS: BRS hipotético com taxa de transferência (Token-2022) ==");
  const e = new Env();
  const prog = Keypair.generate().publicKey;
  e.svm.addProgram(prog, fs.readFileSync(path.join(BUILD, "nora_pool.so")));
  const usdc = e.mint(TOKEN_PROGRAM_ID);
  const feeBrs = e.mint(TOKEN_2022_PROGRAM_ID, 6, 100); // 1% de taxa por transferência
  const c = await nora.buildCreatePool({
    programId: prog, payer: e.payer.publicKey,
    mintA: usdc, mintAInfo: e.info(usdc), mintB: feeBrs, mintBInfo: e.info(feeBrs), feeBps: 30, rent: e.rent,
  });
  e.must(c.instructions, c.signers);
  ok(true, "pool criada com vault de tamanho certo para a extensão (tokenAccountSpace)");
  const k = c.keys;
  const u = e.user();
  const uA = e.ata(usdc, u.publicKey, TOKEN_PROGRAM_ID, 10_000n * U);
  const uB = e.ata(feeBrs, u.publicKey, TOKEN_2022_PROGRAM_ID, 100_000n * U);
  const uLp = e.ata(k.lpMint, u.publicKey, TOKEN_PROGRAM_ID);
  const r = e.send([nora.addLiquidityIx(k, { user: u.publicKey, userA: uA, userB: uB, userLp: uLp, maxA: 1_000n * U, maxB: 5_400n * U, minLp: 0n })], [u]);
  ok(!r.ok, "liquidez com token que cobra taxa é REJEITADA (a reserva ficaria maior que o saldo real)");
}

async function testStake(label: string, tok: PublicKey) {
  console.log(`\n== Cliente TS: stake ${label} ==`);
  const e = new Env();
  const prog = Keypair.generate().publicKey;
  e.svm.addProgram(prog, fs.readFileSync(path.join(BUILD, "nora_stake.so")));
  const T0 = 1_800_000_000n;
  e.setTime(T0);
  const mint = e.mint(tok);
  const adminTa = e.ata(mint, e.payer.publicKey, tok, 100_000n * U);

  const c = await nora.buildCreateStakePool({ programId: prog, admin: e.payer.publicKey, mint, mintInfo: e.info(mint), minStake: 1n * U, rent: e.rent });
  e.must(c.instructions, c.signers);
  const k = c.keys;
  ok(nora.decodeStakePool(e.data(k.pool)).initialized, "buildCreateStakePool");

  // 3.650 tokens em 365 dias = 10/dia
  const YEAR = 31_536_000n;
  e.must([nora.fundIx(k, e.payer.publicKey, adminTa, 3_650n * U, YEAR)]);
  const p0 = nora.decodeStakePool(e.data(k.pool));
  ok(p0.periodEnd === T0 + YEAR, `Fund: ${(Number(p0.rewardRate) / 1e9 * 86400 / 1e6).toFixed(4)} tokens/dia por 365 dias`);

  const users = [e.user(), e.user()];
  const tas = users.map(u => e.ata(mint, u.publicKey, tok, 10_000n * U));
  const poss: PublicKey[] = [];
  for (const u of users) {
    const cp = await nora.buildCreatePosition(k, u.publicKey, e.rent);
    e.must(cp.instructions, [u, cp.position], u);
    poss.push(cp.position.publicKey);
  }
  e.must([nora.stakeIx(k, users[0].publicKey, poss[0], tas[0], 1_000n * U)], [users[0]]);
  e.must([nora.stakeIx(k, users[1].publicKey, poss[1], tas[1], 3_000n * U)], [users[1]]);
  const apr = nora.currentApr(nora.decodeStakePool(e.data(k.pool)), e.now());
  ok(Math.abs(apr - 3650 / 4000) < 1e-6, `currentApr = ${(apr * 100).toFixed(2)}% (3.650/ano sobre 4.000 em stake)`);

  e.setTime(T0 + 30n * 86400n);
  const pool = nora.decodeStakePool(e.data(k.pool));
  const pred = nora.pendingRewards(pool, nora.decodePosition(e.data(poss[0])), e.now());
  const b = e.bal(tas[0]);
  const cuClaim = e.must([nora.claimIx(k, users[0].publicKey, poss[0], tas[0])], [users[0]]);
  const got = e.bal(tas[0]) - b;
  ok(got === pred, `pendingRewards prevê o resgate exato: ${(Number(got) / 1e6).toFixed(6)} em 30 dias (${cuClaim} CUs)`);
  ok(got > 74n * U && got < 76n * U, "≈ 75 = 300 distribuídos × 25% da pool");

  e.must([nora.unstakeIx(k, users[1].publicKey, poss[1], tas[1], 3_000n * U)], [users[1]]);
  e.must([nora.claimIx(k, users[1].publicKey, poss[1], tas[1])], [users[1]]);
  ok(e.bal(tas[1]) > 10_000n * U + 224n * U, "User2 sai com principal + ≈225 de recompensa");

  e.setTime(T0 + YEAR + 1n);
  const pf = nora.decodeStakePool(e.data(k.pool));
  const predFinal = nora.pendingRewards(pf, nora.decodePosition(e.data(poss[0])), e.now());
  e.must([nora.claimIx(k, users[0].publicKey, poss[0], tas[0])], [users[0]]);
  e.must([nora.unstakeIx(k, users[0].publicKey, poss[0], tas[0], 1_000n * U)], [users[0]]);
  ok(predFinal > 3_349_990_000n && predFinal <= 3_350n * U, `User1, sozinho depois que o User2 saiu, leva os 335 dias restantes: ${(Number(predFinal) / 1e6).toFixed(2)}`);
  const rec = e.send([nora.recoverIx(k, e.payer.publicKey, adminTa)]);
  const vaultLeft = e.bal(k.rewardVault);
  ok(vaultLeft < 10n, `fundo todo distribuído; sobra ${vaultLeft} unid. de poeira no vault (recover: ${rec.ok ? "recuperou sobra" : "nada a recuperar"})`);
}

(async () => {
  await testPool();
  await testFeeToken();
  await testStake("USDC (SPL Token)", TOKEN_PROGRAM_ID);
  await testStake("BRS (Token-2022)", TOKEN_2022_PROGRAM_ID);
  console.log(`\n${passed} verificações do cliente passaram.`);
})();
