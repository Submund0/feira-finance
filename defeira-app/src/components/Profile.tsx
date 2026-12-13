import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { useConnection } from "@solana/wallet-adapter";
import { useWalletModal } from "@solana/wallet-adapter";
import * as M from "../lib/predict";
import * as X from "../lib/perps";
import * as nora from "../lib/nora";
import type { FeiraConfig, Sym } from "../lib/config";
import type { useFeira, TxResult } from "../lib/useFeira";
import { usePerps } from "../lib/usePerps";
import { useSpot } from "../lib/useSpot";
import { AssetIcon } from "./AssetIcon";
import type { Prices } from "../lib/coingecko";
import { fmt } from "../lib/format";
import { href } from "../lib/route";
import { Positions } from "./Perps";
import { mtext } from "./Markets";
import { loc, usdSym, tr } from "../lib/i18n";

interface Props { cfg: FeiraConfig; feira: ReturnType<typeof useFeira>; onTx: (label: string, r: TxResult) => void; prices: Prices | null }

const usd = (x: number) => usdSym() + x.toLocaleString(loc(), { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Preço em US$ de 1 unidade inteira do token (BRS ≈ real brasileiro). */
function px(prices: Prices | null, s: Sym) {
  if (!prices) return null;
  return s === "SOL" ? prices.sol.usd : s === "USDC" ? prices.usdc.usd : prices.usdc.usd / prices.usdc.brl;
}

interface Holding { slug: string; question: string; yes: bigint; no: bigint; p: number; resolved: boolean; winner: number }

export function ProfilePage({ cfg, feira, onTx, prices }: Props) {
  const { connection } = useConnection();
  const { setVisible } = useWalletModal();
  const { owner, data } = feira;
  const perps = usePerps(cfg, owner, 20_000);
  const spot = useSpot(cfg, owner, 30_000);
  const [holdings, setHoldings] = useState<Holding[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const loadMarkets = useCallback(async () => {
    if (!owner || !cfg.markets.length) { setHoldings([]); return; }
    const keys = cfg.markets.flatMap((m) => { const a = M.userAtas(m.keys, owner); return [m.keys.market, a.yes, a.no]; });
    const infos = await connection.getMultipleAccountsInfo(keys, "confirmed");
    const now = Date.now() / 1000;
    setHoldings(cfg.markets.map((m, i) => {
      const mi = infos[i * 3];
      const st = mi ? M.decodeMarket(mi.data) : null;
      return {
        slug: m.slug, question: mtext(m).question, yes: M.tokenAmount(infos[i * 3 + 1]), no: M.tokenAmount(infos[i * 3 + 2]),
        p: st ? M.yesPrice(st, now) : 0.5, resolved: !!st?.resolved, winner: st?.winningSide ?? 0,
      };
    }).filter((h) => h.yes > 0n || h.no > 0n));
  }, [connection, cfg, owner]);
  useEffect(() => { loadMarkets().catch(console.error); const t = setInterval(() => loadMarkets().catch(console.error), 30_000); return () => clearInterval(t); }, [loadMarkets]);

  const view = useMemo(() => {
    const dec = (s: Sym) => data.decimals[s] ?? (s === "SOL" ? 9 : 6);
    const val = (s: Sym, amt: bigint) => { const p = px(prices, s); return p == null ? null : (Number(amt) / 10 ** dec(s)) * p; };
    const wallet = cfg.symbols.map((s) => ({ s, amt: data.bal[s] ?? 0n, usd: val(s, data.bal[s] ?? 0n) }));
    const lps = cfg.pools.map((p) => {
      const st = data.pools[p.id], lp = data.lp[p.id] ?? 0n;
      if (!st || !lp || !st.lpSupply) return null;
      const a = (st.reserveA * lp) / st.lpSupply, b = (st.reserveB * lp) / st.lpSupply;
      const va = val(p.a, a), vb = val(p.b, b);
      return { id: p.id, a: p.a, b: p.b, amtA: a, amtB: b, share: Number(lp) / Number(st.lpSupply), usd: va != null && vb != null ? va + vb : null, fee: st.feeBps };
    }).filter(Boolean) as { id: string; a: Sym; b: Sym; amtA: bigint; amtB: bigint; share: number; usd: number | null; fee: number }[];
    const stakes = (Object.keys(cfg.stake) as Sym[]).map((s) => {
      const v = data.stake[s];
      if (!v?.position || (!v.position.state.amount && !v.pending)) return null;
      return { s, amt: v.position.state.amount, pending: v.pending, apr: nora.currentApr(v.state, data.now), usd: (val(s, v.position.state.amount) ?? 0) + (val(s, v.pending) ?? 0) };
    }).filter(Boolean) as { s: Sym; amt: bigint; pending: bigint; apr: number; usd: number }[];
    const bets = holdings.map((h) => {
      const v = h.resolved ? Number(h.winner === 1 ? h.yes : h.no) / 1e6 : (Number(h.yes) * h.p + Number(h.no) * (1 - h.p)) / 1e6;
      return { ...h, usd: v * (prices?.usdc.usd ?? 1) };
    });
    const now = BigInt(Math.floor(Date.now() / 1000));
    const openPerps = perps.positions.filter((r) => r.p.status === 1);
    const perpsUsd = openPerps.reduce((acc, r) => {
      const m = r.market ? perps.markets[r.market.symbol] : undefined;
      if (!perps.vault || !m) return acc + Number(r.p.collateral) / 1e6;
      return acc + Number(X.quoteExit(perps.vault, r.p, m.price, now).payout) / 1e6;
    }, 0);
    const tokens = (cfg.spot?.assets ?? []).map((a) => {
      const amt = spot.bal[a.token] ?? 0n, m = perps.markets[a.symbol];
      return { token: a.token, name: a.name, cg: a.cg, dec: a.decimals, amt, usd: m ? (Number(amt) / 10 ** a.decimals) * X.fromMicro(m.price) : null };
    }).filter((t) => t.amt > 0n);
    const parts = [
      wallet.reduce((a, w) => a + (w.usd ?? 0), 0) + tokens.reduce((a, t) => a + (t.usd ?? 0), 0), lps.reduce((a, l) => a + (l.usd ?? 0), 0),
      stakes.reduce((a, s) => a + s.usd, 0), bets.reduce((a, b) => a + b.usd, 0), perpsUsd,
    ];
    return { wallet, tokens, lps, stakes, bets, perpsUsd, openPerps: openPerps.length, total: parts.reduce((a, b) => a + b, 0), parts };
  }, [cfg, data, prices, holdings, perps.positions, perps.markets, perps.vault, spot.bal]);

  if (!owner) {
    return (
      <article className="card empty port-banca port-empty">
        <h2 className="h-card">{tr("Conecte a carteira para ver seu perfil", "Connect your wallet to see your portfolio")}</h2>
        <p className="muted">{tr("Aqui aparecem seus saldos, a liquidez que você colocou nas pools, o que está rendendo no stake, suas apostas SIM/NÃO e suas posições de long/short.", "Here you'll see your balances, the liquidity you added to pools, what's earning in stake, your YES/NO bets and your long/short positions.")}</p>
        <button type="button" className="btn primary big" onClick={() => setVisible(true)}>{tr("Conectar carteira", "Connect wallet")}</button>
      </article>
    );
  }

  const labels = [tr("Carteira", "Wallet"), "Pools", "Stake", "Prediction Markets", "Trade"];
  const totalKnown = prices != null;
  return (
    <div className="profile">
      <article className="hero-total">
        {/* o saldo total numa plaquinha pendurada; ao lado, de que bancas ele vem */}
        <div className="port-plaque">
          <svg className="port-string" aria-hidden="true" width="60" height="30" viewBox="0 0 60 30" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M2 2 Q30 -2 30 26" /></svg>
          <span>{tr("Patrimônio estimado na Feira", "Estimated holdings on Feira")}</span>
          <strong className="total">{totalKnown ? usd(view.total) : "—"}</strong>
        </div>
        <div className="port-split">
        <div className="mix" aria-hidden="true">
          {view.parts.map((v, i) => v > 0 && <span key={i} className={`mix-${i}`} style={{ flexGrow: v }} />)}
        </div>
        <ul className="legend">
          {view.parts.map((v, i) => <li key={i}><span className={`sw mix-${i}`} aria-hidden="true" /><span>{labels[i]}</span> <strong>{totalKnown ? usd(v) : "—"}</strong></li>)}
        </ul>
        </div>
        <p className="note">{tr("Valores em dólar pela CoinGecko (BRS conta como real). Apostas abertas e posições usam o preço de agora: são estimativas. O saldo do Cofre fica na página Cofre. Tokens de teste da devnet, sem valor real.", "USD values from CoinGecko (BRS counts as Brazilian real). Open bets and positions use current prices, so they're estimates. The Cofre balance is on the Cofre page. Devnet test tokens with no real value.")}</p>
      </article>

      <div className="profile-grid">
        <article className="card port-banca">
          <h3 className="h-token">{tr("Carteira", "Wallet")}</h3>
          <dl className="kv">
            {view.wallet.map((w) => (
              <Fragment key={w.s}>
                <dt>{w.s}</dt>
                <dd>{fmt(w.amt, data.decimals[w.s] ?? (w.s === "SOL" ? 9 : 6), w.s === "SOL" ? 4 : 2)} <span className="muted">{w.usd != null ? `· ${usd(w.usd)}` : ""}</span></dd>
              </Fragment>
            ))}
            {view.tokens.map((t) => (
              <Fragment key={t.token}>
                <dt className="px-sym"><AssetIcon cg={t.cg} label={t.token} size={18} /> {t.token} <span className="muted small">{t.name}</span></dt>
                <dd>{fmt(t.amt, t.dec, t.dec > 6 ? 6 : 4)} <span className="muted">{t.usd != null ? `· ${usd(t.usd)}` : ""}</span></dd>
              </Fragment>
            ))}
          </dl>
        </article>

        <article className="card port-banca">
          <div className="row between"><h3 className="h-token">{tr("Liquidez nas pools", "Pool liquidity")}</h3><a href={href("pools")} className="small">Pools →</a></div>
          {view.lps.length === 0 ? <p className="muted small">{tr("Você ainda não colocou liquidez. Quem coloca recebe uma parte da taxa de cada troca do par.", "You haven't added liquidity yet. Liquidity providers get a share of the fee on every swap in the pair.")}</p> : (
            <ul className="hist">
              {view.lps.map((l) => (
                <li key={l.id}>
                  <span><strong>{l.a}/{l.b}</strong> <span className="muted small">{(l.share * 100).toLocaleString(loc(), { maximumFractionDigits: 2 })}% {tr("da pool", "of pool")}</span></span>
                  <span className="small">{fmt(l.amtA, data.decimals[l.a] ?? 6, 2)} {l.a} + {fmt(l.amtB, data.decimals[l.b] ?? 6, 2)} {l.b}</span>
                  <strong>{l.usd != null ? usd(l.usd) : "—"}</strong>
                </li>
              ))}
            </ul>
          )}
        </article>

        <article className="card port-banca">
          <div className="row between"><h3 className="h-token">{tr("Rendendo no stake", "Earning in stake")}</h3><a href={href("stake")} className="small">Stake →</a></div>
          {view.stakes.length === 0 ? <p className="muted small">{tr("Nada em stake. Deixe tokens parados lá e receba recompensas por segundo.", "Nothing staked. Leave tokens there and earn rewards every second.")}</p> : (
            <ul className="hist">
              {view.stakes.map((s) => (
                <li key={s.s}>
                  <span><strong>{s.s}</strong> <span className="muted small">{(s.apr * 100).toLocaleString(loc(), { maximumFractionDigits: 1 })}% ao ano</span></span>
                  <span className="small">{fmt(s.amt, data.decimals[s.s] ?? 6, 4)} + <span className="up-t">{fmt(s.pending, data.decimals[s.s] ?? 6, 6)}</span> {tr("a resgatar", "to claim")}</span>
                  <strong>{usd(s.usd)}</strong>
                </li>
              ))}
            </ul>
          )}
        </article>

        <article className="card port-banca">
          <div className="row between"><h3 className="h-token">{tr("Apostas SIM/NÃO", "YES/NO bets")}</h3><a href={href("mercados")} className="small">Prediction Markets →</a></div>
          {view.bets.length === 0 ? <p className="muted small">{tr("Nenhuma aposta. Cada ficha certa nos mercados paga 1 USDC.", "No bets. Each winning share in the markets pays 1 USDC.")}</p> : (
            <ul className="hist">
              {view.bets.map((b) => (
                <li key={b.slug}>
                  <span className="small">{b.question}</span>
                  <span className="small">
                    {b.yes > 0n && <span className="up-t">{fmt(b.yes, 6, 2)} {tr("SIM", "YES")} </span>}
                    {b.no > 0n && <span className="down-t">{fmt(b.no, 6, 2)} {tr("NÃO", "NO")}</span>}
                    {b.resolved && <span className="tag">{b.winner === 1 ? tr("deu SIM", "YES won") : tr("deu NÃO", "NO won")}</span>}
                  </span>
                  <strong>{usd(b.usd)}</strong>
                </li>
              ))}
            </ul>
          )}
        </article>
      </div>

      {cfg.perps && (
        <>
          <div className="row between"><h3 className="h-sec">{tr("Long/short (Trade)", "Long/short (Trade)")}</h3><a href={href("acoes")} className="small">Trade →</a></div>
          <Positions cfg={cfg} feira={feira} rows={perps.positions} markets={perps.markets} vault={perps.vault} onTx={onTx}
            refresh={perps.refresh} busy={busy} setBusy={setBusy} compact />
        </>
      )}
    </div>
  );
}
