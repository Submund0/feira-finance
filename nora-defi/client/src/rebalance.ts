/**
 * Acerta o preço de uma pool x·y=k com um único swap: calcula quanto pôr de um lado para o preço
 * (quantos B por 1 A) chegar ao preço de mercado.
 *
 * Sem taxa, o swap que leva o preço a p deixa a reserva de A em sqrt(k/p) (se A está caro) ou a de B
 * em sqrt(k·p) (se A está barato). A taxa fica na pool, então a entrada é dividida por (1 - taxa); o
 * preço final fica a menos de 0,1% do alvo nos tamanhos daqui.
 */
import { PoolState, quoteSwap } from "./nora";

export interface RebalancePlan {
  aToB: boolean;        // true: entra A e sai B (A estava caro na pool)
  amountIn: bigint;
  expectedOut: bigint;
  minOut: bigint;       // com folga de slippage
  before: number;       // B por 1 A, antes
  after: number;        // B por 1 A, depois (estimado com a mesma conta do programa)
  target: number;
}

type Reserves = Pick<PoolState, "reserveA" | "reserveB" | "decimalsA" | "decimalsB">;

/** Preço da pool: quantos B (em unidades inteiras) por 1 A. */
export const poolPrice = (s: Reserves) => (Number(s.reserveB) / 10 ** s.decimalsB) / (Number(s.reserveA) / 10 ** s.decimalsA);

/** null quando a pool já está a menos de `tolerance` do alvo. */
export function planRebalance(s: PoolState, target: number, tolerance = 0.005, slippageBps = 100): RebalancePlan | null {
  if (!(target > 0) || s.reserveA === 0n || s.reserveB === 0n) throw new Error("pool vazia ou preço-alvo inválido");
  const before = poolPrice(s);
  if (Math.abs(before / target - 1) <= tolerance) return null;
  const k = Number(s.reserveA) * Number(s.reserveB);
  const pRaw = (target * 10 ** s.decimalsB) / 10 ** s.decimalsA; // em unidades mínimas
  const aToB = before > target;
  const eff = aToB ? Math.sqrt(k / pRaw) - Number(s.reserveA) : Math.sqrt(k * pRaw) - Number(s.reserveB);
  const amountIn = BigInt(Math.ceil((eff * 10000) / (10000 - s.feeBps)));
  const expectedOut = quoteSwap(s, aToB, amountIn);
  const after = poolPrice({
    ...s,
    reserveA: aToB ? s.reserveA + amountIn : s.reserveA - expectedOut,
    reserveB: aToB ? s.reserveB - expectedOut : s.reserveB + amountIn,
  });
  return { aToB, amountIn, expectedOut, minOut: (expectedOut * BigInt(10000 - slippageBps)) / 10000n, before, after, target };
}
