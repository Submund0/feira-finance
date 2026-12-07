/**
 * Adiciona o SOL na Defeira: pools SOL/USDC e SOL/BRS + stake de SOL.
 * Usa os MESMOS programas já implantados (o programa da pool aceita qualquer par de mints);
 * o SOL entra como wSOL (So111…112), o "SOL embrulhado" do SPL Token.
 *
 * Devnet (depois do deploy.sh):
 *   npx tsx scripts/add-sol.ts --url devnet --config ../devnet.json \
 *     --pool-program <ID_POOL> --stake-program <ID_STAKE> --sol-price 68.69
 * Ensaio local (setup completo + SOL, sem rede):
 *   npx tsx scripts/add-sol.ts --local
 *
 * Opções: --sol-price 68.69 (USDC por SOL)  --brs-price <BRS por SOL; padrão: sol-price × preço atual da pool USDC/BRS>
 *         --sol-per-pool 2   --sol-reward 0.5   --days 30   --fee-bps 30
 */
import { PublicKey, SystemProgram, TransactionInstruction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  NATIVE_MINT, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction, createCloseAccountInstruction, createMintToInstruction,
} from "@solana/spl-token";
import * as fs from "fs";
import * as nora from "../src/nora";
import { Backend } from "../src/backend";
import { arg, makeBackend, setup } from "./setup";

const keysToJson = (k: object) => Object.fromEntries(Object.entries(k).map(([a, v]) => [a, (v as PublicKey).toBase58()]));
const pk = (s: string) => new PublicKey(s);

export async function addSol(b: Backend, cfg: any, file: string) {
  const log = (s: string) => console.log(`[${b.name}] ${s}`);
  const me = b.payer.publicKey;
  const poolProg = pk(cfg.programs.pool), stakeProg = pk(cfg.programs.stake);
  const usdc = pk(cfg.mints.usdc), brs = pk(cfg.mints.brs);
  const tokU = pk(cfg.mints.tokenProgramUsdc), tokB = pk(cfg.mints.tokenProgramBrs);
  if (cfg.pools?.["SOL-USDC"]) throw new Error("As pools de SOL já existem neste config.");

  // Preços: SOL/USDC do argumento; SOL/BRS coerente com a pool USDC/BRS que já existe
  const solPrice = Number(arg("sol-price", "68.69"));
  const usdcBrs = nora.spotPrice(nora.decodePool((await b.info(pk(cfg.pool.pool)))!.data));
  const brsPrice = Number(arg("brs-price", String(solPrice * usdcBrs)));
  const solPerPool = Number(arg("sol-per-pool", "2"));
  const solReward = Number(arg("sol-reward", "0.5"));
  const days = Number(arg("days", "30"));
  const lamports = (x: number) => BigInt(Math.round(x * LAMPORTS_PER_SOL));
  const units = (x: number) => BigInt(Math.round(x * 1e6));

  const need = 2 * solPerPool + solReward + 0.1;
  const have = ((await b.info(me))?.lamports ?? 0) / LAMPORTS_PER_SOL;
  log(`preços: 1 SOL = ${solPrice} USDC = ${brsPrice.toFixed(2)} BRS  (USDC/BRS da pool: ${usdcBrs.toFixed(4)})`);
  log(`SOL necessário: ~${need.toFixed(2)} | saldo: ${have.toFixed(2)}`);
  if (have < need) throw new Error(`Saldo insuficiente: pegue mais SOL de devnet em faucet.solana.com ou use --sol-per-pool menor.`);

  // 1. Embrulha o SOL que vai para as pools e para o fundo de recompensa (wSOL)
  const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, me, true, TOKEN_PROGRAM_ID);
  const toWrap = lamports(2 * solPerPool + solReward);
  await b.send([
    createAssociatedTokenAccountIdempotentInstruction(me, wsol, me, NATIVE_MINT, TOKEN_PROGRAM_ID),
    SystemProgram.transfer({ fromPubkey: me, toPubkey: wsol, lamports: toWrap }),
    createSyncNativeInstruction(wsol, TOKEN_PROGRAM_ID),
  ]);
  log(`embrulhado ${Number(toWrap) / LAMPORTS_PER_SOL} SOL em wSOL`);

  // Tokens de teste para o outro lado das pools (o admin é a autoridade dos mints de teste)
  const myU = getAssociatedTokenAddressSync(usdc, me, true, tokU);
  const myB = getAssociatedTokenAddressSync(brs, me, true, tokB);
  if (cfg.testMints !== false) {
    await b.send([
      createAssociatedTokenAccountIdempotentInstruction(me, myU, me, usdc, tokU),
      createMintToInstruction(usdc, myU, me, units(solPerPool * solPrice * 1.01), [], tokU),
      createAssociatedTokenAccountIdempotentInstruction(me, myB, me, brs, tokB),
      createMintToInstruction(brs, myB, me, units(solPerPool * brsPrice * 1.01), [], tokB),
    ]);
  }

  // 2. Pools SOL/USDC e SOL/BRS (A = SOL, B = o outro)
  const nativeInfo = (await b.info(NATIVE_MINT))!;
  const pools: Record<string, nora.PoolKeys> = {};
  for (const [label, mintB, tok, myAcc, price] of [
    ["SOL-USDC", usdc, tokU, myU, solPrice], ["SOL-BRS", brs, tokB, myB, brsPrice],
  ] as const) {
    const cp = await nora.buildCreatePool({
      programId: poolProg, payer: me, mintA: NATIVE_MINT, mintAInfo: nativeInfo, mintB, mintBInfo: (await b.info(mintB))!,
      feeBps: Number(arg("fee-bps", "30")), rent: b.rent.bind(b),
    });
    await b.send(cp.instructions, cp.signers);
    const lp = getAssociatedTokenAddressSync(cp.keys.lpMint, me, true, TOKEN_PROGRAM_ID);
    const maxA = lamports(solPerPool), maxB = units(solPerPool * price);
    await b.send([
      createAssociatedTokenAccountIdempotentInstruction(me, lp, me, cp.keys.lpMint, TOKEN_PROGRAM_ID),
      nora.addLiquidityIx(cp.keys, { user: me, userA: wsol, userB: myAcc, userLp: lp, maxA, maxB, minLp: 0n }),
    ]);
    const s = nora.decodePool((await b.info(cp.keys.pool))!.data);
    pools[label] = cp.keys;
    log(`pool ${label} ${cp.keys.pool.toBase58()} — ${solPerPool} SOL + ${(Number(s.reserveB) / 1e6).toFixed(2)} → preço ${nora.spotPrice(s).toFixed(4)}`);
  }

  // 3. Stake de SOL, financiado com wSOL
  const cs = await nora.buildCreateStakePool({
    programId: stakeProg, admin: me, mint: NATIVE_MINT, mintInfo: nativeInfo, minStake: lamports(0.01), rent: b.rent.bind(b),
  });
  await b.send(cs.instructions, cs.signers);
  await b.send([nora.fundIx(cs.keys, me, wsol, lamports(solReward), BigInt(days * 86400))]);
  log(`stake SOL ${cs.keys.pool.toBase58()} — ${solReward} SOL em ${days} dias`);

  // 4. Desembrulha o que sobrou de wSOL de volta para SOL
  await b.send([createCloseAccountInstruction(wsol, me, me, [], TOKEN_PROGRAM_ID)]);

  // 5. Atualiza o config (com backup)
  if (fs.existsSync(file)) fs.copyFileSync(file, file + ".bak");
  cfg.mints.sol = NATIVE_MINT.toBase58();
  cfg.mints.tokenProgramSol = TOKEN_PROGRAM_ID.toBase58();
  cfg.pools = { "USDC-BRS": cfg.pool, "SOL-USDC": keysToJson(pools["SOL-USDC"]), "SOL-BRS": keysToJson(pools["SOL-BRS"]) };
  cfg.stake.SOL = keysToJson(cs.keys);
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  log(`config atualizado: ${file} (anterior em ${file}.bak)`);
  return cfg;
}

if (require.main === module) {
  (async () => {
    if (arg("local")) {
      const { b, out } = await setup();
      await addSol(b, out, "local.json");
    } else {
      const { b } = await makeBackend();
      const file = arg("config", "../devnet.json")!;
      await addSol(b, JSON.parse(fs.readFileSync(file, "utf8")), file);
    }
  })().catch((e) => { console.error(e.message ?? e); process.exit(1); });
}
