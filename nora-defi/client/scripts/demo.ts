/**
 * Demonstração: lê os endereços do setup e faz swap USDC→BRS, stake de BRS e claim,
 * imprimindo o estado das pools.
 *
 * Devnet (depois do setup):  npx tsx scripts/demo.ts --url devnet --config devnet.json
 * Local (faz setup + demo no mesmo processo, com o relógio avançado): npx tsx scripts/demo.ts --local
 *
 * Opções: --swap 10 (USDC)  --stake 50 (BRS)  --slippage-bps 50
 */
import { PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as nora from "../src/nora";
import { Backend, LiteBackend } from "../src/backend";
import { arg, ensureAta, makeBackend, setup } from "./setup";

const pk = (s: string) => new PublicKey(s);
const fmt = (x: bigint, dec = 6) => (Number(x) / 10 ** dec).toLocaleString("pt-BR", { maximumFractionDigits: 6 });

async function demo(b: Backend, cfg: any) {
  const log = (s: string) => console.log(`[${b.name}] ${s}`);
  const tokU = pk(cfg.mints.tokenProgramUsdc), tokB = pk(cfg.mints.tokenProgramBrs);
  const usdc = pk(cfg.mints.usdc), brs = pk(cfg.mints.brs);
  const poolKeys: nora.PoolKeys = Object.fromEntries(Object.entries(cfg.pool).map(([k, v]) => [k, pk(v as string)])) as any;
  const stakeB: nora.StakeKeys = Object.fromEntries(Object.entries(cfg.stake.BRS).map(([k, v]) => [k, pk(v as string)])) as any;
  const me = b.payer.publicKey;
  const myU = await ensureAta(b, usdc, me, tokU);
  const myB = await ensureAta(b, brs, me, tokB);
  const bal = async (a: PublicKey) => (await b.info(a))!.data.readBigUInt64LE(64);

  // ── Swap ──
  const amt = BigInt(Math.round(Number(arg("swap", "10")) * 1e6));
  let s = nora.decodePool((await b.info(poolKeys.pool))!.data);
  const out = nora.quoteSwap(s, true, amt);
  const minOut = nora.withSlippage(out, Number(arg("slippage-bps", "50")));
  const before = await bal(myB);
  await b.send([nora.swapIx(poolKeys, { user: me, userA: myU, userB: myB, aToB: true, amountIn: amt, minOut })]);
  log(`swap ${fmt(amt)} USDC → ${fmt((await bal(myB)) - before)} BRS (cotação ${fmt(out)}, mínimo ${fmt(minOut)})`);
  s = nora.decodePool((await b.info(poolKeys.pool))!.data);
  log(`pool: ${fmt(s.reserveA)} USDC / ${fmt(s.reserveB)} BRS — preço ${nora.spotPrice(s).toFixed(4)}`);

  // ── Stake BRS ──
  const st = BigInt(Math.round(Number(arg("stake", "50")) * 1e6));
  const cp = await nora.buildCreatePosition(stakeB, me, b.rent.bind(b));
  await b.send(cp.instructions, [cp.position]);
  await b.send([nora.stakeIx(stakeB, me, cp.position.publicKey, myB, st)]);
  let sp = nora.decodeStakePool((await b.info(stakeB.pool))!.data);
  log(`stake de ${fmt(st)} BRS — APR atual ${(nora.currentApr(sp, await b.now()) * 100).toFixed(2)}% (posição ${cp.position.publicKey.toBase58()})`);

  if (b instanceof LiteBackend) {
    b.warp(7n * 86400n);
    log("(local) relógio avançado 7 dias");
  } else {
    log("aguardando 20 s para acumular algo...");
    await new Promise(r => setTimeout(r, 20_000));
  }
  sp = nora.decodeStakePool((await b.info(stakeB.pool))!.data);
  const pos = nora.decodePosition((await b.info(cp.position.publicKey))!.data);
  const pend = nora.pendingRewards(sp, pos, await b.now());
  log(`recompensa pendente: ${fmt(pend)} BRS`);
  if (pend > 0n) {
    const b0 = await bal(myB);
    await b.send([nora.claimIx(stakeB, me, cp.position.publicKey, myB)]);
    log(`claim: recebeu ${fmt((await bal(myB)) - b0)} BRS`);
  }
  await b.send([nora.unstakeIx(stakeB, me, cp.position.publicKey, myB, st)]);
  log(`unstake de ${fmt(st)} BRS — principal devolvido`);
}

(async () => {
  try {
    if (arg("local")) {
      const { b, out } = await setup();
      await demo(b, out);
    } else {
      const { b } = await makeBackend();
      await demo(b, JSON.parse(fs.readFileSync(arg("config", "devnet.json")!, "utf8")));
    }
  } catch (e: any) { console.error(e.message ?? e); process.exit(1); }
})();
