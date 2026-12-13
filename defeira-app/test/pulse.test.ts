/**
 * Testa o nora_pulse.so real com src/lib/pulse.ts, usando uma conta PriceUpdateV2 da Pyth
 * simulada com o MESMO layout lido na devnet (134 bytes, dono rec5EK…).
 *   SO_DIR=/caminho/build npx tsx test/pulse.test.ts
 */
import "../src/polyfills";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, MINT_SIZE, createInitializeMint2Instruction, createMintToInstruction,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
} from "../src/lib/token";
import * as fs from "fs";
import * as path from "path";
import * as P from "../src/lib/pulse";
import { LiteSVM, Clock, FailedTransactionMetadata, errText } from "./svm";
// @ts-expect-error módulo JS do servidor
import * as KP from "../server/pulse.mjs";
import { fileURLToPath } from "url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SO_DIR = process.env.SO_DIR ?? path.join(__dirname, "..", "..", "nora-defi", "build");
const U = 1_000_000n;
let passed = 0;
const ok = (c: boolean, m: string) => { if (!c) { console.error("  [FALHOU] " + m); process.exit(1); } passed++; console.log("  [OK] " + m); };

const svm = new LiteSVM();
const admin = (await Keypair.generate());
svm.airdrop(admin.publicKey, 100_000_000_000n);
const rent = (n: number) => Number(svm.minimumBalanceForRentExemption(BigInt(n)));
const data = (pk: PublicKey) => Buffer.from(svm.getAccount(pk)!.data);
const bal = (ta: PublicKey) => { const a = svm.getAccount(ta); return a ? Buffer.from(a.data).readBigUInt64LE(64) : 0n; };
let T = 1_800_000_000n;
const setTime = (t: bigint) => { T = t; const c = svm.getClock(); svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, t)); };

async function send(ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) {
  svm.expireBlockhash();
  const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
  await tx.sign(payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey)));
  const r = await svm.sendTransaction(tx);
  if (r instanceof FailedTransactionMetadata) return { ok: false, err: errText(r.err()), logs: r.meta().logs() };
  return { ok: true, cu: Number(r.computeUnitsConsumed()) };
}
const must = async (ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) => {
  const r = await send(ixs, signers, payer);
  if (!r.ok) { console.error((r as any).err, (r as any).logs?.slice(-8)); throw new Error("tx falhou"); }
  return r;
};

/** Conta PriceUpdateV2 igual à da devnet (134 bytes). */
function setPrice(pk: PublicKey, opts: { price: bigint; publish: bigint; feed?: string; owner?: PublicKey; verif?: number; disc?: string; expo?: number }) {
  const d = Buffer.alloc(134);
  Buffer.from(opts.disc ?? "22f123639d7ef4cd", "hex").copy(d, 0);
  d[40] = opts.verif ?? 1;
  Buffer.from(opts.feed ?? P.PYTH_SOL_USD_FEED, "hex").copy(d, 41);
  d.writeBigInt64LE(opts.price, 73);
  d.writeBigUInt64LE(1_000_000n, 81);
  d.writeInt32LE(opts.expo ?? -8, 89);
  d.writeBigInt64LE(opts.publish, 93);
  d.writeBigInt64LE(opts.publish - 1n, 101);
  svm.setAccount(pk, { data: d, owner: opts.owner ?? P.PYTH_RECEIVER, lamports: 10_000_000n });
}

(async () => {
  const progId = (await Keypair.generate()).publicKey;
  svm.addProgram(progId, fs.readFileSync(path.join(SO_DIR, "nora_pulse.so")));
  setTime(T);
  const usdc = (await Keypair.generate());
  await must([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: usdc.publicKey, lamports: rent(MINT_SIZE), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
    createInitializeMint2Instruction(usdc.publicKey, 6, admin.publicKey, null, TOKEN_PROGRAM_ID)], [usdc], admin);
  const ata = async (owner: PublicKey, amt = 0n) => {
    const a = getAssociatedTokenAddressSync(usdc.publicKey, owner, true, TOKEN_PROGRAM_ID);
    const ixs = [createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, a, owner, usdc.publicKey, TOKEN_PROGRAM_ID)];
    if (amt) ixs.push(createMintToInstruction(usdc.publicKey, a, admin.publicKey, amt, [], TOKEN_PROGRAM_ID));
    await must(ixs, [], admin); return a;
  };
  const treasury = await ata(admin.publicKey);
  const priceAcc = P.PYTH_SOL_USD_ACCOUNT;
  setPrice(priceAcc, { price: 6_700_000_000n, publish: T - 5n });

  console.log("\n== Pulse: mercado ==");
  const cm = await P.buildCreateMarket({ programId: progId, admin: admin.publicKey, mint: usdc.publicKey, tokenProgram: TOKEN_PROGRAM_ID, treasury,
    feedIdHex: P.PYTH_SOL_USD_FEED, priceAccount: priceAcc, feeBps: 300, durationSecs: 300, maxDelaySecs: 90, minBet: 1n * U, rent });
  await must(cm.instructions, cm.signers, admin);
  const k = cm.keys;
  const m = P.decodeMarket(data(k.market));
  ok(m.feedId === P.PYTH_SOL_USD_FEED && m.duration === 300n && m.feeBps === 300, "InitMarket: feed SOL/USD, rodadas de 5 min, taxa 3% (sobre os perdedores)");

  // Rodada 1
  const s1 = await P.buildStartRound(k, admin.publicKey, rent);
  await must(s1.instructions, [s1.round], admin);
  const R1 = s1.round.publicKey;
  let rd = P.decodeRound(data(R1));
  ok(rd.lockTime === T + 300n && rd.closeTime === T + 600n, "StartRound: apostas até +5 min, resultado em +10 min");
  const s1b = await P.buildStartRound(k, admin.publicKey, rent);
  ok(!(await send(s1b.instructions, [s1b.round], admin)).ok, "não abre outra rodada antes da atual travar");

  // Apostadores
  const users = [(await Keypair.generate()), (await Keypair.generate()), (await Keypair.generate()), (await Keypair.generate())];
  users.forEach((u) => svm.airdrop(u.publicKey, 2_000_000_000n));
  const accs: PublicKey[] = [];
  for (const u of users) accs.push(await ata(u.publicKey, 1000n * U)); // em sequência: cada envio renova o blockhash
  const bet = async (i: number, round: PublicKey, side: number, amt: bigint) => {
    const b = await P.buildBet(k, users[i].publicKey, round, accs[i], side, amt, rent);
    const r = await send(b.instructions, [users[i], b.ticket], users[i]);
    return { r, ticket: b.ticket.publicKey };
  };
  const tA = await bet(0, R1, P.UP, 100n * U);
  const tB = await bet(1, R1, P.DOWN, 50n * U);
  const tC = await bet(2, R1, P.UP, 50n * U);
  ok(tA.r.ok && tB.r.ok && tC.r.ok, `apostas: A 100 SOBE, B 50 DESCE, C 50 SOBE (${(tA.r as any).cu} CUs com criação do bilhete)`);
  ok(!(await bet(3, R1, P.UP, U / 2n)).r.ok, "rejeita aposta abaixo do mínimo (1 USDC)");
  ok(!(await bet(3, R1, 3, 5n * U)).r.ok, "rejeita lado inválido");

  console.log("\n== Pulse: oráculo e ataques ==");
  setTime(T + 299n);
  ok(!(await send([P.lockIx(k, R1)], [], admin)).ok, "Lock antes do lockTime é rejeitado");
  setTime(T + 1n);
  ok(!(await bet(3, R1, P.DOWN, 10n * U)).r.ok, "rejeita aposta depois do lockTime");
  const lockT = rd.lockTime;
  setPrice(priceAcc, { price: 6_700_000_000n, publish: lockT - 1n });
  ok(!(await send([P.lockIx(k, R1)], [], admin)).ok, "rejeita preço publicado ANTES do lockTime (preço velho)");
  const fake = (await Keypair.generate()).publicKey;
  setPrice(fake, { price: 6_700_000_000n, publish: lockT + 3n, owner: (await Keypair.generate()).publicKey });
  ok(!(await send([P.lockIx(k, R1, fake)], [], admin)).ok, "rejeita conta de preço que não é da Pyth (dono falso)");
  setPrice(fake, { price: 6_700_000_000n, publish: lockT + 3n, feed: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43" });
  ok(!(await send([P.lockIx(k, R1, fake)], [], admin)).ok, "rejeita preço de outro ativo (feed BTC no mercado SOL)");
  setPrice(fake, { price: 6_700_000_000n, publish: lockT + 3n, verif: 0 });
  ok(!(await send([P.lockIx(k, R1, fake)], [], admin)).ok, "rejeita atualização com verificação parcial (não Full)");
  setPrice(fake, { price: 6_700_000_000n, publish: lockT + 3n, disc: "0000000000000000" });
  ok(!(await send([P.lockIx(k, R1, fake)], [], admin)).ok, "rejeita conta com discriminador errado");
  setPrice(priceAcc, { price: 6_700_000_000n, publish: lockT + 91n });
  ok(!(await send([P.lockIx(k, R1)], [], admin)).ok, "rejeita preço depois da janela (lockTime + 90 s)");
  const compat = (await Keypair.generate()).publicKey;
  setPrice(compat, { price: 6_700_000_000n, publish: lockT + 10n, owner: new PublicKey("rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp") });
  let r = await send([P.lockIx(k, R1, compat)], [], admin);
  rd = P.decodeRound(data(R1));
  ok(r.ok && rd.status === 1 && rd.lockPrice === 6_700_000_000n, `Lock com preço US$ 67,00 do receiver Pyth Core Compatible (${(r as any).cu} CUs)`);
  ok(!(await send([P.lockIx(k, R1)], [], admin)).ok, "não trava duas vezes");

  // A rodada 2 abre exatamente quando a 1 trava (esteira)
  const s2 = await P.buildStartRound(k, admin.publicKey, rent);
  ok((await send(s2.instructions, [s2.round], admin)).ok, "rodada 2 abre enquanto a 1 está travada");
  const R2 = s2.round.publicKey;
  const t2 = await bet(3, R2, P.UP, 20n * U); // rodada 2: só um lado aposta

  // Liquidação da rodada 1
  setTime(rd.closeTime - 1n);
  setPrice(priceAcc, { price: 6_800_000_000n, publish: rd.closeTime - 1n });
  ok(!(await send([P.settleIx(k, R1)], [], admin)).ok, "Settle antes do closeTime é rejeitado");
  setTime(rd.closeTime + 4n);
  setPrice(priceAcc, { price: 6_800_000_000n, publish: rd.closeTime + 2n, expo: -6 });
  ok(!(await send([P.settleIx(k, R1)], [], admin)).ok, "rejeita preço com expoente diferente do de abertura");
  setPrice(priceAcc, { price: 6_800_000_000n, publish: rd.closeTime + 2n });
  const tr0 = bal(treasury);
  r = await send([P.settleIx(k, R1)], [], admin);
  rd = P.decodeRound(data(R1));
  ok(r.ok && rd.status === 2 && rd.result === P.UP, `Settle: US$ 67,00 → 68,00 = SOBE (${(r as any).cu} CUs)`);
  ok(rd.fee === 1_500_000n && bal(treasury) - tr0 === 1_500_000n && rd.pool === 198_500_000n,
    "taxa = 3% dos 50 perdedores = 1,50 USDC para a tesouraria; pote = 198,50");

  console.log("\n== Pulse: prêmios ==");
  const claim = (i: number, round: PublicKey, ticket: PublicKey, who = i) =>
    send([P.claimIx(k, users[who].publicKey, round, ticket, accs[who])], [users[who]], users[who]);
  const a0 = bal(accs[0]), c0 = bal(accs[2]);
  ok((await claim(0, R1, tA.ticket)).ok && (await claim(2, R1, tC.ticket)).ok, "vencedores A e C resgatam");
  const gotA = bal(accs[0]) - a0, gotC = bal(accs[2]) - c0;
  const qA = P.quoteClaim(rd, { side: P.UP, claimed: false, owner: users[0].publicKey, round: R1, amount: 100n * U });
  ok(gotA === qA && gotA === 132_333_333n && gotC === 66_166_666n, `A recebe ${Number(gotA) / 1e6} (apostou 100), C recebe ${Number(gotC) / 1e6} (apostou 50) — igual à prévia do app`);
  ok(gotA + gotC <= rd.pool, "soma dos prêmios ≤ pote (payouts_le_pool na prática)");
  ok(gotA >= 100n * U && gotC >= 50n * U, "nenhum vencedor recebe menos que apostou (winner_never_loses)");
  ok(!(await claim(0, R1, tA.ticket)).ok, "bilhete não paga duas vezes");
  ok(!(await claim(1, R1, tB.ticket)).ok, "perdedor (B) não recebe nada");
  ok(!(await claim(3, R1, tA.ticket, 3)).ok, "outra carteira não resgata o bilhete de A");

  console.log("\n== Pulse: anulações e reembolsos ==");
  // Rodada 2: só um lado apostou → reembolso integral, sem taxa
  ok(t2.r.ok, "aposta na rodada 2 enquanto a 1 corre");
  rd = P.decodeRound(data(R2));
  setTime(rd.lockTime + 1n);
  setPrice(priceAcc, { price: 6_800_000_000n, publish: rd.lockTime });
  await must([P.lockIx(k, R2)], [], admin);
  setTime(rd.closeTime + 1n);
  setPrice(priceAcc, { price: 6_900_000_000n, publish: rd.closeTime });
  await must([P.settleIx(k, R2)], [], admin);
  const d0 = bal(accs[3]);
  ok(P.decodeRound(data(R2)).status === 3 && (await claim(3, R2, t2.ticket)).ok && bal(accs[3]) - d0 === 20n * U,
    "rodada com um lado só: anulada e reembolso integral de 20 USDC, sem taxa");

  // Rodada 3: preço igual → anulada
  const s3 = await P.buildStartRound(k, admin.publicKey, rent);
  await must(s3.instructions, [s3.round], admin);
  const R3 = s3.round.publicKey;
  const t3a = await bet(0, R3, P.UP, 10n * U), t3b = await bet(1, R3, P.DOWN, 10n * U);
  rd = P.decodeRound(data(R3));
  setTime(rd.lockTime + 1n); setPrice(priceAcc, { price: 6_900_000_000n, publish: rd.lockTime }); await must([P.lockIx(k, R3)], [], admin);
  setTime(rd.closeTime + 1n); setPrice(priceAcc, { price: 6_900_000_000n, publish: rd.closeTime }); await must([P.settleIx(k, R3)], [], admin);
  ok(P.decodeRound(data(R3)).result === P.VOID && (await claim(0, R3, t3a.ticket)).ok && (await claim(1, R3, t3b.ticket)).ok, "preço igual na abertura e no fechamento: anulada, os dois são reembolsados");

  // Rodada 4: oráculo não chega → qualquer um cancela depois da janela
  const s4 = await P.buildStartRound(k, admin.publicKey, rent);
  await must(s4.instructions, [s4.round], admin);
  const R4 = s4.round.publicKey;
  const t4 = await bet(2, R4, P.DOWN, 7n * U);
  rd = P.decodeRound(data(R4));
  setTime(rd.lockTime + 50n);
  ok(!(await send([P.cancelIx(k, R4)], [], users[3])).ok, "ninguém cancela uma rodada saudável (ainda dentro da janela do oráculo)");
  setTime(rd.lockTime + 91n);
  const e0 = bal(accs[2]);
  ok((await send([P.cancelIx(k, R4)], [], users[3])).ok && (await claim(2, R4, t4.ticket)).ok && bal(accs[2]) - e0 === 7n * U,
    "oráculo atrasou: qualquer um cancela e o apostador recebe os 7 USDC de volta");

  // Pausa: só o admin, e só bloqueia rodadas novas
  ok(!(await send([P.pauseIx(k, users[0].publicKey, true)], [], users[0])).ok, "só o admin pausa o mercado");
  await must([P.pauseIx(k, admin.publicKey, true)], [], admin);
  const s5 = await P.buildStartRound(k, admin.publicKey, rent);
  ok(!(await send(s5.instructions, [s5.round], admin)).ok, "pausado: não abre rodada nova (saques continuam livres)");

  // Conservação: o que sobra no vault é só poeira de arredondamento das rodadas liquidadas
  ok(bal(k.vault) <= 2n, `vault termina com ${bal(k.vault)} unidade(s): todo o resto foi pago ou reembolsado`);

  console.log("\n== Pulse: keeper sob demanda do servidor (server/pulse.mjs) ==");
  await must([P.pauseIx(k, admin.publicKey, false)], [], admin);
  const cfgP = { program: progId.toBase58(), market: k.market.toBase58(), price: priceAcc.toBase58(), pdaAuth: k.pdaAuth.toBase58(), mint: k.mint.toBase58(),
    vault: k.vault.toBase58(), treasury: k.treasury.toBase58(), tokenProgram: k.tokenProgram.toBase58(), feedId: P.PYTH_SOL_USD_FEED };
  const keeper = (await Keypair.generate());
  svm.airdrop(keeper.publicKey, 1_000_000_000n);
  const known: PublicKey[] = [];
  const tick = async () => {
    const mm = KP.decodeMarket(data(k.market));
    const rs = known.map((key) => ({ key, r: KP.decodeRound(data(key)) })).filter((x) => x.r.status <= 1);
    const plan = KP.planPulse(mm, rs, KP.readPyth(data(priceAcc)), T);
    const done: string[] = [];
    for (const a of plan.actions) if ((await send([KP.pulseIx(cfgP, a.kind, a.key)], [], keeper)).ok) done.push(a.kind);
    if (plan.start) {
      const round = (await Keypair.generate());
      const r = await send([SystemProgram.createAccount({ fromPubkey: keeper.publicKey, newAccountPubkey: round.publicKey, lamports: rent(P.ROUND_SIZE), space: P.ROUND_SIZE, programId: progId }),
        KP.pulseIx(cfgP, "start", round.publicKey, keeper.publicKey)], [round], keeper);
      if (r.ok) { known.push(round.publicKey); done.push("start"); }
    }
    return done;
  };
  let d = await tick();
  const K1 = known[0];
  ok(d.includes("start") && P.decodeRound(data(K1)).status === 0, "1ª visita à página: o servidor abre a rodada (sem robô ligado)");
  ok(await (await tick()).length === 0, "visita logo depois: nada a fazer, não abre rodada duplicada");
  const kA = await bet(0, K1, P.UP, 20n * U), kB = await bet(1, K1, P.DOWN, 10n * U);
  ok(kA.r.ok && kB.r.ok, "apostas na rodada aberta pelo servidor");
  let kr = P.decodeRound(data(K1));
  setTime(kr.lockTime + 20n); setPrice(priceAcc, { price: 6_000_000_000n, publish: kr.lockTime + 10n });
  d = await tick();
  ok(d.includes("lock") && d.includes("start") && P.decodeRound(data(K1)).status === 1 && known.length === 2, "na hora: trava o preço da Pyth e já abre a próxima rodada");
  setTime(kr.closeTime + 15n); setPrice(priceAcc, { price: 6_100_000_000n, publish: kr.closeTime + 5n });
  d = await tick();
  kr = P.decodeRound(data(K1));
  const ka0 = bal(accs[0]);
  ok(d.includes("settle") && kr.status === 2 && kr.result === P.UP && (await claim(0, K1, kA.ticket)).ok && bal(accs[0]) > ka0 + 20n * U,
    "na hora do resultado: liquida pela Pyth (SOBE ganhou) e o vencedor resgata");
  // Ninguém olhou a página por um tempo: as rodadas vencidas são canceladas (reembolso) e abre uma nova
  const K2 = known[1];
  const kC = await bet(2, K2, P.DOWN, 5n * U);
  setTime(T + 2_000n);
  d = await tick();
  const kc0 = bal(accs[2]);
  ok(d.includes("cancel") && P.decodeRound(data(K2)).status === 3 && d.includes("start") && (await claim(2, K2, kC.ticket)).ok && bal(accs[2]) - kc0 === 5n * U,
    "página parada: na volta, a rodada vencida é cancelada (reembolso integral) e uma nova abre");
  await must([P.pauseIx(k, admin.publicKey, true)], [], admin);
  setTime(T + 2_000n);
  ok(KP.planPulse(KP.decodeMarket(data(k.market)), [], null, T + 100_000n).start === false, "Pulse pausado: o servidor não abre rodada nova");

  console.log(`\n${passed} verificações do Pulse passaram.`);
})();
