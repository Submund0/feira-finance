import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter";
import { WalletModalProvider, WalletMultiButton, useWalletModal } from "@solana/wallet-adapter";
import "@solana/wallet-adapter/styles.css";
import { loadConfig } from "./lib/config";
import type { FeiraConfig, Sym } from "./lib/config";
import { useFeira } from "./lib/useFeira";
import type { TxResult } from "./lib/useFeira";
import { Swap } from "./components/Swap";
import { MarketStrip, RadarSection } from "./components/Radar";
import { PageBoundary } from "./components/PageBoundary";
import { getPrices, useCoinGecko, compact } from "./lib/coingecko";
import type { Prices } from "./lib/coingecko";
import { useTheme } from "./lib/theme";
import { useRoute, href, GUIDE_FOR, guideHref } from "./lib/route";
import type { Page } from "./lib/route";
import { Toasts, Term } from "./components/ui";
import { G } from "./lib/glossary";
import type { Toast } from "./components/ui";
import { loc, tr, usdSym, setLang, useLang } from "./lib/i18n";

// Cada página (menos o Swap, que é a inicial) vira um arquivo separado, baixado só quando é aberta.
const Pool = lazy(() => import("./components/Pool").then((m) => ({ default: m.Pool })));
const StakeCard = lazy(() => import("./components/Stake").then((m) => ({ default: m.StakeCard })));
const PulseSection = lazy(() => import("./components/Pulse").then((m) => ({ default: m.PulseSection })));
const MarketsSection = lazy(() => import("./components/Markets").then((m) => ({ default: m.MarketsSection })));
const PerpsPage = lazy(() => import("./components/Perps").then((m) => ({ default: m.PerpsPage })));
const ProfilePage = lazy(() => import("./components/Profile").then((m) => ({ default: m.ProfilePage })));
const KofrePage = lazy(() => import("./components/Kofre").then((m) => ({ default: m.KofrePage })));
const GuidePage = lazy(() => import("./components/Guide").then((m) => ({ default: m.GuidePage })));

const SLIPPAGES = [10, 50, 100, 300]; // bps
/** Pulse (rodadas Up/Down) fora desta versão. O contrato continua na devnet; true para voltar. */
const SHOW_PULSE = false; // jogo "sobe ou desce em 5 min": fora desta versão (o keeper do servidor fica pronto em server/pulse.mjs)

export default function App() {
  const lang = useLang();
  const [cfg, setCfg] = useState<FeiraConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { loadConfig().then(setCfg, (e) => setError(String(e.message ?? e))); }, []);

  if (error) return <div className="boot"><h1>Feira Finance</h1><p>{error}</p></div>;
  if (!cfg) return <div className="boot"><h1>Feira Finance</h1><p className="muted">{tr("Carregando…", "Loading…")}</p></div>;

  return (
    <ConnectionProvider endpoint={cfg.rpc} config={{
      commitment: "confirmed",
      // Pelo /api/rpc não há websocket: as confirmações de transação escutam o websocket público da devnet
      wsEndpoint: /\/api\/rpc$/.test(cfg.rpc) ? "wss://api.devnet.solana.com" : undefined,
    }}>
      <WalletProvider chain={cfg.cluster === "mainnet-beta" ? "solana:mainnet" : "solana:devnet"} autoConnect>
        <WalletModalProvider>
          <Feira key={lang} cfg={cfg} />
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}

const ICONS: Record<Page, ReactNode> = {
  swap: <path d="M7 4v13M3 13l4 4 4-4M17 20V7M13 11l4-4 4 4" />,
  pools: <><circle cx="9" cy="12" r="5" /><circle cx="15" cy="12" r="5" /></>,
  stake: <><path d="M4 20h16" /><path d="M6 16V10M10 16V6M14 16V9M18 16V4" /></>,
  mercados: <><path d="M4 6h10M4 12h16M4 18h7" /><circle cx="18" cy="6" r="2" /></>,
  radar: <><circle cx="12" cy="12" r="8" /><path d="M12 12l5-3" /><circle cx="12" cy="12" r="1.5" /></>,
  acoes: <><path d="M4 17l5-5 4 3 7-8" /><path d="M15 7h5v5" /></>,
  perfil: <><circle cx="12" cy="8" r="4" /><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6" /></>,
  pulse: <path d="M3 12h4l3-7 4 14 3-7h4" />,
  kofre: <><rect x="3" y="4" width="18" height="15" rx="2" /><circle cx="12" cy="11.5" r="3.5" /><path d="M12 8v1.5M7 19v2M17 19v2" /></>,
  guia: <><path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z" /><path d="M4 21V5M9 7h6M9 11h6" /></>,
};
/** Nome da página de pools em alta (antigo Radar), no menu e no título. */
const RADAR_NAME = "Trending";
const LABEL: Record<Page, string> = { swap: "Swap", pools: "Pools", stake: "Stake", mercados: "Prediction Markets", acoes: "Trade", radar: RADAR_NAME, perfil: "Portfolio", pulse: "Up or Down", kofre: "Cofre", guia: "Guia" };
/** Nome no menu; o Guia muda com o idioma. */
const label = (p: Page) => (p === "guia" ? tr("Guia", "Guide") : LABEL[p]);
/** Nomes curtos para a barra do celular (cabem 4 páginas + "Mais"). */
const SHORT: Partial<Record<Page, string>> = { mercados: "Prediction" };
const TITLE = (): Record<Page, string> => ({
  swap: tr("Trocar tokens", "Swap tokens"), pools: tr("Pools de liquidez", "Liquidity pools"), stake: "Stake", mercados: "Prediction Markets", acoes: "Trade", radar: RADAR_NAME, perfil: "Portfolio", pulse: tr("Sobe ou desce", "Up or Down"),
  kofre: "Cofre", guia: tr("Guia da Feira", "Feira guide"),
});
const SUB = (): Record<Page, string> => ({
  swap: tr("Troque SOL, USDC, BRS e tokens de teste de BTC, ETH e ações, na hora.", "Swap SOL, USDC, BRS and test tokens for BTC, ETH and stocks, instantly."),
  pools: tr("Deposite os dois tokens de um par e receba sua parte da taxa de cada troca. O valor da sua parte muda com o preço.", "Deposit both tokens of a pair and get your share of the fee on every swap. Your share's value moves with the price."),
  stake: tr("Deixe o token aqui e receba recompensas a cada segundo, no mesmo token, enquanto houver um período de recompensas ativo. Retire quando quiser.", "Leave your tokens here and earn rewards every second, in the same token, while a reward period is active. Withdraw anytime."),
  mercados: tr("Aposte SIM ou NÃO em jogos, economia e fatos do mundo. Cada ficha vencedora vale 1 USDC.", "Bet YES or NO on matches, the economy and world events. Each winning share pays 1 USDC."),
  radar: tr("Os pares e pools em alta na Solana agora: volume, variação, liquidez e alertas de risco.", "Trending pairs and pools on Solana right now: volume, price change, liquidity and risk alerts."),
  acoes: tr("Long e short em BTC, ETH, SOL e ações tokenizadas, com até 20x.", "Long and short BTC, ETH, SOL and tokenized stocks, up to 20x."),
  perfil: tr("Tudo o que é seu na Feira num lugar só: saldos, pools, stake, apostas e posições.", "Everything you hold on Feira in one place: balances, pools, stake, bets and positions."),
  pulse: tr("O SOL sobe ou desce nos próximos 5 minutos? Preço da Pyth, prêmios em USDC.", "Will SOL go up or down in the next 5 minutes? Pyth price, prizes in USDC."),
  kofre: tr("Guarde USDC ou BRS num cofre resistente a computador quântico.", "Keep USDC or BRS in a quantum-resistant vault."),
  guia: tr("O que cada função faz e como usar, passo a passo. Tudo na rede de teste, com tokens sem valor.", "What each feature does and how to use it, step by step. All on the test network, with tokens that have no value."),
});

/** No celular cabem 4 páginas na barra; o resto fica em "Mais". */
const MOBILE_MAIN: Page[] = ["acoes", "swap", "mercados", "perfil"];

/** Livrinho do link "Como usar esta página". */
const BookIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H10a2 2 0 0 1 2 2v14a2 2 0 0 0-2-2H4z" /><path d="M20 5.5A1.5 1.5 0 0 0 18.5 4H14a2 2 0 0 0-2 2v14a2 2 0 0 1 2-2h6z" /></svg>
);

const Icon = ({ p }: { p: Page }) => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{ICONS[p]}</svg>
);

/** PT/EN: mostra o idioma para o qual vai trocar. */
function LangButton() {
  const lang = useLang();
  const other = lang === "en" ? "pt" : "en";
  return (
    <button type="button" className="icon-btn lang-btn" onClick={() => setLang(other)}
      aria-label={lang === "en" ? "Mudar para português" : "Switch to English"} title={lang === "en" ? "Português" : "English"}>
      {other.toUpperCase()}
    </button>
  );
}

function ThemeButton() {
  const { theme, toggle } = useTheme();
  const next = theme === "light" ? tr("escuro", "dark") : tr("claro", "light");
  return (
    <button type="button" className="icon-btn" onClick={toggle} aria-label={tr(`Mudar para o tema ${next}`, `Switch to ${next} theme`)} title={tr(`Tema ${next}`, `${next} theme`)}>
      {theme === "light"
        ? <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" /></svg>
        : <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></svg>}
    </button>
  );
}

/** Valor em US$ de uma quantidade (base units) de um token, pelo preço da CoinGecko (BRS ≈ real). */
function usdOf(prices: Prices | null, sym: Sym, amount: bigint, dec: number) {
  if (!prices) return null;
  const px = sym === "SOL" ? prices.sol.usd : sym === "USDC" ? prices.usdc.usd : prices.usdc.usd / prices.usdc.brl;
  return (Number(amount) / 10 ** dec) * px;
}

function Feira({ cfg }: { cfg: FeiraConfig }) {
  const feira = useFeira(cfg);
  const prices = useCoinGecko(getPrices, 60_000).data;
  const [slip, setSlip] = useState(50);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const cluster = cfg.cluster === "custom" ? "devnet" : cfg.cluster;

  // Ordem do menu: Trade, Swap, Stake, Pools, Trending (pools em alta, o antigo Radar), Prediction Markets, Portfolio, Kofre
  const pages = useMemo<Page[]>(() => [
    ...(cfg.perps ? (["acoes"] as Page[]) : []),
    "swap", "stake", "pools", "radar",
    ...(SHOW_PULSE && cfg.pulse ? (["pulse"] as Page[]) : []),
    ...(cfg.markets.length ? (["mercados"] as Page[]) : []),
    "perfil",
    ...(cfg.kofre ? (["kofre"] as Page[]) : []),
    "guia",
  ], [cfg]);
  const page = useRoute((p) => pages.includes(p));
  useEffect(() => { document.title = `${TITLE()[page]} · Feira Finance`; }, [page]);

  const pushToast = useCallback((t: Omit<Toast, "id">, ms = 8000) => {
    const id = Date.now() + Math.random();
    setToasts((x) => [{ ...t, id }, ...x].slice(0, 4));
    if (t.kind !== "err") setTimeout(() => setToasts((x) => x.filter((y) => y.id !== id)), ms);
  }, []);

  /** Faucet self-service: tUSDC, tBRS e SOL de devnet para qualquer carteira testar sozinha. */
  const [faucetBusy, setFaucetBusy] = useState(false);
  // Boas-vindas para quem abre o site pela primeira vez: some quando a pessoa usa um dos botões ou fecha
  const { setVisible: openWallet } = useWalletModal();
  const [welcome, setWelcome] = useState(() => { try { return localStorage.getItem("feira-bemvindo") !== "1"; } catch { return true; } });
  const closeWelcome = useCallback(() => { setWelcome(false); try { localStorage.setItem("feira-bemvindo", "1"); } catch { /* sem storage */ } }, []);
  const getTestTokens = useCallback(async () => {
    if (!feira.owner) return;
    setFaucetBusy(true);
    try {
      const r = await fetch(`${import.meta.env.BASE_URL}api/faucet`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: feira.owner.toBase58() }),
      });
      const j = await r.json().catch(() => ({} as Record<string, unknown>));
      if (r.ok && j.ok) {
        closeWelcome();
        const gave = (j.gave as string[] | undefined) ?? [];
        pushToast(gave.length
          ? { kind: "ok", title: tr(`Recebido: ${gave.join(" + ")}`, `Received: ${gave.join(" + ")}`), body: tr("Tokens de teste, sem valor. Para negociar, a Phantom precisa estar no Modo Testnet, na rede Solana Devnet.", "Test tokens with no value. To trade, Phantom must be in Testnet Mode on Solana Devnet."), sig: j.sig as string }
          : { kind: "info", title: tr("Você já tem tokens de teste", "You already have test tokens"), body: String(j.note ?? "") });
        await feira.refresh();
      } else {
        pushToast({ kind: "err", title: tr("Não deu para pegar tokens agora", "Couldn't get tokens right now"), body: String(j.error ?? tr(`Erro ${r.status}. Tente de novo em instantes.`, `Error ${r.status}. Try again in a moment.`)) });
      }
    } catch {
      pushToast({ kind: "err", title: tr("Não deu para pegar tokens agora", "Couldn't get tokens right now"), body: tr("Sem conexão com o servidor. Tente de novo em instantes.", "No connection to the server. Try again in a moment.") });
    }
    setFaucetBusy(false);
  }, [feira, pushToast, closeWelcome]);

  const onTx = useCallback((title: string, r: TxResult) => {
    const t: Toast = r.ok
      ? { id: Date.now(), kind: "ok", title, body: tr("Confirmado.", "Confirmed."), sig: r.sig }
      : { id: Date.now(), kind: "err", title: tr("Não foi possível concluir", "Couldn't complete"), body: r.error, sig: r.sig };
    setToasts((x) => [t, ...x].slice(0, 4));
    if (r.ok) setTimeout(() => setToasts((x) => x.filter((y) => y.id !== t.id)), 8000);
  }, []);

  const nextSlip = () => setSlip((s) => SLIPPAGES[(SLIPPAGES.indexOf(s) + 1) % SLIPPAGES.length]);
  const noTokens = feira.owner && !feira.data.bal.USDC && !feira.data.bal.BRS && !feira.loading && !feira.rpcError;
  const noSol = feira.owner && (feira.data.bal.SOL ?? 0n) < 10_000_000n && !feira.loading && !feira.rpcError;

  // Número principal de cada página
  const tvl = useMemo(() => {
    let sum = 0;
    for (const p of cfg.pools) {
      const st = feira.data.pools[p.id];
      if (!st) return null;
      const a = usdOf(prices, p.a, st.reserveA, feira.data.decimals[p.a] ?? 6);
      const b = usdOf(prices, p.b, st.reserveB, feira.data.decimals[p.b] ?? 6);
      if (a == null || b == null) return null;
      sum += a + b;
    }
    return sum;
  }, [cfg, feira.data, prices]);
  const kpi: Partial<Record<Page, ReactNode>> = {
    swap: prices && <><span className="muted">{tr("SOL agora", "SOL now")}</span><strong>{usdSym()}{prices.sol.usd.toLocaleString(loc(), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong></>,
    pools: tvl != null && <><span className="muted">{tr("Total nas pools", "Total in pools")}</span><strong>{compact(tvl)}</strong></>,
    mercados: <><span className="muted">{tr("Mercados abertos", "Open markets")}</span><strong>{cfg.markets.filter((m) => m.endTs * 1000 > Date.now()).length}</strong></>,
  };

  const welcomeBox = welcome && (
    <section className="banner welcome" aria-labelledby="welcome-h">
      <button type="button" className="x welcome-x" aria-label={tr("Fechar", "Close")} onClick={closeWelcome}>×</button>
      <div>
        <h2 id="welcome-h" className="h-card">{tr("Bem-vindo à Feira Finance", "Welcome to Feira Finance")}</h2>
        <p>{tr("Troque tokens, ganhe com pools e stake, opere long/short e aposte em mercados de previsão, tudo na Solana. Contratos em Lean 4, com algumas regras provadas matematicamente.",
          "Swap tokens, earn with pools and stake, trade long/short and bet on prediction markets, all on Solana. Programs written in Lean 4, with some rules mathematically proven.")}</p>
        <p className="small muted">{tr("Tudo na rede de teste (devnet), com tokens sem valor. Use a Phantom com o Modo Testnet ligado, na rede Solana Devnet.",
          "Everything runs on the test network (devnet) with tokens that have no value. Use Phantom with Testnet Mode on, on Solana Devnet.")}</p>
      </div>
      <div className="welcome-actions">
        {cfg.testMints && (
          <button type="button" className="btn primary" disabled={faucetBusy} onClick={() => (feira.owner ? getTestTokens() : openWallet(true))}>
            {faucetBusy ? tr("Enviando…", "Sending…") : feira.owner ? tr("1. Pegar tokens de teste", "1. Get test tokens") : tr("1. Conectar carteira", "1. Connect wallet")}
          </button>
        )}
        <a className="btn secondary" href={href("swap")} onClick={closeWelcome}>{tr("2. Fazer um swap", "2. Make a swap")}</a>
        <a className="btn ghost" href={href("mercados")} onClick={closeWelcome}>{tr("3. Ver os mercados", "3. See the markets")}</a>
        <a className="guide-link small" href={href("guia")} onClick={closeWelcome}>{tr("Primeira vez? Leia o guia passo a passo", "First time? Read the step-by-step guide")}</a>
      </div>
    </section>
  );

  const banners = !welcome && (noSol || noTokens) && page !== "radar" && cfg.testMints && (
    <div className="banner faucet" role="note">
      <div>
        <p><strong>{tr("Para testar, pegue tokens de teste grátis.", "To try it, get free test tokens.")}</strong> {tr(`Você recebe ${noTokens ? "100 tUSDC e 500 tBRS" : "tokens"}${noSol ? " e um pouco de SOL de devnet para as taxas" : ""}. Eles não valem nada: é só para experimentar.`, `You get ${noTokens ? "100 tUSDC and 500 tBRS" : "tokens"}${noSol ? " plus a little devnet SOL for fees" : ""}. They have no value: they're just for trying things out.`)}</p>
        <p className="small">{tr("Antes de negociar, deixe a Phantom na rede de teste: toque na sua foto → Configurações → Configurações do desenvolvedor → ligue o ", "Before trading, switch Phantom to the test network: tap your avatar → Settings → Developer Settings → turn on ")}<strong>{tr("Modo Testnet", "Testnet Mode")}</strong>{tr(" e escolha ", " and pick ")}<strong>Solana Devnet</strong>{tr(". Sem isso, ela avisa que a transação vai falhar e não envia.", ". Otherwise it warns that the transaction will fail and won't send it.")}</p>
      </div>
      <button type="button" className="btn primary" disabled={faucetBusy} onClick={getTestTokens}>{faucetBusy ? tr("Enviando…", "Sending…") : tr("Pegar tokens de teste", "Get test tokens")}</button>
    </div>
  );

  return (
    <div className="app">
      <a className="skip" href="#conteudo">{tr("Pular para o conteúdo", "Skip to content")}</a>
      <header className="top">
        <div className="shell">
          <a href={href("swap")} className="brand" aria-label={tr("Feira Finance, início", "Feira Finance, home")}>
            <img src={`${import.meta.env.BASE_URL}logo-192.png`} alt="" width="40" height="40" className="logo" />
            <span className="brand-name"><span>Feira</span><small>Finance</small></span>
          </a>
          <nav aria-label={tr("Principal", "Main")} className="nav">
            {pages.map((p) => (
              <a key={p} href={href(p)} aria-current={page === p ? "page" : undefined}>
                <Icon p={p} /><span>{label(p)}</span>
              </a>
            ))}
          </nav>
          <div className="top-tools">
            {cfg.cluster !== "mainnet-beta" && <span className="net" title={tr("Rede de testes: tokens sem valor", "Test network: tokens have no value")}><span className="net-dot" aria-hidden="true" /><span className="net-label">Devnet</span></span>}
            <LangButton />
            <ThemeButton />
            <WalletMultiButton>{feira.owner ? undefined : tr("Conectar", "Connect")}</WalletMultiButton>
          </div>
        </div>
        {/* franja do toldo: listras e, logo abaixo, a borda em ondas que cai sobre a tábua de cotações */}
        <div className="franja" aria-hidden="true" />
      </header>
      <div className="franja-onda" aria-hidden="true" />

      <MarketStrip prices={prices} />

      <main id="conteudo" className={`wrap main${page === "acoes" ? " wide" : ""}`} tabIndex={-1}>
        {feira.rpcError && (
          <div className="banner err" role="alert">
            <p><strong>{tr("Sem conexão com a rede Solana.", "No connection to the Solana network.")}</strong> {tr("Os valores podem estar desatualizados. O app tenta de novo sozinho.", "Values may be out of date. The app retries on its own.")}</p>
          </div>
        )}

        {welcomeBox}

        {page === "acoes" && <h1 className="sr-only">{TITLE()[page]}</h1>}
        {page === "swap" && banners}

        {/* No Swap, título e barraca ficam lado a lado (stall-page); nas outras páginas a ordem é a de sempre */}
        <div className={page === "swap" ? "stall-page" : "page-flow"}>
        {page !== "acoes" && <div className={`page-head${page === "swap" ? " stall-head" : ""}`}>
          <div>
            <h1 className="h-page">{TITLE()[page]}</h1>
            <p className="muted">{SUB()[page]}</p>
            {GUIDE_FOR[page] && <a className="guide-link small" href={guideHref(GUIDE_FOR[page]!)}><BookIcon />{tr("Como usar esta página", "How to use this page")}</a>}
          </div>
          {kpi[page] && <div className="kpi">
            <svg className="plaque-string" aria-hidden="true" width="60" height="30" viewBox="0 0 60 30" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M2 2 Q30 -2 30 26" /></svg>
            {kpi[page]}
          </div>}
        </div>}

        {page !== "swap" && banners}

        <PageBoundary key={page}>
        <Suspense fallback={<p className="muted page-loading" role="status">{tr("Carregando…", "Loading…")}</p>}>
        {page === "swap" && (
          <div className="stall">
            {/* a barraca: sanefa, toldo listrado com borda em ondas, estacas e balcão (só desenho) */}
            <div className="stall-valance" aria-hidden="true" />
            <div className="awning" aria-hidden="true" />
            <div className="stall-body">
              <Swap cfg={cfg} feira={feira} slippageBps={slip} onSlippage={nextSlip} onTx={onTx} prices={prices} />
            </div>
            <div className="stall-counter caixote" aria-hidden="true" />
          </div>
        )}
        {page === "pools" && <Pool cfg={cfg} feira={feira} slippageBps={slip} onTx={onTx} />}
        {page === "stake" && (
          <>
            <div className="stake-grid">
              {(["SOL", "USDC", "BRS"] as const).filter((s) => cfg.stake[s]).map((s) => (
                <StakeCard key={s} cfg={cfg} feira={feira} label={s} onTx={onTx} />
              ))}
            </div>
            <p className="note small stake-note">{tr("O APR não é garantido: a recompensa do período é dividida entre todos que estão em stake, então ele cai quando entra mais gente, sobe quando sai e acaba no fim do período.", "The APR isn't guaranteed: each period's reward is split among everyone staking, so it drops when more people join, rises when people leave, and ends when the period ends.")}</p>
          </>
        )}
        {page === "mercados" && <MarketsSection cfg={cfg} feira={feira} onTx={onTx} prices={prices} />}
        {page === "radar" && <RadarSection />}
        {page === "acoes" && <a className="guide-link small" href={guideHref("trade")}><BookIcon />{tr("Como usar esta página", "How to use this page")}</a>}
        {page === "acoes" && <PerpsPage cfg={cfg} feira={feira} onTx={onTx} />}
        {page === "perfil" && <ProfilePage cfg={cfg} feira={feira} onTx={onTx} prices={prices} />}
        {page === "pulse" && <PulseSection cfg={cfg} feira={feira} onTx={onTx} prices={prices} />}
        {page === "kofre" && <KofrePage cfg={cfg} feira={feira} onTx={onTx} />}
        {page === "guia" && <GuidePage />}
        </Suspense>
        </PageBoundary>
        </div>
      </main>

      <footer className="foot caixote">
        <div className="shell">
          <p>Feira Finance · {cfg.cluster === "mainnet-beta" ? "mainnet" : tr("protótipo na devnet da Solana · tokens de teste, sem valor", "prototype on Solana devnet · test tokens with no value")}</p>
          <p>{tr("Contratos em Lean 4, com algumas regras provadas · mercados no ", "Programs in Lean 4, with some rules proven · markets on PREDICT's ")}<Term tip={G.pmamm()}>pm-AMM</Term>{tr(" da PREDICT · dados da CoinGecko API · sem auditoria externa", " · data from the CoinGecko API · no external audit")}</p>
          {feira.owner && cfg.testMints && <button type="button" className="link-btn" disabled={faucetBusy} onClick={getTestTokens}>{tr("Pegar tokens de teste", "Get test tokens")}</button>}
        </div>
      </footer>

      <nav aria-label={tr("Principal (celular)", "Main (mobile)")} className="tabbar">
        {MOBILE_MAIN.filter((p) => pages.includes(p)).map((p) => (
          <a key={p} href={href(p)} aria-current={page === p ? "page" : undefined}>
            <Icon p={p} /><span>{SHORT[p] ?? label(p)}</span>
          </a>
        ))}
        <details className="more">
          <summary aria-label={tr("Mais páginas", "More pages")} className={pages.filter((p) => !MOBILE_MAIN.includes(p)).includes(page) ? "on" : ""}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" /></svg>
            <span>{tr("Mais", "More")}</span>
          </summary>
          <div className="more-menu" onClick={(e) => (e.currentTarget.parentElement as HTMLDetailsElement).removeAttribute("open")}>
            {pages.filter((p) => !MOBILE_MAIN.includes(p)).map((p) => (
              <a key={p} href={href(p)} aria-current={page === p ? "page" : undefined}><Icon p={p} /><span>{label(p)}</span></a>
            ))}
          </div>
        </details>
      </nav>

      <Toasts items={toasts} cluster={cluster} onClose={(id) => setToasts((x) => x.filter((y) => y.id !== id))} />
    </div>
  );
}
