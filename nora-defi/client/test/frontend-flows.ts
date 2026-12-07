/**
 * Testa as MESMAS combinações de instruções que o front-end (feira-app) monta,
 * contra os .so reais no LiteSVM. npx tsx test/frontend-flows.ts
 */
import { Keypair, PublicKey, Transaction, TransactionInstruction, SystemProgram } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, MINT_SIZE, createInitializeMint2Instruction, createMintToInstruction,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
} from "@solana/spl-token";
import * as fs from "fs";
import * as path from "path";
import * as nora from "../src/nora";
import { LiteSVM, Clock, FailedTransactionMetadata, errText } from "../src/svm";

const BUILD = path.join(__dirname, "..", "..", "build");
const U = 1_000_000n;
let passed = 0;
const ok = (c: boolean, m: string) => { if (!c) { console.error("  [FALHOU] " + m); process.exit(1); } passed++; console.log("  [OK] " + m); };

const svm = new LiteSVM();
const admin = Keypair.generate();
svm.airdrop(admin.publicKey, 100_000_000_000n);
const rent = (n: number) => Number(svm.minimumBalanceForRentExemption(BigInt(n)));
function send(ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) {
  svm.expireBlockhash();
  const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
  tx.sign(payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey)));
  const r = svm.sendTransaction(tx);
  if (r instanceof FailedTransactionMetadata) return { ok: false, err: errText(r.err()), logs: r.meta().logs() };
  return { ok: true, size: tx.serialize().length };
}
const info = (pk: PublicKey) => { const a = svm.getAccount(pk)!; return { data: Buffer.from(a.data), owner: a.owner, lamports: Number(a.lamports), executable: a.executable, rentEpoch: 0 }; };
const bal = (ta: PublicKey) => { const a = svm.getAccount(ta); return a ? Buffer.from(a.data).readBigUInt64LE(64) : 0n; };
function mint(prog: PublicKey) {
  const m = Keypair.generate();
  send([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, lamports: rent(MINT_SIZE), space: MINT_SIZE, programId: prog }),
    createInitializeMint2Instruction(m.publicKey, 6, admin.publicKey, null, prog)], [m], admin);
  return m.publicKey;
}
function fund(m: PublicKey, owner: PublicKey, prog: PublicKey, amt: bigint) {
  const a = getAssociatedTokenAddressSync(m, owner, true, prog);
  send([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, a, owner, m, prog), createMintToInstruction(m, a, admin.publicKey, amt, [], prog)], [], admin);
  return a;
}

(async () => {
  const poolProg = Keypair.generate().publicKey, stakeProg = Keypair.generate().publicKey;
  svm.addProgram(poolProg, fs.readFileSync(path.join(BUILD, "nora_pool.so")));
  svm.addProgram(stakeProg, fs.readFileSync(path.join(BUILD, "nora_stake.so")));
  svm.setClock(new Clock(1n, 0n, 0n, 0n, 1_800_000_000n));
  const usdc = mint(TOKEN_PROGRAM_ID), brs = mint(TOKEN_2022_PROGRAM_ID);
  const cp = await nora.buildCreatePool({ programId: poolProg, payer: admin.publicKey, mintA: usdc, mintAInfo: info(usdc), mintB: brs, mintBInfo: info(brs), feeBps: 30, rent });
  send(cp.instructions, cp.signers, admin);
  const k = cp.keys;
  const aU = fund(usdc, admin.publicKey, TOKEN_PROGRAM_ID, 100_000n * U), aB = fund(brs, admin.publicKey, TOKEN_2022_PROGRAM_ID, 600_000n * U);
  const aLp = getAssociatedTokenAddressSync(k.lpMint, admin.publicKey, true, TOKEN_PROGRAM_ID);
  send([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, aLp, admin.publicKey, k.lpMint, TOKEN_PROGRAM_ID),
    nora.addLiquidityIx(k, { user: admin.publicKey, userA: aU, userB: aB, userLp: aLp, maxA: 1000n * U, maxB: 5400n * U, minLp: 0n })], [], admin);

  // Usuário novo, só com USDC (como alguém que recebeu do faucet)
  console.log("\n== Fluxos do front-end ==");
  const user = Keypair.generate();
  svm.airdrop(user.publicKey, 2_000_000_000n);
  const uU = fund(usdc, user.publicKey, TOKEN_PROGRAM_ID, 1000n * U);
  const uB = getAssociatedTokenAddressSync(brs, user.publicKey, true, TOKEN_2022_PROGRAM_ID);

  // Swap.tsx: ATA de saída idempotente + swap, com minOut por slippage 0,5%
  let s = nora.decodePool(info(k.pool).data);
  const out = nora.quoteSwap(s, true, 100n * U);
  let r = send([createAssociatedTokenAccountIdempotentInstruction(user.publicKey, uB, user.publicKey, brs, TOKEN_2022_PROGRAM_ID),
    nora.swapIx(k, { user: user.publicKey, userA: uU, userB: uB, aToB: true, amountIn: 100n * U, minOut: nora.withSlippage(out, 50) })], [], user);
  ok(r.ok && bal(uB) === out, `swap com criação da conta de BRS na mesma transação (${r.size} bytes)`);

  // Pool.tsx: depósito digitando USDC; BRS calculado pela proporção + slippage
  s = nora.decodePool(info(k.pool).data);
  const a = 50n * U;
  const needB = (a * s.reserveB + s.reserveA - 1n) / s.reserveA;
  const maxB = needB + (needB * 50n) / 10000n;
  const q = nora.quoteAdd(s, a, maxB);
  const uLp = getAssociatedTokenAddressSync(k.lpMint, user.publicKey, true, TOKEN_PROGRAM_ID);
  const b0 = bal(uB);
  r = send([createAssociatedTokenAccountIdempotentInstruction(user.publicKey, uLp, user.publicKey, k.lpMint, TOKEN_PROGRAM_ID),
    nora.addLiquidityIx(k, { user: user.publicKey, userA: uU, userB: uB, userLp: uLp, maxA: a, maxB, minLp: nora.withSlippage(q.lp, 50) })], [], user);
  ok(r.ok && bal(uLp) === q.lp && b0 - bal(uB) === q.amtB, `add liquidity: ${Number(q.amtA) / 1e6} USDC + ${(Number(q.amtB) / 1e6).toFixed(4)} BRS → ${Number(q.lp) / 1e6} LP (igual à prévia)`);

  // Pool.tsx: remover 50%
  s = nora.decodePool(info(k.pool).data);
  const burn = bal(uLp) / 2n;
  const qr = nora.quoteRemove(s, burn);
  const u0 = bal(uU);
  r = send([createAssociatedTokenAccountIdempotentInstruction(user.publicKey, uU, user.publicKey, usdc, TOKEN_PROGRAM_ID),
    createAssociatedTokenAccountIdempotentInstruction(user.publicKey, uB, user.publicKey, brs, TOKEN_2022_PROGRAM_ID),
    nora.removeLiquidityIx(k, { user: user.publicKey, userA: uU, userB: uB, userLp: uLp, lpBurn: burn, minA: nora.withSlippage(qr.outA, 50), minB: nora.withSlippage(qr.outB, 50) })], [], user);
  ok(r.ok && bal(uU) - u0 === qr.outA, "remove 50% com as contas já existentes (instruções idempotentes não atrapalham)");

  // Stake.tsx: PRIMEIRO stake = criar posição + stake na MESMA transação
  const cs = await nora.buildCreateStakePool({ programId: stakeProg, admin: admin.publicKey, mint: brs, mintInfo: info(brs), minStake: 1n * U, rent });
  send(cs.instructions, cs.signers, admin);
  send([nora.fundIx(cs.keys, admin.publicKey, aB, 3000n * U, 30n * 86400n)], [], admin);
  const pos = await nora.buildCreatePosition(cs.keys, user.publicKey, rent);
  r = send([...pos.instructions, nora.stakeIx(cs.keys, user.publicKey, pos.position.publicKey, uB, 100n * U)], [pos.position], user);
  ok(r.ok && nora.decodePosition(info(pos.position.publicKey).data).amount === 100n * U, `1º stake: cria a posição e faz o stake numa transação só (${r.size} bytes)`);

  // useFeira.ts acha a posição por getProgramAccounts com memcmp owner@8 e pool@40
  const d = info(pos.position.publicKey).data;
  ok(new PublicKey(d.subarray(8, 40)).equals(user.publicKey) && new PublicKey(d.subarray(40, 72)).equals(cs.keys.pool), "offsets do filtro de busca da posição (owner@8, pool@40) conferem");

  // Claim e unstake (com ATA idempotente antes)
  const c = svm.getClock();
  svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, c.unixTimestamp + 86400n));
  const sp = nora.decodeStakePool(info(cs.keys.pool).data);
  const pend = nora.pendingRewards(sp, nora.decodePosition(d), svm.getClock().unixTimestamp);
  const bb = bal(uB);
  r = send([createAssociatedTokenAccountIdempotentInstruction(user.publicKey, uB, user.publicKey, brs, TOKEN_2022_PROGRAM_ID),
    nora.claimIx(cs.keys, user.publicKey, pos.position.publicKey, uB)], [], user);
  ok(r.ok && bal(uB) - bb === pend && 100n * U - pend <= 1n, `claim depois de 1 dia sozinho na pool: ${Number(pend) / 1e6} BRS (fundo de 3.000 em 30 dias)`);
  r = send([createAssociatedTokenAccountIdempotentInstruction(user.publicKey, uB, user.publicKey, brs, TOKEN_2022_PROGRAM_ID),
    nora.unstakeIx(cs.keys, user.publicKey, pos.position.publicKey, uB, 100n * U)], [], user);
  ok(r.ok, "unstake total");

  // Segundo stake reaproveita a posição (sem criar outra)
  r = send([nora.stakeIx(cs.keys, user.publicKey, pos.position.publicKey, uB, 10n * U)], [], user);
  ok(r.ok, "2º stake reaproveita a posição existente");

  console.log(`\n${passed} fluxos do front-end passaram.`);
})();
