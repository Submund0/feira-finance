/**
 * Backend = onde as transações rodam. O mesmo script funciona em:
 *   - RpcBackend: devnet/mainnet via Connection
 *   - LiteBackend: LiteSVM local (modo --local, para ensaiar sem rede)
 */
import {
  Connection, Keypair, PublicKey, Transaction, TransactionInstruction, AccountInfo,
  sendAndConfirmTransaction, ComputeBudgetProgram,
} from "@solana/web3.js";
import * as fs from "fs";

export interface Backend {
  name: string;
  payer: Keypair;
  rent(space: number): Promise<number>;
  info(pk: PublicKey): Promise<AccountInfo<Buffer> | null>;
  send(ixs: TransactionInstruction[], signers?: Keypair[]): Promise<string>;
  now(): Promise<bigint>;
}

export function loadKeypair(path: string): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path, "utf8"))));
}

export class RpcBackend implements Backend {
  name: string;
  constructor(public conn: Connection, public payer: Keypair, private priorityMicroLamports = 0) {
    this.name = conn.rpcEndpoint;
  }
  rent = (space: number) => this.conn.getMinimumBalanceForRentExemption(space);
  info = (pk: PublicKey) => this.conn.getAccountInfo(pk, "confirmed");
  async send(ixs: TransactionInstruction[], signers: Keypair[] = []) {
    const tx = new Transaction();
    if (this.priorityMicroLamports > 0) tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.priorityMicroLamports }));
    tx.add(...ixs);
    const all = [this.payer, ...signers].filter((k, i, a) => a.findIndex(x => x.publicKey.equals(k.publicKey)) === i);
    return sendAndConfirmTransaction(this.conn, tx, all, { commitment: "confirmed" });
  }
  async now() {
    const slot = await this.conn.getSlot("confirmed");
    const t = await this.conn.getBlockTime(slot);
    return BigInt(t ?? Math.floor(Date.now() / 1000));
  }
}

export class LiteBackend implements Backend {
  name = "litesvm (local)";
  svm: any;
  payer = Keypair.generate();
  private constructor() {}
  static async create(programs: { id: PublicKey; so: string }[]): Promise<LiteBackend> {
    const { LiteSVM } = await import("./svm");
    const b = new LiteBackend();
    b.svm = new LiteSVM();
    for (const p of programs) b.svm.addProgram(p.id, fs.readFileSync(p.so));
    b.svm.airdrop(b.payer.publicKey, 1_000_000_000_000n);
    b.svm.ensureNativeMint();
    return b;
  }
  async rent(space: number) { return Number(this.svm.minimumBalanceForRentExemption(BigInt(space))); }
  async info(pk: PublicKey) {
    const a = this.svm.getAccount(pk);
    if (!a) return null;
    return { data: Buffer.from(a.data), owner: a.owner, lamports: Number(a.lamports), executable: a.executable, rentEpoch: 0 };
  }
  async send(ixs: TransactionInstruction[], signers: Keypair[] = []) {
    const { FailedTransactionMetadata, errText } = await import("./svm");
    this.svm.expireBlockhash();
    const tx = new Transaction();
    tx.recentBlockhash = this.svm.latestBlockhash();
    tx.feePayer = this.payer.publicKey;
    tx.add(...ixs);
    const all = [this.payer, ...signers].filter((k, i, a) => a.findIndex(x => x.publicKey.equals(k.publicKey)) === i);
    tx.sign(...all);
    const r = this.svm.sendTransaction(tx);
    if (r instanceof FailedTransactionMetadata) throw new Error(`${errText(r.err())}\n${r.meta().logs().join("\n")}`);
    return Buffer.from(tx.signature!).toString("hex").slice(0, 16);
  }
  async now() { return this.svm.getClock().unixTimestamp as bigint; }
  /** Só no modo local: avança o relógio para simular o tempo passando. */
  warp(seconds: bigint) {
    const { Clock } = require("./svm");
    const c = this.svm.getClock();
    this.svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, c.unixTimestamp + seconds));
  }
}
