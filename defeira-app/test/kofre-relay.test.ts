/**
 * Saque do Kofre pago pelo servidor (server/kofre.mjs → planRelay) no LiteSVM com o nora_kofre.so real:
 * o servidor paga a taxa e só consegue enviar exatamente o saque que o dono assinou. Pedidos fora do
 * formato do app são recusados antes de custar qualquer taxa. tUSDC no SPL clássico, tBRS no Token-2022.
 *   SO_DIR=/caminho/build npx tsx test/kofre-relay.test.ts
 */
import "../src/polyfills";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, MINT_SIZE, createInitializeMint2Instruction, createMintToInstruction,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
} from "../src/lib/token";
import * as fs from "fs";
import * as path from "path";
import * as K from "../src/lib/kofre";
// @ts-expect-error módulo JS do servidor
import { planRelay, explainRelay } from "../server/kofre.mjs";
import { LiteSVM, FailedTransactionMetadata, errText } from "./svm";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SO_DIR = process.env.SO_DIR ?? path.join(ROOT, "..", "nora-defi", "build");
const U = 1_000_000n;
let passed = 0;
const ok = (c: boolean, m: string) => { if (!c) { console.error("  [FALHOU] " + m); process.exit(1); } passed++; console.log("  [OK] " + m); };

const svm = new LiteSVM();
const admin = (await Keypair.generate()), user = (await Keypair.generate()), relayer = (await Keypair.generate());
for (const k of [admin, user, relayer]) svm.airdrop(k.publicKey, 10_000_000_000n);
const rent = (n: number) => Number(svm.minimumBalanceForRentExemption(BigInt(n)));
const bal = (ta: PublicKey) => { const a = svm.getAccount(ta); return a ? Buffer.from(a.data).readBigUInt64LE(64) : 0n; };
const lamports = (pk: PublicKey) => svm.getAccount(pk)?.lamports ?? 0n;
async function send(ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) {
  svm.expireBlockhash();
  const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
  await tx.sign(payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey)));
  const r = await svm.sendTransaction(tx);
  if (r instanceof FailedTransactionMetadata) return { ok: false, err: errText(r.err()), logs: r.meta().logs() as string[] };
  return { ok: true, logs: r.logs() as string[] };
}
const must = async (ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) => {
  const r = await send(ixs, signers, payer);
  if (!r.ok) { console.error(r.err, r.logs?.slice(-8)); throw new Error("tx falhou"); }
};
const exists = async (pk: PublicKey) => !!svm.getAccount(pk);

(async () => {
  const kofreId = (await Keypair.generate()).publicKey;
  svm.addProgram(kofreId, fs.readFileSync(path.join(SO_DIR, "nora_kofre.so")));
  const mkMint = async (prog: PublicKey) => {
    const m = (await Keypair.generate());
    await must([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, lamports: rent(MINT_SIZE), space: MINT_SIZE, programId: prog }),
      createInitializeMint2Instruction(m.publicKey, 6, admin.publicKey, null, prog)], [m], admin);
    return m.publicKey;
  };
  const usdc = await mkMint(TOKEN_PROGRAM_ID), brs = await mkMint(TOKEN_2022_PROGRAM_ID), other = await mkMint(TOKEN_PROGRAM_ID);
  const TP = (m: PublicKey) => (m.equals(brs) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID);
  const ata = (m: PublicKey, o: PublicKey) => getAssociatedTokenAddressSync(m, o, true, TP(m));
  for (const m of [usdc, brs, other]) await must([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata(m, user.publicKey), user.publicKey, m, TP(m)),
    createMintToInstruction(m, ata(m, user.publicKey), admin.publicKey, 1000n * U, [], TP(m))], [], admin);
  const cfg = { kofre: { program: kofreId.toBase58() }, mints: { usdc: usdc.toBase58(), brs: brs.toBase58() } };
  const seed = K.newSeed();
  const deposit = (m: PublicKey, n: number, amt: bigint) => must(K.depositIxs({ programId: kofreId, seed, mint: m, index: n, tokenProgram: TP(m),
    from: ata(m, user.publicKey), owner: user.publicKey, amount: amt, decimals: 6 }), [], user);
  const body = (p: K.WithdrawPlan, dstOwner?: PublicKey) => { const s = K.savePlan(p, dstOwner); return { data: s.data, keys: s.keys, nextPda: s.nextPda, dstOwner: s.dstOwner }; };
  const relay = async (b: unknown) => {
    try { const { ixs } = await planRelay({ cfg, relayer: relayer.publicKey, body: b, exists }); return { ixs, err: null as string | null, kind: null as string | null }; }
    catch (e: any) { return { ixs: null, err: String(e.message), kind: String(e.kind) }; }
  };

  console.log("\n== Saque pago pelo servidor ==");
  await deposit(usdc, 0, 100n * U);
  const p0 = K.planWithdraw({ programId: kofreId, seed, index: 0, mint: usdc, tokenProgram: TOKEN_PROGRAM_ID, dst: ata(usdc, user.publicKey), amount: 40n * U });
  {
    const before = lamports(user.publicKey);
    const { ixs } = await relay(body(p0, user.publicKey));
    const r = await send(ixs!, [], relayer);
    const v1 = K.vaultOf(kofreId, seed, usdc, 1, TOKEN_PROGRAM_ID).ata;
    ok(r.ok && bal(ata(usdc, user.publicKey)) === 940n * U && bal(v1) === 60n * U && lamports(user.publicKey) === before,
      "O servidor paga a taxa e a conta do troco; o dono não assina nada e não gasta SOL: 40 voltam, 60 vão para o cofre nº1");
    const again = await relay(body(p0, user.publicKey));
    const r2 = await send(again.ixs!, [], relayer);
    ok(!r2.ok && /saldo/.test(explainRelay(r2.logs, null)), `Reenviar o mesmo saque depois que entrou: a rede recusa ("${explainRelay(r2.logs, null)}")`);
  }

  console.log("\n== O servidor só aceita o formato do app ==");
  const p1 = K.planWithdraw({ programId: kofreId, seed, index: 1, mint: usdc, tokenProgram: TOKEN_PROGRAM_ID, dst: ata(usdc, user.publicKey), amount: 10n * U });
  const good = body(p1, user.publicKey);
  const cases: [string, unknown][] = [
    ["dados cortados", { ...good, data: Buffer.from(good.data, "base64").subarray(0, 600).toString("base64") }],
    ["outra instrução (op ≠ 1)", { ...good, data: (() => { const d = Buffer.from(good.data, "base64"); d[0] = 2; return d.toString("base64"); })() }],
    ["token fora da lista (só tUSDC e tBRS)", { ...good, keys: good.keys.map((k, i) => (i === 1 ? other.toBase58() : k)) }],
    ["PDA que não sai da raiz e do bump", { ...good, keys: (await Promise.all(good.keys.map(async (k, i) => (i === 0 ? (await Keypair.generate()).publicKey.toBase58() : k)))) }],
    ["conta do cofre que não é a ATA do PDA", { ...good, keys: (await Promise.all(good.keys.map(async (k, i) => (i === 2 ? (await Keypair.generate()).publicKey.toBase58() : k)))) }],
    ["troco que não é a ATA do próximo cofre", { ...good, nextPda: (await Keypair.generate()).publicKey.toBase58() }],
    ["destino que não é a conta da carteira informada", { ...good, dstOwner: (await Keypair.generate()).publicKey.toBase58() }],
    ["programa de token desconhecido", { ...good, keys: good.keys.map((k, i) => (i === 5 ? SystemProgram.programId.toBase58() : k)) }],
    ["lixo", { data: "xx", keys: ["a"], nextPda: "b" }],
  ];
  for (const [name, b] of cases) {
    const r = await relay(b);
    ok(!r.ixs && r.kind === "tx", `Recusado antes de gastar taxa: ${name} (${r.err})`);
  }
  {
    const r = await planRelay({ cfg: { mints: cfg.mints }, relayer: relayer.publicKey, body: good, exists }).catch((e: any) => e);
    ok(r instanceof Error && (r as any).kind === "server", "Sem o Kofre no config, o servidor responde \"fora do ar\" e o app usa a carteira");
  }
  {
    // adulterar destino num pedido bem formado: o servidor aceita o formato, mas o contrato recusa (assinatura)
    const evil = (await Keypair.generate()).publicKey;
    const tampered = { ...good, keys: good.keys.map((k, i) => (i === 3 ? ata(usdc, evil).toBase58() : k)), dstOwner: evil.toBase58() };
    const { ixs } = await relay(tampered);
    const r = await send(ixs!, [], relayer);
    ok(!r.ok && bal(K.vaultOf(kofreId, seed, usdc, 1, TOKEN_PROGRAM_ID).ata) === 60n * U, `Pedido no formato certo mas com o destino trocado: o contrato recusa ("${explainRelay(r.logs, null)}")`);
  }
  {
    const { ixs } = await relay(good);
    const r = await send(ixs!, [], relayer);
    ok(r.ok && bal(ata(usdc, user.publicKey)) === 950n * U, "O pedido verdadeiro passa logo depois");
  }

  console.log("\n== BRS (Token-2022) para uma carteira nova ==");
  {
    await deposit(brs, 0, 50n * U);
    const friend = (await Keypair.generate()).publicKey;
    const p = K.planWithdraw({ programId: kofreId, seed, index: 0, mint: brs, tokenProgram: TOKEN_2022_PROGRAM_ID, dst: ata(brs, friend), amount: 20n * U });
    const { ixs } = await relay(body(p, friend));
    const tx = new Transaction({ feePayer: relayer.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs!);
    const size = (await tx.serialize({ requireAllSignatures: false, verifySignatures: false })).length;
    const r = await send(ixs!, [], relayer);
    ok(r.ok && bal(ata(brs, friend)) === 20n * U && size <= 1232, `20 tBRS para uma carteira sem conta de tBRS: o servidor cria a conta e paga (${size} de 1232 bytes)`);
  }
  console.log(`\n${passed} verificações passaram.`);
})().catch((e) => { console.error(e); process.exit(1); });
