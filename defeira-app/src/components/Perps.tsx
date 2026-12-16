import { useCallback, useEffect, useMemo, useState } from "react";
import { useConnection } from "@solana/wallet-adapter";
import { useWalletModal } from "@solana/wallet-adapter";
import type { PublicKey } from "@solana/web3.js";
import * as X from "../lib/perps";
import type { FeiraConfig, Sym } from "../lib/config";
import { poolFor } from "../lib/config";
import type { useFeira, TxResult } from "../lib/useFeira";
import { usePerps, refreshOraclePrice, freshPrices, pokeLiquidations } from "../lib/usePerps";
import type { PosRow } from "../lib/usePerps";
import { payWithUsdc, tokenAccount, SOL_RESERVE } from "../lib/actions";
import { getOHLC, getQuotes, useCoinGecko, chg, TIMEFRAMES } from "../lib/coingecko";
import { getB3, getB3Candles } from "../lib/b3";
import { fmt, parseAmount, fmtInput, zero } from "../lib/format";
import { TokenSelect, Term } from "./ui";
import { G } from "../lib/glossary";
import { Candles } from "./Candles";
import { AssetIcon } from "./AssetIcon";
import type { ChartLine } from "./Candles";
import { loc, usdSym, tr, isEn } from "../lib/i18n";

interface Props { cfg: FeiraConfig; feira: ReturnType<typeof useFeira>; onTx: (label: string, r: TxResult) => void }

const STATUS_EN = ["", "Open", "Closed", "Liquidated", "Closed (emergency)"] as const;
const SLIP = 50n; // 0,5% de proteção de preço na entrada e na saída
const money = (x: number, d?: number) => {
  const dd = d ?? (x !== 0 && Math.abs(x) < 10 ? 4 : 2);
  return x.toLocaleString(loc(), { minimumFractionDigits: dd, maximumFractionDigits: dd });
};
const usd = (x: number, d?: number) => usdSym() + money(x, d);
const compactUsd = (x: number) => usdSym() + Intl.NumberFormat(loc(), { notation: "compact", maximumFractionDigits: 1 }).format(x);
const ago = (s: number) => (s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h`);
const when = (t: bigint) => new Date(Number(t) * 1000).toLocaleString(loc(), { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

/** Tema atual (atributo data-theme), para o gráfico trocar de cor junto com o app. */
function useDataTheme() {
  const read = () => document.documentElement.getAttribute("data-theme") ?? "dark";
  const [t, setT] = useState(read);
  useEffect(() => {
    const mo = new MutationObserver(() => setT(read()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, []);
  return t;
}

/** Últimas posições abertas neste mercado (de qualquer carteira): a "lista de negócios" do cofre. */
function useMarketTrades(programId: PublicKey, market: PublicKey, enabled: boolean) {
  const { connection } = useConnection();
  const [rows, setRows] = useState<X.PositionState[] | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const load = async () => {
      try {
        const found = await connection.getProgramAccounts(programId, { commitment: "confirmed", filters: [{ dataSize: X.POSITION_SIZE }, { memcmp: { offset: 40, bytes: market.toBase58() } }] });
        if (!stop) setRows(found.map((f) => X.decodePosition(f.account.data)).sort((a, b) => Number(b.openTime - a.openTime)).slice(0, 25));
      } catch { if (!stop) setRows([]); }
    };
    setRows(null); load();
    const t = setInterval(load, 30_000);
    return () => { stop = true; clearInterval(t); };
  }, [connection, programId, market, enabled]);
  return rows;
}

export function PerpsPage({ cfg, feira, onTx }: Props) {
  const pp = cfg.perps!;
  const { connection } = useConnection();
  const { setVisible } = useWalletModal();
  const { owner, send, data } = feira;
  const { vault, markets, positions, refresh } = usePerps(cfg, owner);
  const theme = useDataTheme();
  const [sel, setSel] = useState(pp.markets[0].symbol);
  const [side, setSide] = useState<number>(X.LONG);
  const [lev, setLev] = useState(5);
  const [pay, setPay] = useState<Sym>("USDC");
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [tf, setTf] = useState<string>("30m");
  const [bookTab, setBookTab] = useState<"cofre" | "negocios">("cofre");
  const [bottomTab, setBottomTab] = useState<"posicoes" | "historico">("posicoes");

  const meta = pp.markets.find((m) => m.symbol === sel)!;
  const am = X.assetMeta(sel);
  const mk = markets[sel];
  const quotes = useCoinGecko(() => getQuotes(pp.markets.filter((m) => m.cg).map((m) => m.cg)), 60_000).data;
  // Ações brasileiras: cotação da B3 (brapi, em reais) e se o pregão está aberto
  const b3Tickers = pp.markets.filter((m) => m.b3).map((m) => m.b3!).join(",");
  const b3 = useCoinGecko(() => getB3(b3Tickers ? b3Tickers.split(",") : []), 60_000, `b3:${b3Tickers}`).data;
  const candles = useCoinGecko(() => (meta.b3 ? getB3Candles(meta.b3) : getOHLC(meta.cg, tf)), 60_000, meta.b3 ? `b3:${meta.b3}` : `${meta.cg}:${tf}`).data;
  const trades = useMarketTrades(pp.keys.programId, meta.market, bookTab === "negocios");
  const [nowS, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => { const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000); return () => clearInterval(t); }, []);

  // Mantém o preço do oráculo vivo enquanto alguém olha o mercado (o servidor só publica se estiver velho)
  useEffect(() => {
    let stop = false;
    const tick = async () => { if (document.visibilityState === "visible" && !stop) { await refreshOraclePrice([sel]); if (!stop) refresh(); } };
    tick();
    const t = setInterval(tick, 20_000);
    return () => { stop = true; clearInterval(t); };
  }, [sel, refresh]);
  useEffect(() => { pokeLiquidations(); const t = setInterval(pokeLiquidations, 90_000); return () => clearInterval(t); }, []);

  const maxLev = mk?.maxLeverage ?? am?.lev ?? 5;
  useEffect(() => { setLev((l) => Math.min(l, maxLev)); }, [maxLev]);
  const levNow = Math.min(lev, maxLev);

  const payOptions = cfg.symbols.filter((s) => s === "USDC" || poolFor(cfg, s, "USDC"));
  const payDec = pay === "USDC" ? 6 : data.decimals[pay] ?? (pay === "SOL" ? 9 : 6);
  const amount = parseAmount(input, payDec);
  const rawBal = data.bal[pay] ?? 0n;
  const payBal = cfg.tokens[pay]?.native ? (rawBal > SOL_RESERVE ? rawBal - SOL_RESERVE : 0n) : rawBal;
  let plan: ReturnType<typeof payWithUsdc> | null = null;
  try { plan = owner && amount ? payWithUsdc(cfg, data.pools, owner, pay, amount) : null; } catch { plan = null; }
  const usdcIn = plan?.usdcMin ?? (pay === "USDC" ? amount ?? 0n : 0n);
  const q = vault && mk && usdcIn > 0n ? X.quoteOpen(vault, side, levNow, usdcIn, mk.price) : null;
  const free = vault ? vault.pool - vault.reserved : 0n;
  const oiLeft = mk ? mk.maxOI - (side === X.LONG ? mk.longOI : mk.shortOI) : 0n;
  const price = mk ? X.fromMicro(mk.price) : 0;
  const age = mk ? Math.max(0, nowS - Number(mk.priceTime)) : null;
  const stale = age == null || age > Number(vault?.maxPriceAge ?? 30n);
  const b3q = meta.b3 ? b3?.quotes[meta.b3] : undefined;
  const cgq = meta.b3 ? (b3q?.usd != null ? { usd: b3q.usd, usd_24h_change: b3q.change } : undefined) : quotes?.[meta.cg];
  const b3Closed = !!meta.b3 && b3 != null && !b3.open;

  let err: string | null = null;
  if (!mk) err = tr("Mercado ainda não criado na rede", "Market not created on the network yet");
  else if (amount && amount > payBal) err = tr(`Saldo de ${pay} insuficiente`, `Not enough ${pay}`);
  else if (q && vault && usdcIn < vault.minCollateral) err = tr(`Mínimo ${fmt(vault.minCollateral, 6, 0)} USDC de margem`, `Minimum margin ${fmt(vault.minCollateral, 6, 0)} USDC`);
  else if (q && q.size > free) err = tr("O cofre está sem liquidez para esse tamanho", "The vault lacks liquidity for this size");
  else if (q && q.size > oiLeft) err = tr("Limite de exposição deste mercado atingido", "This market's exposure limit has been reached");
  else if (b3Closed) err = tr("Pregão da B3 fechado (dias úteis, 10h às 17h de Brasília)", "B3 market closed (weekdays, 10am to 5pm Brasília time)");
  else if (mk.paused) err = tr("Mercado pausado", "Market paused");

  const setPct = (p: number) => {
    if (!payBal) return;
    const v = (payBal * BigInt(p)) / 100n;
    setInput(fmtInput(v, payDec, payDec > 6 ? 6 : 2));
  };
  const pctUsed = payBal > 0n && amount ? Math.min(100, Number((amount * 100n) / payBal)) : 0;

  async function openPos() {
    if (!owner) return setVisible(true);
    if (!amount || err || !plan || !vault) return;
    setBusy("open");
    const fp = await freshPrices(connection, cfg, [sel], Number(vault.maxPriceAge));
    if (!fp.ok) { setBusy(null); return onTx(tr("Preço indisponível", "Price unavailable"), { ok: false, error: fp.error }); }
    const p = fp.prices[sel];
    const limit = side === X.LONG ? (p * (10000n + SLIP)) / 10000n : (p * (10000n - SLIP)) / 10000n;
    const b = await X.buildOpen(pp.keys, owner, meta.market, tokenAccount(cfg, "USDC", owner), side, levNow, plan.usdcMin, limit,
      (n) => connection.getMinimumBalanceForRentExemption(n).then(Number));
    const r = await send([...plan.ixs, ...b.instructions], [b.position]);
    setBusy(null);
    onTx(`${side === X.LONG ? "Long" : "Short"} ${levNow}x ${tr("em", "on")} ${meta.name} ${tr("com", "with")} ${fmt(plan.usdcMin, 6, 2)} ${tr("USDC de margem", "USDC margin")}`, r);
    if (r.ok) { setInput(""); refresh(); setBottomTab("posicoes"); }
  }

  const myOpen = positions.filter((x) => x.p.status === 1);
  const lines: ChartLine[] = useMemo(() => {
    const out: ChartLine[] = [];
    if (price > 0) out.push({ price, title: tr("Rede", "On-chain"), kind: "oracle" });
    for (const row of myOpen.filter((x) => x.market?.symbol === sel)) {
      out.push({ price: X.fromMicro(row.p.entry), title: `${row.p.side === X.LONG ? "Long" : "Short"} ${row.p.leverage}x`, kind: "entry" });
      if (vault) out.push({ price: X.liqPriceOf(vault, row.p, BigInt(nowS)), title: "Liq.", kind: "liq" });
    }
    return out;
    // nowS fica de fora de propósito: as linhas não precisam redesenhar a cada segundo
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [price, myOpen.length, sel, vault, positions]);

  const units = q && price > 0 ? Number(q.size) / 1e6 / price : 0;
  const quickLev = [1, 2, 3, 5, 10, 20].filter((x) => x <= maxLev);

  return (
    <div className="px">
      {/* Fita de mercados */}
      <div className="px-ticker" role="tablist" aria-label={tr("Mercados", "Markets")}>
        {pp.markets.map((m) => {
          const st = markets[m.symbol], c = m.b3 ? b3?.quotes[m.b3]?.change : quotes?.[m.cg]?.usd_24h_change;
          return (
            <button key={m.symbol} type="button" role="tab" aria-selected={sel === m.symbol} className={`px-tick${sel === m.symbol ? " on" : ""}`} onClick={() => setSel(m.symbol)}>
              <AssetIcon cg={m.cg} label={m.symbol} size={20} kind={X.assetMeta(m.symbol)?.kind ?? "stock"} />
              <strong>{m.symbol}</strong>
              <span className="px-tick-p">{st ? money(X.fromMicro(st.price)) : "—"}</span>
              {c != null && <span className={c >= 0 ? "up-t" : "down-t"}>{chg(c)}</span>}
            </button>
          );
        })}
      </div>

      {/* Cabeçalho do mercado */}
      <div className="px-head card">
        <label className="px-pick">
          <AssetIcon cg={meta.cg} label={sel} size={32} kind={am?.kind ?? "stock"} />
          <span className="px-pick-name"><strong>{sel}</strong><span className="muted small">{meta.name}</span></span>
          <span className="px-badge">{maxLev}x</span>
          <select aria-label={tr("Escolher mercado", "Choose market")} value={sel} onChange={(e) => setSel(e.target.value)}>
            {pp.markets.map((m) => <option key={m.symbol} value={m.symbol}>{m.symbol} · {m.name}</option>)}
          </select>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
        </label>
        <dl className="px-stats">
          <div className="px-price"><dt title={tr("Preço publicado na rede pelo oráculo da Feira: é por ele que as posições abrem e fecham", "Price posted on-chain by the Feira oracle: positions open and close at this price")}>{tr("Preço na rede", "On-chain price")}</dt><dd className="px-big">{mk ? usd(price) : "—"}</dd></div>
          {meta.b3
            ? <div><dt title={tr("Cotação da B3 pela brapi, com atraso de até 30 min", "B3 quote from brapi, delayed up to 30 min")}>B3{b3Closed ? tr(" (fechada)", " (closed)") : ""}</dt><dd>{b3q ? `R$ ${money(b3q.brl, 2)}` : "—"}</dd></div>
            : <div><dt>CoinGecko</dt><dd>{cgq ? usd(cgq.usd) : "—"}</dd></div>}
          <div><dt>24 h</dt><dd className={(cgq?.usd_24h_change ?? 0) >= 0 ? "up-t" : "down-t"}>{cgq?.usd_24h_change != null ? chg(cgq.usd_24h_change) : "—"}</dd></div>
          <div><dt>{tr("Atualizado", "Updated")}</dt><dd className={stale ? "warn-t" : ""}>{age != null ? tr(`há ${ago(age)}`, `${ago(age)} ago`) : "—"}</dd></div>
          <div><dt>{tr("Long aberto", "Open long")}</dt><dd>{mk ? compactUsd(Number(mk.longOI) / 1e6) : "—"}</dd></div>
          <div><dt>{tr("Short aberto", "Open short")}</dt><dd>{mk ? compactUsd(Number(mk.shortOI) / 1e6) : "—"}</dd></div>
          <div><dt title={tr("Taxa por manter a posição aberta", "Fee for keeping the position open")}>{tr("Empréstimo", "Borrow")}</dt><dd>{vault ? `${(vault.borrowBpd / 100).toLocaleString(loc())}%/${tr("dia", "day")}` : "—"}</dd></div>
        </dl>
      </div>

      <div className="px-grid">
        {/* Gráfico */}
        <section className="px-chart card" aria-label={tr(`Gráfico de ${meta.name}`, `${meta.name} chart`)}>
          <div className="px-bar">
            {!meta.b3 && <div className="px-tf" role="radiogroup" aria-label={tr("Tempo gráfico", "Timeframe")}>
              {TIMEFRAMES.map((t) => (
                <button key={t.id} type="button" role="radio" aria-checked={tf === t.id} className={tf === t.id ? "on" : ""} onClick={() => setTf(t.id)}>{t.label}</button>
              ))}
            </div>}
            <span className="muted small">{meta.b3 ? tr("Ação brasileira (sintética) · candles diários da brapi, em US$ pelo dólar de hoje", "Brazilian stock (synthetic) · daily brapi candles, in US$ at today's rate") : am?.kind === "stock" ? <>{tr("Ação tokenizada", "Tokenized stock")} (<Term tip={G.xstock()}>xStock</Term>)</> : tr("Cripto", "Crypto")}{meta.b3 ? "" : <> · {tr("candles da CoinGecko", "CoinGecko candles")}</>}</span>
          </div>
          {candles && candles.length > 1
            ? <Candles candles={candles} live={cgq?.usd} lines={lines} theme={theme} />
            : <div className="px-candles px-ph" aria-hidden="true">{candles ? tr("Sem candles para este mercado agora.", "No candles for this market right now.") : tr("Carregando gráfico…", "Loading chart…")}</div>}
        </section>

        {/* Cofre (no lugar do livro de ofertas) */}
        <aside className="px-book card" aria-label={tr("Liquidez do cofre", "Vault liquidity")}>
          <div className="px-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={bookTab === "cofre"} className={bookTab === "cofre" ? "on" : ""} onClick={() => setBookTab("cofre")}>{tr("Cofre", "Vault")}</button>
            <button type="button" role="tab" aria-selected={bookTab === "negocios"} className={bookTab === "negocios" ? "on" : ""} onClick={() => setBookTab("negocios")}>{tr("Negócios", "Trades")}</button>
          </div>
          {bookTab === "cofre" ? (
            <div className="px-vault">
              <p className="muted small">{tr("Sem livro de ofertas: você negocia contra o cofre da casa, no preço publicado na rede. Se o preço andar mais de 0,5% contra você até a confirmação, a operação é recusada.", "No order book: you trade against the house vault, at the price posted on-chain. If the price moves more than 0.5% against you before confirmation, the trade is refused.")}</p>
              <Meter label={tr("Liquidez livre", "Free liquidity")} value={vault ? Number(free) / 1e6 : 0} total={vault ? Number(vault.pool) / 1e6 : 0} tone="accent" />
              {mk && <Meter label={`Long ${sel}`} value={Number(mk.longOI) / 1e6} total={Number(mk.maxOI) / 1e6} tone="up" />}
              {mk && <Meter label={`Short ${sel}`} value={Number(mk.shortOI) / 1e6} total={Number(mk.maxOI) / 1e6} tone="down" />}
              <dl className="kv small">
                <div className="kv-row"><dt>{tr("Cofre total", "Total vault")}</dt><dd>{vault ? usd(Number(vault.pool) / 1e6, 0) : "—"}</dd></div>
                <div className="kv-row"><dt>{tr("Reservado p/ lucros", "Reserved for profits")}</dt><dd>{vault ? usd(Number(vault.reserved) / 1e6, 0) : "—"}</dd></div>
                <div className="kv-row"><dt>{tr("Margem dos traders", "Traders' margin")}</dt><dd>{vault ? usd(Number(vault.collTotal) / 1e6, 0) : "—"}</dd></div>
                <div className="kv-row"><dt>{tr("Teto por lado", "Cap per side")}</dt><dd>{mk ? usd(Number(mk.maxOI) / 1e6, 0) : "—"}</dd></div>
                <div className="kv-row"><dt>{tr("Manutenção", "Maintenance")}</dt><dd>{vault ? `${(vault.liqBps / 100).toLocaleString(loc())}%` : "—"}</dd></div>
              </dl>
            </div>
          ) : (
            <div className="px-trades">
              <div className="px-trades-h small muted"><span>{tr("Lado", "Side")}</span><span>{tr("Tamanho", "Size")}</span><span>{tr("Entrada", "Entry")}</span></div>
              {trades == null && <p className="muted small">{tr("Carregando…", "Loading…")}</p>}
              {trades && trades.length === 0 && <p className="muted small">{tr("Nenhum negócio neste mercado ainda.", "No trades in this market yet.")}</p>}
              {trades?.map((t, i) => (
                <div key={i} className="px-trade small" title={when(t.openTime)}>
                  <span className={`px-side-tag ${t.side === X.LONG ? "up" : "down"}`}><SideIcon long={t.side === X.LONG} />{t.side === X.LONG ? "Long" : "Short"} {t.leverage}x</span>
                  <span>{money(Number(t.size) / 1e6, 0)}</span>
                  <span>{money(X.fromMicro(t.entry))}</span>
                </div>
              ))}
            </div>
          )}
        </aside>

        {/* Ordem */}
        <aside className="px-order stall" aria-label={tr("Abrir posição", "Open position")}>
          {/* a barraca do Trade: sanefa, toldo com borda em ondas, estacas e balcão (só desenho), como no Swap */}
          <div className="stall-valance" aria-hidden="true" />
          <div className="awning" aria-hidden="true" />
          <div className="stall-body">
          <div className="card px-order-card">
          <div className="px-order-head"><h2 className="h-card">{tr("Abrir posição", "Open position")}</h2><span className="px-kind">{tr("A mercado", "Market")}</span></div>
          <div className="px-side" role="radiogroup" aria-label={tr("Direção", "Direction")}>
            <button type="button" role="radio" aria-checked={side === X.LONG} className={`px-side-btn long${side === X.LONG ? " on up" : ""}`} onClick={() => setSide(X.LONG)}><SideIcon long />{tr("Long · Comprar", "Long · Buy")}</button>
            <button type="button" role="radio" aria-checked={side === X.SHORT} className={`px-side-btn short${side === X.SHORT ? " on down" : ""}`} onClick={() => setSide(X.SHORT)}><SideIcon long={false} />{tr("Short · Vender", "Short · Sell")}</button>
          </div>
          <div className="row between small"><span className="muted">{tr("Disponível", "Available")}</span><span>{owner ? `${fmt(payBal, payDec, payDec > 6 ? 4 : 2)} ${pay}` : "—"}</span></div>

          <div className="px-field">
            <span className="small muted"><label htmlFor="perp-in">{tr("Margem (você coloca)", "Margin (you put in)")}</label> <Term tip={G.margem()}>?</Term></span>
            <div className="row">
              <span className="px-tag"><input id="perp-in" className="amount sm" inputMode="decimal" placeholder={zero()} value={input} onChange={(e) => setInput(e.target.value)} autoComplete="off" /></span>
              {payOptions.length > 1 ? <TokenSelect label={tr("Pagar com", "Pay with")} value={pay} options={payOptions} onChange={(s) => { setPay(s); setInput(""); }} /> : <span className="muted">USDC</span>}
            </div>
            <input type="range" className="px-range" min={0} max={100} step={1} value={pctUsed} aria-label={tr("Porcentagem do saldo", "Balance percentage")} disabled={!owner || !payBal}
              onChange={(e) => setPct(Number(e.target.value))} />
            <div className="px-pcts">{[25, 50, 75, 100].map((p) => <button key={p} type="button" disabled={!owner || !payBal} onClick={() => setPct(p)}>{p === 100 ? tr("Máx", "Max") : `${p}%`}</button>)}</div>
          </div>

          <div className="px-field">
            <div className="row between small"><span className="muted"><label htmlFor="perp-lev">{tr("Alavancagem", "Leverage")}</label> <Term tip={G.alavancagem()}>?</Term></span><strong className="px-levnum">{levNow}x</strong></div>
            <input id="perp-lev" type="range" className="px-range lev" min={1} max={maxLev} step={1} value={levNow} onChange={(e) => setLev(Number(e.target.value))} />
            <div className="px-pcts">{quickLev.map((x) => <button key={x} type="button" className={levNow === x ? "on" : ""} onClick={() => setLev(x)}>{x}x</button>)}</div>
          </div>

          <button type="button" className={`btn big ${side === X.LONG ? "up" : "down"}`} disabled={!!busy || (!!owner && (!amount || !!err || !plan))} onClick={openPos}>
            {busy === "open" ? tr("Confirmando…", "Confirming…") : !owner ? tr("Conectar carteira", "Connect wallet") : err ?? (amount ? `${side === X.LONG ? "Long" : "Short"} ${levNow}x · ${q ? usd(Number(q.size) / 1e6, 2) : ""}` : tr("Digite a margem", "Enter margin"))}
          </button>

          <dl className="kv small px-summary">
            {pay !== "USDC" && plan && <div className="kv-row"><dt>{tr("Troca na Feira", "Swap on Feira")}</dt><dd>{fmt(amount!, payDec, 4)} {pay} → {fmt(plan.usdcMin, 6, 2)} USDC</dd></div>}
            <div className="kv-row"><dt>{tr("Tamanho da posição", "Position size")}</dt><dd>{q ? `${usd(Number(q.size) / 1e6)} · ${units.toLocaleString(loc(), { maximumFractionDigits: 6 })} ${sel}` : "—"}</dd></div>
            <div className="kv-row"><dt>{tr("Preço esperado", "Expected price")}</dt><dd>{mk ? usd(price) : "—"}</dd></div>
            <div className="kv-row"><dt><Term tip={G.liquidacao()}>{tr("Liquidação", "Liquidation")}</Term> {tr("(estimada)", "(estimated)")}</dt><dd className={q ? "warn-t" : ""}>{q ? `${usd(q.liqPrice)} (${side === X.LONG ? "−" : "+"}${q.liqMovePct.toLocaleString(loc(), { maximumFractionDigits: 1 })}%)` : "—"}</dd></div>
            <div className="kv-row"><dt>{tr("Margem depois da taxa", "Margin after fee")}</dt><dd>{q ? usd(Number(q.coll) / 1e6) : "—"}</dd></div>
            <div className="kv-row"><dt>{tr("Lucro máximo", "Max profit")}</dt><dd>{q ? usd(Number(q.maxProfit) / 1e6) : "—"}</dd></div>
            <div className="kv-row"><dt>{tr("Proteção de preço", "Price protection")}</dt><dd>{tr("0,5%", "0.5%")}</dd></div>
            <div className="kv-row"><dt>{tr("Taxas", "Fees")}</dt><dd>{vault ? `${(vault.openBps / 100).toLocaleString(loc())}% ${tr("entrada", "open")} · ${(vault.closeBps / 100).toLocaleString(loc())}% ${tr("saída", "close")} ${tr("(do tamanho)", "(of size)")}${q ? ` · ${usd(Number(q.fee) / 1e6)} ${tr("agora", "now")}` : ""}` : "—"}</dd></div>
          </dl>
          <p className="note">{tr("Prejuízo nunca passa da ", "Losses never exceed your ")}<Term tip={G.margem()}>{tr("margem", "margin")}</Term>{tr("; lucro vai até o tamanho da posição. Tokens de teste, sem valor.", "; profit is capped at the position size. Test tokens with no value.")}</p>
          </div>
          </div>
          <div className="stall-counter caixote" aria-hidden="true" />
        </aside>

        {/* Posições e histórico */}
        <section className="px-bottom card" aria-label={tr("Suas posições", "Your positions")}>
          <div className="px-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={bottomTab === "posicoes"} className={bottomTab === "posicoes" ? "on" : ""} onClick={() => setBottomTab("posicoes")}>{tr("Posições", "Positions")} ({myOpen.length})</button>
            <button type="button" role="tab" aria-selected={bottomTab === "historico"} className={bottomTab === "historico" ? "on" : ""} onClick={() => setBottomTab("historico")}>{tr("Histórico", "History")}</button>
          </div>
          <PositionsTable cfg={cfg} feira={feira} rows={positions} markets={markets} vault={vault} onTx={onTx} refresh={refresh} busy={busy} setBusy={setBusy}
            mode={bottomTab} onPick={setSel} />
        </section>
      </div>
    </div>
  );
}

/** Seta de long (sobe) ou short (desce): a direção nunca depende só da cor. */
function SideIcon({ long }: { long: boolean }) {
  return (
    <svg className="px-side-ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {long ? <><path d="M5 17 17 5" /><path d="M8 5h9v9" /></> : <><path d="M5 7l12 12" /><path d="M17 10v9H8" /></>}
    </svg>
  );
}

function Meter({ label, value, total, tone }: { label: string; value: number; total: number; tone: "accent" | "up" | "down" }) {
  const pct = total > 0 ? Math.min(100, (value / total) * 100) : 0;
  return (
    <div className="px-meter">
      <div className="row between small"><span className="muted">{label}</span><span>{compactUsd(value)} <span className="muted">/ {compactUsd(total)}</span></span></div>
      <div className="px-meter-bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={total} aria-valuenow={value}><span className={`t-${tone}`} style={{ width: `${pct}%` }} /></div>
    </div>
  );
}

type TableProps = {
  cfg: FeiraConfig; feira: ReturnType<typeof useFeira>; rows: PosRow[]; markets: Record<string, X.MarketState>; vault: X.VaultState | null;
  onTx: Props["onTx"]; refresh: () => void; busy: string | null; setBusy: (s: string | null) => void;
};

/** Fechar uma posição: atualiza o preço na rede e fecha com proteção de 0,5% (ou pelo último preço, se o oráculo parou). */
function useClose({ cfg, feira, onTx, refresh, setBusy, vault }: Pick<TableProps, "cfg" | "feira" | "onTx" | "refresh" | "setBusy" | "vault">) {
  const pp = cfg.perps!;
  const { connection } = useConnection();
  const { owner, send } = feira;
  return useCallback(async (row: PosRow, emergency = false) => {
    if (!owner || !row.market) return;
    setBusy(row.address.toBase58());
    const dst = tokenAccount(cfg, "USDC", owner);
    let ix;
    if (emergency) ix = X.emergencyIx(pp.keys, owner, row.market.market, row.address, dst);
    else {
      const fp = await freshPrices(connection, cfg, [row.market.symbol], Number(vault?.maxPriceAge ?? 30n));
      if (!fp.ok) { setBusy(null); return onTx(tr("Preço indisponível", "Price unavailable"), { ok: false, error: fp.error }); }
      const price = fp.prices[row.market.symbol];
      const limit = row.p.side === X.LONG ? (price * (10000n - SLIP)) / 10000n : (price * (10000n + SLIP)) / 10000n;
      ix = X.closeIx(pp.keys, owner, row.market.market, row.address, dst, limit);
    }
    const r = await send([ix]);
    setBusy(null);
    onTx(`${tr("Posição fechada", "Position closed")}${emergency ? tr(" pelo último preço", " at last price") : ""}: ${row.market.symbol}`, r);
    if (r.ok) refresh();
  }, [cfg, pp, connection, owner, send, onTx, refresh, setBusy, vault]);
}

function PositionsTable(props: TableProps & { mode: "posicoes" | "historico"; onPick?: (s: string) => void }) {
  const { rows, markets, vault, busy, mode, onPick, feira } = props;
  const close = useClose(props);
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (!feira.owner) return <p className="muted small px-empty">{tr("Conecte a carteira para ver suas posições.", "Connect your wallet to see your positions.")}</p>;
  const open = rows.filter((x) => x.p.status === 1);
  const done = rows.filter((x) => x.p.status !== 1);
  if (mode === "posicoes" && open.length === 0) return <p className="muted small px-empty">{tr("Nenhuma posição aberta.", "No open positions.")}</p>;
  if (mode === "historico" && done.length === 0) return <p className="muted small px-empty">{tr("Nenhuma posição fechada ainda.", "No closed positions yet.")}</p>;
  return (
    <div className="table-wrap">
      {mode === "posicoes" ? (
        <table className="px-table">
          <thead><tr><th>{tr("Mercado", "Market")}</th><th>{tr("Lado", "Side")}</th><th>{tr("Tamanho", "Size")}</th><th>{tr("Margem", "Margin")}</th><th>{tr("Entrada", "Entry")}</th><th>{tr("Atual", "Current")}</th><th>{tr("Liquidação", "Liquidation")}</th><th>{tr("Resultado", "P&L")}</th><th /></tr></thead>
          <tbody>
            {open.map((row) => {
              const m = row.market ? markets[row.market.symbol] : undefined;
              const qx = vault && m ? X.quoteExit(vault, row.p, m.price, now) : null;
              const pct = qx ? (qx.pnl / Number(row.p.collateral)) * 100 : 0;
              const stuck = vault && m && now - m.priceTime > vault.emergencyAge;
              return (
                <tr key={row.address.toBase58()}>
                  <td><button type="button" className="link-btn px-sym" onClick={() => row.market && onPick?.(row.market.symbol)}><AssetIcon cg={row.market?.cg} label={row.market?.symbol ?? "?"} size={16} kind={X.assetMeta(row.market?.symbol ?? "")?.kind ?? "stock"} /><strong>{row.market?.symbol ?? "?"}</strong></button></td>
                  <td><span className={`px-side-tag ${row.p.side === X.LONG ? "up" : "down"}`}><SideIcon long={row.p.side === X.LONG} />{row.p.side === X.LONG ? "Long" : "Short"} {row.p.leverage}x</span></td>
                  <td>{usd(Number(row.p.size) / 1e6)}</td>
                  <td>{usd(Number(row.p.collateral) / 1e6)}</td>
                  <td>{money(X.fromMicro(row.p.entry))}</td>
                  <td>{m ? money(X.fromMicro(m.price)) : "—"}</td>
                  <td className="warn-t">{vault ? money(X.liqPriceOf(vault, row.p, now)) : "—"}</td>
                  <td className={qx && qx.pnl >= 0 ? "up-t" : "down-t"}>
                    {qx ? `${qx.pnl >= 0 ? "+" : "−"}${money(Math.abs(qx.pnl) / 1e6)} (${pct >= 0 ? "+" : ""}${pct.toLocaleString(loc(), { maximumFractionDigits: 1 })}%)` : "—"}
                    {qx?.liquidatable && <span className="tag">{tr("em liquidação", "liquidating")}</span>}
                  </td>
                  <td>
                    {stuck
                      ? <button type="button" className="btn secondary sm" disabled={!!busy} onClick={() => close(row, true)} title={tr("O oráculo está parado há dias: fecha pelo último preço publicado", "The oracle has been stalled for days: closes at the last posted price")}>{tr("Fechar pelo último preço", "Close at last price")}</button>
                      : <button type="button" className="btn secondary sm" disabled={!!busy || !!qx?.liquidatable} title={qx?.liquidatable ? tr("A perda passou do limite: a posição pode ser liquidada a qualquer momento.", "The loss is past the limit: the position can be liquidated at any time.") : undefined} onClick={() => close(row)}>{busy === row.address.toBase58() ? "…" : `${tr("Fechar", "Close")} · ${qx ? money(Number(qx.payout) / 1e6) : ""}`}</button>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <table className="px-table">
          <thead><tr><th>{tr("Mercado", "Market")}</th><th>{tr("Lado", "Side")}</th><th>{tr("Tamanho", "Size")}</th><th>{tr("Entrada", "Entry")}</th><th>{tr("Saída", "Exit")}</th><th>{tr("Resultado", "P&L")}</th><th>{tr("Situação", "Status")}</th><th>{tr("Abertura", "Opened")}</th></tr></thead>
          <tbody>
            {done.slice(0, 30).map((row) => {
              const res = Number(row.p.payout) - Number(row.p.collateral);
              const r = row.p.status === 3 ? -Number(row.p.collateral) : res;
              return (
                <tr key={row.address.toBase58()}>
                  <td><span className="px-sym"><AssetIcon cg={row.market?.cg} label={row.market?.symbol ?? "?"} size={16} kind={X.assetMeta(row.market?.symbol ?? "")?.kind ?? "stock"} /><strong>{row.market?.symbol ?? "?"}</strong></span></td>
                  <td><span className={`px-side-tag ${row.p.side === X.LONG ? "up" : "down"}`}><SideIcon long={row.p.side === X.LONG} />{row.p.side === X.LONG ? "Long" : "Short"} {row.p.leverage}x</span></td>
                  <td>{usd(Number(row.p.size) / 1e6)}</td>
                  <td>{money(X.fromMicro(row.p.entry))}</td>
                  <td>{row.p.exit ? money(X.fromMicro(row.p.exit)) : "—"}</td>
                  <td className={r >= 0 ? "up-t" : "down-t"}>{r >= 0 ? "+" : "−"}{money(Math.abs(r) / 1e6)}</td>
                  <td>{isEn() ? STATUS_EN[row.p.status] : X.STATUS[row.p.status]}</td>
                  <td className="muted">{when(row.p.openTime)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** Versão compacta para o Perfil: posições abertas e as últimas fechadas. */
export function Positions(props: TableProps & { compact?: boolean }) {
  if (!props.feira.owner) return null;
  return (
    <section className="card px-positions" aria-label={tr("Suas posições de long/short", "Your long/short positions")}>
      <h3 className="h-token">Long/short</h3>
      <PositionsTable {...props} mode="posicoes" />
      {props.rows.some((x) => x.p.status !== 1) && (<><h4 className="small muted">{tr("Histórico", "History")}</h4><PositionsTable {...props} mode="historico" /></>)}
    </section>
  );
}
