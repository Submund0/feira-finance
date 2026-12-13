/**
 * O script de operação do Guardião (nora-defi/client/scripts/guardiao.ts) de ponta a ponta, como ele roda na
 * devnet, mas contra um RPC falso (HTTP + WebSocket) em cima do LiteSVM com o instalador de programas de verdade:
 * status, adopt, upgrade com código maior que o espaço (o script aumenta o espaço sozinho), palavras digitadas no
 * lugar do arquivo da semente (erradas e certas), conferir e release.
 *   SO_DIR=../nora-defi/build CLIENT_DIR=../nora-defi/client npx tsx test/guardiao-cli.test.ts
 */
import "../src/polyfills";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { spawn } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { WebSocketServer } from "ws";
import * as K from "../src/lib/kofre";
import * as G from "../src/lib/guardiao";
import { LiteSVM, Clock, FailedTransactionMetadata, errText } from "./svm";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SO_DIR = process.env.SO_DIR ?? path.join(ROOT, "..", "nora-defi", "build");
const CLIENT_DIR = process.env.CLIENT_DIR ?? path.join(ROOT, "..", "nora-defi", "client");
let passed = 0;
const ok = (c: boolean, m: string) => { if (!c) { console.error("  [FALHOU] " + m); process.exit(1); } passed++; console.log("  [OK] " + m); };

// ---------- a "rede": LiteSVM + RPC + WebSocket ----------
const svm = new LiteSVM();
const admin = (await Keypair.generate());
svm.airdrop(admin.publicKey, 1_000_000_000_000n);
const rent = (n: number) => Number(svm.minimumBalanceForRentExemption(BigInt(n)));
const recs = new Map<string, { slot: number; bytes: Uint8Array; logs: string[]; cu: number }>();
let slot = 1000;
/** Como na rede, cada transação confirmada cai num slot novo (o instalador recusa duas mudanças no mesmo slot). */
const tick = () => { const c = svm.getClock(); svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, c.unixTimestamp + 1n)); slot++; };
async function adminSend(ixs: any[], signers: Keypair[] = []) {
  svm.expireBlockhash();
  const tx = new Transaction({ feePayer: admin.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
  await tx.sign(admin, ...signers);
  const r = await svm.sendTransaction(tx);
  if (r instanceof FailedTransactionMetadata) throw new Error(errText(r.err()) + " " + r.meta().logs().join("\n"));
  tick();
}
async function rpc(q: any): any {
  const res = (result: any) => ({ jsonrpc: "2.0", id: q.id, result });
  const ctx = { slot };
  const enc = (k: string) => {
    const a = svm.getAccount(new PublicKey(k));
    return a ? { data: [Buffer.from(a.data).toString("base64"), "base64"], executable: a.executable, lamports: Number(a.lamports), owner: a.owner.toBase58(), rentEpoch: 0, space: a.data.length } : null;
  };
  switch (q.method) {
    case "getAccountInfo": return res({ context: ctx, value: enc(q.params[0]) });
    case "getMultipleAccounts": return res({ context: ctx, value: q.params[0].map(enc) });
    case "getMinimumBalanceForRentExemption": return res(rent(q.params[0]));
    case "getLatestBlockhash": svm.expireBlockhash(); return res({ context: ctx, value: { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 1_000_000 } });
    case "getBlockHeight": return res(100);
    case "getSlot": return res(slot);
    case "getSignatureStatuses": return res({ context: ctx, value: q.params[0].map((s: string) => recs.has(s) ? { slot: recs.get(s)!.slot, confirmations: null, err: null, status: { Ok: null }, confirmationStatus: "confirmed" } : null) });
    case "sendTransaction": {
      const bytes = Buffer.from(q.params[0], q.params[1]?.encoding === "base64" ? "base64" : undefined as any);
      const tx = Transaction.from(bytes);
      const r = await svm.sendTransaction(tx);
      if (r instanceof FailedTransactionMetadata) {
        const logs = r.meta().logs() as string[];
        return { jsonrpc: "2.0", id: q.id, error: { code: -32002, message: "Transaction simulation failed: " + errText(r.err()), data: { err: errText(r.err()), logs } } };
      }
      const sig = bs58.encode(tx.signature!);
      tick();
      recs.set(sig, { slot, bytes, logs: r.logs() as string[], cu: Number(r.computeUnitsConsumed()) });
      return res(sig);
    }
    case "getTransaction": {
      const rec = recs.get(q.params[0]);
      if (!rec) return res(null);
      const tx = Transaction.from(rec.bytes);
      const m = tx.compileMessage();
      return res({
        slot: rec.slot, blockTime: Math.floor(Date.now() / 1000), version: "legacy",
        transaction: {
          signatures: tx.signatures.map((s) => bs58.encode(s.signature!)),
          message: { accountKeys: m.accountKeys.map((k) => k.toBase58()), header: m.header, recentBlockhash: m.recentBlockhash,
            instructions: m.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accounts: ix.accounts, data: ix.data })) },
        },
        meta: { err: null, status: { Ok: null }, fee: 5000, preBalances: [], postBalances: [], innerInstructions: [], logMessages: rec.logs,
          preTokenBalances: [], postTokenBalances: [], rewards: [], loadedAddresses: { writable: [], readonly: [] }, computeUnitsConsumed: rec.cu },
      });
    }
    default: return { jsonrpc: "2.0", id: q.id, error: { code: -32601, message: `método ${q.method} não existe no RPC de teste` } };
  }
}
const server = http.createServer((req, resp) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    const q = JSON.parse(body);
    const out = Array.isArray(q) ? q.map(rpc) : await rpc(q);
    resp.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  });
});

// ---------- o roteiro ----------
(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port as number;
  const wss = new WebSocketServer({ port: port + 1, host: "127.0.0.1" });
  let sub = 0;
  wss.on("connection", (ws) => ws.on("message", (raw) => {
    const m = JSON.parse(String(raw));
    if (m.method === "signatureSubscribe") {
      const id = ++sub;
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: id }));
      if (recs.has(m.params[0])) ws.send(JSON.stringify({ jsonrpc: "2.0", method: "signatureNotification", params: { subscription: id, result: { context: { slot }, value: { err: null } } } }));
    } else if (m.id !== undefined) ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: true }));
  }));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guardiao-cli-"));
  fs.writeFileSync(path.join(dir, "id.json"), JSON.stringify(Array.from(admin.secretKey)));
  const so = (n: string) => path.join(SO_DIR, n);
  const v1 = fs.readFileSync(so("nora_kofre.so")), v2 = fs.readFileSync(so("nora_spot.so")), v3 = fs.readFileSync(so("nora_guardiao.so"));

  // programa publicado do jeito comum, SEM folga (como o `solana program deploy`), com a carteira de deploy como dona
  const prog = (await Keypair.generate());
  {
    const buf = (await Keypair.generate());
    await adminSend([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: buf.publicKey, lamports: rent(G.BUFFER_HEADER + v1.length), space: G.BUFFER_HEADER + v1.length, programId: G.LOADER_V3 }),
      G.loader.initializeBuffer(buf.publicKey, admin.publicKey)], [buf]);
    for (let off = 0; off < v1.length; off += 900) await adminSend([G.loader.write(buf.publicKey, admin.publicKey, off, v1.subarray(off, off + 900))]);
    await adminSend([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: prog.publicKey, lamports: rent(36), space: 36, programId: G.LOADER_V3 }),
      G.loader.deploy(admin.publicKey, prog.publicKey, buf.publicKey, admin.publicKey, v1.length)], [prog]);
  }
  // Guardião (o .so de verdade) e o estado dele, com a semente no arquivo, como o `init` deixa
  const gId = (await Keypair.generate()).publicKey;
  svm.addProgram(gId, v3);
  const state = (await Keypair.generate()), seed = K.newSeed();
  await adminSend(G.initIxs({ programId: gId, payer: admin.publicKey, state: state.publicKey, seed, lamports: rent(G.GUARD.STATE_SIZE) }), [state]);
  const [pda] = G.guardPda(gId, state.publicKey);
  fs.mkdirSync(path.join(dir, "keys"));
  const seedFile = path.join(dir, "keys", "guardiao-seed.json");
  fs.writeFileSync(seedFile, JSON.stringify({ seed: K.seedToHex(seed), state: state.publicKey.toBase58() }));
  const cfgFile = path.join(dir, "devnet.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ kofre: { program: prog.publicKey.toBase58() }, guardiao: { program: gId.toBase58(), state: state.publicKey.toBase58(), authority: pda.toBase58() } }, null, 2));

  const cli = (args: string[], input?: string) => new Promise<{ code: number; out: string }>((resolve) => {
    const p = spawn("npx", ["tsx", "scripts/guardiao.ts", ...args, "--config", cfgFile, "--url", `http://127.0.0.1:${port}`, "--keypair", path.join(dir, "id.json")], { cwd: CLIENT_DIR });
    let out = "";
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    p.stdin.end(input ?? "");
    p.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
  const authority = () => G.decodeProgramData(svm.getAccount(G.programDataOf(prog.publicKey))!.data).authority;
  const code = () => G.decodeProgramData(svm.getAccount(G.programDataOf(prog.publicKey))!.data).code;
  const runs = (c: Uint8Array) => Buffer.from(code().subarray(0, c.length)).equals(Buffer.from(c));
  const seq = () => G.decodeGuard(svm.getAccount(state.publicKey)!.data).seq;
  const words = K.seedToWords(seed).join(" ");
  const wrong = K.seedToWords(K.newSeed()).join(" ");

  console.log("\n== status e adopt ==");
  let r = await cli(["status"]);
  ok(r.code === 0 && /kofre\s+\S+\s+→\s+carteira de deploy/.test(r.out), "status: o programa começa com a carteira de deploy");
  r = await cli(["adopt", "--program", "kofre"]);
  ok(r.code !== 0 && authority()?.equals(admin.publicKey) === true, "adopt sem --yes: recusa e não muda nada");
  r = await cli(["adopt", "--program", "kofre", "--yes"]);
  ok(r.code === 0 && authority()?.equals(pda) === true, "adopt --yes: a chave-mestra vai para o Guardião");

  console.log("\n== upgrade com código maior que o espaço reservado ==");
  r = await cli(["upgrade", "--program", "kofre", "--so", so("nora_spot.so")]);
  if (r.code !== 0) console.log(r.out.slice(-1500));
  ok(r.code === 0 && /Aumentando 10240 bytes/.test(r.out) && runs(v2) && seq() === 1 && authority()?.equals(pda) === true,
    `o script aumenta o espaço sozinho (+10240 bytes) e troca o código com a ordem nº 0 (${(/([\d.]+) CU/.exec(r.out) ?? [])[1] ?? "?"} CU)`);

  console.log("\n== sem o arquivo da semente: as 24 palavras ==");
  fs.renameSync(seedFile, seedFile + ".fora");
  r = await cli(["upgrade", "--program", "kofre", "--so", so("nora_guardiao.so")], wrong);
  ok(r.code !== 0 && /não batem com o Guardião/.test(r.out) && runs(v2) && seq() === 1 && !fs.existsSync(path.join(dir, "keys", "guardiao-pendente.json")),
    "palavras erradas: nada é assinado nem enviado");
  r = await cli(["conferir"], wrong);
  ok(r.code !== 0 && /NÃO batem/.test(r.out), "conferir com palavras erradas: avisa para não apagar nada");
  r = await cli(["conferir"], words.toUpperCase().split(" ").map((w, i) => `${i + 1}. ${w}`).join("\n"));
  ok(r.code === 0 && /batem com o Guardião \(chave nº 1/.test(r.out), "conferir com as palavras certas (numeradas, maiúsculas, uma por linha): confere com a chave em vigor");
  {
    // num terminal de verdade (pseudo-TTY do `script`): digita 12 palavras, Enter, apaga e corrige uma letra, o resto, Enter
    const cmd = ["npx", "tsx", "scripts/guardiao.ts", "conferir", "--config", cfgFile, "--url", `http://127.0.0.1:${port}`, "--keypair", path.join(dir, "id.json")].join(" ");
    const p = spawn("script", ["-qec", cmd, "/dev/null"], { cwd: CLIENT_DIR });
    let out = "", typed = false;
    const w = words.split(" ");
    p.stdout.on("data", async (d) => {
      out += d;
      if (!typed && /tecle Enter/.test(out)) {
        typed = true;
        await new Promise((s) => setTimeout(s, 300));
        p.stdin.write(w.slice(0, 12).join(" ") + "\r");
        await new Promise((s) => setTimeout(s, 200));
        p.stdin.write(" " + w.slice(12).join(" ") + "x\u007f\r");
      }
    });
    const code = await new Promise<number>((s) => p.on("close", (c) => s(c ?? 1)));
    const leaked = w.filter((x) => x.length > 3 && out.includes(x));
    ok(code === 0 && /12 de 24 palavras/.test(out) && /batem com o Guardião/.test(out) && leaked.length === 0,
      `no terminal, as palavras não aparecem na tela (${leaked.length} vazaram), o Enter antes da 24ª só mostra quantas faltam e o apagar funciona`);
  }
  r = await cli(["upgrade", "--program", "kofre", "--so", so("nora_guardiao.so")], words);
  ok(r.code === 0 && !/Aumentando/.test(r.out) && runs(v3) && seq() === 2, "upgrade com as palavras digitadas: código trocado pela ordem nº 1, sem aumentar o espaço (já cabe)");

  console.log("\n== release (saída de emergência) ==");
  r = await cli(["release", "--program", "kofre", "--yes"], words);
  ok(r.code === 0 && authority()?.equals(admin.publicKey) === true && seq() === 3, "release com as palavras: a chave-mestra volta para a carteira de deploy (ordem nº 2)");
  r = await cli(["status"]);
  ok(r.code === 0 && /ordens executadas: 3/.test(r.out) && /kofre\s+\S+\s+→\s+carteira de deploy/.test(r.out), "status mostra 3 ordens e o programa de volta à carteira de deploy");

  wss.close(); server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${passed} verificações do script do Guardião passaram.`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
