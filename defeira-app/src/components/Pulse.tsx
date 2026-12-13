import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConnection } from "@solana/wallet-adapter";
import { useWalletModal } from "@solana/wallet-adapter";
import { PublicKey } from "@solana/web3.js";
import * as P from "../lib/pulse";
import type { FeiraConfig, Sym } from "../lib/config";
import { poolFor } from "../lib/config";
import { TokenSelect } from "./ui";
import { Sparkline } from "./Radar";
import { getChart, useCoinGecko, chg } from "../lib/coingecko";
import type { Prices } from "../lib/coingecko";
import type { useFeira, TxResult } from "../lib/useFeira";
import { tokenAccount, payWithUsdc, SOL_RESERVE } from "../lib/actions";
import { fmt, parseAmount } from "../lib/format";

interface Props { cfg: FeiraConfig; feira: ReturnType<typeof useFeira>; onTx: (label: string, r: TxResult) => void; prices?: Prices | null }
interface RoundRow { pk: PublicKey; r: P.RoundState }
interface TicketRow { pk: PublicKey; t: P.TicketState }

const usd = (p: bigint, expo: number, d = 3) => "US$ " + P.priceToNumber(p, expo).toLocaleString("pt-BR", { minimumFractionDigits: d, maximumFractionDigits: d });
const clock = (s: number) => (s <= 0 ? "0:00" : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`);
const mult = (x: number) => (x ? x.toLocaleString("pt-BR", { maximumFractionDigits: 2 }) + "×" : "—");

export function PulseSection({ cfg, feira, onTx, prices }: Props) {
  const chart = useCoinGecko(() => getChart("solana", "1"), 120_000);
  const k = cfg.pulse!;
  const { connection } = useConnection();
  const { setVisible } = useWalletModal();
  const { owner, send, data } = feira;
  const [market, setMarket] = useState<P.MarketState | null>(null);
  const [price, setPrice] = useState<{ price: bigint; expo: number; publishTime: bigint } | null>(null);
  const [rounds, setRounds] = useState<RoundRow[]>([]);
  const [tickets, setTickets] = useState<TicketRow[]>([]);
  const [skew, setSkew] = useState(0); // relógio da rede − relógio local (s)
  const lastSkew = useRef(0);
  const [tick, setTick] = useState(0);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [pay, setPay] = useState<Sym>("USDC");
  const payOptions = cfg.symbols.filter((s) => s === "USDC" || poolFor(cfg, s, "USDC"));

  const load = useCallback(async () => {
    try {
      const [m, p] = await connection.getMultipleAccountsInfo([k.market, k.price], "confirmed");
      if (m) setMarket(P.decodeMarket(m.data));
      if (p) setPrice(P.readPythPrice(p));
      const rs = await connection.getProgramAccounts(k.programId, { commitment: "confirmed", filters: [{ dataSize: P.ROUND_SIZE }, { memcmp: { offset: 8, bytes: k.market.toBase58() } }] });
      setRounds(rs.map((a) => ({ pk: a.pubkey, r: P.decodeRound(a.account.data) })).sort((a, b) => Number(b.r.id - a.r.id)).slice(0, 30));
      if (owner) {
        const ts = await connection.getProgramAccounts(k.programId, { commitment: "confirmed", filters: [{ dataSize: P.TICKET_SIZE }, { memcmp: { offset: 8, bytes: owner.toBase58() } }] });
        setTickets(ts.map((a) => ({ pk: a.pubkey, t: P.decodeTicket(a.account.data) })));
      } else setTickets([]);
      if (Date.now() - lastSkew.current > 120_000) {
        const slot = await connection.getSlot("confirmed");
        const bt = await connection.getBlockTime(slot);
        if (bt) { setSkew(Number(bt) - Date.now() / 1000); lastSkew.current = Date.now(); }
      }
    } catch (e) { console.error("pulse", e); }
  }, [connection, k, owner]);

  useEffect(() => { load(); const t = setInterval(load, 12_000); return () => clearInterval(t); }, [load]);
  // Keeper sob demanda: enquanto alguém olha a página, o servidor abre, trava e liquida as rodadas na hora certa
  const [keeper, setKeeper] = useState<"ok" | "off" | "err" | null>(null);
  useEffect(() => {
    let stop = false;
    const go = async () => {
      if (document.visibilityState !== "visible" || stop) return;
      try {
        const r = await fetch(`${import.meta.env.BASE_URL}api/pulse`, { cache: "no-store", signal: AbortSignal.timeout(50_000) });
        if (stop) return;
        if (r.status === 503 || r.status === 404) setKeeper("off");
        else if (r.ok) { setKeeper("ok"); const j = await r.json().catch(() => ({})); if (j.done?.length || j.started != null) load(); }
        else if (r.status !== 429) setKeeper("err");
      } catch { if (!stop) setKeeper("err"); }
    };
    go();
    const t = setInterval(go, 10_000);
    return () => { stop = true; clearInterval(t); };
  }, [load]);
  useEffect(() => { const t = setInterval(() => setTick((x) => x + 1), 1000); return () => clearInterval(t); }, []);
  const now = Date.now() / 1000 + skew + tick * 0;

  const open = rounds.find((x) => x.r.status === 0 && now < Number(x.r.lockTime));
  const live = rounds.find((x) => x.r.status === 1);
  const done = rounds.filter((x) => x.r.status >= 2).slice(0, 6);
  const payDec = pay === "USDC" ? market?.decimals ?? 6 : data.decimals[pay] ?? (pay === "SOL" ? 9 : 6);
  const amount = parseAmount(input, payDec);
  const rawBal = data.bal[pay] ?? 0n;
  const payBal = cfg.tokens[pay]?.native ? (rawBal > SOL_RESERVE ? rawBal - SOL_RESERVE : 0n) : rawBal;
  let payPlan: ReturnType<typeof payWithUsdc> | null = null;
  try { payPlan = owner && amount ? payWithUsdc(cfg, data.pools, owner, pay, amount) : null; } catch { payPlan = null; }
  const betUsdc = payPlan?.usdcMin ?? 0n;
  const err = !amount ? null : amount > payBal ? `Saldo de ${pay} insuficiente` : market && betUsdc < market.minBet ? `Mínimo ${fmt(market.minBet, market.decimals)} USDC` : null;
  const roundOf = useMemo(() => new Map(rounds.map((x) => [x.pk.toBase58(), x.r])), [rounds]);

  async function bet(side: number) {
    if (!owner) return setVisible(true);
    if (!open || !amount || err) return;
    setBusy(side === P.UP ? "up" : "down");
    if (!payPlan) return;
    // Em SOL/BRS: troca na pool da Feira e aposta o mínimo garantido de USDC, na mesma transação
    const b = await P.buildBet(k, owner, open.pk, tokenAccount(cfg, "USDC", owner), side, payPlan.usdcMin, (n) => connection.getMinimumBalanceForRentExemption(n).then(Number));
    const r = await send([...payPlan.ixs, ...b.instructions], [b.ticket]);
    setBusy(null);
    onTx(`Aposta de ${fmt(payPlan.usdcMin, 6, 2)} USDC em ${side === P.UP ? "SOBE" : "DESCE"}`, r);
    if (r.ok) { setInput(""); load(); }
  }
  async function claim(t: TicketRow, value: bigint) {
    if (!owner) return;
    setBusy(t.pk.toBase58());
    const r = await send([P.claimIx(k, owner, t.t.round, t.pk, tokenAccount(cfg, "USDC", owner))]);
    setBusy(null);
    onTx(`Resgate de ${fmt(value, 6)} USDC`, r);
    if (r.ok) load();
  }

  const fee = market?.feeBps ?? 0;
  const extra = betUsdc;
  const mine = tickets
    .map((t) => ({ ...t, round: roundOf.get(t.t.round.toBase58()) }))
    .sort((a, b) => Number((b.round?.id ?? 0n) - (a.round?.id ?? 0n)))
    .slice(0, 8);

  return (
    <section id="pulse" className="pulse-sec" aria-labelledby="pulse-h">
      <h2 id="pulse-h" className="sr-only">Pulse</h2>
      <div className="pulse-grid">
        <article className="card">
          <div className="row between">
            <h3 className="h-token">SOL/USD</h3>
            <span className="big-num">{price ? usd(price.price, price.expo) : "—"}</span>
          </div>
          {chart.data && chart.data.length > 1 && (
            <div className="spark-box">
              <Sparkline points={chart.data} refPrice={live ? P.priceToNumber(live.r.lockPrice, live.r.expo) : undefined} />
              <div className="row between small muted">
                <span>24 h · CoinGecko{prices ? ` · ${chg(prices.sol.usd_24h_change)}` : ""}</span>
                <span>Rodada liquidada pela Pyth{live ? " · linha = preço travado" : ""}</span>
              </div>
            </div>
          )}
          {open ? (
            <>
              <p className="muted small">Rodada #{open.r.id.toString()} · apostas fecham em <strong className="accent">{clock(Number(open.r.lockTime) - now)}</strong>, resultado 5 min depois</p>
              <div className="sides">
                <div className="side up"><span>SOBE</span><strong>{fmt(open.r.up, 6, 2)} USDC</strong><small>paga {mult(P.payoutMultiplier(open.r, P.UP, fee, extra))}</small></div>
                <div className="side down"><span>DESCE</span><strong>{fmt(open.r.down, 6, 2)} USDC</strong><small>paga {mult(P.payoutMultiplier(open.r, P.DOWN, fee, extra))}</small></div>
              </div>
              <div className="row">
                <input className="amount sm" inputMode="decimal" placeholder="0,00" aria-label={`Valor da aposta em ${pay}`} value={input} onChange={(e) => setInput(e.target.value)} autoComplete="off" />
                {payOptions.length > 1 ? <TokenSelect label="Apostar com" value={pay} options={payOptions} onChange={(s) => { setPay(s); setInput(""); }} /> : <span className="muted">USDC</span>}
              </div>
              {pay !== "USDC" && payPlan && <p className="small muted">Troca por {fmt(payPlan.usdcMin, 6, 2)} USDC na pool da Feira e aposta esse valor (na mesma transação).</p>}
              <div className="row gap">
                <button type="button" className="btn up grow" disabled={!!busy || (!!owner && (!amount || !!err))} onClick={() => bet(P.UP)}>{busy === "up" ? "Confirmando…" : err ?? "▲ Sobe"}</button>
                <button type="button" className="btn down grow" disabled={!!busy || (!!owner && (!amount || !!err))} onClick={() => bet(P.DOWN)}>{busy === "down" ? "Confirmando…" : err ?? "▼ Desce"}</button>
              </div>
              <p className="note">Taxa de {(fee / 100).toLocaleString("pt-BR")}% só sobre o lado perdedor: quem acerta nunca recebe menos do que apostou. Empate ou rodada sem os dois lados devolve tudo.</p>
            </>
          ) : (
            <p className="muted">{market?.paused ? "O Pulse está pausado: nenhuma rodada nova por enquanto. Resgates continuam liberados."
              : keeper === "off" ? "As rodadas abrem sozinhas quando o servidor do Pulse está ligado (falta a chave do servidor neste ambiente)."
              : keeper === "err" ? "Não consegui falar com o servidor do Pulse agora. Tentando de novo…"
              : "Abrindo a próxima rodada… (leva alguns segundos)"}</p>
          )}
        </article>

        <article className="card">
          <h3 className="h-token">Em andamento</h3>
          {live ? (
            <dl className="kv">
              <dt>Rodada</dt><dd>#{live.r.id.toString()}</dd>
              <dt>Preço travado</dt><dd>{usd(live.r.lockPrice, live.r.expo)}</dd>
              <dt>Agora</dt><dd className={price && price.price > live.r.lockPrice ? "up-t" : price && price.price < live.r.lockPrice ? "down-t" : ""}>{price ? usd(price.price, price.expo) : "—"}</dd>
              <dt>Resultado em</dt><dd>{clock(Number(live.r.closeTime) - now)}</dd>
              <dt>Pote</dt><dd>{fmt(live.r.up + live.r.down, 6, 2)} USDC</dd>
            </dl>
          ) : <p className="muted">Nenhuma rodada travada agora.</p>}
          <h4 className="small muted">Últimas rodadas</h4>
          <ul className="hist">
            {done.map(({ pk, r }) => (
              <li key={pk.toBase58()}>
                <span>#{r.id.toString()}</span>
                <span className={r.result === 1 ? "up-t" : r.result === 2 ? "down-t" : "muted"}>{r.status === 3 ? "anulada" : r.result === 1 ? "▲ subiu" : "▼ desceu"}</span>
                <span className="muted small">{r.lockPrice ? `${usd(r.lockPrice, r.expo, 2)} → ${r.closePrice ? usd(r.closePrice, r.expo, 2) : "—"}` : ""}</span>
              </li>
            ))}
          </ul>
        </article>

        {owner && mine.length > 0 && (
          <article className="card">
            <h3 className="h-token">Suas apostas</h3>
            <ul className="hist">
              {mine.map((t) => {
                const value = t.round ? P.quoteClaim(t.round, t.t) : 0n;
                const st = !t.round ? "…" : t.t.claimed ? "resgatado" : t.round.status < 2 ? "aguardando" : value > 0n ? (t.round.status === 3 ? "reembolso" : "ganhou") : "perdeu";
                return (
                  <li key={t.pk.toBase58()}>
                    <span>#{t.round?.id.toString() ?? "?"} {t.t.side === P.UP ? "▲" : "▼"} {fmt(t.t.amount, 6, 2)}</span>
                    <span className={st === "ganhou" ? "up-t" : st === "perdeu" ? "down-t" : "muted"}>{st}</span>
                    {value > 0n && !t.t.claimed ? (
                      <button type="button" className="btn secondary sm" disabled={!!busy} onClick={() => claim(t, value)}>{busy === t.pk.toBase58() ? "…" : `Resgatar ${fmt(value, 6, 2)}`}</button>
                    ) : <span />}
                  </li>
                );
              })}
            </ul>
          </article>
        )}
      </div>
    </section>
  );
}
