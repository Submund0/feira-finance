/**
 * Long/short na devnet: cria o cofre, os mercados (BTC, ETH, SOL e 7 ações) (preço inicial da CoinGecko),
 * coloca a liquidez da casa e cria a carteira do ORÁCULO (separada da de deploy).
 *
 *   npx tsx scripts/perps.ts init   --config ../devnet.json --perps-program <ID> [--liquidity 50000 --max-oi 10000 --oracle-sol 0.1]
 *   npx tsx scripts/perps.ts status --config ../devnet.json
 *   npx tsx scripts/perps.ts fund   --config ../devnet.json --amount 10000      (mais liquidez da casa)
 *   npx tsx scripts/perps.ts rotate-oracle --config ../devnet.json              (troca a chave do oráculo)
 *   npx tsx scripts/perps.ts reinit --config ../devnet.json                     (recria cofre e mercados com os parâmetros atuais)
 *   npx tsx scripts/perps.ts upgrade-markets --config ../devnet.json            (cria BTC/ETH/SOL e ajusta a alavancagem)
 *
 * A chave do oráculo fica em keys/oracle.json e é gravada em defeira-app/.env (ORACLE_SECRET_KEY),
 * sem aparecer na tela. O app usa ela no servidor (/api/price) para publicar o preço na hora do uso.
 */
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, clusterApiUrl } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction } from "@solana/spl-token";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as X from "../src/perps";
import { RpcBackend, loadKeypair } from "../src/backend";
import { arg } from "./setup";

const cmd = process.argv[2];
const cfgFile = arg("config", "../devnet.json")!;
const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
const url = arg("url", "devnet")!;
if (url.includes("mainnet")) throw new Error("O long/short ainda não vai para mainnet (falta auditoria e revisão jurídica).");
const conn = new Connection(["devnet", "testnet"].includes(url) ? clusterApiUrl(url as any) : url, "confirmed");
const b = new RpcBackend(conn, loadKeypair(arg("keypair", path.join(os.homedir(), ".config/solana/id.json"))!), Number(arg("priority", "0")));
const me = b.payer.publicKey;
const KEYS = path.join(__dirname, "..", "..", "keys");
const APP_ENV = path.join(__dirname, "..", "..", "..", "defeira-app", ".env");
const usd = (n: number) => n.toLocaleString("pt-BR", { maximumFractionDigits: 2 });

function oracleKey(): Keypair {
  const f = path.join(KEYS, "oracle.json");
  if (fs.existsSync(f)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));
  const kp = Keypair.generate();
  fs.mkdirSync(KEYS, { recursive: true });
  fs.writeFileSync(f, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  console.log("carteira do oráculo criada em keys/oracle.json");
  return kp;
}

function writeEnv(name: string, value: string) {
  const line = `${name}=${value}`;
  let env = fs.existsSync(APP_ENV) ? fs.readFileSync(APP_ENV, "utf8") : "";
  const re = new RegExp(`^${name}=.*$`, "m");
  env = re.test(env) ? env.replace(re, line) : env.replace(/\n?$/, "\n") + line + "\n";
  fs.writeFileSync(APP_ENV, env, { mode: 0o600 });
}

/** Preços em US$ dos xStocks na CoinGecko (usa a chave do .env do app, se houver). */
async function cgPrices(): Promise<Record<string, number>> {
  const env = fs.existsSync(APP_ENV) ? fs.readFileSync(APP_ENV, "utf8") : "";
  const key = /^COINGECKO_API_KEY=(.+)$/m.exec(env)?.[1]?.trim();
  const demo = /^COINGECKO_PLAN=demo$/m.test(env);
  const base = key && !demo ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
  const headers: Record<string, string> = key ? { [demo ? "x-cg-demo-api-key" : "x-cg-pro-api-key"]: key } : {};
  const r = await fetch(`${base}/simple/price?ids=${X.STOCKS.map((s) => s.cg).join(",")}&vs_currencies=usd`, { headers });
  if (!r.ok) throw new Error(`CoinGecko respondeu ${r.status}`);
  const j = await r.json() as Record<string, { usd: number }>;
  return Object.fromEntries(X.STOCKS.map((s) => [s.symbol, j[s.cg]?.usd ?? 0]));
}

async function init(programOverride?: PublicKey, oracleSol = arg("oracle-sol", "0.1")) {
  if (cfg.perps) throw new Error("o long/short já existe neste config (para recriar com os parâmetros novos: perps.ts reinit)");
  const programId = programOverride ?? new PublicKey(arg("perps-program") ?? (() => { throw new Error("--perps-program é obrigatório"); })());
  if (!(await b.info(programId))?.executable) throw new Error("programa de perps não encontrado: rode scripts/deploy-perps.sh");
  const usdc = new PublicKey(cfg.mints.usdc), tok = new PublicKey(cfg.mints.tokenProgramUsdc);
  if (!tok.equals(TOKEN_PROGRAM_ID)) throw new Error("esperado tUSDC no SPL Token clássico");
  const liquidity = BigInt(Math.round(Number(arg("liquidity", "50000")) * 1e6));
  const maxOI = BigInt(Math.round(Number(arg("max-oi", "10000")) * 1e6));
  const oracle = oracleKey();

  const prices = await cgPrices();
  for (const s of X.STOCKS) if (!(prices[s.symbol] > 0)) throw new Error(`sem preço da CoinGecko para ${s.symbol} (${s.cg})`);
  console.log("preços iniciais (CoinGecko):", X.STOCKS.map((s) => `${s.symbol} US$ ${usd(prices[s.symbol])}`).join(" · "));

  const iv = await X.buildInitVault({ programId, admin: me, mint: usdc, tokenProgram: tok, oracle: oracle.publicKey, rent: b.rent.bind(b) });
  await b.send(iv.instructions, iv.signers);
  const k = iv.keys;
  console.log(`cofre ${k.vault.toBase58()}`);

  const markets: { symbol: string; name: string; cg: string; market: string }[] = [];
  // Mercados com pouca liquidez nos DEXs (preço mais fácil de manipular na fonte): teto de exposição menor
  const THIN = ["SPCXx", "ANTx"];
  const thinOI = BigInt(Math.round(Number(arg("thin-max-oi", "3000")) * 1e6));
  for (const s of X.STOCKS) {
    const oi = THIN.includes(s.symbol) && thinOI < maxOI ? thinOI : maxOI;
    const im = await X.buildInitMarket(k, me, s.symbol, s.lev, oi, X.toMicro(prices[s.symbol]), b.rent.bind(b));
    await b.send(im.instructions, [im.market]);
    markets.push({ symbol: s.symbol, name: s.name, cg: s.cg, market: im.market.publicKey.toBase58() });
    console.log(`  mercado ${s.symbol} (${s.name}) ${im.market.publicKey.toBase58()} · até ${s.lev}x · teto ${usd(Number(oi) / 1e6)} por lado`);
  }

  const src = getAssociatedTokenAddressSync(usdc, me, true, tok);
  await b.send([
    createAssociatedTokenAccountIdempotentInstruction(me, src, me, usdc, tok),
    ...(cfg.testMints ? [createMintToInstruction(usdc, src, me, liquidity, [], tok)] : []),
    X.fundIx(k, me, src, liquidity),
    SystemProgram.transfer({ fromPubkey: me, toPubkey: oracle.publicKey, lamports: Math.round(Number(oracleSol) * LAMPORTS_PER_SOL) }),
  ]);

  cfg.perps = {
    program: programId.toBase58(), vault: k.vault.toBase58(), pdaAuth: k.pdaAuth.toBase58(), mint: usdc.toBase58(),
    vaultToken: k.vaultToken.toBase58(), tokenProgram: tok.toBase58(), oracle: oracle.publicKey.toBase58(), markets,
  };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  writeEnv("ORACLE_SECRET_KEY", Buffer.from(oracle.secretKey).toString("base64"));
  console.log(`liquidez da casa: ${usd(Number(liquidity) / 1e6)} tUSDC · oráculo ${oracle.publicKey.toBase58()}`);
  console.log(`ORACLE_SECRET_KEY gravada em defeira-app/.env (não aparece na tela)`);
  console.log(`config salvo em ${cfgFile}. Agora: cd ../../defeira-app && npm run sync-config e reinicie o app`);
}

function keys(): X.PerpsKeys {
  const p = cfg.perps ?? (() => { throw new Error("sem cfg.perps: rode `perps.ts init` antes"); })();
  return { programId: new PublicKey(p.program), vault: new PublicKey(p.vault), pdaAuth: new PublicKey(p.pdaAuth), mint: new PublicKey(p.mint), vaultToken: new PublicKey(p.vaultToken), tokenProgram: new PublicKey(p.tokenProgram) };
}

async function status() {
  const k = keys();
  const v = X.decodeVault((await b.info(k.vault))!.data);
  console.log(`cofre: pool ${usd(Number(v.pool) / 1e6)} · reservado ${usd(Number(v.reserved) / 1e6)} · colateral dos traders ${usd(Number(v.collTotal) / 1e6)} tUSDC`);
  const now = Math.floor(Date.now() / 1000);
  for (const m of cfg.perps.markets) {
    const s = X.decodeMarket((await b.info(new PublicKey(m.market)))!.data);
    console.log(`  ${s.symbol.padEnd(6)} US$ ${usd(X.fromMicro(s.price)).padStart(9)} (há ${now - Number(s.priceTime)} s) · long ${usd(Number(s.longOI) / 1e6)} · short ${usd(Number(s.shortOI) / 1e6)}${s.paused ? " · PAUSADO" : ""}`);
  }
  const o = new PublicKey(cfg.perps.oracle);
  console.log(`oráculo ${o.toBase58()}: ${(await conn.getBalance(o)) / LAMPORTS_PER_SOL} SOL`);
}

async function fund() {
  const k = keys();
  const amt = BigInt(Math.round(Number(arg("amount", "10000")) * 1e6));
  const usdc = new PublicKey(cfg.mints.usdc), tok = new PublicKey(cfg.mints.tokenProgramUsdc);
  const src = getAssociatedTokenAddressSync(usdc, me, true, tok);
  await b.send([createAssociatedTokenAccountIdempotentInstruction(me, src, me, usdc, tok), ...(cfg.testMints ? [createMintToInstruction(usdc, src, me, amt, [], tok)] : []), X.fundIx(k, me, src, amt)]);
  console.log(`+${usd(Number(amt) / 1e6)} tUSDC no cofre`);
}

/** Recria cofre e mercados com os parâmetros atuais (depois de atualizar o programa): esvazia o cofre antigo
 *  (só se não houver posição aberta), apaga o cfg.perps e roda o init no MESMO programa e com o MESMO oráculo. */
async function reinit() {
  const k = keys();
  const old = X.decodeVault((await b.info(k.vault))!.data);
  if (old.collTotal > 0n || old.reserved > 0n) throw new Error("o cofre antigo tem posições abertas: feche todas antes de recriar");
  const usdc = new PublicKey(cfg.mints.usdc), tok = new PublicKey(cfg.mints.tokenProgramUsdc);
  const dst = getAssociatedTokenAddressSync(usdc, me, true, tok);
  if (old.pool > 0n) {
    await b.send([createAssociatedTokenAccountIdempotentInstruction(me, dst, me, usdc, tok), X.defundIx(k, me, dst, old.pool)]);
    console.log(`cofre antigo ${k.vault.toBase58()} esvaziado: ${usd(Number(old.pool) / 1e6)} tUSDC voltaram para o admin`);
  }
  const programId = k.programId;
  delete cfg.perps;
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  await init(programId, arg("oracle-sol", "0"));
}

/** Atualiza os mercados de um cofre que já existe: cria os que faltam (ex.: BTC, ETH, SOL) e ajusta a
 *  alavancagem máxima de cada um para a da lista STOCKS. Não mexe em posições abertas. */
async function upgradeMarkets() {
  const k = keys();
  const have = new Map<string, any>(cfg.perps.markets.map((m: any) => [m.symbol, m]));
  const missing = X.STOCKS.filter((s) => !have.has(s.symbol));
  const prices = missing.length ? await cgPrices() : {};
  const maxOI = BigInt(Math.round(Number(arg("max-oi", "10000")) * 1e6));
  for (const s of missing) {
    if (!(prices[s.symbol] > 0)) throw new Error(`sem preço da CoinGecko para ${s.symbol} (${s.cg})`);
    const im = await X.buildInitMarket(k, me, s.symbol, s.lev, maxOI, X.toMicro(prices[s.symbol]), b.rent.bind(b));
    await b.send(im.instructions, [im.market]);
    have.set(s.symbol, { symbol: s.symbol, name: s.name, cg: s.cg, market: im.market.publicKey.toBase58() });
    console.log(`  mercado novo ${s.symbol} (${s.name}) a US$ ${usd(prices[s.symbol])} · até ${s.lev}x`);
  }
  for (const s of X.STOCKS) {
    const m = have.get(s.symbol);
    if (!m || missing.some((x) => x.symbol === s.symbol)) continue;
    const st = X.decodeMarket((await b.info(new PublicKey(m.market)))!.data);
    if (st.maxLeverage !== s.lev) {
      await b.send([X.setMarketIx(k, me, new PublicKey(m.market), s.lev, st.paused, st.maxOI)]);
      console.log(`  ${s.symbol}: alavancagem máxima ${st.maxLeverage}x → ${s.lev}x`);
    }
  }
  cfg.perps.markets = X.STOCKS.map((s) => have.get(s.symbol)).filter(Boolean);
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  console.log(`config salvo em ${cfgFile}. Agora: cd ../../defeira-app && npm run sync-config e reinicie o app`);
}

/** Troca a chave do oráculo (se a antiga vazar): cria keys/oracle.json novo e grava no .env do app. */
async function rotateOracle() {
  const k = keys();
  const f = path.join(KEYS, "oracle.json");
  if (fs.existsSync(f)) fs.renameSync(f, path.join(KEYS, `oracle-revogado-${Date.now()}.json`));
  const fresh = oracleKey();
  await b.send([X.setOracleIx(k, me, fresh.publicKey), SystemProgram.transfer({ fromPubkey: me, toPubkey: fresh.publicKey, lamports: Math.round(0.05 * LAMPORTS_PER_SOL) })]);
  cfg.perps.oracle = fresh.publicKey.toBase58();
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  writeEnv("ORACLE_SECRET_KEY", Buffer.from(fresh.secretKey).toString("base64"));
  console.log(`oráculo trocado para ${fresh.publicKey.toBase58()}. A chave antiga não publica mais. Atualize ORACLE_SECRET_KEY na Vercel e rode npm run sync-config.`);
}

(cmd === "init" ? init() : cmd === "reinit" ? reinit() : cmd === "status" ? status() : cmd === "fund" ? fund() : cmd === "rotate-oracle" ? rotateOracle() : cmd === "upgrade-markets" ? upgradeMarkets()
  : Promise.resolve(console.log("uso: perps.ts init|reinit|status|fund|rotate-oracle|upgrade-markets")))
  .catch((e) => { console.error(e.message ?? e); process.exit(1); });
