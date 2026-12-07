/**
 * Dados de mercado da CoinGecko API (via /api/cg, que guarda a chave no servidor).
 * Usados como REFERÊNCIA: nenhum contrato da Feira depende deles para mover dinheiro.
 */
import { useEffect, useState } from "react";
import { loc, usdSym } from "./i18n";

const cg = async <T,>(path: string, params: Record<string, string> = {}): Promise<T> => {
  const q = new URLSearchParams({ path, ...params });
  const r = await fetch(`${import.meta.env.BASE_URL}api/cg?${q}`);
  if (!r.ok) throw new Error(`CoinGecko ${r.status}`);
  return r.json() as Promise<T>;
};

export interface Quote { usd: number; brl: number; usd_24h_change?: number; brl_24h_change?: number }
export interface Prices { sol: Quote; usdc: Quote; btc: Quote }

export async function getPrices(): Promise<Prices> {
  const r = await cg<Record<string, Quote>>("simple/price", {
    ids: "solana,usd-coin,bitcoin", vs_currencies: "usd,brl", include_24hr_change: "true",
  });
  if (!r.solana || !r["usd-coin"]) throw new Error("resposta inesperada");
  return { sol: r.solana, usdc: r["usd-coin"], btc: r.bitcoin };
}

/** Preço em US$ e variação de 24 h de várias moedas/tokens (ex.: xStocks). */
export async function getQuotes(ids: string[]): Promise<Record<string, { usd: number; usd_24h_change?: number }>> {
  return cg("simple/price", { ids: ids.join(","), vs_currencies: "usd", include_24hr_change: "true" });
}

/** Série de preço (timestamp ms, preço) das últimas 24 h. */
export async function getChart(id = "solana", days = "1"): Promise<[number, number][]> {
  const r = await cg<{ prices: [number, number][] }>(`coins/${id}/market_chart`, { vs_currency: "usd", days });
  return r.prices ?? [];
}

/** Tempos gráficos dos candles (CoinGecko OHLC). Planos pagos aceitam `interval`; sem ele a CoinGecko escolhe. */
export const TIMEFRAMES = [
  { id: "30m", label: "30m", days: "1" },
  { id: "1h", label: "1h", days: "7", interval: "hourly" },
  { id: "4h", label: "4h", days: "30" },
  { id: "1d", label: "1D", days: "180", interval: "daily" },
] as const;
export type Candle = [number, number, number, number, number]; // ms, abertura, máxima, mínima, fechamento

export async function getOHLC(id: string, tf: string): Promise<Candle[]> {
  const t = TIMEFRAMES.find((x) => x.id === tf) ?? TIMEFRAMES[0];
  const base = { vs_currency: "usd", days: t.days };
  try {
    return await cg<Candle[]>(`coins/${id}/ohlc`, "interval" in t ? { ...base, interval: t.interval } : base);
  } catch {
    return cg<Candle[]>(`coins/${id}/ohlc`, base); // plano sem `interval`: usa o padrão
  }
}

/** Ícone oficial de cada moeda/token, como a CoinGecko fornece (id → URL da imagem). */
export async function getCoinImages(ids: string[]): Promise<Record<string, string>> {
  const r = await cg<{ id: string; image?: string }[]>("coins/markets", { vs_currency: "usd", ids: ids.join(","), per_page: "100", sparkline: "false" });
  const out: Record<string, string> = {};
  for (const c of r ?? []) if (c.image && !c.image.includes("missing")) out[c.id] = c.image.replace("/large/", "/small/");
  return out;
}

export interface TrendingPool {
  address: string; name: string; symbol: string; image?: string; dex: string;
  priceUsd: number; change1h: number; change24h: number; volume24h: number; liquidity: number; fdv: number; ageDays: number | null;
}

/** Pools em alta na Solana (dados onchain da CoinGecko): o "long tail" que não aparece no top 100. */
export async function getTrending(): Promise<TrendingPool[]> {
  type J = {
    data: { attributes: Record<string, any>; relationships?: Record<string, { data?: { id: string } }> }[];
    included?: { id: string; type: string; attributes: Record<string, any> }[];
  };
  const r = await cg<J>("onchain/networks/solana/trending_pools", { include: "base_token,dex", duration: "1h" });
  const inc = new Map((r.included ?? []).map((x) => [x.id, x.attributes]));
  const n = (v: unknown) => (v == null || v === "" ? 0 : Number(v));
  return (r.data ?? []).map((p) => {
    const a = p.attributes;
    const tok = inc.get(p.relationships?.base_token?.data?.id ?? "") ?? {};
    const dex = inc.get(p.relationships?.dex?.data?.id ?? "")?.name ?? p.relationships?.dex?.data?.id ?? "";
    const created = a.pool_created_at ? Date.parse(a.pool_created_at) : NaN;
    return {
      address: a.address, name: a.name, symbol: tok.symbol ?? String(a.name ?? "").split(" / ")[0], image: tok.image_url && tok.image_url !== "missing.png" ? tok.image_url : undefined,
      dex: String(dex), priceUsd: n(a.base_token_price_usd), change1h: n(a.price_change_percentage?.h1), change24h: n(a.price_change_percentage?.h24),
      volume24h: n(a.volume_usd?.h24), liquidity: n(a.reserve_in_usd), fdv: n(a.fdv_usd), ageDays: Number.isFinite(created) ? (Date.now() - created) / 86_400_000 : null,
    };
  }).filter((p) => p.address);
}

/** Hook com atualização periódica; `error` não apaga o último dado bom. */
export function useCoinGecko<T>(fn: () => Promise<T>, everyMs: number, key = "") {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const run = () => fn().then((d) => { if (alive) { setData(d); setError(null); } }, (e) => alive && setError(String(e.message ?? e)));
    if (key) setData(null);
    run();
    const t = setInterval(run, everyMs);
    return () => { alive = false; clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [everyMs, key]);
  return { data, error };
}

export const usd = (x: number, max = 2) =>
  usdSym() + x.toLocaleString(loc(), { minimumFractionDigits: x < 1 ? 4 : Math.min(2, max), maximumFractionDigits: x < 0.01 ? 8 : x < 1 ? 6 : max });
export const brl = (x: number) => "R$ " + x.toLocaleString(loc(), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const compact = (x: number) => usdSym() + Intl.NumberFormat(loc(), { notation: "compact", maximumFractionDigits: 1 }).format(x);
export const chg = (x?: number) => (x == null ? "" : `${x >= 0 ? "+" : ""}${x.toLocaleString(loc(), { maximumFractionDigits: 2 })}%`);

/** Preço de mercado de `to` por 1 `from` (BRS tratado como real brasileiro). */
export function marketPrice(p: Prices, from: string, to: string): number | null {
  const inUsd: Record<string, number> = { SOL: p.sol.usd, USDC: p.usdc.usd, BRS: p.usdc.usd / p.usdc.brl };
  if (!inUsd[from] || !inUsd[to]) return null;
  return inUsd[from] / inUsd[to];
}
