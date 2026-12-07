/**
 * Leva as pools USDC/BRS, SOL/USDC e SOL/BRS ao preço de mercado da CoinGecko com um swap feito pela
 * carteira de deploy (como um arbitrador faria). Sem isso, quem testa o app vê um preço bem diferente
 * do "Mercado (CoinGecko)" que a tela de Swap mostra.
 *
 *   npx tsx scripts/rebalance-pools.ts --config ../devnet.json             # ensaio: mostra os swaps
 *   npx tsx scripts/rebalance-pools.ts --config ../devnet.json --yes       # faz os swaps
 *   [--pool USDC-BRS] [--usd-brl 5.70 --sol-usd 60.7] [--url "$(cat ~/.defeira-rpc)"] [--keypair ...]
 *
 * O tUSDC e o tBRS que faltarem são cunhados (a carteira de deploy é dona dos mints de teste).
 * SOL não dá para cunhar: se faltar, o script diz quanto pedir no airdrop da devnet e pula a pool.
 * Sem --usd-brl e --sol-usd, os preços vêm da API pública da CoinGecko.
 */
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram, TransactionInstruction, clusterApiUrl } from "@solana/web3.js";
import {
  NATIVE_MINT, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, createMintToInstruction,
  createSyncNativeInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { RpcBackend, loadKeypair } from "../src/backend";
import * as nora from "../src/nora";
import { planRebalance, poolPrice } from "../src/rebalance";
import { arg } from "./setup";

const fmt = (n: number, d = 4) => n.toLocaleString("pt-BR", { maximumFractionDigits: d, minimumFractionDigits: Math.min(2, d) });

async function marketUsd(): Promise<{ usdBrl: number; solUsd: number; from: string }> {
  const usdBrl = Number(arg("usd-brl")), solUsd = Number(arg("sol-usd"));
  if (usdBrl > 0 && solUsd > 0) return { usdBrl, solUsd, from: "informado no comando" };
  const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana,usd-coin&vs_currencies=usd,brl").catch(() => null);
  const j: any = r && r.ok ? await r.json().catch(() => null) : null;
  if (!j?.solana?.usd || !j?.["usd-coin"]?.brl) throw new Error("não consegui o preço da CoinGecko agora. Passe --usd-brl e --sol-usd (ex.: --usd-brl 5.70 --sol-usd 60.7)");
  return { usdBrl: j["usd-coin"].brl / j["usd-coin"].usd, solUsd: j.solana.usd, from: "CoinGecko" };
}

async function main() {
  const cfg = JSON.parse(fs.readFileSync(arg("config", "../devnet.json")!, "utf8"));
  if (!cfg.testMints) throw new Error("só para as pools de TESTE");
  const url = arg("url", "devnet")!;
  if (url.includes("mainnet")) throw new Error("este script não roda na mainnet");
  const conn = new Connection(["devnet", "testnet"].includes(url) ? clusterApiUrl(url as "devnet") : url, "confirmed");
  const me = loadKeypair(arg("keypair", path.join(os.homedir(), ".config/solana/id.json"))!);
  const b = new RpcBackend(conn, me);
  const yes = process.argv.includes("--yes");
  const only = arg("pool");

  const mk = await marketUsd();
  const usd = new Map<string, number>([[cfg.mints.usdc, 1], [cfg.mints.brs, 1 / mk.usdBrl], [NATIVE_MINT.toBase58(), mk.solUsd]]);
  const sym = new Map<string, string>([[cfg.mints.usdc, "USDC"], [cfg.mints.brs, "BRS"], [NATIVE_MINT.toBase58(), "SOL"]]);
  console.log(`Mercado (${mk.from}): 1 USD = R$ ${fmt(mk.usdBrl)} · 1 SOL = US$ ${fmt(mk.solUsd, 2)}\n`);

  const pools: Record<string, any> = cfg.pools ?? (cfg.pool ? { "USDC-BRS": cfg.pool } : {});
  let todo = 0;
  for (const [name, p] of Object.entries(pools)) {
    if (only && only !== name) continue;
    const keys: nora.PoolKeys = {
      programId: new PublicKey(p.programId), pool: new PublicKey(p.pool), pdaAuth: new PublicKey(p.pdaAuth),
      mintA: new PublicKey(p.mintA), mintB: new PublicKey(p.mintB), vaultA: new PublicKey(p.vaultA), vaultB: new PublicKey(p.vaultB),
      lpMint: new PublicKey(p.lpMint), tokenProgramA: new PublicKey(p.tokenProgramA), tokenProgramB: new PublicKey(p.tokenProgramB),
    };
    const [pa, pb] = [usd.get(p.mintA), usd.get(p.mintB)];
    const [sa, sb] = [sym.get(p.mintA) ?? "A", sym.get(p.mintB) ?? "B"];
    if (!pa || !pb) { console.log(`${name}: não sei o preço de um dos tokens, pulando`); continue; }
    const info = await b.info(keys.pool);
    if (!info) { console.log(`${name}: pool não encontrada nesta rede, pulando`); continue; }
    const s = nora.decodePool(info.data);
    const target = pa / pb;
    const plan = planRebalance(s, target);
    const line = `${name}: na pool 1 ${sa} = ${fmt(poolPrice(s))} ${sb}; no mercado, ${fmt(target)} ${sb}`;
    if (!plan) { console.log(`${line}. Já está certo.`); continue; }
    const [inSym, outSym] = plan.aToB ? [sa, sb] : [sb, sa];
    const [inMint, inDec, inProg] = plan.aToB ? [keys.mintA, s.decimalsA, keys.tokenProgramA] : [keys.mintB, s.decimalsB, keys.tokenProgramB];
    const [outDec] = plan.aToB ? [s.decimalsB] : [s.decimalsA];
    const human = (v: bigint, d: number) => fmt(Number(v) / 10 ** d, 4);
    console.log(`${line} (${fmt((plan.before / target - 1) * 100, 1)}%).`);
    console.log(`  swap: ${human(plan.amountIn, inDec)} ${inSym} → ~${human(plan.expectedOut, outDec)} ${outSym}; depois, 1 ${sa} = ${fmt(plan.after)} ${sb}`);
    todo++;
    if (!yes) continue;

    const userA = getAssociatedTokenAddressSync(keys.mintA, me.publicKey, false, keys.tokenProgramA);
    const userB = getAssociatedTokenAddressSync(keys.mintB, me.publicKey, false, keys.tokenProgramB);
    const userIn = plan.aToB ? userA : userB;
    const ixs: TransactionInstruction[] = [
      createAssociatedTokenAccountIdempotentInstruction(me.publicKey, userA, me.publicKey, keys.mintA, keys.tokenProgramA),
      createAssociatedTokenAccountIdempotentInstruction(me.publicKey, userB, me.publicKey, keys.mintB, keys.tokenProgramB),
    ];
    const touchesSol = keys.mintA.equals(NATIVE_MINT) || keys.mintB.equals(NATIVE_MINT);
    if (inMint.equals(NATIVE_MINT)) {
      const lamports = await conn.getBalance(me.publicKey);
      const need = Number(plan.amountIn) + 0.02 * LAMPORTS_PER_SOL;
      if (lamports < need) {
        console.log(`  faltam ${fmt((need - lamports) / LAMPORTS_PER_SOL, 3)} SOL na carteira de deploy: rode \`solana airdrop 2 --url devnet\` (ou use faucet.solana.com) e repita. Pulando.`);
        continue;
      }
      ixs.push(SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: userIn, lamports: plan.amountIn }), createSyncNativeInstruction(userIn));
    } else {
      const acc = await b.info(userIn);
      const have = acc ? acc.data.readBigUInt64LE(64) : 0n;
      if (have < plan.amountIn) {
        const mintInfo = (await b.info(inMint))!.data;
        const auth = mintInfo.readUInt32LE(0) === 1 ? new PublicKey(mintInfo.subarray(4, 36)) : null;
        if (!auth?.equals(me.publicKey)) { console.log(`  esta carteira tem só ${human(have, inDec)} ${inSym} e não é dona do mint. Pulando.`); continue; }
        ixs.push(createMintToInstruction(inMint, userIn, me.publicKey, plan.amountIn - have, [], inProg));
        console.log(`  cunhando ${human(plan.amountIn - have, inDec)} ${inSym} de teste para o swap`);
      }
    }
    ixs.push(nora.swapIx(keys, { user: me.publicKey, userA, userB, aToB: plan.aToB, amountIn: plan.amountIn, minOut: plan.minOut }));
    if (touchesSol) ixs.push(createCloseAccountInstruction(keys.mintA.equals(NATIVE_MINT) ? userA : userB, me.publicKey, me.publicKey)); // devolve o SOL embrulhado
    const sig = await b.send(ixs);
    const after = nora.decodePool((await b.info(keys.pool))!.data);
    console.log(`  feito: ${sig}\n  agora 1 ${sa} = ${fmt(poolPrice(after))} ${sb} (mercado ${fmt(target)})`);
  }
  if (!yes) console.log(todo ? `\nIsto foi só o ensaio. Para fazer os swaps, rode de novo com --yes.` : "\nNada a fazer.");
}

main().catch((e) => { console.error("ERRO:", e.message ?? e); process.exit(1); });
