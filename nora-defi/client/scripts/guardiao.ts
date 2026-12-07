/**
 * Guardião (chave-mestra pós-quântica) na devnet.
 *
 *   npx tsx scripts/guardiao.ts init    --config ../devnet.json --guardiao-program <ID>      (cria o estado e a semente)
 *   npx tsx scripts/guardiao.ts adopt   --config ../devnet.json --program pool,stake|kofre|<ID> --yes
 *   npx tsx scripts/guardiao.ts upgrade --config ../devnet.json --program kofre|<ID> --so ../build/nora_kofre.so
 *   npx tsx scripts/guardiao.ts release --config ../devnet.json --program perps|<ID> [--to <carteira>] --yes
 *   npx tsx scripts/guardiao.ts conferir --config ../devnet.json   (digita as 24 palavras do papel e confere com a rede)
 *   npx tsx scripts/guardiao.ts status  --config ../devnet.json
 *
 * `adopt` aceita vários programas separados por vírgula (pool, stake, perps, spot, kofre, guardiao ou o endereço).
 * `upgrade` aumenta sozinho o espaço reservado do programa quando o código novo é maior (qualquer carteira pode
 * fazer isso pagando o aluguel; a chave-mestra não entra) e só depois assina a ordem.
 * `release` é a saída de emergência: uma ordem do Guardião (assinada com as 24 palavras) devolve a chave-mestra
 * de um programa para uma carteira comum (por padrão, a de deploy). Depois, `adopt` devolve ele ao Guardião.
 *
 * A semente do Guardião fica em keys/guardiao-seed.json (NUNCA no git, NUNCA no chat). O init mostra as
 * 24 palavras: anote, porque sem elas ninguém mais troca o código dos contratos entregues ao Guardião.
 * Sem esse arquivo, `upgrade` e `release` pedem as 24 palavras na hora (sem mostrar na tela). Rode `conferir`
 * para ter certeza de que o papel está certo; aí dá para apagar o arquivo e deixar a chave-mestra só no papel.
 * Antes de assinar, o script confere que a semente gera a chave em vigor na rede.
 * Uma ordem assinada fica em keys/guardiao-pendente.json até confirmar. Se der erro, o script reenvia a
 * MESMA ordem: uma chave nunca assina duas mensagens diferentes.
 */
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, clusterApiUrl, TransactionInstruction } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as K from "../src/kofre";
import * as G from "../src/guardiao";
import { RpcBackend, loadKeypair } from "../src/backend";
import { arg } from "./setup";

const cmd = process.argv[2];
const cfgFile = arg("config", "../devnet.json")!;
const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
const url = arg("url", "devnet")!;
if (url.includes("mainnet")) throw new Error("O Guardião não vai para mainnet sem auditoria externa.");
const conn = new Connection(["devnet", "testnet"].includes(url) ? clusterApiUrl(url as any) : url, "confirmed");
const b = new RpcBackend(conn, loadKeypair(arg("keypair", path.join(os.homedir(), ".config/solana/id.json"))!), Number(arg("priority", "0")));
const me = b.payer.publicKey;
const KEYS = path.resolve(path.dirname(cfgFile), "keys");
const SEED_FILE = path.join(KEYS, "guardiao-seed.json");
const PENDING_FILE = path.join(KEYS, "guardiao-pendente.json");
const link = (kind: "tx" | "address", x: string) => `https://explorer.solana.com/${kind}/${x}?cluster=devnet`;

const wordCount = (s: string) => (s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().match(/[a-z]+/g) ?? []).length;

/** Lê as 24 palavras do teclado sem mostrar na tela (Enter só termina com as 24). Num pipe, lê tudo. */
async function askWords(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(Buffer.from(c));
    return Buffer.concat(chunks).toString("utf8");
  }
  process.stdout.write(prompt);
  return new Promise((resolve, reject) => {
    let s = "";
    const finish = (err?: Error) => {
      stdin.removeListener("data", onData); stdin.setRawMode(false); stdin.pause(); process.stdout.write("\n");
      if (err) reject(err); else resolve(s);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\u0003") return finish(new Error("cancelado"));
        if (ch === "\r" || ch === "\n") {
          if (wordCount(s) >= 24 || /^\s*[0-9a-f]{64}\s*$/i.test(s)) return finish();
          s += " ";
          process.stdout.write(`\n  ${wordCount(s)} de 24 palavras. Continue: `);
          continue;
        }
        if (ch === "\u007f" || ch === "\b") { s = s.slice(0, -1); continue; }
        s += ch;
      }
    };
    stdin.setRawMode(true); stdin.setEncoding("utf8"); stdin.resume(); stdin.on("data", onData);
  });
}

/** A semente sai do arquivo ou, sem ele, das 24 palavras digitadas. Só serve se gerar a chave em vigor na rede. */
async function loadSeed(st: { root: Uint8Array; seq: number }): Promise<Uint8Array> {
  const g = guard();
  const fromFile = fs.existsSync(SEED_FILE);
  const seed = fromFile
    ? K.seedFromHex(JSON.parse(fs.readFileSync(SEED_FILE, "utf8")).seed)
    : K.seedFromInput(await askWords("Digite as 24 palavras do Guardião (não aparecem na tela) e tecle Enter: "));
  if (!K.bytesEq(G.guardRoot(seed, g.state, st.seq), st.root))
    throw new Error(fromFile ? `a semente de ${SEED_FILE} não gera a chave nº ${st.seq} em vigor na rede`
      : "as palavras não batem com o Guardião: confira a ordem e a grafia (nada foi assinado)");
  return seed;
}

/** O instalador só troca o código se ele couber no espaço reservado. Se não couber, aumenta o espaço antes:
 *  qualquer carteira pode (paga o aluguel), sem chave-mestra, e o código e o dono do programa não mudam. */
async function ensureRoom(program: PublicKey, codeLen: number) {
  const pd = await b.info(G.programDataOf(program));
  if (!pd) throw new Error(`ProgramData de ${program.toBase58()} não encontrada`);
  const add = G.extendBytes(pd.data.length, codeLen);
  if (!add) return;
  const room = pd.data.length - G.PROGRAMDATA_HEADER;
  console.log(`O código novo (${codeLen} bytes) não cabe no espaço reservado (${room}). Aumentando ${add} bytes (o aluguel sai desta carteira)…`);
  try {
    const sig = await b.send([G.loader.extend(program, me, add)]);
    console.log(`  espaço aumentado: ${link("tx", sig)}`);
  } catch (e: any) {
    throw new Error(`a rede recusou aumentar o espaço (${e.message ?? e}). Saída: release --yes, depois \`solana program extend ${program.toBase58()} ${add}\` e adopt de novo`);
  }
}
function guard() {
  if (!cfg.guardiao) throw new Error("Guardião ainda não iniciado neste config (rode init)");
  return { programId: new PublicKey(cfg.guardiao.program), state: new PublicKey(cfg.guardiao.state), authority: new PublicKey(cfg.guardiao.authority) };
}
async function readState() {
  const g = guard();
  const a = await b.info(g.state);
  if (!a) throw new Error("estado do Guardião não encontrado na rede");
  return G.decodeGuard(new Uint8Array(a.data));
}
/** Nomes que o config conhece → endereço do programa. */
function programOf(name: string): PublicKey {
  const known: Record<string, string | undefined> = {
    pool: cfg.programs?.pool, stake: cfg.programs?.stake, perps: cfg.perps?.program, spot: cfg.spot?.program,
    pulse: cfg.pulse?.program, kofre: cfg.kofre?.program, guardiao: cfg.guardiao?.program,
  };
  return new PublicKey(known[name] ?? name);
}
async function authorityOf(program: PublicKey) {
  const pd = await b.info(G.programDataOf(program));
  if (!pd) return { kind: "?" as const, who: null };
  const { authority } = G.decodeProgramData(new Uint8Array(pd.data));
  return { kind: authority === null ? ("travado" as const) : ("chave" as const), who: authority };
}

async function init() {
  const programId = new PublicKey(arg("guardiao-program") ?? (() => { throw new Error("--guardiao-program é obrigatório"); })());
  if (cfg.guardiao) {
    if (cfg.guardiao.program !== programId.toBase58()) throw new Error(`este config já tem outro Guardião (${cfg.guardiao.program})`);
    const st = await readState();
    return console.log(`Guardião já iniciado (estado ${cfg.guardiao.state}, ordens executadas: ${st.seq}).`);
  }
  if (!(await b.info(programId))?.executable) throw new Error("programa do Guardião não encontrado: rode scripts/deploy-guardiao.sh");
  if (fs.existsSync(SEED_FILE)) throw new Error(`${SEED_FILE} já existe: não vou sobrescrever uma semente`);
  const seed = K.newSeed();
  const state = Keypair.generate();
  fs.mkdirSync(KEYS, { recursive: true });
  fs.writeFileSync(SEED_FILE, JSON.stringify({ seed: K.seedToHex(seed), state: state.publicKey.toBase58(), criadoEm: new Date().toISOString() }, null, 2), { mode: 0o600 });
  await b.send(G.initIxs({ programId, payer: me, state: state.publicKey, seed, lamports: await b.rent(G.GUARD.STATE_SIZE) }), [state]);
  const [authority] = G.guardPda(programId, state.publicKey);
  cfg.guardiao = { program: programId.toBase58(), state: state.publicKey.toBase58(), authority: authority.toBase58() };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + "\n");
  const words = K.seedToWords(seed);
  console.log(`\nGuardião iniciado. Estado ${state.publicKey.toBase58()}, chave-mestra (PDA) ${authority.toBase58()}`);
  console.log(`A semente está em ${SEED_FILE} (fora do git). ANOTE as 24 palavras num papel:\n`);
  for (let i = 0; i < 24; i += 6) console.log("  " + words.slice(i, i + 6).map((w, j) => `${String(i + j + 1).padStart(2)}. ${w.padEnd(12)}`).join(""));
  console.log("\nSem elas, ninguém mais troca o código dos contratos entregues ao Guardião.\n");
}

async function adopt() {
  if (arg("yes") !== "true") throw new Error("entregar a chave-mestra ao Guardião só se desfaz com uma ordem do Guardião: repita com --yes");
  const g = guard();
  const names = (arg("program") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!names.length) throw new Error("--program é obrigatório (ex.: --program pool,stake)");
  for (const name of names) {
    const program = programOf(name);
    const now = await authorityOf(program);
    if (now.who?.equals(g.authority)) { console.log(`${name}: ${program.toBase58()} já está com o Guardião.`); continue; }
    if (!now.who?.equals(me)) throw new Error(`a chave-mestra de ${program.toBase58()} não é desta carteira (é ${now.who?.toBase58() ?? "ninguém"})`);
    const sig = await b.send([G.loader.setAuthority(G.programDataOf(program), me, g.authority)]);
    console.log(`${name}: chave-mestra de ${program.toBase58()} entregue ao Guardião: ${link("tx", sig)}`);
  }
}

async function sendOrder(ix: TransactionInstruction) {
  return b.send([ComputeBudgetProgram.setComputeUnitLimit({ units: G.GUARD.CU }), ix]);
}

type Pending = { seq: number; kind?: string; program: string; to?: string; data: string; keys: { pubkey: string; isWritable: boolean }[] };

/** Uma chave nunca assina duas mensagens diferentes. Se existe uma ordem assinada desta vez (mesmo número),
 *  reenvia os MESMOS bytes e devolve a ordem; se o número já passou, ela entrou na rede e o arquivo sai. */
async function resendPending(g: ReturnType<typeof guard>, seq: number): Promise<Pending | null> {
  if (!fs.existsSync(PENDING_FILE)) return null;
  const p: Pending = JSON.parse(fs.readFileSync(PENDING_FILE, "utf8"));
  if (p.seq !== seq) { fs.unlinkSync(PENDING_FILE); return null; }
  console.log(`Reenviando a ordem nº ${p.seq} já assinada (${p.kind ?? "upgrade"} de ${p.program}, mesmos bytes)…`);
  const ix = new TransactionInstruction({ programId: g.programId, data: Buffer.from(p.data, "base64"),
    keys: p.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: false, isWritable: k.isWritable })) });
  const sig = await sendOrder(ix);
  fs.unlinkSync(PENDING_FILE);
  console.log(`Ordem nº ${p.seq} confirmada: ${link("tx", sig)}`);
  return p;
}

/** Guarda a ordem assinada ANTES de enviar: se a rede falhar, a próxima execução reenvia exatamente ela. */
function savePending(p: Omit<Pending, "data" | "keys">, ix: TransactionInstruction) {
  fs.writeFileSync(PENDING_FILE, JSON.stringify({ ...p, data: Buffer.from(ix.data).toString("base64"),
    keys: ix.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), isWritable: k.isWritable })) }, null, 2), { mode: 0o600 });
}

/** Uma troca de código pendente (deste número de ordem) só passa se o código do buffer couber no programa. */
async function roomForPending(seq: number) {
  if (!fs.existsSync(PENDING_FILE)) return;
  const p: Pending = JSON.parse(fs.readFileSync(PENDING_FILE, "utf8"));
  if (p.seq !== seq || (p.kind ?? "upgrade") !== "upgrade" || p.keys.length < 5) return;
  const buf = await b.info(new PublicKey(p.keys[4].pubkey));
  if (buf) await ensureRoom(new PublicKey(p.keys[3].pubkey), buf.data.length - G.BUFFER_HEADER);
}

async function upgrade() {
  const g = guard();
  const program = programOf(arg("program") ?? "");
  const st = await readState();
  await roomForPending(st.seq);
  const p = await resendPending(g, st.seq);
  if (p) return (p.kind ?? "upgrade") === "upgrade" && p.program === program.toBase58() ? undefined
    : console.log("Essa era outra ordem pendente. Rode o comando de novo para a sua.");
  const auth = await authorityOf(program);
  if (!auth.who?.equals(g.authority)) throw new Error(`a chave-mestra de ${program.toBase58()} não está com o Guardião (rode adopt)`);
  const code = new Uint8Array(fs.readFileSync(arg("so") ?? (() => { throw new Error("--so é obrigatório"); })()));
  const seed = await loadSeed(st);
  await ensureRoom(program, code.length);

  // buffer com o código novo (dono: esta carteira), depois o dono do buffer passa a ser o Guardião
  const buf = Keypair.generate();
  console.log(`Escrevendo ${code.length} bytes no buffer ${buf.publicKey.toBase58()}…`);
  await b.send([
    SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: buf.publicKey, lamports: await b.rent(G.BUFFER_HEADER + code.length), space: G.BUFFER_HEADER + code.length, programId: G.LOADER_V3 }),
    G.loader.initializeBuffer(buf.publicKey, me),
  ], [buf]);
  for (let off = 0; off < code.length; off += 900) await b.send([G.loader.write(buf.publicKey, me, off, code.subarray(off, off + 900))]);
  await b.send([G.loader.setAuthority(buf.publicKey, me, g.authority)]);

  const o = G.upgradeIx({ programId: g.programId, state: g.state, seed, seq: st.seq, program, buffer: buf.publicKey, spill: me, code });
  savePending({ seq: st.seq, kind: "upgrade", program: program.toBase58() }, o.ix);
  console.log(`Ordem nº ${st.seq} assinada (${o.iters} hashes, Winternitz) e guardada em ${PENDING_FILE}. Enviando…`);
  const sig = await sendOrder(o.ix);
  fs.unlinkSync(PENDING_FILE);
  const tx = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  const st2 = await readState();
  console.log(`Código de ${program.toBase58()} trocado pelo Guardião: ${link("tx", sig)}`);
  console.log(`  ${Number(tx?.meta?.computeUnitsConsumed ?? 0).toLocaleString("pt-BR")} CU · próxima ordem: nº ${st2.seq}`);
}

/** Saída de emergência: uma ordem do Guardião devolve a chave-mestra de um programa para uma carteira comum. */
async function release() {
  if (arg("yes") !== "true") throw new Error("devolver a chave-mestra tira a proteção pós-quântica deste programa até um novo adopt: repita com --yes");
  const g = guard();
  const program = programOf(arg("program") ?? "");
  const to = new PublicKey(arg("to") ?? me.toBase58());
  const st = await readState();
  const p = await resendPending(g, st.seq);
  if (p) return p.kind === "release" && p.program === program.toBase58() && p.to === to.toBase58() ? undefined
    : console.log("Essa era outra ordem pendente. Rode o comando de novo para devolver a chave.");
  const auth = await authorityOf(program);
  if (auth.who?.equals(to)) return console.log(`A chave-mestra de ${program.toBase58()} já é ${to.toBase58()}.`);
  if (!auth.who?.equals(g.authority)) throw new Error(`a chave-mestra de ${program.toBase58()} não está com o Guardião`);
  if (program.equals(g.programId)) console.log("Atenção: quem tiver a chave do próprio Guardião controla todos os programas entregues a ele.");
  const seed = await loadSeed(st);
  const o = G.setAuthorityIx({ programId: g.programId, state: g.state, seed, seq: st.seq, program, newAuthority: to });
  savePending({ seq: st.seq, kind: "release", program: program.toBase58(), to: to.toBase58() }, o.ix);
  console.log(`Ordem nº ${st.seq} assinada (${o.iters} hashes, Winternitz) e guardada em ${PENDING_FILE}. Enviando…`);
  const sig = await sendOrder(o.ix);
  fs.unlinkSync(PENDING_FILE);
  console.log(`Chave-mestra de ${program.toBase58()} devolvida para ${to.toBase58()}: ${link("tx", sig)}`);
  console.log(`Para proteger de novo: npx tsx scripts/guardiao.ts adopt --config ${cfgFile} --program ${program.toBase58()} --yes`);
}

/** Confere as 24 palavras do papel contra a chave em vigor na rede. Não assina nem envia nada. */
async function conferir() {
  const g = guard();
  const st = await readState();
  const seed = K.seedFromInput(await askWords("Digite as 24 palavras do papel (não aparecem na tela) e tecle Enter: "));
  if (!K.bytesEq(G.guardRoot(seed, g.state, st.seq), st.root))
    throw new Error("as palavras NÃO batem com o Guardião. Confira a ordem e a grafia antes de apagar qualquer arquivo");
  console.log(`As 24 palavras batem com o Guardião (chave nº ${st.seq} em vigor).`);
  if (fs.existsSync(SEED_FILE)) {
    console.log(`Para deixar a chave-mestra só no papel, apague o arquivo da semente:\n  rm ${SEED_FILE}`);
    console.log("Depois disso, upgrade e release pedem as palavras na hora.");
  }
}

async function status() {
  const g = cfg.guardiao ? guard() : null;
  if (g) {
    const st = await readState();
    console.log(`Guardião ${g.programId.toBase58()} · estado ${g.state.toBase58()} · ordens executadas: ${st.seq}`);
  } else console.log("Guardião ainda não iniciado neste config.");
  for (const name of ["pool", "stake", "perps", "spot", "pulse", "kofre", "guardiao"]) {
    let program: PublicKey;
    try { program = programOf(name); } catch { continue; }
    if (program.toBase58() === name) continue;
    const a = await authorityOf(program);
    const who = a.kind === "travado" ? "travado para sempre"
      : g && a.who?.equals(g.authority) ? "Guardião (assinatura pós-quântica)"
      : a.who?.equals(me) ? "carteira de deploy (chave comum)" : a.who?.toBase58() ?? "?";
    console.log(`  ${name.padEnd(9)} ${program.toBase58()}  →  ${who}`);
  }
}

(async () => {
  if (cmd === "init") await init();
  else if (cmd === "adopt") await adopt();
  else if (cmd === "upgrade") await upgrade();
  else if (cmd === "release") await release();
  else if (cmd === "conferir") await conferir();
  else if (cmd === "status") await status();
  else console.log("uso: guardiao.ts init|adopt|upgrade|release|conferir|status --config ../devnet.json");
})().catch((e) => { console.error("ERRO:", e.message ?? e); process.exit(1); });
