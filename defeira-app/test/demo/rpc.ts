/**
 * JSON-RPC da Solana respondido pela LiteSVM (só os métodos que o app usa), no formato da RPC real:
 * contexto com slot, contas em base64/base58, erros de transação como {"InstructionError":[i,{"Custom":n}]}.
 * sendTransaction executa de verdade na LiteSVM; simulateTransaction simula sem gravar.
 */
import * as fs from "fs";
import { createRequire } from "module";
import { address, getBase58Decoder, getBase58Encoder, getTransactionDecoder, getBase64Encoder } from "@solana/kit";
import type { Demo } from "./state";
import { FailedTransactionMetadata } from "../svm";

const require = createRequire(import.meta.url);
const b58enc = getBase58Encoder(); // string -> bytes
const b58dec = getBase58Decoder(); // bytes -> string
const b64bytes = getBase64Encoder(); // base64 string -> bytes
const txDecoder = getTransactionDecoder();
const U64_MAX = "18446744073709551615";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/* Nomes dos erros (enums "const" da litesvm: no JS só existem os números) */
function enumNames(name: string): string[] {
  const dts = fs.readFileSync(require.resolve("litesvm").replace(/index\.js$/, "internal.d.ts"), "utf8");
  const m = dts.match(new RegExp(`enum ${name} \\{([^}]*)\\}`));
  const out: string[] = [];
  for (const line of (m?.[1] ?? "").split("\n")) { const x = line.match(/^\s*(\w+)\s*=\s*(\d+)/); if (x) out[Number(x[2])] = x[1]; }
  return out;
}
const TX_ERR = enumNames("TransactionErrorFieldless");
const IX_ERR = enumNames("InstructionErrorFieldless");

/** Erro da LiteSVM → JSON igual ao da RPC (TransactionError serializado). */
export function txErrJson(e: any): unknown {
  if (typeof e === "number") return TX_ERR[e] ?? `Error${e}`;
  if (e && typeof e.err === "function" && "index" in e) {
    const ie = e.err();
    const inner = typeof ie === "number" ? (IX_ERR[ie] ?? "GenericError") : "code" in ie ? { Custom: ie.code } : { BorshIoError: ie.msg ?? "" };
    return { InstructionError: [e.index, inner] };
  }
  if (e && "accountIndex" in e) {
    const n = /Restricted/.test(e.constructor?.name ?? "") ? "ProgramExecutionTemporarilyRestricted" : "InsufficientFundsForRent";
    return { [n]: { account_index: e.accountIndex } };
  }
  if (e && "index" in e) return { DuplicateInstruction: e.index };
  return "GenericError";
}
const errMsg = (j: unknown) => {
  if (typeof j === "string") return j;
  const ie = (j as any)?.InstructionError;
  if (ie) { const x = ie[1]; return `Error processing Instruction ${ie[0]}: ${typeof x === "string" ? x : x.Custom != null ? `custom program error: 0x${x.Custom.toString(16)}` : JSON.stringify(x)}`; }
  return JSON.stringify(j);
};

class RpcError extends Error { constructor(public code: number, msg: string, public data?: unknown) { super(msg); } }

export function makeRpc(demo: Demo) {
  const { svm } = demo;
  const statuses = new Map<string, { slot: number; err: unknown }>();
  const ctx = () => ({ slot: Number(demo.slot()), apiVersion: "2.2.7" });
  const slot = () => Number(demo.slot());

  const encode = (data: Uint8Array, enc: string, slice?: { offset: number; length: number }) => {
    const d = slice ? data.subarray(slice.offset, slice.offset + slice.length) : data;
    if (enc === "base58") return [b58dec.decode(d), "base58"];
    return [Buffer.from(d).toString("base64"), "base64"];
  };
  const accountJson = (a: { data: Uint8Array; owner: string; lamports: bigint | number; executable: boolean }, enc: string, slice?: any) => ({
    data: encode(a.data, enc, slice), executable: a.executable, lamports: Number(a.lamports), owner: a.owner, rentEpoch: U64_MAX, space: a.data.length,
  });
  const getAcc = (addr: string) => {
    const a = svm.inner.getAccount(address(addr));
    if (!a.exists) return null;
    return { data: a.data as Uint8Array, owner: a.programAddress as string, lamports: a.lamports as bigint, executable: a.executable };
  };
  const matches = (data: Uint8Array, filters: any[] = []) => filters.every((f) => {
    if (f.dataSize != null) return data.length === Number(f.dataSize);
    if (f.memcmp) {
      const bytes = f.memcmp.encoding === "base64" ? b64bytes.encode(f.memcmp.bytes) : b58enc.encode(f.memcmp.bytes);
      const o = Number(f.memcmp.offset);
      if (o + bytes.length > data.length) return false;
      for (let i = 0; i < bytes.length; i++) if (data[o + i] !== bytes[i]) return false;
      return true;
    }
    if (f.tokenAccountState) return true;
    return true;
  });
  const programAccounts = (prog: string) =>
    (svm.inner.getProgramAccounts(address(prog)) as any[]).map((a) => ({ pubkey: a.address as string, acc: { data: a.data as Uint8Array, owner: prog, lamports: a.lamports, executable: a.executable } }));

  /** Decodifica a transação (base64 ou base58) no formato do Kit. */
  const decodeTx = (s: string, enc?: string) => {
    const bytes = enc === "base64" ? Buffer.from(s, "base64") : b58enc.encode(s);
    return txDecoder.decode(bytes) as any;
  };
  const firstSig = (tx: any) => { const s = Object.values(tx.signatures)[0] as Uint8Array | null; return s ? b58dec.decode(s) : "1".repeat(64); };

  function simulate(tx: any, cfg: any = {}) {
    const verify = cfg.sigVerify === true;
    (svm.inner as any).withSigverify(verify);
    let r: any;
    try { r = svm.inner.simulateTransaction(tx); } finally { (svm.inner as any).withSigverify(true); }
    const failed = r instanceof FailedTransactionMetadata;
    const meta = failed ? r.meta() : r.meta();
    const enc = cfg.accounts?.encoding ?? "base64";
    let accounts: unknown = null;
    if (cfg.accounts?.addresses) {
      const post: any[] = failed ? [] : r.postAccounts();
      accounts = failed ? cfg.accounts.addresses.map(() => null) : cfg.accounts.addresses.map((ad: string) => {
        const p = post.find((x) => x.address === ad);
        if (p) return accountJson({ data: p.data, owner: p.programAddress, lamports: p.lamports, executable: p.executable }, enc);
        const cur = getAcc(ad);
        return cur ? accountJson(cur, enc) : null;
      });
    }
    return {
      context: ctx(),
      value: {
        err: failed ? txErrJson(r.err()) : null,
        logs: meta.logs(),
        accounts,
        unitsConsumed: Number(meta.computeUnitsConsumed()),
        returnData: null,
        innerInstructions: null,
        loadedAccountsDataSize: 0,
        replacementBlockhash: cfg.replaceRecentBlockhash ? { blockhash: svm.latestBlockhash(), lastValidBlockHeight: slot() + 150 } : null,
        fee: 5000,
        preBalances: null, postBalances: null, preTokenBalances: null, postTokenBalances: null, loadedAddresses: null,
      },
    };
  }

  const methods: Record<string, (p: any[]) => unknown> = {
    getHealth: () => "ok",
    getVersion: () => ({ "solana-core": "2.2.7", "feature-set": 3294202862 }),
    getGenesisHash: () => "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    getSlot: () => slot(),
    getBlockHeight: () => slot() - 1_000_000,
    getBlockTime: () => Number(svm.getClock().unixTimestamp),
    getEpochInfo: () => ({ absoluteSlot: slot(), blockHeight: slot() - 1_000_000, epoch: Math.floor(slot() / 432_000), slotIndex: slot() % 432_000, slotsInEpoch: 432_000, transactionCount: 412_345_678 }),
    getLatestBlockhash: () => ({ context: ctx(), value: { blockhash: svm.latestBlockhash(), lastValidBlockHeight: slot() - 1_000_000 + 150 } }),
    isBlockhashValid: () => ({ context: ctx(), value: true }),
    getFeeForMessage: () => ({ context: ctx(), value: 5000 }),
    getRecentPrioritizationFees: () => [],
    getMinimumBalanceForRentExemption: (p) => Number(svm.minimumBalanceForRentExemption(BigInt(p[0] ?? 0))),
    getBalance: (p) => ({ context: ctx(), value: Number(getAcc(p[0])?.lamports ?? 0) }),
    getAccountInfo: (p) => {
      const a = getAcc(p[0]);
      return { context: ctx(), value: a ? accountJson(a, p[1]?.encoding ?? "base58", p[1]?.dataSlice) : null };
    },
    getMultipleAccounts: (p) => ({
      context: ctx(),
      value: (p[0] as string[]).map((k) => { const a = getAcc(k); return a ? accountJson(a, p[1]?.encoding ?? "base64", p[1]?.dataSlice) : null; }),
    }),
    getProgramAccounts: (p) => {
      const cfg = p[1] ?? {};
      const list = programAccounts(p[0]).filter((x) => matches(x.acc.data, cfg.filters))
        .map((x) => ({ pubkey: x.pubkey, account: accountJson(x.acc, cfg.encoding ?? "base64", cfg.dataSlice) }));
      return cfg.withContext ? { context: ctx(), value: list } : list;
    },
    getTokenAccountBalance: (p) => {
      const a = getAcc(p[0]);
      if (!a || a.data.length < 72) throw new RpcError(-32602, "Invalid param: not a Token account");
      const amount = Buffer.from(a.data).readBigUInt64LE(64);
      const mint = getAcc(b58dec.decode(a.data.subarray(0, 32)));
      const decimals = mint ? mint.data[44] : 0;
      const ui = Number(amount) / 10 ** decimals;
      return { context: ctx(), value: { amount: amount.toString(), decimals, uiAmount: ui, uiAmountString: String(ui) } };
    },
    getTokenAccountsByOwner: (p) => {
      const [owner, f, cfg = {}] = p;
      const progs = f?.programId ? [f.programId] : [TOKEN, TOKEN22];
      const ownerBytes = b58enc.encode(owner);
      const mintBytes = f?.mint ? b58enc.encode(f.mint) : null;
      const out = progs.flatMap((pr: string) => programAccounts(pr)).filter((x) => x.acc.data.length >= 165
        && ownerBytes.every((b, i) => x.acc.data[32 + i] === b) && (!mintBytes || mintBytes.every((b, i) => x.acc.data[i] === b)))
        .map((x) => ({ pubkey: x.pubkey, account: accountJson(x.acc, cfg.encoding ?? "base64") }));
      return { context: ctx(), value: out };
    },
    getSignatureStatuses: (p) => ({
      context: ctx(),
      value: (p[0] as string[]).map((s) => {
        const st = statuses.get(s);
        return st ? { slot: st.slot, confirmations: null, err: st.err, status: st.err ? { Err: st.err } : { Ok: null }, confirmationStatus: "finalized" } : null;
      }),
    }),
    getSignaturesForAddress: () => [],
    getTransaction: () => null,
    simulateTransaction: (p) => simulate(decodeTx(p[0], p[1]?.encoding), p[1]),
    sendTransaction: (p) => {
      const cfg = p[1] ?? {};
      const tx = decodeTx(p[0], cfg.encoding);
      const sig = firstSig(tx);
      if (!cfg.skipPreflight) {
        const sim = simulate(tx, { sigVerify: true });
        if (sim.value.err) {
          throw new RpcError(-32002, `Transaction simulation failed: ${errMsg(sim.value.err)}`, {
            accounts: null, err: sim.value.err, logs: sim.value.logs, unitsConsumed: sim.value.unitsConsumed, returnData: null, innerInstructions: null,
          });
        }
      }
      const r: any = svm.inner.sendTransaction(tx);
      svm.expireBlockhash(); // a próxima transação igual não colide com esta
      if (r instanceof FailedTransactionMetadata) {
        const err = txErrJson(r.err());
        if (!cfg.skipPreflight) throw new RpcError(-32002, `Transaction simulation failed: ${errMsg(err)}`, { err, logs: r.meta().logs() });
        statuses.set(sig, { slot: slot(), err });
      } else statuses.set(sig, { slot: slot(), err: null });
      console.log(`[rpc] sendTransaction ${sig.slice(0, 12)}… ${r instanceof FailedTransactionMetadata ? "FALHOU " + errMsg(txErrJson(r.err())) : "ok"}`);
      return sig;
    },
    requestAirdrop: (p) => { svm.airdrop(new (require("@solana/web3.js").PublicKey)(p[0]), BigInt(p[1])); return "1".repeat(64); },
  };

  /** Uma chamada JSON-RPC → resposta JSON-RPC. */
  function call(req: any) {
    const id = req?.id ?? null;
    const fn = methods[req?.method];
    if (!fn) return { jsonrpc: "2.0", error: { code: -32601, message: "Method not found" }, id };
    try {
      return { jsonrpc: "2.0", result: fn(req.params ?? []), id };
    } catch (e: any) {
      if (e instanceof RpcError) return { jsonrpc: "2.0", error: { code: e.code, message: e.message, ...(e.data ? { data: e.data } : {}) }, id };
      console.error("[rpc]", req?.method, e);
      return { jsonrpc: "2.0", error: { code: -32603, message: String(e?.message ?? e) }, id };
    }
  }

  /** Corpo da requisição (objeto ou lote) → texto da resposta. */
  return (body: string) => {
    demo.syncClock();
    let req: any;
    try { req = JSON.parse(body); } catch { return JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }); }
    const res = Array.isArray(req) ? req.map(call) : call(req);
    // rentEpoch = u64::MAX, como a RPC real (número grande sem aspas)
    return JSON.stringify(res).replaceAll(`"rentEpoch":"${U64_MAX}"`, `"rentEpoch":${U64_MAX}`);
  };
}
