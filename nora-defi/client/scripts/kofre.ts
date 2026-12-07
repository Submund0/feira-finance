/**
 * Kofre (cofre pós-quântico, nora_kofre) na devnet. O programa não tem estado global: basta publicar.
 *
 *   npx tsx scripts/kofre.ts register --config ../devnet.json --kofre-program <ID>   (grava no config)
 *   npx tsx scripts/kofre.ts smoke    --config ../devnet.json [--amount 1]          (teste de fumaça)
 *   npx tsx scripts/kofre.ts status   --config ../devnet.json
 *
 * O teste de fumaça usa um cofre descartável (frase aleatória): guarda tUSDC, tira tudo de volta com a
 * assinatura Winternitz e simula uma assinatura falsa, que tem de ser recusada.
 */
import { ComputeBudgetProgram, Connection, PublicKey, Transaction, TransactionInstruction, clusterApiUrl } from "@solana/web3.js";
import { createMintToInstruction, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as K from "../src/kofre";
import { RpcBackend, loadKeypair } from "../src/backend";
import { arg } from "./setup";

const cmd = process.argv[2];
const cfgFile = arg("config", "../devnet.json")!;
const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
const url = arg("url", "devnet")!;
if (url.includes("mainnet")) throw new Error("O Kofre não vai para mainnet sem auditoria externa.");
const conn = new Connection(["devnet", "testnet"].includes(url) ? clusterApiUrl(url as any) : url, "confirmed");
const b = new RpcBackend(conn, loadKeypair(arg("keypair", path.join(os.homedir(), ".config/solana/id.json"))!), Number(arg("priority", "0")));
const me = b.payer.publicKey;
const link = (kind: "tx" | "address", x: string) => `https://explorer.solana.com/${kind}/${x}?cluster=devnet`;

async function register() {
  const id = arg("kofre-program");
  if (!id) throw new Error("--kofre-program é obrigatório");
  const programId = new PublicKey(id);
  const info = await b.info(programId);
  if (!info?.executable) throw new Error("programa do Kofre não encontrado: rode scripts/deploy-kofre.sh");
  cfg.kofre = { program: programId.toBase58() };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + "\n");
  console.log(`Kofre registrado em ${cfgFile}: ${programId.toBase58()}`);
}

async function status() {
  if (!cfg.kofre) return console.log("Kofre ainda não registrado neste config.");
  const programId = new PublicKey(cfg.kofre.program);
  const info = await b.info(programId);
  console.log(`Kofre: ${programId.toBase58()} · ${info?.executable ? "publicado" : "NÃO encontrado"}\n${link("address", programId.toBase58())}`);
}

async function tokenBal(ata: PublicKey) {
  const a = await b.info(ata);
  return a ? Buffer.from(a.data).readBigUInt64LE(64) : 0n;
}

async function smoke() {
  if (!cfg.kofre) throw new Error("registre o Kofre antes (register)");
  const programId = new PublicKey(cfg.kofre.program);
  const mint = new PublicKey(cfg.mints.usdc), tp = new PublicKey(cfg.mints.tokenProgramUsdc);
  const amount = BigInt(Math.round(Number(arg("amount", "1")) * 1e6));
  const myAta = getAssociatedTokenAddressSync(mint, me, false, tp);
  if ((await tokenBal(myAta)) < amount) {
    if (!cfg.testMints) throw new Error("sem tUSDC suficiente na carteira do deploy");
    await b.send([createAssociatedTokenAccountIdempotentInstruction(me, myAta, me, mint, tp), createMintToInstruction(mint, myAta, me, amount, [], tp)]);
  }
  const seed = K.newSeed(); // cofre descartável
  const v0 = K.vaultOf(programId, seed, mint, 0, tp);
  console.log(`\n== Kofre: teste de fumaça (${Number(amount) / 1e6} tUSDC)`);

  const before = await tokenBal(myAta);
  const s1 = await b.send(K.depositIxs({ programId, seed, mint, index: 0, tokenProgram: tp, from: myAta, owner: me, amount, decimals: 6 }));
  console.log(`  depósito no cofre nº0 (${v0.ata.toBase58()}): ${link("tx", s1)}`);
  if ((await tokenBal(v0.ata)) !== amount) throw new Error("o depósito não chegou ao cofre");

  // assinatura falsa (1 bit trocado): só simula, tem de ser recusada com o erro 0x3 (raiz não bate)
  const plan = K.planWithdraw({ programId, seed, index: 0, mint, tokenProgram: tp, dst: myAta, amount });
  {
    const data = Buffer.from(plan.ix.data); data[50 + 100] ^= 1;
    const bad = new TransactionInstruction({ programId, keys: plan.ix.keys, data });
    const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: K.KOFRE.CU }),
      createAssociatedTokenAccountIdempotentInstruction(me, plan.change, plan.nextPda, mint, tp), bad);
    tx.feePayer = me; tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash; tx.sign(b.payer);
    const sim = await conn.simulateTransaction(tx);
    const refused = !!sim.value.err && (sim.value.logs ?? []).some((l) => /custom program error: 0x3/.test(l));
    console.log(`  assinatura falsa (simulada): ${refused ? "recusada pelo contrato (raiz não bate)" : "ATENÇÃO: não foi recusada como esperado"}`);
    if (!refused) throw new Error("a assinatura falsa não foi recusada: " + JSON.stringify(sim.value.err));
  }

  const s2 = await b.send(K.withdrawIxs(plan, me, tp));
  const tx2 = await conn.getTransaction(s2, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  const prog = (tx2?.meta?.logMessages ?? []).map((l) => new RegExp(`Program ${programId.toBase58()} consumed (\\d+)`).exec(l)?.[1]).find(Boolean);
  console.log(`  saque com assinatura Winternitz (${plan.iters} hashes, sal em ${plan.tries} tentativa(s)): ${link("tx", s2)}`);
  console.log(`  custo: ${Number(prog ?? 0).toLocaleString("pt-BR")} CU no Kofre, ${Number(tx2?.meta?.computeUnitsConsumed ?? 0).toLocaleString("pt-BR")} CU na transação`);
  const after = await tokenBal(myAta), left = await tokenBal(v0.ata);
  if (left !== 0n || after !== before) throw new Error(`saldos inesperados: cofre ${left}, carteira ${after} (antes ${before})`);
  console.log("  OK: o dinheiro voltou inteiro e o cofre nº0 ficou vazio.\n");
}

(async () => {
  if (cmd === "register") await register();
  else if (cmd === "status") await status();
  else if (cmd === "smoke") await smoke();
  else console.log("uso: kofre.ts register|status|smoke --config ../devnet.json");
})().catch((e) => { console.error("ERRO:", e.message ?? e); process.exit(1); });
