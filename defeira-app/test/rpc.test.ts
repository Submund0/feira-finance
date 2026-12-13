// /api/rpc: repassa só métodos liberados, respeita o limite do lote, nunca mostra a URL do RPC, recusa mainnet.
import http from "node:http";
// @ts-expect-error módulo JS do servidor (sem tipos)
import { rpcHandler } from "../server/rpc.mjs";

let fails = 0;
const ok = (c: boolean, m: string) => { if (!c) fails++; console.log(c ? "✓" : "✗", m); };

const upstream = http.createServer((req, res) => {
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    const p = JSON.parse(b);
    const one = (x: { id: number; method: string }) => ({ jsonrpc: "2.0", id: x.id, result: { echo: x.method } });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(Array.isArray(p) ? p.map(one) : one(p)));
  });
});
await new Promise<void>((r) => upstream.listen(0, r));
const port = (upstream.address() as { port: number }).port;
const env = { RPC_URL: `http://127.0.0.1:${port}/?api-key=SEGREDO` };

async function call(body: unknown, method = "POST", e: Record<string, string> = env, ip = "") {
  const req = { method, body, headers: ip ? { "x-forwarded-for": ip } : {} } as unknown as http.IncomingMessage;
  let status = 0, out = "";
  const res = { statusCode: 0, setHeader() {}, end(s?: string) { status = this.statusCode; out = s ?? ""; } };
  await rpcHandler(req, res, e);
  return { status, json: out ? JSON.parse(out) : null, raw: out };
}

let r = await call({ jsonrpc: "2.0", id: 1, method: "getBalance", params: ["x"] });
ok(r.status === 200 && r.json.result.echo === "getBalance", "getBalance passa para o RPC");
r = await call(Array.from({ length: 3 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "getTransaction", params: [] })));
ok(r.status === 200 && r.json.length === 3, "lote de 3 passa");
r = await call(Array.from({ length: 26 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "getSlot" })));
ok(r.status === 400, "lote de 26 é recusado");
r = await call({ jsonrpc: "2.0", id: 1, method: "requestAirdrop", params: [] });
ok(r.status === 403, "requestAirdrop (fora da lista) é recusado");
r = await call({}, "GET");
ok(r.status === 405, "GET é recusado");
r = await call({ jsonrpc: "2.0", id: 1, method: "getSlot" }, "POST", { RPC_URL: "https://mainnet.helius-rpc.com/?api-key=x" });
ok(r.status === 500 && !r.raw.includes("api-key=x"), "RPC de mainnet é recusado, sem mostrar a chave");
r = await call({ jsonrpc: "2.0", id: 1, method: "getSlot" }, "POST", { RPC_URL: "http://127.0.0.1:1/?api-key=SEGREDO" });
ok(r.status === 502 && !r.raw.includes("SEGREDO") && !r.raw.includes("127.0.0.1"), "erro de conexão não mostra a URL nem a chave");

const lote = Array.from({ length: 25 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "getSlot" }));
let todos = true;
for (let i = 0; i < 24; i++) todos &&= (await call(lote, "POST", env, "9.9.9.9")).status === 200;
ok(todos, "600 pedidos por minuto (24 lotes de 25) passam");
r = await call({ jsonrpc: "2.0", id: 1, method: "getSlot" }, "POST", env, "9.9.9.9");
ok(r.status === 429, "o pedido 601 do mesmo IP no mesmo minuto é recusado");
r = await call({ jsonrpc: "2.0", id: 1, method: "getSlot" }, "POST", env, "8.8.8.8");
ok(r.status === 200, "outro IP continua passando");

upstream.close();
if (fails) { console.log(`${fails} falha(s)`); process.exit(1); }
console.log("rpc ok");
