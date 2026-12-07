/**
 * Brasil Markets na devnet: cria os mercados SIM/NÃO no pm-AMM da PREDICT (8V872c…) com o tUSDC
 * da Defeira, coloca liquidez inicial (preço 50%) e salva tudo no devnet.json.
 *
 *   npx tsx scripts/brasil-markets.ts create  --config ../devnet.json [--liquidity 500]
 *   npx tsx scripts/brasil-markets.ts status  --config ../devnet.json
 *   npx tsx scripts/brasil-markets.ts resolve --config ../devnet.json --market copa-palmeiras --winner sim|nao
 *
 * Resolver é irreversível e só funciona depois do prazo (o pm-AMM confere). O script mostra a
 * regra do mercado e pede para digitar a resposta de novo antes de enviar.
 */
import { Connection, PublicKey, clusterApiUrl } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction } from "@solana/spl-token";
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as readline from "readline/promises";
import * as M from "../src/predict";
import { RpcBackend, loadKeypair } from "../src/backend";
import { arg } from "./setup";

const cmd = process.argv[2];
const cfgFile = arg("config", "../devnet.json")!;
const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
const url = arg("url", "devnet")!;
if (url.includes("mainnet")) throw new Error("Brasil Markets não vai para mainnet sem auditoria e revisão jurídica.");
const conn = new Connection(["devnet", "testnet"].includes(url) ? clusterApiUrl(url as any) : url, "confirmed");
const b = new RpcBackend(conn, loadKeypair(arg("keypair", path.join(os.homedir(), ".config/solana/id.json"))!), Number(arg("priority", "0")));
const me = b.payer.publicKey;
const fmt = (n: bigint) => (Number(n) / 1e6).toLocaleString("pt-BR", { maximumFractionDigits: 2 });

/** ID único por carteira + mercado (o pm-AMM é compartilhado: IDs são globais). */
const idFor = (slug: string) => createHash("sha256").update(me.toBase58() + ":" + slug).digest().readBigUInt64LE(0) >> 8n;

async function create() {
  const usdc = new PublicKey(cfg.mints.usdc);
  if (cfg.mints.tokenProgramUsdc !== TOKEN_PROGRAM_ID.toBase58()) throw new Error("o pm-AMM só aceita colateral do SPL Token clássico");
  if (!(await b.info(M.PM_AMM_PROGRAM))?.executable) throw new Error("pm-AMM não encontrado neste cluster");
  const liq = BigInt(Math.round(Number(arg("liquidity", "500")) * 1e6));
  const myUsdc = getAssociatedTokenAddressSync(usdc, me, true, TOKEN_PROGRAM_ID);
  const now = Number(await b.now());
  cfg.markets = cfg.markets ?? {};

  for (const def of M.BRASIL_MARKETS) {
    if (cfg.markets[def.slug]) { console.log(`${def.slug}: já existe (${cfg.markets[def.slug].keys.market})`); continue; }
    const endTs = Math.floor(Date.parse(def.end) / 1000);
    if (endTs <= now + 600) { console.log(`${def.slug}: prazo já passou, pulando`); continue; }
    const id = idFor(def.slug);
    const k = M.deriveKeys(id, usdc);
    if (await b.info(k.market)) throw new Error(`${def.slug}: a conta ${k.market.toBase58()} já existe no pm-AMM`);

    // Garante tUSDC para a liquidez (o admin é a autoridade do mint de teste)
    const have = (await conn.getTokenAccountBalance(myUsdc).catch(() => null))?.value.amount;
    if (BigInt(have ?? "0") < liq + 10_000n) {
      if (!cfg.testMints) throw new Error("saldo de USDC insuficiente para a liquidez");
      await b.send([createAssociatedTokenAccountIdempotentInstruction(me, myUsdc, me, usdc, TOKEN_PROGRAM_ID),
        createMintToInstruction(usdc, myUsdc, me, liq + 10_000n, [], TOKEN_PROGRAM_ID)]);
    }
    const sig1 = await b.send([M.cuLimit(400_000), M.initializeMarketIx(k, me, id, endTs, def.question, 5000)]);
    const sig2 = await b.send(M.seedLiquidityIxs(k, me, liq));
    cfg.markets[def.slug] = {
      slug: def.slug, marketId: id.toString(), question: def.question, rules: def.rules, source: def.source, endTs,
      keys: Object.fromEntries(Object.entries(k).map(([a, v]) => [a, (v as PublicKey).toBase58()])),
    } satisfies M.BrasilMarket;
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
    console.log(`✔ ${def.question}\n  mercado ${k.market.toBase58()} | fecha ${new Date(endTs * 1000).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}\n  liquidez ${fmt(liq)} tUSDC | txs ${sig1.slice(0, 12)}… ${sig2.slice(0, 12)}…`);
  }
  console.log(`\nConfig salvo em ${cfgFile}. Copie para o app: cd ../defeira-app && npm run sync-config`);
}

const keysOf = (slug: string): M.PmKeys => {
  const r = cfg.markets?.[slug]?.keys ?? (() => { throw new Error(`mercado ${slug} não está no config`); })();
  return Object.fromEntries(Object.entries(r).map(([a, v]) => [a, new PublicKey(v as string)])) as any;
};

async function status() {
  const now = Number(await b.now());
  for (const [slug, mk] of Object.entries<any>(cfg.markets ?? {})) {
    const m = M.decodeMarket((await b.info(new PublicKey(mk.keys.market)))!.data);
    const vault = (await conn.getTokenAccountBalance(new PublicKey(mk.keys.vault))).value.amount;
    console.log(`${slug}: ${m.name}\n  SIM ${(M.yesPrice(m, now) * 100).toFixed(1)}% | cofre ${fmt(BigInt(vault))} tUSDC | ${m.resolved ? `RESOLVIDO: ${m.winningSide === 1 ? "SIM" : "NÃO"}` : now >= m.endTs ? "fechado, aguardando resultado" : "aberto"}`);
  }
}

async function resolve() {
  const slug = arg("market") ?? (() => { throw new Error("--market é obrigatório"); })();
  const w = (arg("winner") ?? "").toLowerCase().replace("ã", "a");
  if (w !== "sim" && w !== "nao") throw new Error("--winner sim|nao");
  const k = keysOf(slug), mk = cfg.markets[slug];
  const m = M.decodeMarket((await b.info(k.market))!.data);
  if (m.resolved) throw new Error("já resolvido");
  if (Number(await b.now()) < m.endTs) throw new Error("o prazo ainda não acabou");
  console.log(`\n${mk.question}\nRegra: ${mk.rules}\nFonte: ${mk.source}\n\nVocê vai resolver como: ${w.toUpperCase()}. ISSO NÃO PODE SER DESFEITO.`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const again = (await rl.question("Digite a resposta de novo para confirmar (sim/nao): ")).trim().toLowerCase().replace("ã", "a");
  rl.close();
  if (again !== w) throw new Error("confirmação diferente: nada foi enviado");
  const sig = await b.send([M.resolveIx(k, me, w === "sim" ? "yes" : "no")]);
  console.log(`resolvido (tx ${sig}). Os vencedores já podem resgatar no app.`);
}

(cmd === "create" ? create() : cmd === "status" ? status() : cmd === "resolve" ? resolve() : Promise.resolve(console.log("uso: create|status|resolve")))
  .catch((e) => { console.error(e.message ?? e); process.exit(1); });
