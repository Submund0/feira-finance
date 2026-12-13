import { useEffect, useRef } from "react";
import { createChart, CandlestickSeries, ColorType, LineStyle, CrosshairMode } from "lightweight-charts";
import type { IChartApi, ISeriesApi, IPriceLine, UTCTimestamp } from "lightweight-charts";
import type { Candle } from "../lib/coingecko";
import { loc, tr } from "../lib/i18n";

export interface ChartLine { price: number; title: string; kind: "oracle" | "entry" | "liq" }

const css = (name: string, fb: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fb;
// O gráfico mostra o horário local (a biblioteca trabalha em UTC)
const local = (ms: number) => (Math.floor(ms / 1000) - new Date(ms).getTimezoneOffset() * 60) as UTCTimestamp;
const fmtPrice = (p: number) => p.toLocaleString(loc(), { minimumFractionDigits: p < 10 ? 4 : 2, maximumFractionDigits: p < 10 ? 4 : 2 });

/** Gráfico de candles (TradingView Lightweight Charts) com linhas do preço na rede, da entrada e da liquidação. */
export function Candles({ candles, live, lines, theme, height = 420 }: { candles: Candle[]; live?: number; lines: ChartLine[]; theme: string; height?: number }) {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const priceLines = useRef<IPriceLine[]>([]);

  // cria o gráfico (e recria ao trocar de tema, para pegar as cores novas)
  useEffect(() => {
    if (!box.current) return;
    const up = css("--up", "#2fbf71"), down = css("--down", "#e5484d");
    const c = createChart(box.current, {
      autoSize: true,
      // lona limpa: fundo do cartão, só as linhas horizontais de preço, letra do site
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: css("--muted", "#9aa7b4"), fontSize: 12, fontFamily: css("--font-body", "system-ui"), attributionLogo: true },
      grid: { vertLines: { visible: false }, horzLines: { color: css("--line", "#1c2530") } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.08 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 4 },
      crosshair: { mode: CrosshairMode.Normal, vertLine: { color: css("--field-line", "#7a6f8c"), labelBackgroundColor: css("--contour", "#241539") }, horzLine: { color: css("--field-line", "#7a6f8c"), labelBackgroundColor: css("--contour", "#241539") } },
      localization: { locale: loc(), priceFormatter: fmtPrice },
    });
    const s = c.addSeries(CandlestickSeries, { upColor: up, downColor: down, wickUpColor: up, wickDownColor: down, borderVisible: false, priceLineVisible: false });
    chart.current = c; series.current = s; priceLines.current = [];
    return () => { c.remove(); chart.current = null; series.current = null; };
  }, [theme]);

  // dados
  useEffect(() => {
    const s = series.current;
    if (!s) return;
    const rows = candles.map(([t, o, h, l, cl]) => ({ time: local(t), open: o, high: h, low: l, close: cl }));
    // a CoinGecko pode repetir o último horário: mantém um candle por horário, em ordem
    const uniq = rows.filter((r, i) => i === rows.length - 1 || r.time !== rows[i + 1].time).sort((a, b) => a.time - b.time);
    if (uniq.length && live && live > 0) {
      const last = uniq[uniq.length - 1];
      uniq[uniq.length - 1] = { ...last, close: live, high: Math.max(last.high, live), low: Math.min(last.low, live) };
    }
    s.setData(uniq);
  }, [candles, live, theme]);

  // ajusta o zoom só quando muda o conjunto de candles (troca de ativo ou de tempo gráfico)
  const first = candles[0]?.[0];
  useEffect(() => { chart.current?.timeScale().fitContent(); }, [first, candles.length, theme]);

  // linhas de preço
  useEffect(() => {
    const s = series.current;
    if (!s) return;
    priceLines.current.forEach((l) => s.removePriceLine(l));
    const color = { oracle: css("--text", "#e8edf2"), entry: css("--accent-ink", "#3ddc84"), liq: css("--warn", "#f2c45a") };
    priceLines.current = lines.filter((l) => l.price > 0).map((l) => s.createPriceLine({
      price: l.price, title: l.title, color: color[l.kind], lineWidth: 1,
      lineStyle: l.kind === "oracle" ? LineStyle.Dotted : LineStyle.Dashed, axisLabelVisible: true,
    }));
  }, [lines, theme, candles]);

  return <div ref={box} className="px-candles" style={{ height }} role="img" aria-label={tr("Gráfico de candles do preço", "Price candlestick chart")} />;
}
