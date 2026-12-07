/**
 * Faucet de teste: envia tUSDC e tBRS (e um pouco de SOL, se faltar) para uma carteira,
 * para alguém testar a Feira na devnet. Só funciona com os mints de TESTE, porque quem
 * rodou o setup é a autoridade de emissão deles.
 *
 *   npx tsx scripts/faucet.ts --url devnet --config ../devnet.json --to <ENDEREÇO>
 * Opções: --usdc 1000  --brs 5000  --sol 0.05  --keypair ~/.config/solana/id.json
 */
import {
  Connection, PublicKey, SystemProgram, TransactionInstruction, clusterApiUrl, LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction,
} from "@solana/spl-token";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { RpcBackend, loadKeypair } from "../src/backend";
import { arg } from "./setup";

async function main() {
  const to = new PublicKey(arg("to") ?? fail("--to <endereço da carteira> é obrigatório"));
  const cfg = JSON.parse(fs.readFileSync(arg("config", "../devnet.json")!, "utf8"));
  if (cfg.testMints === false) fail("Este config usa mints reais: o faucet só funciona com os mints de teste.");
  const url = arg("url", "devnet")!;
  if (url.includes("mainnet")) fail("Faucet não roda na mainnet.");
  const endpoint = ["devnet", "testnet"].includes(url) ? clusterApiUrl(url as "devnet") : url;
  const kp = loadKeypair(arg("keypair", path.join(os.homedir(), ".config/solana/id.json"))!);
  const b = new RpcBackend(new Connection(endpoint, "confirmed"), kp);

  const ixs: TransactionInstruction[] = [];
  for (const [label, mintS, progS, amt] of [
    ["tUSDC", cfg.mints.usdc, cfg.mints.tokenProgramUsdc, Number(arg("usdc", "1000"))],
    ["tBRS", cfg.mints.brs, cfg.mints.tokenProgramBrs, Number(arg("brs", "5000"))],
  ] as const) {
    if (!(amt > 0)) continue;
    const mint = new PublicKey(mintS), prog = new PublicKey(progS);
    const info = await b.info(mint);
    if (!info) fail(`mint ${label} não encontrado nesta rede`);
    const dec = info!.data[44];
    const ata = getAssociatedTokenAddressSync(mint, to, true, prog);
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, ata, to, mint, prog));
    ixs.push(createMintToInstruction(mint, ata, kp.publicKey, BigInt(Math.round(amt * 10 ** dec)), [], prog));
    console.log(`  ${amt} ${label} → ${to.toBase58()}`);
  }
  const sol = Number(arg("sol", "0.05"));
  const toInfo = await b.info(to);
  if (sol > 0 && (toInfo?.lamports ?? 0) < 0.01 * LAMPORTS_PER_SOL) {
    ixs.push(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: to, lamports: Math.round(sol * LAMPORTS_PER_SOL) }));
    console.log(`  ${sol} SOL para as taxas`);
  }
  const sig = await b.send(ixs);
  console.log(`Pronto. https://explorer.solana.com/tx/${sig}?cluster=devnet`);
}
function fail(m: string): never { throw new Error(m); }
main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
