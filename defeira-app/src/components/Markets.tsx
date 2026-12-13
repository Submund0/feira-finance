import { useCallback, useEffect, useState } from "react";
import { useConnection } from "@solana/wallet-adapter";
import { useWalletModal } from "@solana/wallet-adapter";
import * as M from "../lib/predict";
import type { FeiraConfig, MarketDef, Sym } from "../lib/config";
import { poolFor } from "../lib/config";
import { payWithUsdc, SOL_RESERVE } from "../lib/actions";
import { TokenSelect, Term } from "./ui";
import { G } from "../lib/glossary";
import type { Prices } from "../lib/coingecko";
import type { useFeira, TxResult } from "../lib/useFeira";
import { simulateBalances, RpcBusy } from "../lib/simulate";
import { fmt, parseAmount, fmtInput, zero } from "../lib/format";
import { loc, tr, isEn } from "../lib/i18n";
import { findResolution, type Resolution } from "../lib/resolution";

interface Props { cfg: FeiraConfig; feira: ReturnType<typeof useFeira>; onTx: (label: string, r: TxResult) => void; prices?: Prices | null }

export function MarketsSection({ cfg, feira, onTx, prices }: Props) {
  const now = Date.now() / 1000;
  // Abertos em cima; os que já fecharam (resolvidos ou esperando o resultado) vão para o histórico, do mais recente ao mais antigo
  // Abertos: o que fecha primeiro vem primeiro
  const open = cfg.markets.filter((m) => m.endTs > now).sort((a, b) => a.endTs - b.endTs);
  const past = cfg.markets.filter((m) => m.endTs <= now).sort((a, b) => b.endTs - a.endTs);
  return (
    <section id="mercados" className="mk-layout" aria-label={tr("Mercados", "Markets")}>
      {/* os mercados abertos ficam debaixo do toldo da barraca (sanefa, toldo, estacas e balcão são só desenho) */}
      <div className="stall mk-stall">
        <div className="stall-valance" aria-hidden="true" />
        <div className="awning" aria-hidden="true" />
        <div className="stall-body mk-open">
          {open.length
            ? open.map((m) => <MarketCard key={m.slug} cfg={cfg} def={m} feira={feira} onTx={onTx} prices={prices} />)
            : <p className="muted mk-none">{tr("Nenhum mercado aberto agora.", "No open markets right now.")}</p>}
        </div>
        <div className="stall-counter caixote" aria-hidden="true" />
      </div>
      <aside className="mk-hist" aria-labelledby="mk-hist-h">
        <h2 id="mk-hist-h" className="h-sec">{tr("Mercados fechados", "Closed markets")}</h2>
        {past.length === 0
          ? <p className="muted small">{tr("Nenhum mercado fechou ainda. Quando um fechar, o resultado aparece aqui.", "No market has closed yet. When one does, the result shows up here.")}</p>
          : <ul className="mk-hist-list">{past.map((m) => <HistoryRow key={m.slug} cfg={cfg} def={m} feira={feira} onTx={onTx} />)}</ul>}
      </aside>
    </section>
  );
}

/** Como o mercado é resolvido: fonte oficial, quem resolve (com link para a carteira) e, depois, a transação da resolução. */
function ResolutionBox({ cfg, def, m, compact }: { cfg: FeiraConfig; def: MarketDef; m: M.MarketState | null; compact?: boolean }) {
  const { connection } = useConnection();
  const [res, setRes] = useState<Resolution | null>(null);
  const resolved = !!m?.resolved;
  useEffect(() => {
    if (!m || !resolved) return;
    let dead = false;
    findResolution(connection, def.keys.market, m.authority, m.endTs).then((r) => { if (!dead) setRes(r); }).catch((e) => console.warn("resolução", e));
    return () => { dead = true; };
  }, [connection, def.keys.market, m, resolved]);
  const cluster = cfg.cluster === "custom" ? "devnet" : cfg.cluster;
  const ex = (kind: "tx" | "address", id: string) => `https://explorer.solana.com/${kind}/${id}?cluster=${cluster}`;
  const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;
  const when = (t: number) => new Date(t * 1000).toLocaleString(loc(), { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" });
  const now = Date.now() / 1000;
  const status = resolved
    ? <>{tr("Resolvido", "Resolved")}: <strong>{m!.winningSide === 1 ? tr("SIM", "YES") : tr("NÃO", "NO")}</strong>
        {res?.time ? <> {tr("em", "on")} {when(res.time)}</> : null}
        {res ? <> · <a href={ex("tx", res.sig)} target="_blank" rel="noreferrer">{tr("ver a transação", "view transaction")}</a></> : null}</>
    : now >= def.endTs
      ? tr("Fechado. A Feira confere a fonte oficial e registra o resultado na rede. Se você acertar, o botão para resgatar aparece em “Mercados fechados”.", "Closed. Feira checks the official source and records the result on-chain. If you were right, the claim button shows up under “Closed markets”.")
      : tr("Aberto. Depois do fechamento, a Feira confere a fonte oficial e registra o resultado na rede.", "Open. After closing, Feira checks the official source and records the result on-chain.");
  return (
    <Wrap compact={compact}>
      <dl className="kv small">
        <dt>{tr("Fonte oficial", "Official source")}</dt><dd>{mtext(def).source}</dd>
        <dt>{tr("Quem resolve", "Resolved by")}</dt>
        <dd>{m ? <><a href={ex("address", m.authority.toBase58())} target="_blank" rel="noreferrer">{tr("carteira da Feira", "Feira wallet")} {short(m.authority.toBase58())}</a></> : "…"}</dd>
        <dt>{tr("Situação", "Status")}</dt><dd>{status}</dd>
      </dl>
      {!compact && (
        <p className="muted small">
          {tr("O contrato do ", "The ")}<Term tip={G.pmamm()}>pm-AMM</Term>{tr(" só aceita o resultado depois do fechamento e só desta carteira. Cada ficha certa paga 1 USDC; a errada, zero.",
            " program only accepts the result after closing, and only from this wallet. Each correct share pays 1 USDC; a wrong one pays zero.")}
        </p>
      )}
    </Wrap>
  );
}

/** No card do mercado: caixa que abre ao clicar (o título fica sempre à vista). No histórico: direto, sem caixa. */
function Wrap({ compact, children }: { compact?: boolean; children: React.ReactNode }) {
  if (compact) return <div className="resolve compact">{children}</div>;
  return (
    <details className="resolve">
      <summary className="resolve-h">{tr("Como este mercado é resolvido", "How this market is resolved")}</summary>
      {children}
    </details>
  );
}

/** Um mercado fechado no histórico: resultado, quando fechou, quanto ficou no cofre e o que é seu para resgatar. */
function HistoryRow({ cfg, def, feira, onTx }: { cfg: FeiraConfig; def: MarketDef; feira: ReturnType<typeof useFeira>; onTx: Props["onTx"] }) {
  const k = def.keys;
  const { connection } = useConnection();
  const { owner, send } = feira;
  const [m, setM] = useState<M.MarketState | null>(null);
  const [pot, setPot] = useState<bigint | null>(null);
  const [bal, setBal] = useState({ yes: 0n, no: 0n });
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    const a = owner ? M.userAtas(k, owner) : null;
    const infos = await connection.getMultipleAccountsInfo([k.market, k.vault, ...(a ? [a.yes, a.no] : [])], "confirmed");
    if (infos[0]) setM(M.decodeMarket(infos[0].data));
    setPot(M.tokenAmount(infos[1]));
    if (a) setBal({ yes: M.tokenAmount(infos[2]), no: M.tokenAmount(infos[3]) });
  }, [connection, k, owner]);
  useEffect(() => { load().catch(console.error); const t = setInterval(() => load().catch(console.error), 60_000); return () => clearInterval(t); }, [load]);

  const yes = tr("SIM", "YES"), no = tr("NÃO", "NO");
  const resolved = !!m?.resolved;
  const winner = m?.winningSide === 1 ? yes : no;
  const win = resolved ? (m!.winningSide === 1 ? bal.yes : bal.no) : 0n;
  const lose = resolved ? (m!.winningSide === 1 ? bal.no : bal.yes) : 0n;
  const closed = new Date(def.endTs * 1000).toLocaleDateString(loc(), { timeZone: "America/Sao_Paulo", day: "2-digit", month: "short", year: "numeric" });
  const cluster = cfg.cluster === "custom" ? "devnet" : cfg.cluster;

  async function claim() {
    if (!owner || !win) return;
    setBusy(true);
    const r = await send([M.claimWinningsIx(k, owner, win)]);
    setBusy(false);
    onTx(`${tr("Resgate de", "Claimed")} ${fmt(win, 6, 2)} USDC`, r);
    if (r.ok) load();
  }

  return (
    <li className="mk-hist-row">
      <div className="row between gap">
        <strong className="mk-hist-q">{mtext(def).question}</strong>
        {resolved
          ? <span className={`tag ${m!.winningSide === 1 ? "tag-yes" : "tag-no"}`}>{tr("Deu", "Result:")} {winner}</span>
          : <span className="tag">{m ? tr("Esperando resultado", "Awaiting result") : "…"}</span>}
      </div>
      <p className="muted small">
        {tr("Fechou em", "Closed")} {closed}
        {pot != null && <> · {tr("guardado no mercado", "held by the market")}: {fmt(pot, 6, 2)} USDC</>}
        {" · "}<a href={`https://explorer.solana.com/address/${k.market.toBase58()}?cluster=${cluster}`} target="_blank" rel="noreferrer">{tr("ver na rede", "on-chain")}</a>
        {" · "}<button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{tr("Regras", "Rules")}</button>
      </p>
      {open && <p className="note small">{mtext(def).rules} {tr("Fonte", "Source")}: {mtext(def).source}.</p>}
      <ResolutionBox cfg={cfg} def={def} m={m} compact />
      {owner && (win > 0n || lose > 0n || (!resolved && (bal.yes > 0n || bal.no > 0n))) && (
        <p className="small">
          {!resolved && <>{tr("Suas fichas", "Your shares")}: {bal.yes > 0n && <span className="up-t">{fmt(bal.yes, 6, 2)} {yes} </span>}{bal.no > 0n && <span className="down-t">{fmt(bal.no, 6, 2)} {no}</span>}</>}
          {resolved && win > 0n && <>{tr("Você acertou", "You won")}: <strong className="up-t">{fmt(win, 6, 2)} USDC</strong> {tr("para resgatar", "to claim")}</>}
          {resolved && win === 0n && lose > 0n && <span className="muted">{tr(`Suas ${fmt(lose, 6, 2)} fichas ${m!.winningSide === 1 ? no : yes} não pagam nada.`, `Your ${fmt(lose, 6, 2)} ${m!.winningSide === 1 ? no : yes} shares pay nothing.`)}</span>}
        </p>
      )}
      {resolved && win > 0n && (
        <button type="button" className="btn primary sm" disabled={busy} onClick={claim}>
          {busy ? tr("Confirmando…", "Confirming…") : `${tr("Resgatar", "Claim")} ${fmt(win, 6, 2)} USDC`}
        </button>
      )}
    </li>
  );
}

/** Textos em inglês dos mercados (o devnet.json guarda só o português). */
const MARKET_EN: Record<string, { question: string; rules: string; source: string }> = {
  "copa-palmeiras": {
    question: "Will Palmeiras win the 2026 Copa do Brasil?",
    rules: "Single-match final against Grêmio on Dec 6, 2026, at Mané Garrincha (Brasília). The official champion counts, including extra time and penalties. Trading closes at 4 PM Brasília time, when the match starts.",
    source: "Official CBF result (cbf.com.br)",
  },
  "cs-major-g2-nip": {
    question: "Will G2 beat NIP in the Singapore Major quarterfinals?",
    rules: "PGL Major Singapore 2026 (CS2) quarterfinal, best of three, on Dec 10, 2026. YES if G2 win the series against Ninjas in Pyjamas; NO if NIP win. If the series isn't played by Dec 13, 2026, it resolves NO. Trading closes at 9:00 UTC (6 AM Brasília), when the series starts.",
    source: "Official PGL result (pglesports.com) and HLTV (hltv.org)",
  },
  "cs-major-navi-fut": {
    question: "Will NAVI beat FUT in the Singapore Major quarterfinals?",
    rules: "PGL Major Singapore 2026 (CS2) quarterfinal, best of three, on Dec 10, 2026. YES if Natus Vincere win the series against FUT Esports; NO if FUT win. If the series isn't played by Dec 13, 2026, it resolves NO. Trading closes at 12:00 UTC (9 AM Brasília), when the series starts.",
    source: "Official PGL result (pglesports.com) and HLTV (hltv.org)",
  },
  "cs-major-vitality-theone": {
    question: "Will Vitality beat The One in the Singapore Major quarterfinals?",
    rules: "PGL Major Singapore 2026 (CS2) quarterfinal, best of three, on Dec 11, 2026. YES if Team Vitality win the series against The One (1win); NO if The One win. If the series isn't played by Dec 13, 2026, it resolves NO. Trading closes at 9:00 UTC (6 AM Brasília), when the series starts.",
    source: "Official PGL result (pglesports.com) and HLTV (hltv.org)",
  },
  "cs-major-furia-spirit": {
    question: "Will FURIA beat Spirit in the Singapore Major quarterfinals?",
    rules: "PGL Major Singapore 2026 (CS2) quarterfinal, best of three, on Dec 11, 2026. YES if FURIA win the series against Team Spirit; NO if Spirit win. If the series isn't played by Dec 13, 2026, it resolves NO. Trading closes at 12:00 UTC (9 AM Brasília), when the series starts.",
    source: "Official PGL result (pglesports.com) and HLTV (hltv.org)",
  },
  "cs-major-furia-campea": {
    question: "Will FURIA win the Singapore Major?",
    rules: "YES if FURIA are the official champions of PGL Major Singapore 2026 (CS2); the best-of-five grand final is on Dec 13, 2026. Any other champion resolves NO. Trading closes on Dec 12, 2026, at 11:59 PM Brasília time, before the final.",
    source: "Official PGL result (pglesports.com) and HLTV (hltv.org)",
  },
  "dolar-6": {
    question: "Will the US dollar be above R$ 6.00 at the end of 2026?",
    rules: "YES if the last PTAX selling rate for the dollar published by the Central Bank of Brazil in 2026 is above R$ 6.0000. Equal or lower resolves NO. Trading closes on Dec 31, 2026, at 11:59 PM Brasília time.",
    source: "Central Bank of Brazil PTAX (bcb.gov.br)",
  },
};
export const mtext = (def: MarketDef) => (isEn() && MARKET_EN[def.slug]) || def;

const YesIcon = () => <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5" /></svg>;
const NoIcon = () => <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>;

const pctTxt = (x: number) => (x * 100).toLocaleString(loc(), { maximumFractionDigits: 1 }) + "%";

function MarketCard({ cfg, def, feira, onTx, prices }: { cfg: FeiraConfig; def: MarketDef; feira: ReturnType<typeof useFeira>; onTx: Props["onTx"]; prices?: Prices | null }) {
  const k = def.keys;
  const { connection } = useConnection();
  const { setVisible } = useWalletModal();
  const { owner, send } = feira;
  const [m, setM] = useState<M.MarketState | null>(null);
  const [bal, setBal] = useState({ usdc: 0n, yes: 0n, no: 0n });
  const [side, setSide] = useState<"yes" | "no">("yes");
  const [pay, setPay] = useState<Sym>("USDC");
  const payOptions = cfg.symbols.filter((s) => s === "USDC" || poolFor(cfg, s, "USDC"));
  const [input, setInput] = useState("");
  const [quote, setQuote] = useState<{ amt: bigint; usdc?: bigint; out: bigint | null; busy?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [rules, setRules] = useState(false);
  const now = Date.now() / 1000;

  const load = useCallback(async () => {
    const keys = [k.market, ...(owner ? Object.values(M.userAtas(k, owner)) : [])];
    const infos = await connection.getMultipleAccountsInfo(keys, "confirmed");
    if (infos[0]) setM(M.decodeMarket(infos[0].data));
    if (owner) setBal({ usdc: M.tokenAmount(infos[1]), yes: M.tokenAmount(infos[2]), no: M.tokenAmount(infos[3]) });
  }, [connection, k, owner]);
  useEffect(() => { load().catch(console.error); const t = setInterval(() => load().catch(console.error), 20_000); return () => clearInterval(t); }, [load]);

  const payDec = pay === "USDC" ? 6 : feira.data.decimals[pay] ?? (pay === "SOL" ? 9 : 6);
  const amount = parseAmount(input, payDec);
  const rawPayBal = pay === "USDC" ? bal.usdc : feira.data.bal[pay] ?? 0n;
  const payBal = cfg.tokens[pay]?.native ? (rawPayBal > SOL_RESERVE ? rawPayBal - SOL_RESERVE : 0n) : rawPayBal;
  /** Instruções da compra: (troca SOL/BRS → USDC na pool da Feira) + mint_pair + swap do pm-AMM, numa tx só. */
  const plan = (amt: bigint, minSwapOut: bigint) => {
    const p = payWithUsdc(cfg, feira.data.pools, owner!, pay, amt);
    const buy = M.buyIxs(k, owner!, side, p.usdcMin, minSwapOut, 1_000_000);
    return { usdc: p.usdcMin, ixs: [buy[0], ...p.ixs, ...buy.slice(1)] };
  };
  /** Cotação exata agora: saldo atual da ficha + simulação de mint_pair + swap. out = fichas a receber (null = falharia). */
  const freshQuote = async (amt: bigint) => {
    const a = M.userAtas(k, owner!);
    const acc = side === "yes" ? a.yes : a.no;
    const [cur] = await connection.getMultipleAccountsInfo([acc], "confirmed");
    const pl = plan(amt, 0n);
    const post = await simulateBalances(connection, owner!, pl.ixs, [acc]);
    return { usdc: pl.usdc, out: post ? post[0] - M.tokenAmount(cur) : null };
  };
  const closed = !m || m.resolved || now >= m.endTs;

  // Cotação exata: simula mint_pair + swap na devnet e lê quantas fichas você receberia
  useEffect(() => {
    if (!owner || !amount || closed) { setQuote(null); return; }
    const t = setTimeout(async () => {
      try {
        const fq = await freshQuote(amount);
        setQuote({ amt: amount, usdc: fq.usdc, out: fq.out });
      } catch (e) {
        setQuote({ amt: amount, out: null, busy: e instanceof RpcBusy });
      }
    }, 600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, amount, side, pay, closed, connection, k]);

  const p = m ? M.yesPrice(m, now) : 0.5;
  const err = !amount ? null : amount > payBal ? tr(`Saldo de ${pay} insuficiente`, `Not enough ${pay}`) : null;
  const q = quote && quote.amt === amount ? quote.out : undefined;

  async function buy() {
    if (!owner) return setVisible(true);
    if (!amount || !q) return;
    setBusy(true);
    // Cota de novo na hora de enviar: se o preço ou os saldos mudaram, a carteira não mostra uma simulação falhando
    let fq: Awaited<ReturnType<typeof freshQuote>> | null = null;
    try { fq = await freshQuote(amount); } catch { fq = null; }
    if (!fq || fq.out === null || fq.out <= fq.usdc) {
      setBusy(false);
      return onTx(tr("Compra não enviada", "Purchase not sent"), { ok: false, error: tr("Essa compra falharia agora (o preço ou o seu saldo mudou). Confira o valor e tente de novo em alguns segundos.", "This purchase would fail right now (the price or your balance changed). Check the amount and try again in a few seconds.") });
    }
    setQuote({ amt: amount, usdc: fq.usdc, out: fq.out });
    const minSwap = fq.out - fq.usdc; // fichas extras do swap do pm-AMM
    const r = await send(plan(amount, minSwap - minSwap / 100n).ixs); // 1% de slippage em cada troca
    setBusy(false);
    onTx(`${tr("Compra de", "Bought")} ${fmt(fq.out, 6, 2)} ${side === "yes" ? tr("SIM", "YES") : tr("NÃO", "NO")}`, r);
    if (r.ok) { setInput(""); load(); }
  }

  /** Vende toda a posição de um lado: acha (por simulação) quanto trocar para fechar os pares e resgata em USDC. */
  async function sellAll(s: "yes" | "no") {
    if (!owner) return;
    const held = s === "yes" ? bal.yes : bal.no;
    if (!held) return;
    setBusy(true);
    const a = M.userAtas(k, owner);
    const other = s === "yes" ? a.no : a.yes;
    const otherBal = s === "yes" ? bal.no : bal.yes;
    let lo = 0n, hi = held, best: { s: bigint; n: bigint } | null = null;
    for (let i = 0; i < 12 && hi - lo > 1000n; i++) {
      const x = (lo + hi) / 2n;
      // O swap do pm-AMM gasta ~400-600 mil CUs: sem o limite maior a simulação falharia sempre
      const r = await simulateBalances(connection, owner, [M.cuLimit(800_000), M.swapIx(k, owner, s === "yes" ? M.YES_TO_NO : M.NO_TO_YES, x, 0n)], [other]).catch(() => null);
      const n = r ? r[0] - otherBal : 0n;
      if (r && n <= held - x) { best = { s: x, n }; lo = x; } else hi = x;
    }
    if (!best || best.n === 0n) { setBusy(false); onTx(tr("Venda", "Sell"), { ok: false, error: tr("Sem liquidez para vender agora.", "No liquidity to sell right now.") }); return; }
    const minOut = best.n - best.n / 333n; // 0,3% de margem: sobra menos "resto" depois da venda
    const r = await send(M.sellIxs(k, owner, s, best.s, minOut, minOut));
    setBusy(false);
    onTx(`${tr("Venda de", "Sold")} ${fmt(best.s + minOut, 6, 2)} ${s === "yes" ? tr("SIM", "YES") : tr("NÃO", "NO")} ${tr("por", "for")} ~${fmt(minOut, 6, 2)} USDC`, r);
    if (r.ok) load();
  }

  /** Restos: SIM e NÃO ao mesmo tempo viram USDC 1:1 (redeem_pair). Sobra só o que não forma par. */
  async function redeemPairs() {
    if (!owner) return;
    const pairs = bal.yes < bal.no ? bal.yes : bal.no;
    if (!pairs) return;
    setBusy(true);
    const r = await send([M.redeemPairIx(k, owner, pairs)]);
    setBusy(false);
    onTx(`${fmt(pairs, 6, 2)} ${tr("pares SIM+NÃO", "YES+NO pairs")} → ${fmt(pairs, 6, 2)} USDC`, r);
    if (r.ok) load();
  }

  async function claim() {
    if (!owner || !m) return;
    const win = m.winningSide === 1 ? bal.yes : bal.no;
    setBusy(true);
    const r = await send([M.claimWinningsIx(k, owner, win)]);
    setBusy(false);
    onTx(`${tr("Resgate de", "Claimed")} ${fmt(win, 6, 2)} USDC`, r);
    if (r.ok) load();
  }

  const closes = new Date(def.endTs * 1000).toLocaleString(loc(), { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" });
  const winBal = m?.resolved ? (m.winningSide === 1 ? bal.yes : bal.no) : 0n;

  return (
    <article className="card market" aria-labelledby={`mk-${def.slug}`}>
      <div className="mk-poster">
      <h3 id={`mk-${def.slug}`} className="h-q">{mtext(def).question}</h3>
      {/* varal: SIM e NÃO são duas plaquinhas penduradas no mesmo barbante; a barra embaixo mostra a proporção */}
      <div className="odds mk-varal" role="group" aria-label={`${tr("SIM", "YES")} ${pctTxt(p)}, ${tr("NÃO", "NO")} ${pctTxt(1 - p)}`}>
        <div className="mk-tags" aria-hidden="true">
          <div className="mk-tag yes"><span><YesIcon />{tr("SIM", "YES")}</span><strong>{pctTxt(p)}</strong></div>
          <div className="mk-tag no"><span><NoIcon />{tr("NÃO", "NO")}</span><strong>{pctTxt(1 - p)}</strong></div>
        </div>
        <div className="bar" aria-hidden="true"><span style={{ width: `${(p * 100).toFixed(1)}%` }} /></div>
      </div>
      <p className="muted small">
        {m?.resolved ? <>{tr("Resolvido", "Resolved")}: <strong>{m.winningSide === 1 ? tr("SIM", "YES") : tr("NÃO", "NO")}</strong></> : now >= def.endTs ? tr("Negociação encerrada, aguardando o resultado oficial.", "Trading closed, awaiting the official result.") : <>{tr("Fecha em", "Closes")} {closes} ({tr("Brasília", "Brasília time")}). {tr("Depois disso, não dá para comprar nem vender por aqui.", "After that, you can't buy or sell here.")}</>}
        {" · "}<button type="button" className="link-btn" aria-expanded={rules} onClick={() => setRules(!rules)}>{tr("Regras", "Rules")}</button>
      </p>
      {rules && <p className="note">{mtext(def).rules} {tr("Fonte", "Source")}: {mtext(def).source}.</p>}
      <ResolutionBox cfg={cfg} def={def} m={m} />
      {def.slug.startsWith("dolar") && prices && (() => {
        const d = prices.usdc.brl / prices.usdc.usd;
        return <p className="small">{tr("Dólar agora", "Dollar now")}: <strong>R$ {d.toLocaleString(loc(), { minimumFractionDigits: 3, maximumFractionDigits: 3 })}</strong> <span className="muted">· {tr(`faltam ${((6 / d - 1) * 100).toLocaleString(loc(), { maximumFractionDigits: 1 })}% para R$ 6,00 · referência CoinGecko (o resultado usa a PTAX do BC)`, `${((6 / d - 1) * 100).toLocaleString(loc(), { maximumFractionDigits: 1 })}% away from R$ 6.00 · CoinGecko reference (the result uses the Central Bank PTAX)`)}</span></p>;
      })()}

      {owner && (bal.yes > 0n || bal.no > 0n) && (
        <dl className="kv">
          {bal.yes > 0n && <><dt>{tr("Suas fichas SIM", "Your YES shares")}</dt><dd>{fmt(bal.yes, 6, 2)}</dd></>}
          {bal.no > 0n && <><dt>{tr("Suas fichas NÃO", "Your NO shares")}</dt><dd>{fmt(bal.no, 6, 2)}</dd></>}
        </dl>
      )}
      </div>

      {m?.resolved ? (
        winBal > 0n || busy ? (
          <button type="button" className="btn primary" disabled={!owner || busy} onClick={claim}>
            {busy ? tr("Confirmando…", "Confirming…") : `${tr("Resgatar", "Claim")} ${fmt(winBal, 6, 2)} USDC`}
          </button>
        ) : (
          <p className="muted small">
            {owner ? tr("Você não tem fichas vencedoras neste mercado.", "You have no winning shares in this market.") : tr("Quem comprou o lado vencedor resgata 1 USDC por ficha. Conecte a carteira para ver as suas.", "Holders of the winning side claim 1 USDC per share. Connect your wallet to see yours.")}
          </p>
        )
      ) : !closed ? (
        <div className="panel mk-buy">
          <div className="seg mk-sides" role="radiogroup" aria-label={tr("Lado", "Side")}>
            <button type="button" role="radio" aria-checked={side === "yes"} className={side === "yes" ? "on up" : ""} onClick={() => setSide("yes")}>{tr("SIM", "YES")}</button>
            <button type="button" role="radio" aria-checked={side === "no"} className={side === "no" ? "on down" : ""} onClick={() => setSide("no")}>{tr("NÃO", "NO")}</button>
          </div>
          <div className="row between muted small">
            <span>{tr("Pagar com", "Pay with")}</span>
            {owner && <button type="button" className="link-btn" onClick={() => setInput(fmtInput(payBal, payDec, payDec))}>{tr("Saldo", "Balance")}: {fmt(payBal, payDec, 4)} {pay}</button>}
          </div>
          <div className="row">
            <input className="amount sm" inputMode="decimal" placeholder={zero()} aria-label={tr(`Valor em ${pay}`, `Amount in ${pay}`)} value={input} onChange={(e) => setInput(e.target.value)} autoComplete="off" />
            {payOptions.length > 1 ? <TokenSelect label={tr("Pagar com", "Pay with")} value={pay} options={payOptions} onChange={(s) => { setPay(s); setInput(""); }} /> : <span className="muted">USDC</span>}
          </div>
          {amount && q !== undefined && (
            <p className="small">{q === null ? <span className="down-t">{quote?.busy ? tr("A devnet está limitando os pedidos. Espere uns segundos e mude o valor para cotar de novo.", "Devnet is rate-limiting requests. Wait a few seconds and change the amount to quote again.") : tr("Essa compra falharia agora. Confira o saldo (e o SOL para a taxa) e tente de novo em alguns segundos.", "This purchase would fail right now. Check your balance (and SOL for the fee) and try again in a few seconds.")}</span>
              : <>{pay !== "USDC" && quote?.usdc !== undefined && <>{tr("Troca por", "Swaps for")} ~{fmt(quote.usdc, 6, 2)} USDC {tr("na pool da Feira", "in the Feira pool")} · </>}{tr("Você recebe", "You get")} <strong>{fmt(q, 6, 2)} {side === "yes" ? tr("SIM", "YES") : tr("NÃO", "NO")}</strong> · {tr("se acertar, recebe", "if right, you receive")} <strong className="accent">{fmt(q, 6, 2)} USDC</strong> ({tr("preço médio", "avg price")} {pctTxt(Number(quote?.usdc ?? amount) / Number(q))})</>}</p>
          )}
          <button type="button" className={`btn ${side === "yes" ? "up" : "down"}`} disabled={busy || (!!owner && (!amount || !!err || !q))} onClick={buy}>
            {busy ? tr("Confirmando…", "Confirming…") : !owner ? tr("Conectar carteira", "Connect wallet") : err ?? `${tr("Comprar", "Buy")} ${side === "yes" ? tr("SIM", "YES") : tr("NÃO", "NO")}`}
          </button>
          {owner && bal.yes > 0n && bal.no > 0n && (
            <button type="button" className="link-btn" disabled={busy} onClick={redeemPairs}>
              {tr(`Você tem SIM e NÃO ao mesmo tempo: trocar ${fmt(bal.yes < bal.no ? bal.yes : bal.no, 6, 2)} pares por USDC (1 par = 1 USDC)`, `You hold both YES and NO: swap ${fmt(bal.yes < bal.no ? bal.yes : bal.no, 6, 2)} pairs for USDC (1 pair = 1 USDC)`)}
            </button>
          )}
          {owner && (bal.yes > 0n || bal.no > 0n) && (
            <div className="row gap">
              {bal.yes > 0n && <button type="button" className="btn ghost grow" disabled={busy} onClick={() => sellAll("yes")}>{tr("Vender todo o SIM", "Sell all YES")}</button>}
              {bal.no > 0n && <button type="button" className="btn ghost grow" disabled={busy} onClick={() => sellAll("no")}>{tr("Vender todo o NÃO", "Sell all NO")}</button>}
            </div>
          )}
        </div>
      ) : null}
    </article>
  );
}
