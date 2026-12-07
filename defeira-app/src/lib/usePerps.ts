import { useCallback, useEffect, useRef, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import type { Connection, PublicKey } from "@solana/web3.js";
import * as X from "./perps";
import type { FeiraConfig, StockMarket } from "./config";
import { tr } from "./i18n";

export interface PosRow { address: PublicKey; p: X.PositionState; market: StockMarket | undefined }

/** Estado do long/short: cofre, mercados (preço do oráculo) e as posições da carteira. */
export function usePerps(cfg: FeiraConfig, owner: PublicKey | null, everyMs = 15_000) {
  const { connection } = useConnection();
  const pp = cfg.perps;
  const [vault, setVault] = useState<X.VaultState | null>(null);
  const [markets, setMarkets] = useState<Record<string, X.MarketState>>({});
  const [positions, setPositions] = useState<PosRow[]>([]);
  const [error, setError] = useState(false);
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    if (!pp) return;
    try {
      const infos = await connection.getMultipleAccountsInfo([pp.keys.vault, ...pp.markets.map((m) => m.market)], "confirmed");
      if (!alive.current) return;
      if (infos[0]) setVault(X.decodeVault(infos[0].data));
      const ms: Record<string, X.MarketState> = {};
      pp.markets.forEach((m, i) => { const a = infos[i + 1]; if (a) ms[m.symbol] = X.decodeMarket(a.data); });
      setMarkets(ms);
      if (owner) {
        const found = await connection.getProgramAccounts(pp.keys.programId, {
          commitment: "confirmed", filters: [{ dataSize: X.POSITION_SIZE }, { memcmp: { offset: 8, bytes: owner.toBase58() } }],
        });
        if (!alive.current) return;
        setPositions(found
          .map((f) => {
            const p = X.decodePosition(f.account.data);
            return { address: f.pubkey, p, market: pp.markets.find((m) => m.market.equals(p.market)) };
          })
          .sort((a, b) => Number(b.p.openTime - a.p.openTime)));
      } else setPositions([]);
      setError(false);
    } catch (e) {
      console.error("perps", e);
      setError(true);
    }
  }, [connection, pp, owner]);

  useEffect(() => {
    alive.current = true;
    refresh();
    const t = setInterval(refresh, everyMs);
    return () => { alive.current = false; clearInterval(t); };
  }, [refresh, everyMs]);

  return { vault, markets, positions, error, refresh };
}

/** Pede ao servidor para publicar o preço atual (CoinGecko) na rede antes de negociar. */
export async function refreshOraclePrice(symbols: string[]): Promise<{ ok: boolean; error?: string }> {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`${import.meta.env.BASE_URL}api/price?symbols=${encodeURIComponent(symbols.join(","))}`, { cache: "no-store", signal: AbortSignal.timeout(35_000) });
      // 429 = o servidor pediu um respiro de 3 s: espera e tenta de novo (não quer dizer que o preço já está novo)
      if (r.status === 429) { await new Promise((z) => setTimeout(z, 3_200)); continue; }
      const j = await r.json().catch(() => ({}));
      return r.ok ? { ok: true } : { ok: false, error: String(j.error ?? tr(`Erro ${r.status}`, `Error ${r.status}`)) };
    } catch {
      return { ok: false, error: tr("O servidor de preços não respondeu. Tente de novo.", "The price server didn't respond. Try again.") };
    }
  }
  return { ok: true };
}

/**
 * Garante preço novo NA REDE antes de montar a transação: pede a atualização e confere a hora do preço
 * em cada mercado. Sem isso a carteira simula com preço velho e mostra um aviso assustador.
 * Devolve o preço atual (micro-USD) de cada símbolo.
 */
export async function freshPrices(connection: Connection, cfg: FeiraConfig, symbols: string[], maxAge: number)
  : Promise<{ ok: true; prices: Record<string, bigint> } | { ok: false; error: string }> {
  const metas = symbols.map((s) => cfg.perps!.markets.find((m) => m.symbol === s)!).filter(Boolean);
  for (let i = 0; i < 2; i++) {
    const r = await refreshOraclePrice(symbols);
    if (!r.ok) return { ok: false, error: r.error ?? tr("Preço indisponível", "Price unavailable") };
    const infos = await connection.getMultipleAccountsInfo(metas.map((m) => m.market), "confirmed");
    const now = Math.floor(Date.now() / 1000);
    const prices: Record<string, bigint> = {};
    let stale = false;
    infos.forEach((inf, k) => {
      if (!inf) { stale = true; return; }
      const st = X.decodeMarket(inf.data);
      prices[metas[k].symbol] = st.price;
      if (now - Number(st.priceTime) > maxAge - 5) stale = true; // margem para a transação entrar
    });
    if (!stale) return { ok: true, prices };
    await new Promise((z) => setTimeout(z, 2_500));
  }
  return { ok: false, error: tr("O preço na rede ainda não atualizou. Tente de novo em alguns segundos.", "The on-chain price hasn't updated yet. Try again in a few seconds.") };
}

/** Liquidação "preguiçosa": quem está olhando a página ajuda a liquidar quem perdeu a margem. */
export function pokeLiquidations() {
  fetch(`${import.meta.env.BASE_URL}api/price?liquidate=1`, { cache: "no-store" }).catch(() => null);
}
