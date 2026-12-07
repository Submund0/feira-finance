/**
 * Swap de ações e moedas (nora_spot) na devnet: cria um token de teste e um balcão para cada ativo do
 * long/short (menos SOL, que já tem pool), com estoque do ativo e USDC para recomprar.
 * O preço vem do mesmo mercado do long/short (oráculo da Defeira).
 *
 *   npx tsx scripts/spot.ts init   --config ../devnet.json --spot-program <ID> [--inventory-usd 25000 --usdc 10000 --fee-bps 30]
 *   npx tsx scripts/spot.ts status --config ../devnet.json
 *   npx tsx scripts/spot.ts refill --config ../devnet.json [--inventory-usd 25000 --usdc 10000]   (repõe o estoque)
 */
import { Connection, Keypair, PublicKey, SystemProgram, clusterApiUrl } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, MINT_SIZE, createInitializeMint2Instruction, createMintToInstruction } from "@solana/spl-token";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as X from "../src/perps";
import * as S from "../src/spot";
import { RpcBackend, loadKeypair } from "../src/backend";
import { arg } from "./setup";

const cmd = process.argv[2];
const cfgFile = arg("config", "../devnet.json")!;
const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
const url = arg("url", "devnet")!;
if (url.includes("mainnet")) throw new Error("O swap de ações ainda não vai para mainnet (falta auditoria e revisão jurídica).");
const conn = new Connection(["devnet", "testnet"].includes(url) ? clusterApiUrl(url as any) : url, "confirmed");
const b = new RpcBackend(conn, loadKeypair(arg("keypair", path.join(os.homedir(), ".config/solana/id.json"))!), Number(arg("priority", "0")));
const me = b.payer.publicKey;
const usd = (n: number) => n.toLocaleString("pt-BR", { maximumFractionDigits: 2 });
const tokenName = (symbol: string) => "t" + symbol.replace(/x$/, "");

async function marketPrice(market: PublicKey) {
  return X.decodeMarket((await b.info(market))!.data).price;
}

/** Quanto do ativo vale `usdAmount` ao preço do mercado (em unidades do token). */
const unitsFor = (usdAmount: number, price: bigint, dec: number) => (BigInt(Math.round(usdAmount * 1e6)) * 10n ** BigInt(dec)) / price;

async function stock(a: { mint: string; assetVault: string; usdcVault: string; decimals: number; market: string }, invUsd: number, usdcAmt: number) {
  const usdc = new PublicKey(cfg.mints.usdc);
  const price = await marketPrice(new PublicKey(a.market));
  const ixs = [];
  if (invUsd > 0) ixs.push(createMintToInstruction(new PublicKey(a.mint), new PublicKey(a.assetVault), me, unitsFor(invUsd, price, a.decimals), [], TOKEN_PROGRAM_ID));
  if (usdcAmt > 0 && cfg.testMints) ixs.push(createMintToInstruction(usdc, new PublicKey(a.usdcVault), me, BigInt(Math.round(usdcAmt * 1e6)), [], TOKEN_PROGRAM_ID));
  if (ixs.length) await b.send(ixs);
}

async function init() {
  if (cfg.spot) throw new Error("o swap de ações já existe neste config");
  if (!cfg.perps) throw new Error("rode o long/short antes (perps.ts init ou upgrade-markets): o preço vem dos mercados dele");
  const programId = new PublicKey(arg("spot-program") ?? (() => { throw new Error("--spot-program é obrigatório"); })());
  if (!(await b.info(programId))?.executable) throw new Error("programa de swap não encontrado: rode scripts/deploy-spot.sh");
  const usdc = new PublicKey(cfg.mints.usdc), tok = new PublicKey(cfg.mints.tokenProgramUsdc);
  if (!tok.equals(TOKEN_PROGRAM_ID)) throw new Error("esperado tUSDC no SPL Token clássico");
  const invUsd = Number(arg("inventory-usd", "25000")), usdcAmt = Number(arg("usdc", "10000")), feeBps = Number(arg("fee-bps", "30"));
  const assets: any[] = [];
  for (const meta of X.STOCKS) {
    if (meta.symbol === "SOL") continue; // SOL já troca pelas pools
    const m = cfg.perps.markets.find((x: any) => x.symbol === meta.symbol);
    if (!m) throw new Error(`falta o mercado ${meta.symbol} no long/short: rode perps.ts upgrade-markets`);
    const mint = Keypair.generate();
    await b.send([
      SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: mint.publicKey, lamports: await b.rent(MINT_SIZE), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
      createInitializeMint2Instruction(mint.publicKey, meta.dec, me, null, TOKEN_PROGRAM_ID),
    ], [mint]);
    const d = await S.buildInitDesk({ programId, admin: me, usdcMint: usdc, assetMint: mint.publicKey, market: new PublicKey(m.market), tokenProgram: tok, rent: b.rent.bind(b), feeBps, maxPriceAge: 30 });
    await b.send(d.instructions, d.signers);
    const a = {
      symbol: meta.symbol, token: tokenName(meta.symbol), name: meta.name, cg: meta.cg, decimals: meta.dec,
      mint: mint.publicKey.toBase58(), desk: d.keys.desk.toBase58(), pdaAuth: d.keys.pdaAuth.toBase58(),
      usdcVault: d.keys.usdcVault.toBase58(), assetVault: d.keys.assetVault.toBase58(), market: m.market,
    };
    await stock(a, invUsd, usdcAmt);
    assets.push(a);
    console.log(`  ${a.token} (${meta.name}) mint ${a.mint} · balcão ${a.desk}`);
  }
  cfg.spot = { program: programId.toBase58(), tokenProgram: tok.toBase58(), feeBps, assets };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  console.log(`${assets.length} balcões com estoque de US$ ${usd(invUsd)} e ${usd(usdcAmt)} tUSDC cada. Config salvo em ${cfgFile}.`);
  console.log("Agora: cd ../../defeira-app && npm run sync-config e reinicie o app");
}

async function status() {
  if (!cfg.spot) throw new Error("sem cfg.spot: rode `spot.ts init` antes");
  for (const a of cfg.spot.assets) {
    const d = S.decodeDesk((await b.info(new PublicKey(a.desk)))!.data);
    const inv = Buffer.from((await b.info(new PublicKey(a.assetVault)))!.data).readBigUInt64LE(64);
    const u = Buffer.from((await b.info(new PublicKey(a.usdcVault)))!.data).readBigUInt64LE(64);
    console.log(`  ${a.token.padEnd(7)} estoque ${(Number(inv) / 10 ** a.decimals).toLocaleString("pt-BR", { maximumFractionDigits: 4 })} · USDC ${usd(Number(u) / 1e6)} · ${d.trades} trocas · volume ${usd(Number(d.volume) / 1e6)}${d.paused ? " · PAUSADO" : ""}`);
  }
}

async function refill() {
  if (!cfg.spot) throw new Error("sem cfg.spot: rode `spot.ts init` antes");
  for (const a of cfg.spot.assets) await stock(a, Number(arg("inventory-usd", "25000")), Number(arg("usdc", "10000")));
  console.log("estoque reposto");
}

(cmd === "init" ? init() : cmd === "status" ? status() : cmd === "refill" ? refill()
  : Promise.resolve(console.log("uso: spot.ts init|status|refill")))
  .catch((e) => { console.error(e.message ?? e); process.exit(1); });
