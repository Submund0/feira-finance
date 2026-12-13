/**
 * Ponte entre o LiteSVM 1.x (que usa @solana/kit e carrega sBPF v3) e o @solana/web3.js v3
 * que o cliente usa. Mantém a mesma "cara" da API antiga: PublicKey, Buffer e Transaction
 * do web3.js entram, e as transações são convertidas para o formato do kit pelos bytes.
 */
import { LiteSVM as KitSVM, Clock, FailedTransactionMetadata, TransactionMetadata } from "litesvm";
import { address, lamports, getTransactionDecoder } from "@solana/kit";
import { PublicKey, Transaction } from "@solana/web3.js";

const decoder = getTransactionDecoder();
const addr = (pk: PublicKey) => address(pk.toBase58());

export interface SvmAccount { data: Uint8Array; owner: PublicKey; lamports: bigint; executable: boolean }

export class LiteSVM {
  inner = new KitSVM();
  addProgram(id: PublicKey, so: Uint8Array) { this.inner.addProgram(addr(id), so); }
  airdrop(pk: PublicKey, amount: bigint) { this.inner.airdrop(addr(pk), lamports(amount)); }
  minimumBalanceForRentExemption(len: bigint): bigint { return this.inner.minimumBalanceForRentExemption(len); }
  latestBlockhash(): string { return this.inner.latestBlockhash(); }
  expireBlockhash() { this.inner.expireBlockhash(); }
  getClock(): Clock { return this.inner.getClock(); }
  setClock(c: Clock) { this.inner.setClock(c); }
  getAccount(pk: PublicKey): SvmAccount | null {
    const a = this.inner.getAccount(addr(pk));
    if (!a.exists) return null;
    return { data: a.data, owner: new PublicKey(a.programAddress), lamports: BigInt(a.lamports), executable: a.executable };
  }
  /** Cria uma conta qualquer (usado para o mint do wSOL, que a devnet já tem e o LiteSVM não). */
  setAccount(pk: PublicKey, acc: { data: Uint8Array; owner: PublicKey; lamports: bigint; executable?: boolean }) {
    this.inner.setAccount({
      address: addr(pk), data: acc.data, executable: acc.executable ?? false,
      lamports: lamports(acc.lamports), programAddress: addr(acc.owner), space: BigInt(acc.data.length),
    } as any);
  }
  /** Mint nativo do SOL (wSOL): 9 decimais, sem autoridade, como na rede de verdade. */
  ensureNativeMint() {
    const NATIVE = new PublicKey("So11111111111111111111111111111111111111112");
    if (this.getAccount(NATIVE)) return;
    const d = new Uint8Array(82);
    d[44] = 9; // decimals
    d[45] = 1; // is_initialized
    this.setAccount(NATIVE, { data: d, owner: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), lamports: this.minimumBalanceForRentExemption(82n) });
  }
  /** Simula sem gravar; devolve as contas pedidas como ficariam depois (ou null se falhar). */
  async simulate(tx: Transaction, read: PublicKey[]): Promise<(Uint8Array | null)[] | null> {
    const bytes = await tx.serialize({ requireAllSignatures: true, verifySignatures: false });
    const r = this.inner.simulateTransaction(decoder.decode(bytes) as any);
    if (r instanceof FailedTransactionMetadata) return null;
    const post = r.postAccounts();
    return read.map((pk) => { const a = post.find((x: any) => x.address === pk.toBase58()); return a ? (a as any).data : null; });
  }
  /** Recebe uma Transaction do web3.js já assinada. */
  async sendTransaction(tx: Transaction): Promise<TransactionMetadata | FailedTransactionMetadata> {
    const bytes = await tx.serialize({ requireAllSignatures: true, verifySignatures: false });
    return this.inner.sendTransaction(decoder.decode(bytes) as any);
  }
}

export { Clock, FailedTransactionMetadata, TransactionMetadata };

/** Texto legível de um erro do LiteSVM (alguns erros vêm como objetos com bigint). */
export function errText(e: unknown): string {
  try { return typeof e === "object" ? JSON.stringify(e, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) : String(e); }
  catch { return String(e); }
}
