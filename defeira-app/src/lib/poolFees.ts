/**
 * Quanto a sua liquidez já ganhou de taxas numa pool x·y=k.
 *
 * Numa pool sem taxa, cada troca mantém k = x·y igual; a taxa de 0,30% fica dentro da pool e faz k crescer.
 * Por isso o "valor de crescimento" de uma cota de LP, g = √(x·y) / cotas, só sobe com as taxas.
 * Num depósito proporcional, g na hora de entrar é √(A·B) / LP recebido (A e B que entraram nos cofres da pool).
 * Taxas ganhas = posição de hoje × (1 − g_entrada / g_agora). Elas já estão dentro do "Seu valor" e saem quando
 * você retira: não existe um resgate separado.
 *
 * A entrada vem do histórico da sua conta de LP na rede (depósitos e retiradas), sem nada salvo no navegador.
 */
import { PublicKey, type Connection, type ParsedTransactionWithMeta } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { PoolState } from "./nora";

export interface LpEvent { lp: bigint; a: bigint; b: bigint }

/** g = √(x·y) / cotas, em números de ponto flutuante (só para mostrar). */
export const growth = (a: bigint, b: bigint, lp: bigint) => (lp > 0n ? Math.sqrt(Number(a) * Number(b)) / Number(lp) : 0);

/**
 * Média de g na entrada, ponderada pelas cotas que ainda estão com você.
 * Depósito: entra com o g dele. Retirada: tira cotas na mesma proporção, sem mudar a média.
 * Cotas que chegaram sem depósito (transferência) não entram na média; `covered` diz quanto da posição foi explicado.
 */
export function entryGrowth(events: LpEvent[]): { g: number; lp: bigint } {
  let lp = 0n, g = 0;
  for (const e of events) {
    if (e.lp > 0n && e.a > 0n && e.b > 0n) {
      const ge = growth(e.a, e.b, e.lp);
      g = (Number(lp) * g + Number(e.lp) * ge) / Number(lp + e.lp);
      lp += e.lp;
    } else if (e.lp < 0n) {
      lp = lp + e.lp > 0n ? lp + e.lp : 0n;
    }
  }
  return { g, lp };
}

/** Taxas ganhas até agora, nas duas moedas da pool. */
export function feesEarned(st: PoolState, lpBal: bigint, gEntry: number) {
  if (!gEntry || !lpBal || !st.lpSupply) return null;
  const gNow = growth(st.reserveA, st.reserveB, st.lpSupply);
  const frac = gNow > gEntry ? 1 - gEntry / gNow : 0;
  const outA = (lpBal * st.reserveA) / st.lpSupply, outB = (lpBal * st.reserveB) / st.lpSupply;
  const f = BigInt(Math.floor(frac * 1e9));
  return { a: (outA * f) / 1_000_000_000n, b: (outB * f) / 1_000_000_000n, pct: frac };
}

const delta = (tx: ParsedTransactionWithMeta, account: PublicKey) => {
  const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey.toBase58());
  const i = keys.indexOf(account.toBase58());
  if (i < 0 || !tx.meta) return 0n;
  const amt = (list: typeof tx.meta.preTokenBalances) => BigInt(list?.find((x) => x.accountIndex === i)?.uiTokenAmount.amount ?? "0");
  return amt(tx.meta.postTokenBalances) - amt(tx.meta.preTokenBalances);
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Tenta de novo quando o RPC público da devnet limita os pedidos (429). */
async function retry<T>(f: () => Promise<T>, n = 4): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await f(); } catch (e) {
      if (i >= n || !/429|Too Many|rate/i.test(String(e))) throw e;
      await sleep(1500 * (i + 1));
    }
  }
}

/** Lê o histórico da sua conta de LP (do mais antigo ao mais novo) e devolve depósitos e retiradas.
 *  Guarda o resultado neste navegador: na próxima vez só busca as transações novas. */
export async function lpHistory(connection: Connection, st: PoolState, owner: PublicKey, max = 100): Promise<LpEvent[]> {
  const lpAta = getAssociatedTokenAddressSync(st.lpMint, owner, true, TOKEN_PROGRAM_ID);
  const key = `defeira-lp:${lpAta.toBase58()}`;
  let cache: { last: string; ev: { lp: string; a: string; b: string }[] } | null = null;
  try { cache = JSON.parse(localStorage.getItem(key) ?? "null"); } catch { cache = null; }
  const sigs = (await retry(() => connection.getSignaturesForAddress(lpAta, { limit: max, ...(cache ? { until: cache.last } : {}) }, "confirmed")))
    .filter((s) => !s.err).reverse();
  const out: LpEvent[] = (cache?.ev ?? []).map((e) => ({ lp: BigInt(e.lp), a: BigInt(e.a), b: BigInt(e.b) }));
  for (let i = 0; i < sigs.length; i += 10) {
    const txs = await retry(() => connection.getParsedTransactions(sigs.slice(i, i + 10).map((s) => s.signature), { maxSupportedTransactionVersion: 0, commitment: "confirmed" }));
    for (const tx of txs) {
      if (!tx) continue;
      const lp = delta(tx, lpAta);
      if (lp !== 0n) out.push({ lp, a: delta(tx, st.vaultA), b: delta(tx, st.vaultB) });
    }
  }
  const last = sigs.length ? sigs[sigs.length - 1].signature : cache?.last;
  if (last) {
    try { localStorage.setItem(key, JSON.stringify({ last, ev: out.map((e) => ({ lp: String(e.lp), a: String(e.a), b: String(e.b) })) })); } catch { /* sem storage */ }
  }
  return out;
}
