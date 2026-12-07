/**
 * O script rebalance-pools.ts (preço das pools) de ponta a ponta, como roda na devnet, contra um RPC
 * falso sobre o LiteSVM com o programa da pool de verdade (build/nora_pool.so).
 *   npx tsx test/ops-cli.test.ts
 */
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, AccountInfo } from "@solana/web3.js";
import {
  MINT_SIZE, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction, createMintToInstruction, createSyncNativeInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LiteSVM, FailedTransactionMetadata, errText } from "../src/svm";
import * as nora from "../src/nora";
import { poolPrice } from "../src/rebalance";
import { startRpcShim } from "./rpc-shim";

const BUILD = process.env.SO_DIR ?? path.join(__dirname, "..", "..", "build");
let passed = 0;
const ok = (c: boolean, m: string) => { if (!c) { console.error("  [FALHOU] " + m); process.exit(1); } passed++; console.log("  [OK] " + m); };

const svm = new LiteSVM();
svm.ensureNativeMint();
const admin = Keypair.generate();
svm.airdrop(admin.publicKey, 1_000_000_000_000n);
const rent = (n: number) => Number(svm.minimumBalanceForRentExemption(BigInt(n)));
const poolProg = Keypair.generate().publicKey;
svm.addProgram(poolProg, fs.readFileSync(path.join(BUILD, "nora_pool.so")));

function must(ixs: TransactionInstruction[], signers: Keypair[] = [], payer = admin) {
  svm.expireBlockhash();
  const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
  tx.sign(payer, ...signers);
  const r = svm.sendTransaction(tx);
  if (r instanceof FailedTransactionMetadata) throw new Error(errText(r.err()) + "\n" + r.meta().logs().join("\n"));
}
const info = (pk: PublicKey): AccountInfo<Buffer> => { const a = svm.getAccount(pk)!; return { data: Buffer.from(a.data), owner: a.owner, lamports: Number(a.lamports), executable: a.executable, rentEpoch: 0 }; };
function mint(prog: PublicKey, dec: number) {
  const m = Keypair.generate();
  must([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, lamports: rent(MINT_SIZE), space: MINT_SIZE, programId: prog }),
    createInitializeMint2Instruction(m.publicKey, dec, admin.publicKey, null, prog)], [m]);
  return m.publicKey;
}
/** Conta do admin com `amount` (cunha, ou embrulha SOL se for o mint nativo). */
function fund(m: PublicKey, prog: PublicKey, amount: bigint) {
  const ata = getAssociatedTokenAddressSync(m, admin.publicKey, false, prog);
  const ixs: TransactionInstruction[] = [createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata, admin.publicKey, m, prog)];
  if (m.equals(NATIVE_MINT)) ixs.push(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: ata, lamports: amount }), createSyncNativeInstruction(ata));
  else ixs.push(createMintToInstruction(m, ata, admin.publicKey, amount, [], prog));
  must(ixs);
  return ata;
}
async function pool(a: PublicKey, progA: PublicKey, amtA: bigint, b: PublicKey, progB: PublicKey, amtB: bigint) {
  const c = await nora.buildCreatePool({ programId: poolProg, payer: admin.publicKey, mintA: a, mintAInfo: info(a), mintB: b, mintBInfo: info(b), feeBps: 30, rent });
  must(c.instructions, c.signers);
  const userA = fund(a, progA, amtA), userB = fund(b, progB, amtB);
  const userLp = getAssociatedTokenAddressSync(c.keys.lpMint, admin.publicKey, false, TOKEN_PROGRAM_ID);
  must([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, userLp, admin.publicKey, c.keys.lpMint, TOKEN_PROGRAM_ID),
    nora.addLiquidityIx(c.keys, { user: admin.publicKey, userA, userB, userLp, maxA: amtA, maxB: amtB, minLp: 1n })]);
  return c.keys;
}
const asCfg = (k: nora.PoolKeys) => Object.fromEntries(Object.entries(k).map(([n, v]) => [n, (v as PublicKey).toBase58()]));
const statePrice = (k: nora.PoolKeys) => poolPrice(nora.decodePool(info(k.pool).data));

(async () => {
  // a "devnet" como ela está hoje: preços das pools fora do mercado
  const usdc = mint(TOKEN_PROGRAM_ID, 6), brs = mint(TOKEN_2022_PROGRAM_ID, 6);
  const pUB = await pool(usdc, TOKEN_PROGRAM_ID, 1_109_784_421n, brs, TOKEN_2022_PROGRAM_ID, 7_467_526_493n);
  const pSU = await pool(NATIVE_MINT, TOKEN_PROGRAM_ID, 3_861_297_488n, usdc, TOKEN_PROGRAM_ID, 306_811_688n);
  const pSB = await pool(NATIVE_MINT, TOKEN_PROGRAM_ID, 3_832_752_656n, brs, TOKEN_2022_PROGRAM_ID, 1_859_443_599n);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-cli-"));
  fs.writeFileSync(path.join(dir, "id.json"), JSON.stringify(Array.from(admin.secretKey)));
  const cfgFile = path.join(dir, "devnet.json");
  fs.writeFileSync(cfgFile, JSON.stringify({
    testMints: true,
    mints: { usdc: usdc.toBase58(), brs: brs.toBase58(), sol: NATIVE_MINT.toBase58(), tokenProgramUsdc: TOKEN_PROGRAM_ID.toBase58(), tokenProgramBrs: TOKEN_2022_PROGRAM_ID.toBase58() },
    pools: { "USDC-BRS": asCfg(pUB), "SOL-USDC": asCfg(pSU), "SOL-BRS": asCfg(pSB) },
  }));
  const shim = await startRpcShim(svm);
  const cli = (script: string, args: string[], keypair = path.join(dir, "id.json")) => new Promise<{ code: number; out: string }>((resolve) => {
    const p = spawn("npx", ["tsx", `scripts/${script}`, "--config", cfgFile, "--url", shim.url, "--keypair", keypair, ...args], { cwd: path.join(__dirname, "..") });
    let out = "";
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code: code ?? 1, out }));
  });

  console.log("\n== Preço das pools (rebalance-pools.ts) ==");
  const mk = ["--usd-brl", "5.70", "--sol-usd", "60.69"];
  const before = [statePrice(pUB), statePrice(pSU), statePrice(pSB)];
  let r = await cli("rebalance-pools.ts", mk);
  ok(r.code === 0 && (r.out.match(/swap:/g) ?? []).length === 3 && statePrice(pUB) === before[0] && statePrice(pSU) === before[1],
    `Ensaio: mostra 3 swaps (USDC/BRS em ${before[0].toFixed(4)}, SOL/USDC em ${before[1].toFixed(2)}, SOL/BRS em ${before[2].toFixed(2)}) e não muda nada`);
  const solBefore = svm.getAccount(admin.publicKey)!.lamports;
  r = await cli("rebalance-pools.ts", [...mk, "--yes"]);
  if (r.code !== 0) console.log(r.out);
  const after = [statePrice(pUB), statePrice(pSU), statePrice(pSB)];
  const near = (x: number, t: number) => Math.abs(x / t - 1) < 0.002;
  const wsol = svm.getAccount(getAssociatedTokenAddressSync(NATIVE_MINT, admin.publicKey, false, TOKEN_PROGRAM_ID));
  ok(r.code === 0 && near(after[0], 5.70) && near(after[1], 60.69) && near(after[2], 60.69 * 5.70) && /cunhando/.test(r.out) && !wsol,
    `Com --yes: USDC/BRS ${after[0].toFixed(4)}, SOL/USDC ${after[1].toFixed(2)}, SOL/BRS ${after[2].toFixed(2)}; cunhou o tUSDC que faltava e devolveu o SOL embrulhado`);
  const spentSol = Number(solBefore - svm.getAccount(admin.publicKey)!.lamports) / 1e9;
  ok(spentSol > 1.0 && spentSol < 1.4, `Gastou ${spentSol.toFixed(3)} SOL vendendo SOL caro nas duas pools de SOL (o que a devnet vai pedir)`);
  r = await cli("rebalance-pools.ts", [...mk, "--yes"]);
  ok(r.code === 0 && (r.out.match(/Já está certo/g) ?? []).length === 3 && !/swap:/.test(r.out), "Rodar de novo: as 3 já estão certas");

  console.log("\n== Sem SOL suficiente ==");
  // alguém compra SOL na pool e o preço sobe; quem vai acertar não tem SOL para vender
  const userA = getAssociatedTokenAddressSync(NATIVE_MINT, admin.publicKey, false, TOKEN_PROGRAM_ID);
  const userB = fund(usdc, TOKEN_PROGRAM_ID, 100_000_000n);
  must([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, userA, admin.publicKey, NATIVE_MINT, TOKEN_PROGRAM_ID),
    nora.swapIx(pSU, { user: admin.publicKey, userA, userB, aToB: false, amountIn: 100_000_000n, minOut: 1n })]);
  const poor = Keypair.generate();
  svm.airdrop(poor.publicKey, 50_000_000n);
  const poorFile = path.join(dir, "poor.json");
  fs.writeFileSync(poorFile, JSON.stringify(Array.from(poor.secretKey)));
  const skewed = statePrice(pSU);
  r = await cli("rebalance-pools.ts", [...mk, "--pool", "SOL-USDC", "--yes"], poorFile);
  ok(r.code === 0 && /faltam [\d,]+ SOL/.test(r.out) && /solana airdrop/.test(r.out) && statePrice(pSU) === skewed,
    `Sem SOL para vender (pool em ${skewed.toFixed(2)}): diz quanto pedir no airdrop e não mexe na pool`);

  shim.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${passed} verificações dos scripts passaram.`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
