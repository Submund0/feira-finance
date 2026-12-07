/**
 * Cria e abastece a carteira do FAUCET self-service do app (botão "Pegar tokens de teste").
 *
 *   npx tsx scripts/faucet-wallet.ts --config ../devnet.json [--usdc 20000 --brs 100000 --sol 1]
 *   npx tsx scripts/faucet-wallet.ts --config ../devnet.json --status
 *
 * - A carteira fica em keys/faucet.json (a pasta keys/ nunca vai para o git).
 * - Ela é SEPARADA da carteira de deploy: não tem autoridade sobre programas nem sobre os mints,
 *   só recebe um estoque de tokens de teste e um pouco de SOL. Se vazar, o pior caso é alguém
 *   gastar esse estoque de teste.
 * - O script grava FAUCET_SECRET_KEY no .env do defeira-app (sem mostrar a chave na tela).
 */
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, TransactionInstruction, clusterApiUrl } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction } from "@solana/spl-token";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { RpcBackend, loadKeypair } from "../src/backend";
import { arg } from "./setup";

const KEY = path.join(__dirname, "..", "..", "keys", "faucet.json");
const APP_ENV = path.join(__dirname, "..", "..", "..", "defeira-app", ".env");
const fail = (m: string): never => { throw new Error(m); };

function loadOrCreate(): Keypair {
  if (fs.existsSync(KEY)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KEY, "utf8"))));
  const kp = Keypair.generate();
  fs.mkdirSync(path.dirname(KEY), { recursive: true });
  fs.writeFileSync(KEY, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  console.log(`carteira do faucet criada em keys/faucet.json`);
  return kp;
}

function writeEnv(kp: Keypair) {
  const line = `FAUCET_SECRET_KEY=${Buffer.from(kp.secretKey).toString("base64")}`;
  let env = fs.existsSync(APP_ENV) ? fs.readFileSync(APP_ENV, "utf8") : "";
  env = /^FAUCET_SECRET_KEY=.*$/m.test(env) ? env.replace(/^FAUCET_SECRET_KEY=.*$/m, line) : env.replace(/\n?$/, "\n") + line + "\n";
  fs.writeFileSync(APP_ENV, env, { mode: 0o600 });
  console.log(`FAUCET_SECRET_KEY gravada em defeira-app/.env (não aparece na tela; o .env não vai para o git)`);
}

async function main() {
  const cfg = JSON.parse(fs.readFileSync(arg("config", "../devnet.json")!, "utf8"));
  if (!cfg.testMints) fail("o faucet só existe com os mints de TESTE");
  const url = arg("url", "devnet")!;
  if (url.includes("mainnet")) fail("faucet não roda na mainnet");
  const conn = new Connection(["devnet", "testnet"].includes(url) ? clusterApiUrl(url as "devnet") : url, "confirmed");
  const admin = loadKeypair(arg("keypair", path.join(os.homedir(), ".config/solana/id.json"))!);
  const b = new RpcBackend(conn, admin);
  const faucet = loadOrCreate();
  const toks = [
    ["tUSDC", new PublicKey(cfg.mints.usdc), new PublicKey(cfg.mints.tokenProgramUsdc), Number(arg("usdc", "20000"))],
    ["tBRS", new PublicKey(cfg.mints.brs), new PublicKey(cfg.mints.tokenProgramBrs), Number(arg("brs", "100000"))],
  ] as const;

  const status = async () => {
    const sol = (await conn.getBalance(faucet.publicKey)) / LAMPORTS_PER_SOL;
    const parts = [`${sol.toFixed(3)} SOL`];
    for (const [label, mint, prog] of toks) {
      const ata = getAssociatedTokenAddressSync(mint, faucet.publicKey, false, prog);
      const v = await conn.getTokenAccountBalance(ata).catch(() => null);
      parts.push(`${v?.value.uiAmountString ?? "0"} ${label}`);
    }
    console.log(`faucet ${faucet.publicKey.toBase58()}: ${parts.join(" · ")}`);
    console.log(`dá para ~${Math.floor(sol / 0.025)} pedidos com o SOL atual (cada pedido novo gasta ~0,025 SOL com taxas e contas)`);
  };
  if (arg("status") !== undefined || process.argv.includes("--status")) return status();

  const ixs: TransactionInstruction[] = [];
  for (const [label, mint, prog, amt] of toks) {
    const info = await b.info(mint);
    if (!info) fail(`mint ${label} não encontrado nesta rede`);
    const dec = info!.data[44];
    const ata = getAssociatedTokenAddressSync(mint, faucet.publicKey, false, prog);
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata, faucet.publicKey, mint, prog));
    if (amt > 0) ixs.push(createMintToInstruction(mint, ata, admin.publicKey, BigInt(Math.round(amt * 10 ** dec)), [], prog));
  }
  const sol = Number(arg("sol", "1"));
  if (sol > 0) ixs.push(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: faucet.publicKey, lamports: Math.round(sol * LAMPORTS_PER_SOL) }));
  const sig = await b.send(ixs);
  console.log(`abastecido (tx ${sig.slice(0, 16)}…)`);
  writeEnv(faucet);
  await status();
  console.log(`\nReinicie o app (Ctrl+C e npm run dev) para o botão "Pegar tokens de teste" funcionar.`);
}
main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
