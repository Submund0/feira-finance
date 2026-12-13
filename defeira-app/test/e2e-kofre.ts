/**
 * Ponta a ponta do Kofre no navegador: a tela de verdade (Vite em http://localhost:5173), uma carteira
 * Wallet Standard de teste que assina com chave real, e a "rede" é o LiteSVM com o nora_kofre.so
 * compilado, respondendo como um RPC (HTTP + websocket) da devnet.
 *
 * Fluxo (versão simplificada): criar o cofre num clique → no 1º "Guardar", anotar as 24 palavras →
 * tirar sem abrir a carteira (o servidor paga) → servidor fora: a carteira paga → servidor fora e
 * carteira recusada: saque fica guardado e o app reenvia sozinho ao voltar → BRS (Token-2022) para
 * outra carteira, com revisão → restaurar as 24 palavras noutro navegador.
 *
 *   npx vite --port 5173 &   SO_DIR=../nora-defi/build PW=<caminho do playwright> npx tsx test/e2e-kofre.ts
 */
import "../src/polyfills";
import { Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction,
} from "../src/lib/token";
import { getTransactionDecoder } from "@solana/kit";
import bs58 from "bs58";
import * as fs from "fs";
import * as path from "path";
import * as K from "../src/lib/kofre";
import { LiteSVM, FailedTransactionMetadata, errText } from "./svm";
// @ts-expect-error módulo JS do servidor
import { planRelay, explainRelay } from "../server/kofre.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SO_DIR = process.env.SO_DIR ?? path.join(ROOT, "..", "nora-defi", "build");
const PW = process.env.PW ?? "/home/claude/.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright/index.mjs";
const CHROME = process.env.CHROME ?? "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome";
const SHOTS = process.env.SHOTS ?? "/tmp/shots";
const U = 1_000_000n;
let passed = 0;
const ok = (c: boolean, m: string) => { if (!c) { console.error("  [FALHOU] " + m); process.exit(1); } passed++; console.log("  [OK] " + m); };

// ---------- a "rede" ----------
const svm = new LiteSVM();
const decoder = getTransactionDecoder();
const base = JSON.parse(fs.readFileSync(path.join(ROOT, "public", "devnet.json"), "utf8"));
const USDC = new PublicKey(base.mints.usdc), BRS = new PublicKey(base.mints.brs);
const TP = { USDC: TOKEN_PROGRAM_ID, BRS: TOKEN_2022_PROGRAM_ID } as const;
const kofreId = (await Keypair.generate()).publicKey;
svm.addProgram(kofreId, fs.readFileSync(path.join(SO_DIR, "nora_kofre.so")));
const admin = (await Keypair.generate()), user = (await Keypair.generate()), friend = (await Keypair.generate()).publicKey;
svm.airdrop(admin.publicKey, 10_000_000_000n);
svm.airdrop(user.publicKey, 10_000_000_000n);
function mintAt(addr: PublicKey, owner: PublicKey) {
  const d = new Uint8Array(82);
  new DataView(d.buffer).setUint32(0, 1, true);
  d.set(admin.publicKey.toBytes(), 4);
  d[44] = 6; d[45] = 1;
  svm.setAccount(addr, { data: d, owner, lamports: svm.minimumBalanceForRentExemption(82n) });
}
mintAt(USDC, TP.USDC); mintAt(BRS, TP.BRS);
async function adminSend(ixs: any[]) {
  svm.expireBlockhash();
  const tx = new Transaction({ feePayer: admin.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
  await tx.sign(admin);
  const r = await svm.sendTransaction(tx);
  if (r instanceof FailedTransactionMetadata) throw new Error(errText(r.err()) + " " + r.meta().logs().join("\n"));
}
const userAta = { USDC: getAssociatedTokenAddressSync(USDC, user.publicKey, false, TP.USDC), BRS: getAssociatedTokenAddressSync(BRS, user.publicKey, false, TP.BRS) };
await adminSend([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, userAta.USDC, user.publicKey, USDC, TP.USDC), createMintToInstruction(USDC, userAta.USDC, admin.publicKey, 500n * U, [], TP.USDC)]);
await adminSend([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, userAta.BRS, user.publicKey, BRS, TP.BRS), createMintToInstruction(BRS, userAta.BRS, admin.publicKey, 500n * U, [], TP.BRS)]);
const bal = (ta: PublicKey) => { const a = svm.getAccount(ta); return a ? Buffer.from(a.data).readBigUInt64LE(64) : 0n; };

interface Rec { slot: number; bytes: Uint8Array; logs: string[]; cu: number; t: number }
const recs = new Map<string, Rec>();
const byAddr = new Map<string, string[]>();
let slot = 1000, failNext = false, kofreCu: number[] = [];
function processRaw(bytes: Uint8Array): { ok: true; sig: string } | { ok: false; error: string } {
  const r = svm.inner.sendTransaction(decoder.decode(bytes) as any);
  if (r instanceof FailedTransactionMetadata) return { ok: false, error: "Transaction simulation failed: " + errText(r.err()) + " " + r.meta().logs().join(" | ") };
  const vt = VersionedTransaction.deserialize(bytes);
  const sig = bs58.encode(vt.signatures[0]);
  const logs = r.logs();
  recs.set(sig, { slot: ++slot, bytes, logs, cu: Number(r.computeUnitsConsumed()), t: Math.floor(Date.now() / 1000) });
  for (const k of vt.message.staticAccountKeys) { const a = k.toBase58(); byAddr.set(a, [sig, ...(byAddr.get(a) ?? [])]); }
  const m = logs.map((l) => new RegExp(`Program ${kofreId.toBase58()} consumed (\\d+)`).exec(l)?.[1]).find(Boolean);
  if (m) kofreCu.push(Number(m));
  svm.expireBlockhash();
  return { ok: true, sig };
}
let walletCalls = 0;
let relayMode: "up" | "down" = "up";
const relayer = (await Keypair.generate());
svm.airdrop(relayer.publicKey, 10_000_000_000n);
/** /api/kofre: o mesmo código do servidor (planRelay), com a "rede" LiteSVM e a carteira do relayer. */
async function relayHandler(body: any) {
  if (relayMode === "down") return { status: 503, body: { error: "Servidor fora do ar.", kind: "server" } };
  try {
    const cfgR = { kofre: { program: kofreId.toBase58() }, mints: base.mints };
    const { ixs } = await planRelay({ cfg: cfgR, relayer: relayer.publicKey, body, exists: async (pk: PublicKey) => !!svm.getAccount(pk) });
    svm.expireBlockhash();
    const tx = new Transaction({ feePayer: relayer.publicKey, recentBlockhash: svm.latestBlockhash() }).add(...ixs);
    await tx.sign(relayer);
    const r = await processRaw(await tx.serialize());
    if (!r.ok) return { status: 400, body: { error: explainRelay((r as any).error.split(" | "), null), kind: "tx" } };
    return { status: 200, body: { ok: true, sig: r.sig } };
  } catch (e: any) {
    return { status: e.status ?? 500, body: { error: String(e.message), kind: e.kind ?? "server" } };
  }
}
function signAndSend(arr: number[]) {
  walletCalls++;
  if (failNext) { failNext = false; return { error: "User rejected the request." }; }
  const vt = VersionedTransaction.deserialize(Uint8Array.from(arr));
  vt.sign([user]);
  const r = await processRaw(await vt.serialize());
  return r.ok ? { signature: Array.from(vt.signatures[0]) } : { error: r.error };
}
const unknown = new Set<string>();
function rpc(q: any): any {
  const ctx = { slot };
  const res = (result: any) => ({ jsonrpc: "2.0", id: q.id, result });
  const enc = (k: string) => {
    const a = svm.getAccount(new PublicKey(k));
    return a ? { data: [Buffer.from(a.data).toString("base64"), "base64"], executable: a.executable, lamports: Number(a.lamports), owner: a.owner.toBase58(), rentEpoch: 0, space: a.data.length } : null;
  };
  switch (q.method) {
    case "getMultipleAccounts": return res({ context: ctx, value: q.params[0].map(enc) });
    case "getAccountInfo": return res({ context: ctx, value: enc(q.params[0]) });
    case "getBalance": { const a = svm.getAccount(new PublicKey(q.params[0])); return res({ context: ctx, value: a ? Number(a.lamports) : 0 }); }
    case "getLatestBlockhash": return res({ context: ctx, value: { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 10_000 } });
    case "getBlockHeight": return res(500);
    case "getSlot": return res(slot);
    case "getMinimumBalanceForRentExemption": return res(Number(svm.minimumBalanceForRentExemption(BigInt(q.params[0]))));
    case "getProgramAccounts": return res([]);
    case "getTokenAccountsByOwner": return res({ context: ctx, value: [] });
    case "isBlockhashValid": return res({ context: ctx, value: true });
    case "getSignatureStatuses": return res({ context: ctx, value: q.params[0].map((s: string) => { const r = recs.get(s); return r ? { slot: r.slot, confirmations: null, err: null, status: { Ok: null }, confirmationStatus: "confirmed" } : null; }) });
    case "getSignaturesForAddress": return res((byAddr.get(q.params[0]) ?? []).slice(0, q.params[1]?.limit ?? 1000).map((s) => ({ signature: s, slot: recs.get(s)!.slot, err: null, memo: null, blockTime: recs.get(s)!.t, confirmationStatus: "confirmed" })));
    case "getTransaction": {
      const r = recs.get(q.params[0]);
      if (!r) return res(null);
      const vt = VersionedTransaction.deserialize(r.bytes);
      const m = vt.message as any;
      return res({
        slot: r.slot, blockTime: r.t, version: "legacy",
        transaction: {
          signatures: vt.signatures.map((s) => bs58.encode(s)),
          message: {
            accountKeys: m.staticAccountKeys.map((k: PublicKey) => k.toBase58()), header: m.header, recentBlockhash: m.recentBlockhash,
            instructions: m.compiledInstructions.map((ix: any) => ({ programIdIndex: ix.programIdIndex, accounts: ix.accountKeyIndexes, data: bs58.encode(ix.data) })),
          },
        },
        meta: { err: null, status: { Ok: null }, fee: 5000, preBalances: [], postBalances: [], innerInstructions: [], logMessages: r.logs, preTokenBalances: [], postTokenBalances: [], rewards: [], loadedAddresses: { writable: [], readonly: [] }, computeUnitsConsumed: r.cu },
      });
    }
    default: unknown.add(q.method); return res(null);
  }
}

// ---------- o navegador ----------
(async () => {
  const { chromium } = await import(PW);
  const cfg = { ...base, pools: {}, stake: {}, markets: {}, perps: undefined, spot: undefined, pulse: undefined, kofre: { program: kofreId.toBase58() } };
  const browser = await chromium.launch({ executablePath: CHROME });
  const errors: string[] = [];
  async function open(storageFrom?: any) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, storageState: storageFrom });
    // como texto (e não função) para o esbuild do tsx não injetar helpers que não existem na página
    await ctx.addInitScript({ content: `(() => {
      const account = { address: ${JSON.stringify(user.publicKey.toBase58())}, publicKey: new Uint8Array(${JSON.stringify(Array.from(user.publicKey.toBytes()))}),
        chains: ["solana:devnet", "solana:testnet", "solana:localnet", "solana:mainnet"], features: ["solana:signAndSendTransaction", "solana:signTransaction"] };
      const wallet = {
        version: "1.0.0", name: "Carteira de teste", icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=",
        chains: account.chains, accounts: [account],
        features: {
          "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
          "standard:events": { version: "1.0.0", on: () => () => {} },
          "solana:signAndSendTransaction": { version: "1.0.0", supportedTransactionVersions: ["legacy", 0], signAndSendTransaction: async (...inputs) => {
            const out = [];
            for (const i of inputs) { const r = await window.__sign(Array.from(i.transaction)); if (r.error) throw new Error(r.error); out.push({ signature: new Uint8Array(r.signature) }); }
            return out;
          } },
          "solana:signTransaction": { version: "1.0.0", supportedTransactionVersions: ["legacy", 0], signTransaction: async () => { throw new Error("não usado"); } },
        },
      };
      const cb = ({ register }) => register(wallet);
      try { window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: cb })); } catch (e) {}
      window.addEventListener("wallet-standard:app-ready", ({ detail }) => cb(detail));
      localStorage.setItem("walletName", JSON.stringify("Carteira de teste"));
    })();` });
    const page = await ctx.newPage();
    await page.exposeFunction("__sign", (arr: number[]) => signAndSend(arr));
    page.on("pageerror", (e: Error) => errors.push(e.message));
    await page.route("**/devnet.json*", (r: any) => r.fulfill({ contentType: "application/json", body: JSON.stringify(cfg) }));
    await page.route("**/api/**", async (r: any) => {
      const u = new URL(r.request().url());
      if (u.pathname.endsWith("/api/kofre")) {
        const out = await relayHandler(JSON.parse(r.request().postData() || "{}"));
        return r.fulfill({ status: out.status, contentType: "application/json", body: JSON.stringify(out.body) });
      }
      if (u.pathname.endsWith("/api/cg") && u.searchParams.get("path") === "simple/price")
        return r.fulfill({ contentType: "application/json", body: JSON.stringify({ solana: { usd: 138, brl: 740, usd_24h_change: 1 }, "usd-coin": { usd: 1, brl: 5.36 }, bitcoin: { usd: 92000, brl: 493000 } }) });
      return r.fulfill({ contentType: "application/json", body: "[]" });
    });
    await page.route(/devnet\.solana\.com|helius/, (r: any) => {
      const q = JSON.parse(r.request().postData() || "{}");
      r.fulfill({ contentType: "application/json", body: JSON.stringify(Array.isArray(q) ? q.map(rpc) : rpc(q)) });
    });
    await page.routeWebSocket(/devnet\.solana\.com|helius/, (ws: any) => {
      let sub = 0;
      ws.onMessage((raw: string) => {
        const m = JSON.parse(String(raw));
        const id = ++sub;
        ws.send(JSON.stringify({ jsonrpc: "2.0", result: m.method?.endsWith("Unsubscribe") ? true : id, id: m.id }));
        if (m.method === "signatureSubscribe" && recs.has(m.params[0]))
          setTimeout(() => ws.send(JSON.stringify({ jsonrpc: "2.0", method: "signatureNotification", params: { result: { context: { slot }, value: { err: null } }, subscription: id } })), 50);
      });
    });
    await page.goto("http://localhost:5173/#/kofre");
    return { ctx, page };
  }
  const text = (page: any) => page.evaluate(() => document.body.innerText);
  const waitText = async (page: any, s: string | RegExp, ms = 30_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { const t = await text(page); if (typeof s === "string" ? t.includes(s) : s.test(t)) return true; await page.waitForTimeout(250); }
    console.error("--- texto da página ---\n" + (await text(page)).slice(0, 1500)); return false;
  };
  const click = (page: any, name: string) => page.getByRole("button", { name, exact: true }).first().click();
  const fill = (page: any, sel: string, v: string) => page.fill(sel, v);

  console.log("\n== Criar o cofre (um clique) ==");
  const { ctx, page } = await open();
  ok(await waitText(page, "Crie seu cofre"), "Carteira conectada e sem cofre: aparece \"Crie seu cofre\"");
  await click(page, "Criar meu cofre");
  ok(await waitText(page, /No cofre\s*0\s*USDC/), "Um clique e o cofre já existe: 0 USDC (as palavras ficam para o primeiro depósito)");

  console.log("\n== Primeiro depósito pede as 24 palavras ==");
  await fill(page, "#k-amount", "100");
  await click(page, "Guardar no cofre");
  ok(await waitText(page, "anote suas 24 palavras"), "No primeiro \"Guardar\", o app mostra as 24 palavras antes de qualquer dinheiro entrar");
  const words: string[] = await page.locator("ol.words li").allInnerTexts();
  ok(words.length === 24 && words.every((w) => /^[a-z]+$/.test(w)) && await page.getByRole("button", { name: "Continuar" }).isDisabled(),
    `24 palavras em português (${words.slice(0, 3).join(", ")}…) e \"Continuar\" só libera depois de marcar que anotou`);
  await page.check("input[type=checkbox]");
  await click(page, "Continuar");
  ok(await waitText(page, /No cofre\s*100\s*USDC/), "Depois de anotar, o depósito segue sozinho: 100 USDC no cofre");
  const seed = K.seedFromInput(words.join(" "));
  const vU = (n: number) => K.vaultOf(kofreId, seed, USDC, n, TP.USDC).ata;
  ok(bal(vU(0)) === 100n * U && bal(userAta.USDC) === 400n * U, "Na rede: as 24 palavras abrem exatamente este cofre (100 na conta do cofre nº0)");

  console.log("\n== Tirar sem abrir a carteira ==");
  let calls = walletCalls;
  await page.getByRole("tab", { name: "Tirar" }).click();
  await fill(page, "#k-amount", "30");
  await click(page, "Tirar 30 USDC");
  ok(await waitText(page, /No cofre\s*70\s*USDC/), "Tirar 30: sem tela de revisão (volta para a própria carteira), 70 no cofre");
  ok(walletCalls === calls && bal(userAta.USDC) === 430n * U && bal(vU(1)) === 70n * U, `A carteira nem foi aberta: o servidor pagou o envio (${kofreCu.at(-1)?.toLocaleString("pt-BR")} CU no Kofre)`);
  await page.screenshot({ path: `${SHOTS}/e2e-1-saque.png`, fullPage: true });

  console.log("\n== Servidor fora do ar: a carteira paga ==");
  relayMode = "down"; calls = walletCalls;
  await page.getByRole("tab", { name: "Tirar" }).click();
  await fill(page, "#k-amount", "20");
  await click(page, "Tirar 20 USDC");
  ok(await waitText(page, /No cofre\s*50\s*USDC/) && walletCalls === calls + 1, "Com o servidor fora, a carteira paga a taxa do mesmo saque: 50 no cofre");

  console.log("\n== Servidor fora e carteira recusada: o app reenvia sozinho ==");
  failNext = true;
  await page.getByRole("tab", { name: "Tirar" }).click();
  await fill(page, "#k-amount", "10");
  await click(page, "Tirar 10 USDC");
  ok(await waitText(page, "está a caminho"), "Nada passou: o saque assinado fica guardado e aparece \"está a caminho\"");
  const stored = await page.evaluate((k: string) => localStorage.getItem(k), `defeira-kofre:${kofreId.toBase58()}`);
  const pend = JSON.parse(stored!).tokens[USDC.toBase58()].pending as K.SavedPlan;
  ok(!!pend && pend.amount === (10n * U).toString() && pend.index === 2, "O plano (10 USDC, cofre nº2) está salvo no navegador antes de qualquer envio");
  await page.screenshot({ path: `${SHOTS}/e2e-2-pendente.png`, fullPage: true });
  relayMode = "up"; calls = walletCalls;
  await page.reload();
  ok(await waitText(page, /No cofre\s*40\s*USDC/, 40_000) && walletCalls === calls, "Ao voltar à página, o app reenviou sozinho pelo servidor, sem abrir a carteira: 40 no cofre");
  const sent = [...recs.values()].map((r) => VersionedTransaction.deserialize(r.bytes)).flatMap((vt) => vt.message.compiledInstructions
    .filter((ix) => vt.message.staticAccountKeys[ix.programIdIndex].equals(kofreId)).map((ix) => Buffer.from(ix.data).toString("base64")));
  ok(sent.at(-1) === pend.data, "A instrução que entrou na rede é idêntica ao plano salvo");

  console.log("\n== BRS (Token-2022) para outra carteira ==");
  await page.getByRole("tab", { name: "BRS" }).click();
  ok(await waitText(page, /No cofre\s*0\s*BRS/), "Aba BRS: cofre próprio");
  await page.getByRole("tab", { name: "Guardar" }).click();
  await fill(page, "#k-amount", "40");
  await click(page, "Guardar no cofre");
  ok(await waitText(page, /No cofre\s*40\s*BRS/), "Guardar 40 BRS (as palavras já foram anotadas: vai direto)");
  await page.getByRole("tab", { name: "Tirar" }).click();
  await fill(page, "#k-amount", "15");
  await click(page, "Enviar para outra");
  await fill(page, "#k-dst", friend.toBase58());
  await click(page, "Tirar 15 BRS");
  ok(await waitText(page, "Enviar para outra carteira?"), "Para outra carteira, o app pede uma confirmação");
  await click(page, "Enviar");
  ok(await waitText(page, /No cofre\s*25\s*BRS/), "Enviado: 25 BRS ficam no cofre");
  const friendBrs = getAssociatedTokenAddressSync(BRS, friend, false, TP.BRS);
  const vB = (n: number) => K.vaultOf(kofreId, seed, BRS, n, TP.BRS).ata;
  ok(bal(friendBrs) === 15n * U && bal(vB(1)) === 25n * U, "Na rede: 15 tBRS na conta nova do amigo (criada pelo servidor), 25 no cofre BRS nº1");
  await ctx.close();

  console.log("\n== Restaurar a frase noutro navegador ==");
  const b2 = await open();
  ok(await waitText(b2.page, "Crie seu cofre"), "Navegador novo: sem cofre");
  await click(b2.page, "Já tenho as 24 palavras de um cofre");
  await fill(b2.page, "#k-restore", words.map((w, i) => `${i + 1}. ${w}`).join("\n"));
  await click(b2.page, "Abrir cofre");
  ok(await waitText(b2.page, /No cofre\s*40\s*USDC/, 60_000), "As 24 palavras (coladas com os números) abrem o cofre: 40 USDC, achados pela rede");
  await b2.page.getByRole("tab", { name: "BRS" }).click();
  ok(await waitText(b2.page, /No cofre\s*25\s*BRS/), "E o cofre de BRS com 25");
  await b2.page.screenshot({ path: `${SHOTS}/e2e-3-restaurado.png`, fullPage: true });
  await b2.ctx.close();
  await browser.close();

  ok(errors.length === 0, `Sem erros de JavaScript na página${errors.length ? ": " + errors.join(" | ") : ""}`);
  console.log(`\n  CU do Kofre nos saques: ${kofreCu.map((c) => c.toLocaleString("pt-BR")).join(" · ")}`);
  if (unknown.size) console.log(`  (métodos RPC sem resposta no simulador: ${[...unknown].join(", ")})`);
  console.log(`\n${passed} verificações de ponta a ponta passaram.`);
})().catch((e) => { console.error(e); process.exit(1); });
