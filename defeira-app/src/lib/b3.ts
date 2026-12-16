/** Cotações da B3 para a tela (via /api/b3 no servidor, que guarda a chave da brapi). */
import type { Candle } from "./coingecko";

export interface B3Quote { brl: number; usd: number | null; change: number; time: number }
export interface B3Snapshot { open: boolean; usdbrl: number | null; quotes: Record<string, B3Quote> }

export async function getB3(tickers: string[]): Promise<B3Snapshot> {
  if (!tickers.length) return { open: false, usdbrl: null, quotes: {} };
  const r = await fetch(`/api/b3?symbols=${encodeURIComponent(tickers.join(","))}`);
  if (!r.ok) throw new Error(`B3 indisponível (${r.status})`);
  return r.json();
}

/** Candles diários dos últimos 3 meses, convertidos para US$ pelo dólar de hoje. */
export async function getB3Candles(ticker: string): Promise<Candle[]> {
  const r = await fetch(`/api/b3?history=${encodeURIComponent(ticker)}`);
  if (!r.ok) throw new Error(`B3 indisponível (${r.status})`);
  return (await r.json()).candles ?? [];
}
