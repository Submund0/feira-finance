import { Connection, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { Blockhash } from "@solana/web3.js";

/** Simula as instruções na rede (sem assinar nem gravar) e devolve o saldo de token de cada conta
 *  pedida depois da execução. null = a transação falharia. É a cotação exata do pm-AMM. */
export class RpcBusy extends Error {}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function simulateBalances(conn: Connection, payer: PublicKey, ixs: TransactionInstruction[], read: PublicKey[]): Promise<bigint[] | null> {
  // replaceRecentBlockhash: a rede coloca um blockhash válido, então não gastamos uma chamada buscando um
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: "11111111111111111111111111111111" as Blockhash, instructions: ixs }).compileToV0Message();
  let res;
  for (let i = 0; ; i++) {
    try {
      res = await conn.simulateTransaction(new VersionedTransaction(msg), {
        sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed",
        accounts: { encoding: "base64", addresses: read.map((k) => k.toBase58()) },
      });
      break;
    } catch (e) {
      if (!/429|rate limit|Too Many/i.test(String(e))) throw e;
      if (i >= 3) throw new RpcBusy("rede ocupada");
      await sleep(1500 * (i + 1));
    }
  }
  if (res.value.err) console.warn("simulação falhou", res.value.err, res.value.logs?.slice(-6));
  if (res.value.err || !res.value.accounts) return null;
  return res.value.accounts.map((a) => {
    if (!a) return 0n;
    const d = Buffer.from(a.data[0], "base64");
    return d.length >= 72 ? d.readBigUInt64LE(64) : 0n;
  });
}
