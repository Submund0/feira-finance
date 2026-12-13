/**
 * Testa o nora_guardiao.so real (NoraDefi/Guardiao.lean) com src/lib/guardiao.ts no LiteSVM, usando o
 * instalador de programas de verdade (BPF Upgradeable Loader): publica um contrato, entrega a chave-mestra
 * ao Guardião e troca o código só com a assinatura pós-quântica. Mais os ataques.
 *   SO_DIR=/caminho/build npx tsx test/guardiao.test.ts
 */
import "../src/polyfills";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
import * as K from "../src/lib/kofre";
import * as G from "../src/lib/guardiao";
import { LiteSVM, Clock, FailedTransactionMetadata, errText } from "./svm";
import { sha256 } from "@noble/hashes/sha2.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SO_DIR = process.env.SO_DIR ?? path.join(ROOT, "..", "nora-defi", "build");
let passed = 0;
const ok = (c: boolean, m: string) => { if (!c) { console.error("  [FALHOU] " + m); process.exit(1); } passed++; console.log("  [OK] " + m); };

const svm = new LiteSVM();
const admin = (await Keypair.generate()), payer = (await Keypair.generate()), thief = (await Keypair.generate()), heir = (await Keypair.generate());
for (const k of [admin, payer, thief, heir]) svm.airdrop(k.publicKey, 1_000_000_000_000n);
const rent = (n: number) => Number(svm.minimumBalanceForRentExemption(BigInt(n)));
const nextSlot = () => { const c = svm.getClock(); svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, c.unixTimestamp + 1n)); };

async function send(ixs: TransactionInstruction[], signers: Keypair[] = [], feePayer: Keypair = payer) {
  svm.expireBlockhash();
  const tx = new Transaction({ feePayer: feePayer.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
  await tx.sign(feePayer, ...signers.filter((s) => !s.publicKey.equals(feePayer.publicKey)));
  const size = (await tx.serialize({ requireAllSignatures: true, verifySignatures: false })).length;
  const r = await svm.sendTransaction(tx);
  if (r instanceof FailedTransactionMetadata) return { ok: false, err: errText(r.err()), logs: r.meta().logs() as string[], cu: 0, size };
  return { ok: true, cu: Number(r.computeUnitsConsumed()), size, logs: r.logs() as string[] };
}
const must = async (ixs: TransactionInstruction[], signers: Keypair[] = [], feePayer: Keypair = payer) => {
  const r = await send(ixs, signers, feePayer);
  if (!r.ok) { console.error(r.err, r.logs?.slice(-10)); throw new Error("tx falhou"); }
  return r;
};
const why = (r: { logs?: string[] }) => {
  const l = (r.logs ?? []).join("\n");
  const m = (r.logs ?? []).map((x) => /Program (\w+) failed: (.*)$/.exec(x)).filter(Boolean).pop();
  if (/custom program error: 0x3$/m.test(l)) return "assinatura não confere com a chave atual";
  if (/custom program error: 0x2$/m.test(l)) return "acima do teto de passos";
  if (/custom program error: 0xa$/m.test(l)) return "estado errado";
  if (/custom program error: 0xb$/m.test(l)) return "não é o instalador";
  if (/custom program error: 0xc$/m.test(l)) return "buffer inválido";
  if (/Incorrect authority provided|IncorrectAuthority|incorrect authority/i.test(l)) return "o instalador recusou: dono errado";
  if (/Program not upgradeable|not upgradeable|Immutable/i.test(l)) return "o instalador recusou: contrato travado";
  if (/missing required signature/i.test(l)) return "falta assinatura";
  return m ? `${m[2]}`.slice(0, 80) : "?";
};
const cu = ComputeBudgetProgram.setComputeUnitLimit({ units: G.GUARD.CU });

(async () => {
  const gId = (await Keypair.generate()).publicKey;
  svm.addProgram(gId, fs.readFileSync(path.join(SO_DIR, "nora_guardiao.so")));
  const v1 = fs.readFileSync(path.join(SO_DIR, "nora_kofre.so"));
  const v2 = fs.readFileSync(path.join(SO_DIR, "nora_spot.so"));
  const v3 = fs.readFileSync(path.join(SO_DIR, "nora_guardiao.so"));
  const evil = fs.readFileSync(path.join(SO_DIR, "nora_pool.so"));
  const maxLen = 2 * Math.max(v1.length, v2.length, v3.length, evil.length);

  /** Buffer de código com o dono `authority` (como o `solana program write-buffer`). */
  async function makeBuffer(code: Uint8Array, authority: Keypair) {
    const buf = (await Keypair.generate());
    await must([SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: buf.publicKey, lamports: rent(G.BUFFER_HEADER + code.length), space: G.BUFFER_HEADER + code.length, programId: G.LOADER_V3 }),
      G.loader.initializeBuffer(buf.publicKey, authority.publicKey)], [buf]);
    for (let off = 0; off < code.length; off += 900) await must([G.loader.write(buf.publicKey, authority.publicKey, off, code.subarray(off, off + 900))], [authority]);
    return buf.publicKey;
  }
  const codeOf = (program: PublicKey) => G.decodeProgramData(svm.getAccount(G.programDataOf(program))!.data);
  const runs = (program: PublicKey, code: Uint8Array) => Buffer.from(codeOf(program).code.subarray(0, code.length)).equals(Buffer.from(code));

  console.log("\n== Contrato publicado do jeito comum (chave-mestra Ed25519) ==");
  const prog = (await Keypair.generate());
  {
    const buf = await makeBuffer(v1, admin);
    await must([SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: prog.publicKey, lamports: rent(36), space: 36, programId: G.LOADER_V3 }),
      G.loader.deploy(payer.publicKey, prog.publicKey, buf, admin.publicKey, maxLen)], [prog, admin]);
    nextSlot();
  }
  ok(codeOf(prog.publicKey).authority?.equals(admin.publicKey) === true && runs(prog.publicKey, v1), "Contrato publicado pelo instalador da Solana, com a carteira de deploy como chave-mestra");

  console.log("\n== Guardião ==");
  const state = (await Keypair.generate()), seed = K.newSeed();
  const [pda] = G.guardPda(gId, state.publicKey);
  await must(G.initIxs({ programId: gId, payer: payer.publicKey, state: state.publicKey, seed, lamports: rent(G.GUARD.STATE_SIZE) }), [state]);
  let st = G.decodeGuard(svm.getAccount(state.publicKey)!.data);
  ok(st.init && st.seq === 0 && K.bytesEq(st.root, G.guardRoot(seed, state.publicKey, 0)), "Guardião iniciado com a raiz da chave nº 0");
  {
    const r = await send([new TransactionInstruction({ programId: gId, keys: [{ pubkey: state.publicKey, isSigner: true, isWritable: true }], data: Buffer.concat([Buffer.from([0]), Buffer.alloc(32, 7)]) })], [state]);
    ok(!r.ok && why(r) === "estado errado", `Iniciar de novo (trocar a raiz): recusado (${why(r)})`);
  }
  {
    const s2 = (await Keypair.generate());
    await must([SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: s2.publicKey, lamports: rent(96), space: 96, programId: gId })], [s2]);
    const r = await send([new TransactionInstruction({ programId: gId, keys: [{ pubkey: s2.publicKey, isSigner: false, isWritable: true }], data: Buffer.concat([Buffer.from([0]), Buffer.alloc(32, 9)]) })], [], thief);
    ok(!r.ok, `Iniciar um estado criado por outra pessoa sem a assinatura dele: recusado (${why(r)})`);
  }
  await must([G.loader.setAuthority(G.programDataOf(prog.publicKey), admin.publicKey, pda)], [admin]);
  ok(codeOf(prog.publicKey).authority?.equals(pda) === true, "A chave-mestra do contrato passou para o PDA do Guardião");

  console.log("\n== A carteira de deploy perdeu o poder ==");
  {
    const buf = await makeBuffer(evil, admin);
    const r = await send([G.loader.upgrade(prog.publicKey, buf, admin.publicKey, admin.publicKey)], [admin]);
    ok(!r.ok && runs(prog.publicKey, v1), `A carteira de deploy (ou quem roubar a chave dela) tenta trocar o código: recusado (${why(r)})`);
  }

  console.log("\n== Atualização com a assinatura pós-quântica ==");
  const buf2 = await makeBuffer(v2, admin);
  await must([G.loader.setAuthority(buf2, admin.publicKey, pda)], [admin]);
  const up0 = G.upgradeIx({ programId: gId, state: state.publicKey, seed, seq: 0, program: prog.publicKey, buffer: buf2, spill: payer.publicKey, code: v2 });
  {
    const r = await send([cu, up0.ix]);
    if (!r.ok) console.error(r.err, r.logs?.slice(-12));
    nextSlot();
    st = G.decodeGuard(svm.getAccount(state.publicKey)!.data);
    ok(r.ok && runs(prog.publicKey, v2) && st.seq === 1 && K.bytesEq(st.root, G.guardRoot(seed, state.publicKey, 1)) && K.bytesEq(st.last, up0.digest),
      `Ordem nº 0 assinada (${up0.iters} hashes): código trocado, ordem nº 1, chave nova em vigor (${r.cu.toLocaleString("pt-BR")} CU, ${r.size} de 1232 bytes)`);
  }

  console.log("\n== Ataques ==");
  const buf3 = await makeBuffer(v3, admin);
  await must([G.loader.setAuthority(buf3, admin.publicKey, pda)], [admin]);
  const thiefBuf = await makeBuffer(evil, thief);
  await must([G.loader.setAuthority(thiefBuf, thief.publicKey, pda)], [thief]);
  const up1 = G.upgradeIx({ programId: gId, state: state.publicKey, seed, seq: 1, program: prog.publicKey, buffer: buf3, spill: payer.publicKey, code: v3 });
  const tamper = (f: { data?: (d: Buffer) => void; keys?: (k: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[]) => void }) => {
    const data = Buffer.from(up1.ix.data); f.data?.(data);
    const keys = up1.ix.keys.map((k) => ({ ...k })); f.keys?.(keys);
    return new TransactionInstruction({ programId: gId, keys, data });
  };
  /** O ladrão escolhe um sal que caiba no teto para a mensagem adulterada (senão cai antes, no teto). */
  const grind = (buffer: PublicKey, spill: PublicKey, code: Uint8Array, next: Uint8Array) => {
    let salt = 1n;
    while (K.itersOf(K.digitsOf(G.upgradeDigest({ programId: gId, state: state.publicKey, seq: 1 }, prog.publicKey, buffer, spill, sha256(code), next, salt))) > K.KOFRE.MAX_ITERS) salt++;
    return salt;
  };
  const intact = () => runs(prog.publicKey, v2) && G.decodeGuard(svm.getAccount(state.publicKey)!.data).seq === 1;
  {
    const salt = grind(thiefBuf, payer.publicKey, evil, up1.nextRoot);
    const r = await send([cu, tamper({ keys: (k) => { k[4].pubkey = thiefBuf; }, data: (d) => d.writeBigUInt64LE(salt, 2) })], [], thief);
    ok(!r.ok && intact() && why(r) === "assinatura não confere com a chave atual", `Assinatura verdadeira, mas trocando o buffer pelo código do ladrão: recusado (${why(r)})`);
  }
  {
    const salt = grind(buf3, thief.publicKey, v3, up1.nextRoot);
    const r = await send([cu, tamper({ keys: (k) => { k[5].pubkey = thief.publicKey; }, data: (d) => d.writeBigUInt64LE(salt, 2) })], [], thief);
    ok(!r.ok && intact() && why(r) === "assinatura não confere com a chave atual", `Desviar o SOL do buffer (spill) para o ladrão: recusado (${why(r)})`);
  }
  {
    const fake = G.guardRoot(K.newSeed(), state.publicKey, 2);
    const salt = grind(buf3, payer.publicKey, v3, fake);
    const r = await send([cu, tamper({ data: (d) => { d.set(fake, 10); d.writeBigUInt64LE(salt, 2); } })], [], thief);
    ok(!r.ok && intact() && why(r) === "assinatura não confere com a chave atual", `Trocar a próxima chave (nextRoot) pela do ladrão: recusado (${why(r)})`);
  }
  {
    const old = G.upgradeIx({ programId: gId, state: state.publicKey, seed, seq: 1, keyIndex: 0, program: prog.publicKey, buffer: thiefBuf, spill: thief.publicKey, code: evil });
    const r = await send([cu, old.ix], [], thief);
    ok(!r.ok && intact() && why(r) === "assinatura não confere com a chave atual", `Chave nº 0 (já usada, como se tivesse vazado) assinando outra ordem: recusada (${why(r)})`);
  }
  {
    const ahead = G.upgradeIx({ programId: gId, state: state.publicKey, seed, seq: 1, keyIndex: 7, program: prog.publicKey, buffer: thiefBuf, spill: thief.publicKey, code: evil });
    const r = await send([cu, ahead.ix], [], thief);
    ok(!r.ok && intact() && why(r) === "assinatura não confere com a chave atual", `Chave de outro número (nº 7) da mesma semente assinando agora: recusada (${why(r)})`);
  }
  {
    const tState = (await Keypair.generate()), tSeed = K.newSeed();
    await must(G.initIxs({ programId: gId, payer: thief.publicKey, state: tState.publicKey, seed: tSeed, lamports: rent(96) }), [tState], thief);
    const [tPda] = G.guardPda(gId, tState.publicKey);
    const tBuf = await makeBuffer(evil, thief);
    await must([G.loader.setAuthority(tBuf, thief.publicKey, tPda)], [thief]);
    const t = G.upgradeIx({ programId: gId, state: tState.publicKey, seed: tSeed, seq: 0, program: prog.publicKey, buffer: tBuf, spill: thief.publicKey, code: evil });
    const r = await send([cu, t.ix], [], thief);
    ok(!r.ok && intact(), `O ladrão cria o próprio Guardião e assina certinho para o nosso contrato: o instalador recusa, o dono é outro (${why(r)})`);
  }
  {
    const r = await send([cu, tamper({ keys: (k) => { k[8].pubkey = SystemProgram.programId; } })], [], thief);
    ok(!r.ok && intact() && why(r) === "não é o instalador", `Conta falsa no lugar do instalador: recusada (${why(r)})`);
  }
  {
    let salt = 0n, hi = G.upgradeIx({ programId: gId, state: state.publicKey, seed, seq: 1, program: prog.publicKey, buffer: buf3, spill: payer.publicKey, code: v3, salt, maxIters: 1e9 });
    while (hi.iters <= K.KOFRE.MAX_ITERS) { salt++; hi = G.upgradeIx({ programId: gId, state: state.publicKey, seed, seq: 1, program: prog.publicKey, buffer: buf3, spill: payer.publicKey, code: v3, salt, maxIters: 1e9 }); }
    const r = await send([cu, hi.ix]);
    ok(!r.ok && intact() && why(r) === "acima do teto de passos", `Assinatura válida pedindo ${hi.iters} hashes: recusada antes do trabalho (${why(r)})`);
  }
  {
    const r = await send([cu, up1.ix], [], thief);
    nextSlot();
    st = G.decodeGuard(svm.getAccount(state.publicKey)!.data);
    ok(r.ok && runs(prog.publicKey, v3) && st.seq === 2, `Depois de tudo isso, a ordem nº 1 verdadeira passa (enviada por qualquer um, ${r.cu.toLocaleString("pt-BR")} CU)`);
  }

  console.log("\n== Trocar a semente, passar o contrato adiante e travar ==");
  const seed2 = K.newSeed();
  {
    const rot = G.rotateIx({ programId: gId, state: state.publicKey, seed, seq: 2, nextSeed: seed2 });
    const r = await send([cu, rot.ix]);
    st = G.decodeGuard(svm.getAccount(state.publicKey)!.data);
    ok(r.ok && st.seq === 3 && K.bytesEq(st.root, G.guardRoot(seed2, state.publicKey, 3)), `Ordem nº 2: a chave passa para uma semente nova (${r.cu.toLocaleString("pt-BR")} CU)`);
  }
  {
    const old = G.setAuthorityIx({ programId: gId, state: state.publicKey, seed, seq: 3, program: prog.publicKey, newAuthority: thief.publicKey });
    const r = await send([cu, old.ix], [], thief);
    ok(!r.ok && codeOf(prog.publicKey).authority?.equals(pda) === true, `A semente antiga não manda mais: recusada (${why(r)})`);
  }
  {
    const h = G.setAuthorityIx({ programId: gId, state: state.publicKey, seed: seed2, seq: 3, program: prog.publicKey, newAuthority: heir.publicKey });
    const r = await send([cu, h.ix]);
    ok(r.ok && codeOf(prog.publicKey).authority?.equals(heir.publicKey) === true, `Ordem nº 3 (semente nova): a chave-mestra do contrato passa para outro dono (${r.cu.toLocaleString("pt-BR")} CU)`);
    await must([G.loader.setAuthority(G.programDataOf(prog.publicKey), heir.publicKey, pda)], [heir]);
  }
  {
    const fin = G.setAuthorityIx({ programId: gId, state: state.publicKey, seed: seed2, seq: 4, program: prog.publicKey, newAuthority: null });
    const r = await send([cu, fin.ix]);
    ok(r.ok && codeOf(prog.publicKey).authority === null, "Ordem nº 4: contrato travado para sempre (ninguém troca mais o código)");
  }
  {
    const buf = await makeBuffer(evil, admin);
    await must([G.loader.setAuthority(buf, admin.publicKey, pda)], [admin]);
    const u = G.upgradeIx({ programId: gId, state: state.publicKey, seed: seed2, seq: 5, program: prog.publicKey, buffer: buf, spill: payer.publicKey, code: evil });
    const r = await send([cu, u.ix]);
    ok(!r.ok && runs(prog.publicKey, v3), `Depois de travado, nem uma ordem válida do Guardião troca o código (${why(r)})`);
  }
  console.log("\n== O Guardião se governa (nem a carteira de deploy troca o Guardião) ==");
  {
    // um segundo Guardião, publicado pelo instalador, cuja chave-mestra é o PDA dele mesmo
    const g2 = (await Keypair.generate());
    const buf = await makeBuffer(v3, admin);
    await must([SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: g2.publicKey, lamports: rent(36), space: 36, programId: G.LOADER_V3 }),
      G.loader.deploy(payer.publicKey, g2.publicKey, buf, admin.publicKey, maxLen)], [g2, admin]);
    nextSlot();
    const st2 = (await Keypair.generate()), seed3 = K.newSeed();
    await must(G.initIxs({ programId: g2.publicKey, payer: payer.publicKey, state: st2.publicKey, seed: seed3, lamports: rent(96) }), [st2]);
    const [pda2] = G.guardPda(g2.publicKey, st2.publicKey);
    await must([G.loader.setAuthority(G.programDataOf(g2.publicKey), admin.publicKey, pda2)], [admin]);
    const evilBuf = await makeBuffer(evil, admin);
    const r0 = await send([G.loader.upgrade(g2.publicKey, evilBuf, admin.publicKey, admin.publicKey)], [admin]);
    ok(!r0.ok && runs(g2.publicKey, v3), `A carteira de deploy tenta trocar o próprio Guardião: recusado (${why(r0)})`);
    const newBuf = await makeBuffer(v3, admin);
    await must([G.loader.setAuthority(newBuf, admin.publicKey, pda2)], [admin]);
    const self = G.upgradeIx({ programId: g2.publicKey, state: st2.publicKey, seed: seed3, seq: 0, program: g2.publicKey, buffer: newBuf, spill: payer.publicKey, code: v3 });
    const r = await send([cu, self.ix]);
    if (!r.ok) console.log("   (auto-atualização recusada pelo instalador:", why(r), ")");
    nextSlot();
    const st2d = G.decodeGuard(svm.getAccount(st2.publicKey)!.data);
    ok(r.ok ? st2d.seq === 1 && runs(g2.publicKey, v3) : runs(g2.publicKey, v3),
      r.ok ? `O Guardião troca o próprio código com uma ordem pós-quântica (${r.cu.toLocaleString("pt-BR")} CU): ele se governa sozinho`
           : "O Guardião não consegue trocar o próprio código: na rede, ele tem de ser travado para sempre");
  }
  console.log("\n== Código novo maior que o espaço reservado (o deploy comum não deixa folga) ==");
  {
    const st3 = (await Keypair.generate()), seed4 = K.newSeed();
    await must(G.initIxs({ programId: gId, payer: payer.publicKey, state: st3.publicKey, seed: seed4, lamports: rent(G.GUARD.STATE_SIZE) }), [st3]);
    const [pda3] = G.guardPda(gId, st3.publicKey);
    const p3 = (await Keypair.generate());
    const b0 = await makeBuffer(v1, admin);
    await must([SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: p3.publicKey, lamports: rent(36), space: 36, programId: G.LOADER_V3 }),
      G.loader.deploy(payer.publicKey, p3.publicKey, b0, admin.publicKey, v1.length)], [p3, admin]);
    nextSlot();
    await must([G.loader.setAuthority(G.programDataOf(p3.publicKey), admin.publicKey, pda3)], [admin]);
    const big = await makeBuffer(v2, admin);
    await must([G.loader.setAuthority(big, admin.publicKey, pda3)], [admin]);
    const pdLen = () => svm.getAccount(G.programDataOf(p3.publicKey))!.data.length;
    const add = G.extendBytes(pdLen(), v2.length);
    ok(G.extendBytes(pdLen(), v1.length) === 0 && add === Math.max(v2.length - v1.length, G.MIN_EXTEND), `Faltam ${v2.length - v1.length} bytes para o código novo: o script pede ${add} (a rede exige no mínimo ${G.MIN_EXTEND})`);
    const ord = G.upgradeIx({ programId: gId, state: st3.publicKey, seed: seed4, seq: 0, program: p3.publicKey, buffer: big, spill: payer.publicKey, code: v2 });
    const r1 = await send([cu, ord.ix]);
    ok(!r1.ok && runs(p3.publicKey, v1) && G.decodeGuard(svm.getAccount(st3.publicKey)!.data).seq === 0, `Sem espaço, o instalador recusa a ordem e nada muda (${why(r1)})`);
    const r2 = await send([G.loader.extend(p3.publicKey, thief.publicKey, add)], [], thief);
    if (!r2.ok) console.log("   (aumento recusado:", r2.err, (r2.logs ?? []).slice(-3).join(" | "), ")");
    nextSlot();
    ok(r2.ok && pdLen() - G.PROGRAMDATA_HEADER >= v2.length && codeOf(p3.publicKey).authority?.equals(pda3) === true && runs(p3.publicKey, v1),
      `Qualquer carteira aumenta o espaço (+${add} bytes, pagando o aluguel) sem chave-mestra: código e dono continuam os mesmos`);
    const r3 = await send([cu, ord.ix]); // a MESMA ordem, mesmos bytes: a chave nº 0 não assina outra mensagem
    nextSlot();
    const s3 = G.decodeGuard(svm.getAccount(st3.publicKey)!.data);
    ok(r3.ok && runs(p3.publicKey, v2) && s3.seq === 1, `A mesma ordem, reenviada, troca o código (${r3.cu.toLocaleString("pt-BR")} CU)`);
  }
  console.log(`\n${passed} verificações passaram.`);
})().catch((e) => { console.error(e); process.exit(1); });
