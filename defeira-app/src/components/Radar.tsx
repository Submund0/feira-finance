import { useState } from "react";
import { getTrending, useCoinGecko, usd, compact, chg } from "../lib/coingecko";
import type { Prices, TrendingPool } from "../lib/coingecko";
import { loc, tr } from "../lib/i18n";

/** Faixa de cotações globais (CoinGecko) logo abaixo do cabeçalho. */
export function MarketStrip({ prices }: { prices: Prices | null }) {
  if (!prices) return null;
  const dolar = prices.usdc.brl / prices.usdc.usd;
  // Seta junto com a cor: a variação não depende só do vermelho/verde
  const arrow = (c: number) => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {c > 0 ? <path d="M12 19V5M6 11l6-6 6 6" /> : c < 0 ? <path d="M12 5v14M6 13l6 6 6-6" /> : <path d="M5 12h14" />}
    </svg>
  );
  const item = (label: string, v: string, c?: number) => (
    <span className="mk-item"><strong>{label}</strong> <span className="mk-v">{v}</span>{c != null && <span className={`mk-chg ${c > 0 ? "up" : c < 0 ? "down" : ""}`}> {arrow(c)}{chg(c)}</span>}</span>
  );
  return (
    <section className="mk-strip caixote" aria-label={tr("Cotações de mercado", "Market quotes")}>
      <div className="shell">
        {item("SOL", usd(prices.sol.usd), prices.sol.usd_24h_change)}
        {item(tr("Dólar", "USD/BRL"), "R$ " + dolar.toLocaleString(loc(), { minimumFractionDigits: 3, maximumFractionDigits: 3 }), prices.usdc.brl_24h_change)}
        {prices.btc && item("BTC", usd(prices.btc.usd, 0), prices.btc.usd_24h_change)}
        <a className="cg-attr" href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">Data by CoinGecko API</a>
      </div>
    </section>
  );
}

const ago = (d: number | null) => (d == null ? "—" : d < 1 ? `${Math.max(1, Math.round(d * 24))} h` : `${Math.round(d)} d`);

/** Radar do long tail: pools em alta na Solana agora, com alertas de risco calculados dos próprios dados. */
export function RadarSection() {
  const { data, error } = useCoinGecko(getTrending, 90_000);
  const [sort, setSort] = useState<"trend" | "vol" | "h1">("trend");
  const rows = (data ?? []).slice().sort((a, b) => (sort === "vol" ? b.volume24h - a.volume24h : sort === "h1" ? b.change1h - a.change1h : 0)).slice(0, 12);
  const risks = (p: TrendingPool) => {
    const r: string[] = [];
    if (p.liquidity < 50_000) r.push(tr("liquidez baixa", "low liquidity"));
    if (p.ageDays != null && p.ageDays < 2) r.push(tr("pool nova", "new pool"));
    if (p.liquidity > 0 && p.volume24h / p.liquidity > 20) r.push(tr("giro extremo", "extreme turnover"));
    if (Math.abs(p.change1h) > 30) r.push(tr("volátil", "volatile"));
    return r;
  };
  // Seta junto com a cor: alta e baixa não dependem só do verde/vermelho
  const move = (c: number) => (
    <span className={`rd-chg ${c >= 0 ? "up" : "down"}`}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {c >= 0 ? <path d="M12 19V5M6 11l6-6 6 6" /> : <path d="M12 5v14M6 13l6 6 6-6" />}
      </svg>
      {chg(c)}
    </span>
  );
  return (
    <section id="radar" className="radar-sec" aria-label={tr("Pools em alta na Solana", "Trending pools on Solana")}>
      <article className="card radar-lona">
        <div className="rd-bar">
          <div className="seg seg3" role="radiogroup" aria-label={tr("Ordenar", "Sort")}>
            {([["trend", tr("Em alta", "Trending")], ["vol", tr("Volume 24h", "24h volume")], ["h1", tr("Alta 1h", "1h gain")]] as const).map(([k, l]) => (
              <button key={k} type="button" role="radio" aria-checked={sort === k} className={sort === k ? "on neutral" : ""} onClick={() => setSort(k)}>{l}</button>
            ))}
          </div>
          <a className="cg-attr" href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">Data by CoinGecko API</a>
        </div>
        {!data && !error && <p className="muted">{tr("Carregando…", "Loading…")}</p>}
        {error && !data && <p className="muted">{tr("Dados indisponíveis agora. Tente de novo em alguns minutos.", "Data unavailable right now. Try again in a few minutes.")}</p>}
        {rows.length > 0 && (
          <div className="table-wrap rd-wrap">
            <table className="radar">
              <thead><tr><th scope="col">Token</th><th scope="col" className="num">{tr("Preço", "Price")}</th><th scope="col" className="num">1h</th><th scope="col" className="num">24h</th><th scope="col" className="num">{tr("Volume 24h", "24h volume")}</th><th scope="col" className="num">{tr("Liquidez", "Liquidity")}</th><th scope="col" className="num">{tr("Idade", "Age")}</th><th scope="col">{tr("Alertas", "Alerts")}</th></tr></thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p.address}>
                    <td className="rd-tok">
                      <a href={`https://www.geckoterminal.com/solana/pools/${p.address}`} target="_blank" rel="noreferrer" className="tok">
                        {p.image ? <img src={p.image} alt="" width="28" height="28" loading="lazy" /> : <span className="tok-ph" aria-hidden="true" />}
                        <span className="rd-name"><strong>{p.symbol}</strong><small className="muted"> {p.dex}</small></span>
                      </a>
                    </td>
                    <td className="num rd-price">{usd(p.priceUsd)}</td>
                    <td className="num">{move(p.change1h)}</td>
                    <td className="num">{move(p.change24h)}</td>
                    <td className="num">{compact(p.volume24h)}</td>
                    <td className="num">{compact(p.liquidity)}</td>
                    <td className="num">{ago(p.ageDays)}</td>
                    <td className="tags">{risks(p).map((r) => <span key={r} className="tag">{r}</span>)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="note rd-note">{tr("Só informação: não é recomendação. Estes tokens são da rede principal da Solana, com dinheiro de verdade, e não são negociados na Feira. Tokens pequenos e novos podem perder quase todo o valor em minutos; os alertas vêm dos próprios números da pool (liquidez, idade, giro e variação).", "Information only, not a recommendation. These tokens are on Solana mainnet, with real money, and are not traded on Feira. Small, new tokens can lose almost all their value in minutes; alerts come from the pool's own numbers (liquidity, age, turnover and price change).")}</p>
      </article>
    </section>
  );
}

/** Gráfico simples (SVG) de uma série de preços. */
export function Sparkline({ points, refPrice, height = 56 }: { points: [number, number][]; refPrice?: number; height?: number }) {
  if (points.length < 2) return null;
  const w = 300, h = height;
  const ys = points.map((p) => p[1]);
  const min = Math.min(...ys, refPrice ?? Infinity), max = Math.max(...ys, refPrice ?? -Infinity);
  const x = (i: number) => (i / (points.length - 1)) * w;
  const y = (v: number) => h - 4 - ((v - min) / (max - min || 1)) * (h - 8);
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
  const up = ys[ys.length - 1] >= ys[0];
  return (
    <svg className="spark" style={{ height }} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role="img"
      aria-label={tr(`Preço nas últimas 24 h: de ${ys[0].toFixed(2)} para ${ys[ys.length - 1].toFixed(2)}`, `Price over the last 24 h: from ${ys[0].toFixed(2)} to ${ys[ys.length - 1].toFixed(2)}`)}>
      {refPrice != null && <line x1="0" x2={w} y1={y(refPrice)} y2={y(refPrice)} className="spark-ref" />}
      <path d={d} className={up ? "spark-up" : "spark-down"} />
    </svg>
  );
}
