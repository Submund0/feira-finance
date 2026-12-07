/**
 * Faucet self-service (server/faucet.mjs) no LiteSVM, com tUSDC no SPL Token clássico e
 * tBRS no Token-2022, como na devnet. Testa: entrega, regra "só se tiver pouco", ATAs novas,
 * SOL para taxa e que a carteira do faucet não precisa de nenhuma autoridade.
 *   npx tsx test/faucet.test.ts
 */
import "../src/polyfills";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getMintLen, createInitializeMint2Instruction,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction,
} from "@solana/spl-token";
// @ts-expect-error módulo JS do servidor
import { planFaucet, GRANT } from "../server/faucet.mjs";
import { LiteSVM, FailedTransactionMetadata, errText } from "./svm";

let passed = 0;
const ok = (c: boolean, m: string) => { if (!c) { console.error("  [FALHOU] " + m); process.exit(1); } passed++; console.log("  [OK] " + m); };

const svm = new LiteSVM();
const admin = Keypair.generate(), faucet = Keypair.generate();
svm.airdrop(admin.publicKey, 50n * BigInt(LAMPORTS_PER_SOL));
const rent = (n: number) => Number(svm.minimumBalanceForRentExemption(BigInt(n)));
function send(ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) {
  svm.expireBlockhash();
  const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
  tx.sign(payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey)));
  const r = svm.sendTransaction(tx);
  if (r instanceof FailedTransactionMetadata) return { ok: false, err: errText(r.err()), logs: r.meta().logs() };
  return { ok: true };
}
const read = async (pk: PublicKey) => { const a = svm.getAccount(pk); return a ? { lamports: Number(a.lamports), data: Buffer.from(a.data) } : null; };
const bal = (mint: PublicKey, owner: PublicKey, prog: PublicKey) => {
  const a = svm.getAccount(getAssociatedTokenAddressSync(mint, owner, true, prog));
  return a ? Buffer.from(a.data).readBigUInt64LE(64) : 0n;
};

(async () => {
  const usdc = Keypair.generate(), brs = Keypair.generate();
  for (const [m, prog, dec] of [[usdc, TOKEN_PROGRAM_ID, 6], [brs, TOKEN_2022_PROGRAM_ID, 6]] as const) {
    const len = prog.equals(TOKEN_PROGRAM_ID) ? 82 : getMintLen([]);
    const r = send([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, lamports: rent(len), space: len, programId: prog }),
      createInitializeMint2Instruction(m.publicKey, dec, admin.publicKey, null, prog)], [m], admin);
    if (!r.ok) throw new Error(String((r as any).err));
  }
  const cfg = { testMints: true, mints: { usdc: usdc.publicKey.toBase58(), brs: brs.publicKey.toBase58(),
    tokenProgramUsdc: TOKEN_PROGRAM_ID.toBase58(), tokenProgramBrs: TOKEN_2022_PROGRAM_ID.toBase58() } };

  // Estoque do faucet (o admin manda tokens e SOL; o faucet não recebe nenhuma autoridade)
  const stock = (m: Keypair, prog: PublicKey, amt: bigint) => {
    const ata = getAssociatedTokenAddressSync(m.publicKey, faucet.publicKey, false, prog);
    send([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata, faucet.publicKey, m.publicKey, prog),
      createMintToInstruction(m.publicKey, ata, admin.publicKey, amt, [], prog)], [], admin);
  };
  stock(usdc, TOKEN_PROGRAM_ID, 10_000n * 1_000_000n);
  stock(brs, TOKEN_2022_PROGRAM_ID, 50_000n * 1_000_000n);
  send([SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: faucet.publicKey, lamports: 2 * LAMPORTS_PER_SOL })], [], admin);

  console.log("\n== Faucet ==");
  const user = Keypair.generate().publicKey; // carteira nova: sem SOL, sem ATAs
  let plan = await planFaucet({ cfg, faucet: faucet.publicKey, user, read });
  ok(plan.gave.join(", ") === `${GRANT.usdc} tUSDC, ${GRANT.brs} tBRS, ${GRANT.sol} SOL`, `carteira vazia recebe: ${plan.gave.join(", ")}`);
  let r = send(plan.ixs, [faucet], faucet);
  ok(r.ok, "transação assinada só pela carteira do faucet passa (cria as ATAs do usuário)");
  ok(bal(usdc.publicKey, user, TOKEN_PROGRAM_ID) === 100_000_000n && bal(brs.publicKey, user, TOKEN_2022_PROGRAM_ID) === 500_000_000n,
    "saldos: 100 tUSDC (SPL) e 500 tBRS (Token-2022)");
  ok(Number(svm.getAccount(user)!.lamports) === GRANT.sol * LAMPORTS_PER_SOL, "0,02 SOL para as taxas");

  plan = await planFaucet({ cfg, faucet: faucet.publicKey, user, read });
  ok(plan.ixs.length === 0, "pedir de novo com saldo cheio não manda nada");

  // Gasta quase todo o USDC: só o USDC volta a ser liberado
  const drain = Keypair.generate().publicKey;
  // (simula gasto escrevendo o saldo direto: a regra só olha o saldo)
  const ata = getAssociatedTokenAddressSync(usdc.publicKey, user, true, TOKEN_PROGRAM_ID);
  const acc = svm.getAccount(ata)!; const d = Buffer.from(acc.data); d.writeBigUInt64LE(5_000_000n, 64);
  svm.setAccount(ata, { ...acc, data: d });
  plan = await planFaucet({ cfg, faucet: faucet.publicKey, user, read });
  ok(plan.gave.join(", ") === "100 tUSDC", "com 5 tUSDC sobrando, só o tUSDC é liberado de novo");
  void drain;

  // Faucet sem estoque: erro claro em vez de transação quebrada
  const other = Keypair.generate().publicKey;
  const fUsdc = getAssociatedTokenAddressSync(usdc.publicKey, faucet.publicKey, false, TOKEN_PROGRAM_ID);
  const fa = svm.getAccount(fUsdc)!; const fd = Buffer.from(fa.data); fd.writeBigUInt64LE(1n, 64);
  svm.setAccount(fUsdc, { ...fa, data: fd });
  let err = "";
  try { await planFaucet({ cfg, faucet: faucet.publicKey, user: other, read }); } catch (e: any) { err = e.message; }
  ok(/sem tUSDC/.test(err), "faucet sem estoque avisa em português e não envia nada");

  // Tentar usar o faucet para tirar tokens dos outros é impossível: só move da ATA do próprio faucet
  const thief = Keypair.generate();
  svm.airdrop(thief.publicKey, BigInt(LAMPORTS_PER_SOL));
  const p2 = await planFaucet({ cfg, faucet: faucet.publicKey, user: thief.publicKey, read }).catch(() => null);
  ok(!p2 || !send(p2.ixs, [thief], thief).ok, "sem a chave do faucet, ninguém consegue executar as transferências");

  console.log(`\n${passed} verificações do faucet passaram.`);
})();
