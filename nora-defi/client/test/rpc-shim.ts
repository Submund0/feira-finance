/**
 * Um RPC falso (HTTP + WebSocket) em cima do LiteSVM, para rodar os scripts de operação (scripts/*.ts)
 * de ponta a ponta como na devnet, sem rede. Cada transação confirmada cai num slot novo, como na rede.
 */
import { PublicKey, Transaction } from "@solana/web3.js";
import * as http from "http";
import * as WS from "ws";
// o ws que vem com o web3.js pode ser o 7 (Server) ou o 8 (WebSocketServer)
const WebSocketServer: any = (WS as any).WebSocketServer ?? (WS as any).Server ?? (WS as any).default?.Server;
import { LiteSVM, Clock, FailedTransactionMetadata, errText } from "../src/svm";

/** base58 sem depender do pacote bs58 (que não tem tipos aqui). */
const ABC = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(b: Uint8Array): string {
  let n = 0n; for (const x of b) n = n * 256n + BigInt(x);
  let s = ""; while (n > 0n) { s = ABC[Number(n % 58n)] + s; n /= 58n; }
  for (const x of b) { if (x) break; s = "1" + s; }
  return s;
}

export async function startRpcShim(svm: LiteSVM): Promise<{ url: string; close: () => void }> {
  const recs = new Map<string, { slot: number; logs: string[]; cu: number }>();
  let slot = 1000;
  const tick = () => { const c = svm.getClock(); svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, c.unixTimestamp + 1n)); slot++; };
  const enc = (k: string) => {
    const a = svm.getAccount(new PublicKey(k));
    return a ? { data: [Buffer.from(a.data).toString("base64"), "base64"], executable: a.executable, lamports: Number(a.lamports), owner: a.owner.toBase58(), rentEpoch: 0, space: a.data.length } : null;
  };
  const rpc = (q: any): any => {
    const res = (result: any) => ({ jsonrpc: "2.0", id: q.id, result });
    const ctx = { slot };
    switch (q.method) {
      case "getAccountInfo": return res({ context: ctx, value: enc(q.params[0]) });
      case "getMultipleAccounts": return res({ context: ctx, value: q.params[0].map(enc) });
      case "getBalance": return res({ context: ctx, value: Number(svm.getAccount(new PublicKey(q.params[0]))?.lamports ?? 0n) });
      case "getMinimumBalanceForRentExemption": return res(Number(svm.minimumBalanceForRentExemption(BigInt(q.params[0]))));
      case "getLatestBlockhash": svm.expireBlockhash(); return res({ context: ctx, value: { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 1_000_000 } });
      case "getBlockHeight": return res(100);
      case "getSlot": return res(slot);
      case "getSignatureStatuses":
        return res({ context: ctx, value: q.params[0].map((s: string) => recs.has(s) ? { slot: recs.get(s)!.slot, confirmations: null, err: null, status: { Ok: null }, confirmationStatus: "confirmed" } : null) });
      case "sendTransaction": {
        const tx = Transaction.from(Buffer.from(q.params[0], "base64"));
        const r = svm.sendTransaction(tx);
        if (r instanceof FailedTransactionMetadata) {
          return { jsonrpc: "2.0", id: q.id, error: { code: -32002, message: "Transaction simulation failed: " + errText(r.err()), data: { err: errText(r.err()), logs: r.meta().logs() } } };
        }
        const sig = b58(tx.signature!);
        tick();
        recs.set(sig, { slot, logs: r.logs() as string[], cu: Number(r.computeUnitsConsumed()) });
        return res(sig);
      }
      default: return { jsonrpc: "2.0", id: q.id, error: { code: -32601, message: `método ${q.method} não existe no RPC de teste` } };
    }
  };
  const server = http.createServer((req, resp) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const q = JSON.parse(body);
      resp.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(q) ? q.map(rpc) : rpc(q)));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port as number;
  const wss = new WebSocketServer({ port: port + 1, host: "127.0.0.1" });
  let sub = 0;
  wss.on("connection", (ws: any) => ws.on("message", (raw: any) => {
    const m = JSON.parse(String(raw));
    if (m.method === "signatureSubscribe") {
      const id = ++sub;
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: id }));
      if (recs.has(m.params[0])) ws.send(JSON.stringify({ jsonrpc: "2.0", method: "signatureNotification", params: { subscription: id, result: { context: { slot }, value: { err: null } } } }));
    } else if (m.id !== undefined) ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: true }));
  }));
  return { url: `http://127.0.0.1:${port}`, close: () => { wss.close(); server.close(); } };
}
