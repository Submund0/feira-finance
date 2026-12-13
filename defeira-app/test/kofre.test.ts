/**
 * Testa o nora_kofre.so real (NoraDefi/Kofre.lean) com src/lib/kofre.ts no LiteSVM:
 * depósito, saque parcial por um terceiro, saque total, réplica, assinatura falsa, contas trocadas,
 * chave de outro cofre, bump trocado, contas repetidas, teto de trabalho, custo (CU) e tamanho da transação.
 *   SO_DIR=/caminho/build npx tsx test/kofre.test.ts
 */
import "../src/polyfills";
import { AccountMeta, ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, MINT_SIZE, createInitializeMint2Instruction, createMintToInstruction,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
} from "../src/lib/token";
import * as fs from "fs";
import * as path from "path";
import * as K from "../src/lib/kofre";
import { LiteSVM, FailedTransactionMetadata, errText } from "./svm";
import { fileURLToPath } from "url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SO_DIR = process.env.SO_DIR ?? path.join(__dirname, "..", "..", "nora-defi", "build");
const U = 1_000_000n;
let passed = 0;
const ok = (c: boolean, m: string) => { if (!c) { console.error("  [FALHOU] " + m); process.exit(1); } passed++; console.log("  [OK] " + m); };

const svm = new LiteSVM();
const admin = (await Keypair.generate()), user = (await Keypair.generate()), relayer = (await Keypair.generate()), thief = (await Keypair.generate());
for (const k of [admin, user, relayer, thief]) svm.airdrop(k.publicKey, 50_000_000_000n);
const rent = (n: number) => Number(svm.minimumBalanceForRentExemption(BigInt(n)));
const bal = (ta: PublicKey) => { const a = svm.getAccount(ta); return a ? Buffer.from(a.data).readBigUInt64LE(64) : 0n; };
const exists = (pk: PublicKey) => !!svm.getAccount(pk);

async function send(ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) {
  svm.expireBlockhash();
  const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
  await tx.sign(payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey)));
  const size = (await tx.serialize({ requireAllSignatures: true, verifySignatures: false })).length;
  const r = await svm.sendTransaction(tx);
  if (r instanceof FailedTransactionMetadata) return { ok: false, err: errText(r.err()), logs: r.meta().logs(), cu: Number(r.meta().computeUnitsConsumed()), size };
  return { ok: true, cu: Number(r.computeUnitsConsumed()), size, logs: r.logs() };
}
const must = async (ixs: TransactionInstruction[], signers: Keypair[], payer: Keypair) => {
  const r = await send(ixs, signers, payer);
  if (!r.ok) { console.error((r as any).err, (r as any).logs?.slice(-8)); throw new Error("tx falhou"); }
  return r;
};
/** Motivo da recusa, em português, a partir do log (para mostrar que caiu na checagem certa). */
const why = (r: { ok: boolean; logs?: string[] }) => {
  const l = (r.logs ?? []).join("\n");
  if (/Tokenkeg\w* failed: custom program error: 0x4$/m.test(l)) return "o token recusou: dono errado";
  const kof = (r.logs ?? []).find((x) => /custom program error: 0x[1-4]$/.test(x) && !/Tokenkeg/.test(x));
  if (kof?.endsWith("0x1")) return "contas repetidas";
  if (kof?.endsWith("0x2")) return "acima do teto de passos";
  if (kof?.endsWith("0x3")) return "raiz não bate";
  if (kof?.endsWith("0x4")) return "falha no hash";
  if (/arithmetic overflow/i.test(l)) return "cofre sem saldo para esse valor";
  if (/0x4\b|owner does not match/i.test(l)) return "o token recusou: dono errado";
  if (/unauthorized signer|signer privilege escalated|Could not create program address/i.test(l)) return "PDA errado";
  if (/exceeded CUs|computational budget exceeded/i.test(l)) return "SEM CU";
  return (r.logs ?? []).filter((x) => /failed/.test(x)).slice(-1)[0]?.slice(0, 90) ?? "?";
};

(async () => {
  const kofreId = (await Keypair.generate()).publicKey;
  svm.addProgram(kofreId, fs.readFileSync(path.join(SO_DIR, "nora_kofre.so")));
  const mkMint = async (dec: number) => {
    const m = (await Keypair.generate());
    await must([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, lamports: rent(MINT_SIZE), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
      createInitializeMint2Instruction(m.publicKey, dec, admin.publicKey, null, TOKEN_PROGRAM_ID)], [m], admin);
    return m.publicKey;
  };
  const ata = async (mint: PublicKey, owner: PublicKey, amt = 0n) => {
    const a = getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID);
    const ixs = [createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, a, owner, mint, TOKEN_PROGRAM_ID)];
    if (amt) ixs.push(createMintToInstruction(mint, a, admin.publicKey, amt, [], TOKEN_PROGRAM_ID));
    await must(ixs, [], admin); return a;
  };
  const usdc = await mkMint(6), brs = await mkMint(6);
  const userUsdc = await ata(usdc, user.publicKey, 1_000n * U), userBrs = await ata(brs, user.publicKey, 1_000n * U);
  const thiefUsdc = await ata(usdc, thief.publicKey);
  const seed = K.newSeed();
  const V = (mint: PublicKey, n: number, s = seed) => K.vaultOf(kofreId, s, mint, n, TOKEN_PROGRAM_ID);
  const deposit = (mint: PublicKey, n: number, amt: bigint, s = seed) =>
    must(K.depositIxs({ programId: kofreId, seed: s, mint, index: n, tokenProgram: TOKEN_PROGRAM_ID,
      from: mint.equals(usdc) ? userUsdc : userBrs, owner: user.publicKey, amount: amt, decimals: 6 }), [], user);
  const plan = (mint: PublicKey, n: number, amount: bigint, dst: PublicKey, extra: { seed?: Uint8Array; salt?: bigint; maxIters?: number } = {}) =>
    K.planWithdraw({ programId: kofreId, seed: extra.seed ?? seed, index: n, mint, tokenProgram: TOKEN_PROGRAM_ID, dst, amount, salt: extra.salt, maxIters: extra.maxIters });
  const withdraw = (pl: K.WithdrawPlan, payer: Keypair = user, ix?: TransactionInstruction) =>
    send(K.withdrawIxs(pl, payer.publicKey, TOKEN_PROGRAM_ID).map((x) => (x === pl.ix && ix ? ix : x)), [], payer);
  const bare = (ix: TransactionInstruction, payer: Keypair = thief) => send([ComputeBudgetProgram.setComputeUnitLimit({ units: K.KOFRE.CU }), ix], [], payer);
  /** Sal que cabe no teto para uma mensagem qualquer (o ladrão também precisa disso para chegar à checagem da raiz). */
  const grind = (root: Uint8Array, vaultTok: PublicKey, dst: PublicKey, change: PublicKey, amount: bigint, mint = usdc) => {
    let s = 1n;
    while (K.itersOf(K.digitsOf(K.messageDigest(kofreId, root, mint, vaultTok, dst, change, amount, s))) > K.KOFRE.MAX_ITERS) s++;
    return s;
  };
  const tamper = (pl: K.WithdrawPlan, f: { data?: (d: Buffer) => void; keys?: (k: AccountMeta[]) => void }) => {
    const data = Buffer.from(pl.ix.data); f.data?.(data);
    const keys = pl.ix.keys.map((k) => ({ ...k })); f.keys?.(keys);
    return new TransactionInstruction({ programId: pl.ix.programId, keys, data });
  };
  const cus: number[] = [];

  console.log("\n== Chaves ==");
  {
    const r0 = K.rootOf(seed, usdc, 0), r0b = K.rootOf(seed, brs, 0), r1 = K.rootOf(seed, usdc, 1);
    ok(r0.length === 32 && !K.bytesEq(r0, r0b) && !K.bytesEq(r0, r1), "Cada token e cada número de chave têm raiz própria (USDC nº0 ≠ BRS nº0 ≠ USDC nº1)");
    const digits = K.digitsOf(K.messageDigest(kofreId, r0, usdc, V(usdc, 0).ata, userUsdc, V(usdc, 1).ata, 5n, 9n));
    const sig = K.signDigits(seed, usdc, 0, digits);
    ok(sig.length === 624 && K.verifySig(r0, digits, sig), "Assinatura de 26 elos × 24 bytes (624 bytes) confere com a raiz");
    const bad = Uint8Array.from(sig); bad[7] ^= 1;
    ok(!K.verifySig(r0, digits, bad), "Um bit trocado na assinatura e ela não confere mais");
    const words = K.seedToWords(seed);
    const back = K.seedFromInput(words.map((w, i) => `${i + 1}. ${w.toUpperCase()}`).join("\n"));
    let wrong = false; try { const w2 = [...words]; [w2[0], w2[1]] = [w2[1], w2[0]]; K.seedFromInput(w2.join(" ")); } catch { wrong = true; }
    ok(words.length === 24 && K.bytesEq(back, seed) && K.bytesEq(K.seedFromInput(K.seedToHex(seed)), seed) && (wrong || words[0] === words[1]),
      "A chave vira 24 palavras em português e volta igual (com números e maiúsculas); duas palavras trocadas são detectadas");
  }

  console.log("\n== Depósito e saque parcial ==");
  const v0 = V(usdc, 0), v1 = V(usdc, 1), v2 = V(usdc, 2), v3 = V(usdc, 3);
  await deposit(usdc, 0, 100n * U);
  ok(bal(v0.ata) === 100n * U && bal(userUsdc) === 900n * U, "Depósito: 100 USDC na conta de token do PDA ['kofr', raiz nº0] (um envio comum de token)");

  const p0 = plan(usdc, 0, 30n * U, userUsdc);
  ok(p0.iters <= K.KOFRE.MAX_ITERS && p0.ix.data.length === K.KOFRE.IX_SIZE, `Plano de saque: ${p0.iters} passos de hash (teto ${K.KOFRE.MAX_ITERS}), sal achado em ${p0.tries} tentativa(s), 674 bytes de dados`);
  {
    const rec = K.recoverPlan({ programId: kofreId, seed, mint: usdc, index: 0, data: p0.ix.data, keys: p0.ix.keys.map((k) => k.pubkey) });
    ok(!!rec && rec.genuine && rec.amount === 30n * U && rec.dst.equals(userUsdc) && rec.change.equals(v1.ata), "Recuperar o plano a partir dos bytes enviados: é desta semente, 30 USDC para o usuário, troco para o cofre nº1");
  }
  const r0 = await withdraw(p0, relayer);
  if (!r0.ok) console.error((r0 as any).err, (r0 as any).logs?.slice(-10));
  cus.push(r0.cu);
  ok(r0.ok && bal(userUsdc) === 930n * U && bal(v0.ata) === 0n && bal(v1.ata) === 70n * U,
    `Saque enviado por um terceiro que só paga a taxa: 30 → usuário, 70 → cofre nº1, cofre nº0 zerado (${r0.cu.toLocaleString("pt-BR")} CU, ${r0.size} bytes)`);

  console.log("\n== Ataques ==");
  {
    const r = await withdraw(p0, thief);
    ok(!r.ok && bal(v1.ata) === 70n * U && bal(userUsdc) === 930n * U && why(r) === "cofre sem saldo para esse valor", `Réplica do mesmo saque: falha e nada mexe (${why(r)})`);
  }
  const p1 = plan(usdc, 1, 20n * U, userUsdc);
  const intact = () => bal(v1.ata) === 70n * U && bal(thiefUsdc) === 0n && bal(userUsdc) === 930n * U;
  {
    const r = await withdraw(p1, thief, tamper(p1, { data: (d) => { d[50 + 300] ^= 1; } }));
    ok(!r.ok && intact() && why(r) === "raiz não bate", `Assinatura com 1 bit trocado: recusada (${why(r)})`);
  }
  {
    let amt = 70n * U;
    while (K.itersOf(K.digitsOf(K.messageDigest(kofreId, v1.root, usdc, v1.ata, userUsdc, v2.ata, amt, p1.salt))) > K.KOFRE.MAX_ITERS) amt++;
    const r = await withdraw(p1, thief, tamper(p1, { data: (d) => d.writeBigUInt64LE(amt, 34) }));
    ok(!r.ok && intact() && why(r) === "raiz não bate", `Mesma assinatura com o valor trocado (20 → ${Number(amt) / 1e6}): recusada (${why(r)})`);
  }
  {
    let s2 = p1.salt + 1n;
    while (K.itersOf(K.digitsOf(K.messageDigest(kofreId, v1.root, usdc, v1.ata, userUsdc, v2.ata, p1.amount, s2))) > K.KOFRE.MAX_ITERS) s2++;
    const r = await withdraw(p1, thief, tamper(p1, { data: (d) => d.writeBigUInt64LE(s2, 42) }));
    ok(!r.ok && intact() && why(r) === "raiz não bate", `Mesma assinatura com outro sal: recusada (${why(r)})`);
  }
  {
    const salt = grind(v1.root, v1.ata, thiefUsdc, v2.ata, p1.amount);
    const r = await withdraw(p1, thief, tamper(p1, { keys: (k) => { k[3].pubkey = thiefUsdc; }, data: (d) => d.writeBigUInt64LE(salt, 42) }));
    ok(!r.ok && intact() && why(r) === "raiz não bate", `Front-run trocando o destino pela conta do ladrão: recusado (${why(r)})`);
  }
  {
    const salt = grind(v1.root, v1.ata, userUsdc, thiefUsdc, p1.amount);
    const r = await withdraw(p1, thief, tamper(p1, { keys: (k) => { k[4].pubkey = thiefUsdc; }, data: (d) => d.writeBigUInt64LE(salt, 42) }));
    ok(!r.ok && intact() && why(r) === "raiz não bate", `Front-run trocando o troco pela conta do ladrão: recusado (${why(r)})`);
  }
  {
    const digits = K.digitsOf(K.messageDigest(kofreId, v1.root, usdc, v1.ata, userUsdc, v2.ata, p1.amount, p1.salt));
    const other = K.signDigits(seed, usdc, 9, digits); // mesma semente, chave nº9
    const r = await withdraw(p1, thief, tamper(p1, { data: (d) => d.set(other, 50) }));
    ok(!r.ok && intact() && why(r) === "raiz não bate", `Assinatura certa da mensagem, mas feita pela chave nº9 (outro cofre da mesma semente): recusada (${why(r)})`);
  }
  {
    const fake = K.newSeed();
    const salt = grind(v1.root, v1.ata, thiefUsdc, v2.ata, 70n * U);
    const digits = K.digitsOf(K.messageDigest(kofreId, v1.root, usdc, v1.ata, thiefUsdc, v2.ata, 70n * U, salt));
    const sig = K.signDigits(fake, usdc, 1, digits);
    const r = await withdraw(p1, thief, tamper(p1, { data: (d) => { d.writeBigUInt64LE(70n * U, 34); d.writeBigUInt64LE(salt, 42); d.set(sig, 50); }, keys: (k) => { k[3].pubkey = thiefUsdc; } }));
    ok(!r.ok && intact() && why(r) === "raiz não bate", `Ladrão assina com a própria semente fingindo a raiz do cofre nº1: recusado (${why(r)})`);
  }
  {
    // O ladrão monta um cofre dele e tenta usar a assinatura dele com o PDA/conta do cofre nº1
    const fake = K.newSeed(), fv = K.vaultOf(kofreId, fake, usdc, 0, TOKEN_PROGRAM_ID), fv1 = K.vaultOf(kofreId, fake, usdc, 1, TOKEN_PROGRAM_ID);
    const salt = grind(fv.root, v1.ata, thiefUsdc, fv1.ata, 70n * U);
    const digits = K.digitsOf(K.messageDigest(kofreId, fv.root, usdc, v1.ata, thiefUsdc, fv1.ata, 70n * U, salt));
    const sig = K.signDigits(fake, usdc, 0, digits);
    const data = Buffer.concat([Buffer.from([1, fv.bump]), Buffer.from(fv.root), Buffer.alloc(16), Buffer.from(sig)]);
    data.writeBigUInt64LE(70n * U, 34); data.writeBigUInt64LE(salt, 42);
    const ix = new TransactionInstruction({ programId: kofreId, data, keys: [
      { pubkey: fv.pda, isSigner: false, isWritable: false }, { pubkey: usdc, isSigner: false, isWritable: false },
      { pubkey: v1.ata, isSigner: false, isWritable: true }, { pubkey: thiefUsdc, isSigner: false, isWritable: true },
      { pubkey: fv1.ata, isSigner: false, isWritable: true }, { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false } ] });
    const r = await bare(ix);
    ok(!r.ok && intact() && why(r) === "o token recusou: dono errado", `Assinatura válida do cofre do ladrão apontando para a conta do cofre nº1: passa no hash, mas o token recusa (${why(r)})`);
  }
  {
    const other = [255, 254, 253, 252].find((b) => b !== p1.ix.data[1])!;
    const r = await withdraw(p1, thief, tamper(p1, { data: (d) => { d[1] = other; } }));
    ok(!r.ok && intact() && why(r) !== "SEM CU", `Bump trocado: recusado (${why(r)})`);
  }
  {
    await deposit(brs, 0, 50n * U);
    const vb0 = V(brs, 0), vb1 = V(brs, 1);
    const salt = grind(v1.root, vb0.ata, userBrs, vb1.ata, p1.amount, brs);
    const r = await bare(tamper(p1, { keys: (k) => { k[1].pubkey = brs; k[2].pubkey = vb0.ata; k[3].pubkey = userBrs; k[4].pubkey = vb1.ata; }, data: (d) => d.writeBigUInt64LE(salt, 42) }));
    ok(!r.ok && intact() && bal(vb0.ata) === 50n * U && why(r) === "raiz não bate", `Assinatura do cofre de USDC usada no cofre de BRS: recusada (${why(r)})`);
  }
  {
    const r = await bare(tamper(p1, { keys: (k) => { k[4].pubkey = k[3].pubkey; } }));
    ok(!r.ok && intact() && why(r) === "contas repetidas", `Destino e troco na mesma conta: recusado (${why(r)})`);
  }

  console.log("\n== Saques válidos que sobram ==");
  {
    // O app guarda o plano como texto (localStorage) e reenvia a partir dele: tem de ser a MESMA transação
    const saved = JSON.parse(JSON.stringify(K.savePlan(p1, user.publicKey))) as K.SavedPlan;
    const p1r = K.loadPlan(saved);
    const same = Buffer.from(p1r.ix.data).equals(Buffer.from(p1.ix.data)) && p1r.nextPda.equals(p1.nextPda) && p1r.change.equals(p1.change)
      && p1r.ix.keys.every((k, i) => k.pubkey.equals(p1.ix.keys[i].pubkey) && k.isWritable === p1.ix.keys[i].isWritable && k.isSigner === p1.ix.keys[i].isSigner);
    ok(same && saved.dstOwner === user.publicKey.toBase58(), "Plano salvo como texto e lido de volta: mesmos bytes, mesmas contas, mesmo troco (é o que o botão \"Enviar de novo\" usa)");
    const r = await withdraw(p1r, user);
    if (!r.ok) console.error((r as any).err, (r as any).logs?.slice(-10));
    cus.push(r.cu);
    ok(r.ok && bal(userUsdc) === 950n * U && bal(v1.ata) === 0n && bal(v2.ata) === 50n * U,
      `Depois de todos os ataques, o saque verdadeiro do cofre nº1 (reenviado a partir do plano salvo) passa: 20 → usuário, 50 → cofre nº2 (${r.cu.toLocaleString("pt-BR")} CU)`);
  }
  {
    // Alguém deposita 1 centavo no cofre nº2 antes do saque "tudo": o troco vai para o cofre nº3
    const p2 = plan(usdc, 2, 50n * U, userUsdc);
    await must([createMintToInstruction(usdc, v2.ata, admin.publicKey, 10_000n, [], TOKEN_PROGRAM_ID)], [], admin);
    const r = await withdraw(p2, relayer);
    cus.push(r.cu);
    ok(r.ok && bal(userUsdc) === 1000n * U && bal(v2.ata) === 0n && bal(v3.ata) === 10_000n,
      "Saque de tudo com 1 centavo depositado por terceiro no meio do caminho: 50 → usuário, o centavo vai ao cofre nº3 (a conta do troco é criada no mesmo envio)");
  }
  {
    // Saque com destino novo (conta criada no mesmo envio) e sem troco
    const friend = (await Keypair.generate()).publicKey;
    const friendUsdc = getAssociatedTokenAddressSync(usdc, friend, true, TOKEN_PROGRAM_ID);
    const p3 = plan(usdc, 3, 10_000n, friendUsdc);
    const r = await send(K.withdrawIxs(p3, user.publicKey, TOKEN_PROGRAM_ID, friend), [], user);
    cus.push(r.cu);
    ok(r.ok && bal(friendUsdc) === 10_000n && bal(v3.ata) === 0n && r.size <= 1232,
      `Saque para uma carteira nova (cria a conta dela no mesmo envio): ${r.size} de 1232 bytes`);
  }

  console.log("\n== Teto de trabalho e custo ==");
  {
    const s2 = K.newSeed();
    await deposit(usdc, 0, 10n * U, s2);
    let salt = 0n, pl = plan(usdc, 0, 1n * U, userUsdc, { seed: s2, salt, maxIters: 1e9 });
    while (pl.iters <= K.KOFRE.MAX_ITERS) { salt++; pl = plan(usdc, 0, 1n * U, userUsdc, { seed: s2, salt, maxIters: 1e9 }); }
    const r = await withdraw(pl, user);
    ok(!r.ok && bal(V(usdc, 0, s2).ata) === 10n * U && why(r) === "acima do teto de passos", `Assinatura válida mas com ${pl.iters} passos de hash (acima de ${K.KOFRE.MAX_ITERS}): recusada antes de gastar o hash (${r.cu.toLocaleString("pt-BR")} CU)`);
  }
  {
    // Provado em Lean (work_eq/work_cap): passos = 255·⌊c/256⌋ + 510, e com o teto o pior caso é 2805.
    let tries = 0, worst = 0;
    const N = 40;
    const seen = new Set<number>();
    for (let i = 0; i < N; i++) { const pl = plan(usdc, 50 + i, BigInt(i + 1) * U, userUsdc); tries += pl.tries; worst = Math.max(worst, pl.iters); seen.add(pl.iters); }
    ok([...seen].every((x) => (x - 510) % 255 === 0) && worst <= 2805,
      `${N} planos: passos sempre da forma 255·k + 510 (${[...seen].sort().join(", ")}), pior caso ${worst} ≤ 2805; o sal sai em média em ${(tries / N).toFixed(1)} tentativas (1 hash cada)`);
  }
  {
    const s3 = K.newSeed();
    await deposit(usdc, 0, 10n * U, s3);
    let pl = plan(usdc, 0, 1n * U, userUsdc, { seed: s3 });
    while (pl.iters !== 2805) pl = plan(usdc, 0, 1n * U, userUsdc, { seed: s3 });
    const r = await withdraw(pl, user);
    if (!r.ok) console.error((r as any).err, (r as any).logs?.slice(-10));
    cus.push(r.cu);
    const prog = Number(((r.logs ?? []).find((x) => x.includes(kofreId.toBase58()) && /consumed/.test(x)) ?? "").match(/consumed (\d+)/)?.[1] ?? 0);
    ok(r.ok && r.cu < K.KOFRE.CU, `Pior caso (2805 passos): ${prog.toLocaleString("pt-BR")} CU no cofre, ${r.cu.toLocaleString("pt-BR")} CU na transação inteira (limite pedido ${K.KOFRE.CU.toLocaleString("pt-BR")}; teto da rede 1.400.000)`);
  }
  console.log(`\n  CU dos saques: ${cus.map((c) => c.toLocaleString("pt-BR")).join(" · ")}`);
  console.log(`\n${passed} verificações passaram.`);
})().catch((e) => { console.error(e); process.exit(1); });
