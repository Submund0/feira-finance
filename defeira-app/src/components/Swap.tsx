import { useMemo, useState } from "react";
import { useConnection } from "@solana/wallet-adapter";
import { useWalletModal } from "@solana/wallet-adapter";
import * as nora from "../lib/nora";
import { poolFor } from "../lib/config";
import type { FeiraConfig, Sym } from "../lib/config";
import type { useFeira, TxResult } from "../lib/useFeira";
import { buildSwap, SOL_RESERVE } from "../lib/actions";
import { fmt, num, parseAmount, pct, fmtInput, zero } from "../lib/format";
import { marketPrice, chg } from "../lib/coingecko";
import type { Prices } from "../lib/coingecko";
import { useSpot, spotRoute, findAsset } from "../lib/useSpot";
import { usePerps, freshPrices } from "../lib/usePerps";
import * as X from "../lib/perps";
import { AssetIcon, BASE_CG } from "./AssetIcon";
import { loc, usdSym, tr } from "../lib/i18n";

const DOTS: Record<string, string> = { USDC: "usdc", BRS: "brs", SOL: "sol" };

/** Seletor com moedas e ações tokenizadas (select nativo, com grupos). */
function AssetSelect({ cfg, label, value, onChange }: { cfg: FeiraConfig; label: string; value: string; onChange: (s: string) => void }) {
  const assets = cfg.spot?.assets ?? [];
  const crypto = assets.filter((a) => X.assetMeta(a.symbol)?.kind === "crypto");
  const stocks = assets.filter((a) => X.assetMeta(a.symbol)?.kind !== "crypto");
  return (
    <label className="pill select">
      {(() => {
        const a = assets.find((x) => x.token === value);
        const cgId = a?.cg ?? BASE_CG[value];
        const kind = a ? X.assetMeta(a.symbol)?.kind ?? "stock" : "crypto";
        return cgId ? <AssetIcon cg={cgId} label={value} size={30} kind={kind} /> : <span className={`dot ${DOTS[value] ?? "asset"}`} aria-hidden="true" />;
      })()}
      <span className="sel-val" aria-hidden="true">{value}</span>
      <span className="sr-only">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <optgroup label={tr("Moedas", "Coins")}>
          {cfg.symbols.map((o) => <option key={o} value={o}>{o}</option>)}
          {crypto.map((a) => <option key={a.token} value={a.token}>{a.token} · {a.name}</option>)}
        </optgroup>
        {stocks.length > 0 && (
          <optgroup label={tr("Ações tokenizadas", "Tokenized stocks")}>
            {stocks.map((a) => <option key={a.token} value={a.token}>{a.token} · {a.name}</option>)}
          </optgroup>
        )}
      </select>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
    </label>
  );
}

/* ---- Peças só de desenho, iguais nos dois tipos de swap ---- */

/** Botão de slippage com o ícone de ajuste. */
function SlipChip({ slippageBps, onSlippage }: { slippageBps: number; onSlippage: () => void }) {
  return (
    <button type="button" className="chip" onClick={onSlippage} title={tr("Quanto o preço pode piorar até a troca ser cancelada. Toque para mudar: 0,1% · 0,5% · 1% · 3%.", "How much worse the price can get before the swap is cancelled. Tap to change: 0.1% · 0.5% · 1% · 3%.")}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></svg>
      Slippage {pct(slippageBps / 10000, slippageBps % 100 ? (slippageBps % 10 ? 2 : 1) : 0)}
    </button>
  );
}

/** Botão redondo de inverter, entre duas linhas tracejadas. */
function FlipRow({ onFlip }: { onFlip: () => void }) {
  return (
    <div className="sw-flip">
      <button type="button" className="flip" aria-label={tr("Inverter direção", "Flip direction")} onClick={onFlip}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 4v15M4 15l4 4 4-4M16 20V5M12 9l4-4 4 4" /></svg>
      </button>
    </div>
  );
}

const WarnIcon = ({ size = 22 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3.5 2.5 20h19z" /><path d="M12 10v4.5M12 17.3v.2" /></svg>
);
const InfoIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8v.2" /></svg>
);

interface Props {
  cfg: FeiraConfig;
  feira: ReturnType<typeof useFeira>;
  slippageBps: number;
  onSlippage: () => void;
  onTx: (label: string, r: TxResult) => void;
  prices?: Prices | null;
}

export function Swap({ cfg, feira, slippageBps, onSlippage, onTx, prices }: Props) {
  const { owner } = feira;
  const { setVisible } = useWalletModal();
  const { connection } = useConnection();
  const [from, setFromRaw] = useState<string>("USDC");
  const [to, setToRaw] = useState<string>("BRS");
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const spot = useSpot(cfg, owner);
  const perps = usePerps(cfg, null, 20_000);
  const fa = findAsset(cfg, from), ta = findAsset(cfg, to);
  if (fa || ta) return (
    <SpotSwap cfg={cfg} feira={feira} slippageBps={slippageBps} onSlippage={onSlippage} onTx={onTx}
      from={from} to={to} setFrom={setFromRaw} setTo={setToRaw} input={input} setInput={setInput} busy={busy} setBusy={setBusy}
      spot={spot} markets={perps.markets} connection={connection} />
  );
  return <BaseSwap {...{ cfg, feira, slippageBps, onSlippage, onTx, prices, input, setInput, busy, setBusy, setVisible }}
    from={from as Sym} to={to as Sym} setFrom={setFromRaw} setTo={setToRaw} />;
}

type SetS = (s: string) => void;

function BaseSwap({ cfg, feira, slippageBps, onSlippage, onTx, prices, from, to, setFrom, setTo, input, setInput, busy, setBusy, setVisible }: Props & {
  from: Sym; to: Sym; setFrom: SetS; setTo: SetS; input: string; setInput: SetS; busy: boolean; setBusy: (b: boolean) => void; setVisible: (b: boolean) => void;
}) {
  const { data, owner, send } = feira;

  const def = poolFor(cfg, from, to);
  const pool = def ? data.pools[def.id] ?? null : null;
  const aToB = def ? def.a === from : true;
  const decIn = data.decimals[from] ?? 6;
  const decOut = data.decimals[to] ?? 6;
  const rawBal = data.bal[from] ?? 0n;
  const balIn = cfg.tokens[from]?.native ? (rawBal > SOL_RESERVE ? rawBal - SOL_RESERVE : 0n) : rawBal;
  const balOut = data.bal[to] ?? 0n;
  const amountIn = parseAmount(input, decIn);

  const q = useMemo(() => {
    if (!pool || !amountIn || amountIn <= 0n) return null;
    const out = nora.quoteSwap(pool, aToB, amountIn);
    const [rin, rout] = aToB ? [pool.reserveA, pool.reserveB] : [pool.reserveB, pool.reserveA];
    const ideal = Number(amountIn) * (Number(rout) / Number(rin));
    return {
      out,
      minOut: nora.withSlippage(out, slippageBps),
      impact: ideal > 0 ? 1 - Number(out) / ideal : 0,
      fee: (amountIn * BigInt(pool.feeBps)) / 10000n,
    };
  }, [pool, amountIn, aToB, slippageBps]);

  // preço de 1 `from` em `to`, ajustado pelos decimais
  const price = pool ? (aToB ? nora.spotPrice(pool) : 1 / nora.spotPrice(pool)) : 0;
  const priceLine = !pool ? "—" : `1 ${from} = ${num(price, price < 1 ? 6 : 4)} ${to}`;
  // Referência de mercado (CoinGecko): quanto a pool paga a mais ou a menos que o preço global
  const mkt = prices ? marketPrice(prices, from, to) : null;
  const effective = q && amountIn ? (Number(q.out) / 10 ** decOut) / (Number(amountIn) / 10 ** decIn) : price;
  const vsMarket = mkt && effective ? effective / mkt - 1 : null;

  const pick = (side: "from" | "to", s: string) => {
    if (side === "from") { if (s === to) setTo(from); setFrom(s); }
    else { if (s === from) setFrom(to); setTo(s); }
    setInput("");
  };

  let label = "Swap";
  let disabled = false;
  if (!owner) label = tr("Conectar carteira", "Connect wallet");
  else if (!def) { label = tr("Par indisponível", "Pair unavailable"); disabled = true; }
  else if (!pool) { label = tr("Carregando pool…", "Loading pool…"); disabled = true; }
  else if (input && amountIn === null) { label = tr("Valor inválido", "Invalid amount"); disabled = true; }
  else if (!amountIn) { label = tr("Digite um valor", "Enter an amount"); disabled = true; }
  else if (amountIn > balIn) { label = tr(`Saldo de ${from} insuficiente`, `Not enough ${from}`); disabled = true; }
  else if (!q || q.out === 0n) { label = tr("Valor pequeno demais", "Amount too small"); disabled = true; }
  if (busy) { label = tr("Confirmando…", "Confirming…"); disabled = true; }

  async function onSwap() {
    if (!owner) return setVisible(true);
    if (!q || !amountIn || !def) return;
    setBusy(true);
    const r = await send(buildSwap(cfg, def, owner, from, amountIn, q.minOut));
    setBusy(false);
    onTx(`Swap ${fmt(amountIn, decIn)} ${from} → ${fmt(q.out, decOut, 4)} ${to}`, r);
    if (r.ok) setInput("");
  }

  // Preço pior que o mercado vira um alerta vermelho com ícone; neutro ou melhor fica na lista de detalhes
  const vsLabel = q ? tr("Seu preço vs mercado", "Your price vs market") : tr("Pool vs mercado", "Pool vs market");
  const vsText = vsMarket === null ? "" : `${chg(vsMarket * 100)}${vsMarket >= 0.005 ? tr(" · melhor que o mercado", " · better than market") : vsMarket <= -0.02 ? tr(" · pior que o mercado", " · worse than market") : ""}`;
  const vsBad = vsMarket !== null && !!pool && vsMarket < -0.02;

  return (
    <section id="swap" className="card swap" aria-labelledby="swap-h">
      <div className="sw-head">
        <h2 id="swap-h" className="h-card">Swap</h2>
        <SlipChip slippageBps={slippageBps} onSlippage={onSlippage} />
      </div>

      <div className="sw-field">
        <div className="sw-label-row">
          <label htmlFor="swap-in">{tr("Você paga", "You pay")}</label>
          <button type="button" className="link-btn" onClick={() => setInput(fmtInput(balIn, decIn, decIn))}>
            {tr("Saldo", "Balance")}: {fmt(balIn, decIn, from === "SOL" ? 4 : 2)} {from}
          </button>
        </div>
        <div className="sw-line">
          <div className="sw-tag pay">
            <input id="swap-in" className="amount" inputMode="decimal" placeholder={zero()} autoComplete="off"
              value={input} onChange={(e) => setInput(e.target.value)} />
          </div>
          <AssetSelect cfg={cfg} label={tr("Token que você paga", "Token you pay")} value={from} onChange={(s) => pick("from", s)} />
        </div>
      </div>

      <FlipRow onFlip={() => { setFrom(to); setTo(from); setInput(""); }} />

      <div className="sw-field">
        <div className="sw-label-row"><span>{tr("Você recebe", "You receive")}</span><span className="sw-bal">{tr("Saldo", "Balance")}: {fmt(balOut, decOut, to === "SOL" ? 4 : 2)} {to}</span></div>
        <div className="sw-line">
          <div className="sw-tag get"><span className="amount">{q ? fmt(q.out, decOut, 6) : zero()}</span></div>
          <AssetSelect cfg={cfg} label={tr("Token que você recebe", "Token you receive")} value={to} onChange={(s) => pick("to", s)} />
        </div>
      </div>

      <dl className="kv sw-kv">
        <dt>{tr("Preço", "Price")}</dt><dd>{priceLine}</dd>
        <dt>{tr("Impacto no preço (com taxa)", "Price impact (incl. fee)")}</dt><dd className={q && q.impact > 0.03 ? "warn" : ""}>{q ? pct(q.impact) : "—"}</dd>
        <dt>{tr("Taxa da pool", "Pool fee")}</dt><dd>{pool ? `${pct(pool.feeBps / 10000)}${q ? ` · ${fmt(q.fee, decIn)} ${from}` : ""}` : "—"}</dd>
        <dt>{tr("Mínimo recebido", "Minimum received")}</dt><dd>{q ? `${fmt(q.minOut, decOut)} ${to}` : "—"}</dd>
        {mkt && <><dt>{tr("Mercado", "Market")} <span className="muted">(CoinGecko)</span></dt><dd>1 {from} = {num(mkt, mkt < 1 ? 6 : 4)} {to}</dd></>}
        {vsMarket !== null && pool && !vsBad && <><dt>{vsLabel}</dt><dd className={vsMarket >= 0 ? "up-t" : ""}>{vsText}</dd></>}
      </dl>
      {vsBad && (
        <div className="sw-alert">
          <WarnIcon />
          <div><span>{vsLabel}</span><strong>{vsText}</strong></div>
        </div>
      )}
      {q && q.impact > 0.05 && <p className="note warn sw-warn"><WarnIcon size={18} />{tr("Impacto alto: a pool é pequena para esse valor.", "High impact: the pool is small for this amount.")}</p>}
      {from === "SOL" && <p className="note sw-note"><InfoIcon />{tr("0,02 SOL ficam sempre na carteira para pagar as taxas.", "0.02 SOL always stays in your wallet to pay fees.")}</p>}

      <button type="button" className="btn primary big" disabled={disabled} onClick={onSwap}>{label}</button>
    </section>
  );
}

/** Swap que passa por um balcão de ação/moeda tokenizada (preço do oráculo da Feira). */
function SpotSwap({ cfg, feira, slippageBps, onSlippage, onTx, from, to, setFrom, setTo, input, setInput, busy, setBusy, spot, markets, connection }: Props & {
  from: string; to: string; setFrom: SetS; setTo: SetS; input: string; setInput: SetS; busy: boolean; setBusy: (b: boolean) => void;
  spot: ReturnType<typeof useSpot>; markets: Record<string, X.MarketState>; connection: ReturnType<typeof useConnection>["connection"];
}) {
  const { data, owner, send } = feira;
  const { setVisible } = useWalletModal();
  const fa = findAsset(cfg, from), ta = findAsset(cfg, to);
  const decOf = (s: string) => findAsset(cfg, s)?.decimals ?? data.decimals[s as Sym] ?? 6;
  const balOf = (s: string) => {
    if (findAsset(cfg, s)) return spot.bal[s] ?? 0n;
    const raw = data.bal[s as Sym] ?? 0n;
    return cfg.tokens[s as Sym]?.native ? (raw > SOL_RESERVE ? raw - SOL_RESERVE : 0n) : raw;
  };
  const decIn = decOf(from), decOut = decOf(to);
  const balIn = balOf(from), balOut = balOf(to);
  const amountIn = parseAmount(input, decIn);
  const prices6: Record<string, bigint> = Object.fromEntries(Object.entries(markets).map(([k, m]) => [k, m.price]));

  let route: ReturnType<typeof spotRoute> | null = null, routeErr: string | null = null;
  try { route = owner && amountIn && amountIn > 0n ? spotRoute(cfg, data.pools, owner, from, to, amountIn, prices6, slippageBps) : null; }
  catch (e) { routeErr = e instanceof Error ? e.message : String(e); }

  const pick = (side: "from" | "to", s: string) => {
    if (side === "from") { if (s === to) setTo(from); setFrom(s); }
    else { if (s === from) setFrom(to); setTo(s); }
    setInput("");
  };
  const unitPrice = (a?: ReturnType<typeof findAsset>) => (a && markets[a.symbol] ? X.fromMicro(markets[a.symbol].price) : null);
  const pa = unitPrice(fa), pb = unitPrice(ta);
  const desk = ta ? spot.desks[ta.token] : fa ? spot.desks[fa.token] : undefined;
  const ageS = (a?: ReturnType<typeof findAsset>) => (a && markets[a.symbol] ? Math.max(0, Math.floor(Date.now() / 1000) - Number(markets[a.symbol].priceTime)) : null);

  let label = "Swap", disabled = false;
  if (!owner) label = tr("Conectar carteira", "Connect wallet");
  else if (input && amountIn === null) { label = tr("Valor inválido", "Invalid amount"); disabled = true; }
  else if (!amountIn) { label = tr("Digite um valor", "Enter an amount"); disabled = true; }
  else if (amountIn > balIn) { label = tr(`Saldo de ${from} insuficiente`, `Not enough ${from}`); disabled = true; }
  else if (routeErr) { label = routeErr; disabled = true; }
  else if (!route || route.out === 0n) { label = tr("Valor pequeno demais", "Amount too small"); disabled = true; }
  else if (ta && desk && route.out > desk.inventory) { label = tr(`Estoque de ${ta.token} insuficiente`, `Not enough ${ta.token} in stock`); disabled = true; }
  else if (desk?.paused) { label = tr("Balcão pausado", "Desk paused"); disabled = true; }
  if (busy) { label = tr("Confirmando…", "Confirming…"); disabled = true; }

  async function onSwap() {
    if (!owner) return setVisible(true);
    if (!amountIn || !route) return;
    setBusy(true);
    // Preço novo na rede antes de trocar (o balcão só aceita preço com até 30 s)
    const fp = await freshPrices(connection, cfg, route.oracle, 30);
    if (!fp.ok) { setBusy(false); return onTx(tr("Preço indisponível", "Price unavailable"), { ok: false, error: fp.error }); }
    const fresh: Record<string, bigint> = { ...prices6, ...fp.prices };
    let r2;
    try { r2 = spotRoute(cfg, data.pools, owner, from, to, amountIn, fresh, slippageBps); }
    catch (e) { setBusy(false); return onTx("Swap", { ok: false, error: e instanceof Error ? e.message : String(e) }); }
    const r = await send(r2.ixs);
    setBusy(false);
    onTx(`Swap ${fmt(amountIn, decIn, 4)} ${from} → ${fmt(r2.out, decOut, 6)} ${to}`, r);
    if (r.ok) { setInput(""); spot.refresh(); }
  }

  const rate = route && amountIn ? (Number(route.out) / 10 ** decOut) / (Number(amountIn) / 10 ** decIn) : null;

  return (
    <section id="swap" className="card swap" aria-labelledby="swap-h">
      <div className="sw-head">
        <h2 id="swap-h" className="h-card">Swap</h2>
        <SlipChip slippageBps={slippageBps} onSlippage={onSlippage} />
      </div>
      <div className="sw-field">
        <div className="sw-label-row">
          <label htmlFor="swap-in">{tr("Você paga", "You pay")}</label>
          <button type="button" className="link-btn" onClick={() => setInput(fmtInput(balIn, decIn, decIn))}>{tr("Saldo", "Balance")}: {fmt(balIn, decIn, decIn > 6 ? 6 : 2)} {from}</button>
        </div>
        <div className="sw-line">
          <div className="sw-tag pay">
            <input id="swap-in" className="amount" inputMode="decimal" placeholder={zero()} autoComplete="off" value={input} onChange={(e) => setInput(e.target.value)} />
          </div>
          <AssetSelect cfg={cfg} label={tr("Token que você paga", "Token you pay")} value={from} onChange={(s) => pick("from", s)} />
        </div>
      </div>
      <FlipRow onFlip={() => { setFrom(to); setTo(from); setInput(""); }} />
      <div className="sw-field">
        <div className="sw-label-row"><span>{tr("Você recebe", "You receive")}</span><span className="sw-bal">{tr("Saldo", "Balance")}: {fmt(balOut, decOut, decOut > 6 ? 6 : 2)} {to}</span></div>
        <div className="sw-line">
          <div className="sw-tag get"><span className="amount">{route ? fmt(route.out, decOut, decOut > 6 ? 8 : 6) : zero()}</span></div>
          <AssetSelect cfg={cfg} label={tr("Token que você recebe", "Token you receive")} value={to} onChange={(s) => pick("to", s)} />
        </div>
      </div>
      <dl className="kv sw-kv">
        {[fa, ta].filter(Boolean).map((a) => (
          <div key={a!.token} className="kv-row"><dt>{a!.token} <span className="muted">({a!.name})</span></dt>
            <dd>{unitPrice(a) != null ? `${usdSym()}${unitPrice(a)!.toLocaleString(loc(), { maximumFractionDigits: 2 })}` : "—"}<span className="muted"> · {tr("oráculo", "oracle")}{ageS(a) != null ? tr(`, há ${ageS(a)} s`, `, ${ageS(a)} s ago`) : ""}</span></dd></div>
        ))}
        <div className="kv-row"><dt>{tr("Taxa", "Fee")}</dt><dd>{route?.fee ?? `${((cfg.spot?.feeBps ?? 30) / 100).toLocaleString(loc())}% ${tr("no balcão", "at the desk")}`}</dd></div>
        <div className="kv-row"><dt>{tr("Mínimo recebido", "Minimum received")}</dt><dd>{route ? `${fmt(route.minOut, decOut, decOut > 6 ? 8 : 6)} ${to}` : "—"}</dd></div>
        {rate != null && <div className="kv-row"><dt>{tr("Preço efetivo", "Effective price")}</dt><dd>1 {from} = {num(rate, rate < 1 ? 6 : 4)} {to}</dd></div>}
        {desk && <div className="kv-row"><dt>{tr("Estoque do balcão", "Desk inventory")}</dt><dd>{ta ? `${fmt(desk.inventory, ta.decimals, 4)} ${ta.token}` : `${fmt(desk.usdc, 6, 2)} USDC`}</dd></div>}
        {route && route.steps.length > 1 && <div className="kv-row"><dt>{tr("Caminho", "Route")}</dt><dd>{route.steps.join(" · ")}</dd></div>}
      </dl>
      {pa == null && pb == null && <p className="note">{tr("Carregando preço do oráculo…", "Loading oracle price…")}</p>}
      <p className="note">{tr(`Tokens de teste que seguem o preço da ${fa?.symbol.endsWith("x") || ta?.symbol.endsWith("x") ? "ação" : "moeda"} pela CoinGecko, publicado pelo oráculo da Feira. Não são a ação nem a moeda de verdade.`, `Test tokens that track the ${fa?.symbol.endsWith("x") || ta?.symbol.endsWith("x") ? "stock" : "coin"} price from CoinGecko, posted by the Feira oracle. They are not the real stock or coin.`)}</p>
      <button type="button" className="btn primary big" disabled={disabled} onClick={onSwap}>{label}</button>
    </section>
  );
}
