/**
 * Monta o ambiente completo: mints de teste (se não passar os reais), a pool USDC/BRS com
 * liquidez inicial e duas stake pools (USDC e BRS) já financiadas. Salva tudo em <out>.json.
 *
 * Devnet:
 *   npx tsx scripts/setup.ts --url devnet --pool-program <ID> --stake-program <ID>
 * Ensaio local (LiteSVM, sem rede):
 *   npx tsx scripts/setup.ts --local
 *
 * Opções: --keypair ~/.config/solana/id.json  --usdc <mint> --brs <mint>  --price 5.40
 *         --liq-usdc 1000  --reward 100  --days 30  --fee-bps 30  --out devnet.json
 */
import { Connection, Keypair, PublicKey, SystemProgram, TransactionInstruction, clusterApiUrl } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, MINT_SIZE,
  createInitializeMint2Instruction, createMintToInstruction,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
} from "@solana/spl-token";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as nora from "../src/nora";
import { Backend, RpcBackend, LiteBackend, loadKeypair } from "../src/backend";

export function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0) return process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : "true";
  return def;
}
const toUnits = (x: number, dec: number) => BigInt(Math.round(x * 10 ** dec));
const BUILD = path.join(__dirname, "..", "..", "build");

export async function makeBackend(): Promise<{ b: Backend; poolProg: PublicKey; stakeProg: PublicKey }> {
  if (arg("local")) {
    const poolProg = Keypair.generate().publicKey, stakeProg = Keypair.generate().publicKey;
    const b = await LiteBackend.create([
      { id: poolProg, so: path.join(BUILD, "nora_pool.so") },
      { id: stakeProg, so: path.join(BUILD, "nora_stake.so") },
    ]);
    return { b, poolProg, stakeProg };
  }
  const url = arg("url", "devnet")!;
  const endpoint = ["devnet", "mainnet-beta", "testnet"].includes(url) ? clusterApiUrl(url as any) : url;
  if (url.includes("mainnet") && !arg("i-understand-mainnet")) {
    throw new Error("Mainnet exige --i-understand-mainnet (e só depois da auditoria!)");
  }
  const kp = loadKeypair(arg("keypair", path.join(os.homedir(), ".config/solana/id.json"))!);
  const poolProg = new PublicKey(arg("pool-program") ?? fail("--pool-program é obrigatório"));
  const stakeProg = new PublicKey(arg("stake-program") ?? fail("--stake-program é obrigatório"));
  return { b: new RpcBackend(new Connection(endpoint, "confirmed"), kp, Number(arg("priority", "0"))), poolProg, stakeProg };
}
function fail(msg: string): never { throw new Error(msg); }

async function createTestMint(b: Backend, prog: PublicKey, dec: number): Promise<PublicKey> {
  const m = Keypair.generate();
  await b.send([
    SystemProgram.createAccount({ fromPubkey: b.payer.publicKey, newAccountPubkey: m.publicKey, lamports: await b.rent(MINT_SIZE), space: MINT_SIZE, programId: prog }),
    createInitializeMint2Instruction(m.publicKey, dec, b.payer.publicKey, null, prog),
  ], [m]);
  return m.publicKey;
}

export async function ensureAta(b: Backend, mint: PublicKey, owner: PublicKey, prog: PublicKey, mintAmount = 0n): Promise<PublicKey> {
  const a = getAssociatedTokenAddressSync(mint, owner, true, prog);
  const ixs: TransactionInstruction[] = [createAssociatedTokenAccountIdempotentInstruction(b.payer.publicKey, a, owner, mint, prog)];
  if (mintAmount > 0n) ixs.push(createMintToInstruction(mint, a, b.payer.publicKey, mintAmount, [], prog));
  await b.send(ixs);
  return a;
}

async function main() {
  const { b, poolProg, stakeProg } = await makeBackend();
  const log = (s: string) => console.log(`[${b.name}] ${s}`);
  log(`payer ${b.payer.publicKey.toBase58()}`);
  for (const [n, id] of [["pool", poolProg], ["stake", stakeProg]] as const) {
    const i = await b.info(id);
    if (!i?.executable) fail(`programa ${n} ${id.toBase58()} não encontrado — rode scripts/deploy.sh antes`);
  }

  // 1. Mints: reais (--usdc/--brs) ou de teste (tUSDC = SPL Token, tBRS = Token-2022)
  const testMode = !arg("usdc") || !arg("brs");
  const usdc = arg("usdc") ? new PublicKey(arg("usdc")!) : await createTestMint(b, TOKEN_PROGRAM_ID, 6);
  const brs = arg("brs") ? new PublicKey(arg("brs")!) : await createTestMint(b, TOKEN_2022_PROGRAM_ID, 6);
  const usdcInfo = (await b.info(usdc))!, brsInfo = (await b.info(brs))!;
  const tokU = nora.tokenProgramOf(usdcInfo), tokB = nora.tokenProgramOf(brsInfo);
  const decU = usdcInfo.data[44], decB = brsInfo.data[44];
  log(`${testMode ? "mints de TESTE" : "mints reais"}: USDC ${usdc.toBase58()} | BRS ${brs.toBase58()}`);

  const price = Number(arg("price", "5.40"));
  const liqU = Number(arg("liq-usdc", "1000"));
  const reward = Number(arg("reward", "100"));
  const days = Number(arg("days", "30"));

  // Saldos do payer (em modo teste, emite os tokens)
  const need = (x: number) => x * 3;
  const payerU = await ensureAta(b, usdc, b.payer.publicKey, tokU, testMode ? toUnits(need(liqU + reward), decU) : 0n);
  const payerB = await ensureAta(b, brs, b.payer.publicKey, tokB, testMode ? toUnits(need(liqU * price + reward), decB) : 0n);

  // 2. Pool USDC/BRS
  const cp = await nora.buildCreatePool({
    programId: poolProg, payer: b.payer.publicKey,
    mintA: usdc, mintAInfo: usdcInfo, mintB: brs, mintBInfo: brsInfo,
    feeBps: Number(arg("fee-bps", "30")), rent: b.rent.bind(b),
  });
  let sig = await b.send(cp.instructions, cp.signers);
  log(`pool criada ${cp.keys.pool.toBase58()} (tx ${sig})`);

  const payerLp = await ensureAta(b, cp.keys.lpMint, b.payer.publicKey, TOKEN_PROGRAM_ID);
  const maxA = toUnits(liqU, decU), maxB = toUnits(liqU * price, decB);
  const q = nora.quoteAdd(nora.decodePool((await b.info(cp.keys.pool))!.data), maxA, maxB);
  await b.send([nora.addLiquidityIx(cp.keys, { user: b.payer.publicKey, userA: payerU, userB: payerB, userLp: payerLp, maxA, maxB, minLp: q.lp })]);
  const ps = nora.decodePool((await b.info(cp.keys.pool))!.data);
  log(`liquidez inicial: ${liqU} USDC + ${liqU * price} BRS → preço ${nora.spotPrice(ps).toFixed(4)} BRS/USDC`);

  // 3. Stake pools (USDC e BRS), cada uma financiada com `reward` tokens por `days` dias
  const stakes: Record<string, nora.StakeKeys> = {};
  for (const [label, mint, info, tok, src, dec] of [
    ["USDC", usdc, usdcInfo, tokU, payerU, decU], ["BRS", brs, brsInfo, tokB, payerB, decB],
  ] as const) {
    const cs = await nora.buildCreateStakePool({
      programId: stakeProg, admin: b.payer.publicKey, mint, mintInfo: info,
      minStake: toUnits(1, dec), rent: b.rent.bind(b),
    });
    await b.send(cs.instructions, cs.signers);
    await b.send([nora.fundIx(cs.keys, b.payer.publicKey, src, toUnits(reward, dec), BigInt(days * 86400))]);
    stakes[label] = cs.keys;
    log(`stake ${label} ${cs.keys.pool.toBase58()} — ${reward} ${label} em ${days} dias`);
  }

  const out = {
    cluster: b.name, testMints: testMode, createdAt: new Date().toISOString(),
    programs: { pool: poolProg.toBase58(), stake: stakeProg.toBase58() },
    mints: { usdc: usdc.toBase58(), brs: brs.toBase58(), tokenProgramUsdc: tokU.toBase58(), tokenProgramBrs: tokB.toBase58() },
    pool: Object.fromEntries(Object.entries(cp.keys).map(([k, v]) => [k, (v as PublicKey).toBase58()])),
    stake: Object.fromEntries(Object.entries(stakes).map(([l, k]) => [l, Object.fromEntries(Object.entries(k).map(([a, v]) => [a, (v as PublicKey).toBase58()]))])),
  };
  const file = arg("out", arg("local") ? "local.json" : "devnet.json")!;
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  log(`endereços salvos em ${file}`);
  return { b, out };
}

if (require.main === module) main().catch(e => { console.error(e.message ?? e); process.exit(1); });
export { main as setup };
