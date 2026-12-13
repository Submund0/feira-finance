/**
 * Acha a transação que resolveu um mercado: a primeira transação depois do fechamento assinada pela
 * autoridade do mercado (só ela pode resolver, e só depois de end_ts). Guarda no navegador: não muda mais.
 */
import type { Connection, PublicKey } from "@solana/web3.js";

export interface Resolution { sig: string; time: number | null }

export async function findResolution(connection: Connection, market: PublicKey, authority: PublicKey, endTs: number): Promise<Resolution | null> {
  const key = `feira-res:${market.toBase58()}`;
  try { const c = JSON.parse(localStorage.getItem(key) ?? "null"); if (c?.sig) return c; } catch { /* sem storage */ }
  const sigs = (await connection.getSignaturesForAddress(market, { limit: 200 }, "confirmed"))
    .filter((s) => !s.err && (s.blockTime ?? 0) >= endTs)
    .reverse()          // do mais antigo para o mais novo
    .slice(0, 8);       // a resolução vem logo depois do fechamento
  if (!sigs.length) return null;
  const txs = await connection.getParsedTransactions(sigs.map((s) => s.signature), { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
  for (let i = 0; i < txs.length; i++) {
    const tx = txs[i];
    const signer = tx?.transaction.message.accountKeys.find((k) => k.signer)?.pubkey;
    if (tx && signer?.equals(authority)) {
      // web3.js 3: blockTime vem como bigint (JSON.stringify não aceita bigint)
      const bt = tx.blockTime ?? sigs[i].blockTime;
      const r = { sig: sigs[i].signature, time: bt == null ? null : Number(bt) };
      try { localStorage.setItem(key, JSON.stringify(r)); } catch { /* sem storage */ }
      return r;
    }
  }
  return null;
}
