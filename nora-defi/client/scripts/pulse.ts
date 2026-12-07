/**
 * Pulse ("Sobe ou desce?") na devnet: cria o mercado SOL/USD e roda o keeper.
 *
 *   npx tsx scripts/pulse.ts init   --config ../devnet.json --pulse-program <ID>   [--fee-bps 300 --duration 300 --max-delay 90 --min-bet 1]
 *   npx tsx scripts/pulse.ts keeper --config ../devnet.json      (deixe rodando: abre, trava, liquida e cancela rodadas)
 *   npx tsx scripts/pulse.ts status --config ../devnet.json
 *   npx tsx scripts/pulse.ts pause  --config ../devnet.json [--off]   (pausa/despausa rodadas novas)
 *
 * O keeper não tem poder especial: Start/Lock/Settle/Cancel são permissionless e o programa
 * confere tudo (preço da Pyth, horários, janela). Ele só paga as taxas e o aluguel das rodadas
 * (~0,0018 SOL por rodada de 5 min). O preço vem da conta patrocinada da Pyth (7UVimff…),
 * atualizada pela própria Pyth na devnet — não precisa de chave da Hermes.
 */
import { Connection, PublicKey, clusterApiUrl } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as P from "../src/pulse";
import { RpcBackend, loadKeypair } from "../src/backend";
import { arg } from "./setup";

const cmd = process.argv[2];
const cfgFile = arg("config", "../devnet.json")!;
const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
const url = arg("url", "devnet")!;
if (url.includes("mainnet")) throw new Error("Pulse ainda não vai para mainnet (falta auditoria).");
const conn = new Connection(["devnet", "testnet"].includes(url) ? clusterApiUrl(url as any) : url, "confirmed");
const b = new RpcBackend(conn, loadKeypair(arg("keypair", path.join(os.homedir(), ".config/solana/id.json"))!), Number(arg("priority", "0")));
const pk = (s: string) => new PublicKey(s);
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function keys(): P.PulseKeys {
  const p = cfg.pulse ?? (() => { throw new Error("Sem cfg.pulse: rode `pulse.ts init` antes"); })();
  return { programId: pk(p.program), market: pk(p.market), pdaAuth: pk(p.pdaAuth), mint: pk(p.mint), vault: pk(p.vault),
    treasury: pk(p.treasury), tokenProgram: pk(p.tokenProgram), price: pk(p.price) };
}

async function rounds(k: P.PulseKeys) {
  const accs = await conn.getProgramAccounts(k.programId, { filters: [{ dataSize: P.ROUND_SIZE }, { memcmp: { offset: 8, bytes: k.market.toBase58() } }] });
  return accs.map((a) => ({ pk: a.pubkey, r: P.decodeRound(a.account.data as Buffer) })).sort((x, y) => Number(x.r.id - y.r.id));
}

async function init() {
  if (cfg.pulse) throw new Error("O mercado Pulse já existe neste config.");
  const programId = pk(arg("pulse-program") ?? (() => { throw new Error("--pulse-program é obrigatório"); })());
  if (!(await b.info(programId))?.executable) throw new Error("programa Pulse não encontrado: rode scripts/deploy-pulse.sh");
  const price = await b.info(P.PYTH_SOL_USD_ACCOUNT);
  if (!price) throw new Error("conta de preço da Pyth não encontrada neste cluster");
  const usdc = pk(cfg.mints.usdc), tok = pk(cfg.mints.tokenProgramUsdc);
  const treasury = getAssociatedTokenAddressSync(usdc, b.payer.publicKey, true, tok);
  await b.send([createAssociatedTokenAccountIdempotentInstruction(b.payer.publicKey, treasury, b.payer.publicKey, usdc, tok)]);
  const cm = await P.buildCreateMarket({
    programId, admin: b.payer.publicKey, mint: usdc, tokenProgram: tok, treasury,
    feedIdHex: P.PYTH_SOL_USD_FEED, priceAccount: P.PYTH_SOL_USD_ACCOUNT,
    feeBps: Number(arg("fee-bps", "300")), durationSecs: Number(arg("duration", "300")), maxDelaySecs: Number(arg("max-delay", "90")),
    minBet: BigInt(Math.round(Number(arg("min-bet", "1")) * 1e6)), rent: b.rent.bind(b),
  });
  const sig = await b.send(cm.instructions, cm.signers);
  cfg.pulse = { ...Object.fromEntries(Object.entries(cm.keys).map(([a, v]) => [a, (v as PublicKey).toBase58()])), program: programId.toBase58(), feedId: P.PYTH_SOL_USD_FEED };
  delete cfg.pulse.programId;
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  const p = P.readPythPrice(price);
  log(`mercado Pulse ${cm.keys.market.toBase58()} criado (tx ${sig}); SOL agora US$ ${P.priceToNumber(p.price, p.expo).toFixed(2)}`);
  log(`config salvo em ${cfgFile}. Copie para o app: cd ../defeira-app && npm run sync-config`);
}

async function tick(k: P.PulseKeys) {
  const now = await b.now();
  const m = P.decodeMarket((await b.info(k.market))!.data);
  const priceInfo = await b.info(k.price);
  const py = priceInfo ? P.readPythPrice(priceInfo) : null;
  const pub = py ? BigInt(py.publishTime) : -1n;

  for (const { pk: rk, r } of await rounds(k)) {
    try {
      if (r.status === 0 && now >= r.lockTime) {
        if (pub >= r.lockTime && pub <= r.lockTime + m.maxDelay) {
          await b.send([P.lockIx(k, rk)]);
          log(`#${r.id} travada a US$ ${P.priceToNumber(py!.price, py!.expo).toFixed(4)} (SOBE ${Number(r.up) / 1e6} × DESCE ${Number(r.down) / 1e6})`);
        } else if (now > r.lockTime + m.maxDelay) {
          await b.send([P.cancelIx(k, rk)]); log(`#${r.id} cancelada: o preço não chegou na janela (reembolso integral)`);
        }
      } else if (r.status === 1 && now >= r.closeTime) {
        if (pub >= r.closeTime && pub <= r.closeTime + m.maxDelay && py!.expo === r.expo) {
          await b.send([P.settleIx(k, rk)]);
          const s = P.decodeRound((await b.info(rk))!.data);
          log(`#${r.id} liquidada: ${P.priceToNumber(s.lockPrice, s.expo).toFixed(4)} → ${P.priceToNumber(s.closePrice, s.expo).toFixed(4)} = ${["", "SOBE", "DESCE", "ANULADA"][s.result]}${s.status === 3 ? " (reembolso)" : ""}`);
        } else if (now > r.closeTime + m.maxDelay) {
          await b.send([P.cancelIx(k, rk)]); log(`#${r.id} cancelada: o preço de fechamento não chegou na janela`);
        }
      }
    } catch (e: any) { log(`#${r.id}: ${e.message?.split("\n")[0]}`); }
  }
  if (!m.paused && now >= m.nextOpen) {
    const s = await P.buildStartRound(k, b.payer.publicKey, b.rent.bind(b));
    try { await b.send(s.instructions, [s.round]); log(`#${m.roundCount} aberta (apostas por ${m.duration} s)`); }
    catch (e: any) { log(`abrir rodada: ${e.message?.split("\n")[0]}`); }
  }
}

async function main() {
  if (cmd === "init") return init();
  const k = keys();
  if (cmd === "status") {
    const m = P.decodeMarket((await b.info(k.market))!.data);
    console.log({ market: k.market.toBase58(), feeBps: m.feeBps, duration: m.duration, maxDelay: m.maxDelay, rounds: m.roundCount, paused: m.paused });
    for (const { pk: rk, r } of (await rounds(k)).slice(-6)) console.log(`#${r.id} ${rk.toBase58().slice(0, 8)} ${P.STATUS[r.status]} SOBE ${Number(r.up) / 1e6} DESCE ${Number(r.down) / 1e6}`);
    return;
  }
  if (cmd === "pause") {
    // O Pulse está fora desta versão: pausar impede rodadas NOVAS (resgates continuam sempre liberados)
    const sig = await b.send([P.pauseIx(k, b.payer.publicKey, arg("off") === undefined)]);
    return log(`Pulse ${arg("off") === undefined ? "pausado" : "despausado"} (tx ${sig.slice(0, 16)}…)`);
  }
  if (cmd === "keeper") {
    log(`keeper do Pulse no mercado ${k.market.toBase58()} (Ctrl+C para parar)`);
    for (;;) { try { await tick(k); } catch (e: any) { log(`erro: ${e.message}`); } await sleep(10_000); }
  }
  console.log("uso: pulse.ts init|keeper|status --config ../devnet.json");
}
main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
