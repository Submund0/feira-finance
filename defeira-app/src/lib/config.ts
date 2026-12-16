import { PublicKey, clusterApiUrl } from "@solana/web3.js";
import type { PoolKeys, StakeKeys } from "./nora";
import type { PulseKeys } from "./pulse";
import type { PerpsKeys } from "./perps";
import type { BrasilMarket, PmKeys } from "./predict";
import type { DeskKeys } from "./spot";

/** Formato do devnet.json gerado por nora-defi/client/scripts/setup.ts (+ add-sol.ts). */
export interface RawConfig {
  cluster?: string;
  programs: { pool: string; stake: string };
  mints: { usdc: string; brs: string; tokenProgramUsdc: string; tokenProgramBrs: string; sol?: string; tokenProgramSol?: string };
  pool: Record<string, string>;
  pools?: Record<string, Record<string, string>>;
  stake: Record<string, Record<string, string>>;
  testMints?: boolean;
  pulse?: Record<string, string>;
  markets?: Record<string, BrasilMarket>;
  perps?: { program: string; vault: string; pdaAuth: string; mint: string; vaultToken: string; tokenProgram: string; oracle: string;
    markets: { symbol: string; name: string; cg: string; b3?: string; market: string }[] };
  spot?: { program: string; tokenProgram: string; feeBps: number;
    assets: { symbol: string; token: string; name: string; cg: string; decimals: number; mint: string; desk: string; pdaAuth: string; usdcVault: string; assetVault: string; market: string }[] };
  /** Kofre: cofre pós-quântico (NoraDefi/Kofre.lean). Não tem estado global, só o programa. */
  kofre?: { program: string };
  /** Guardião: chave-mestra pós-quântica dos contratos (NoraDefi/Guardiao.lean). */
  guardiao?: { program: string; state: string; authority: string };
}

/** Ação ou moeda tokenizada negociada no balcão de swap (preço do oráculo). */
export interface SpotAsset { symbol: string; token: string; name: string; cg: string; decimals: number; keys: DeskKeys }

export interface StockMarket { symbol: string; name: string; cg: string; b3?: string; market: PublicKey }

export interface MarketDef { slug: string; question: string; rules: string; source: string; endTs: number; keys: PmKeys }

export type Sym = "USDC" | "BRS" | "SOL";

export interface Token { symbol: Sym; mint: PublicKey; program: PublicKey; native: boolean }

export interface PoolDef { id: string; a: Sym; b: Sym; keys: PoolKeys }

export interface FeiraConfig {
  rpc: string;
  cluster: "devnet" | "mainnet-beta" | "custom";
  testMints: boolean;
  tokens: Partial<Record<Sym, Token>>;
  symbols: Sym[];
  pools: PoolDef[];
  stake: Partial<Record<Sym, StakeKeys>>;
  pulse: PulseKeys | null;
  markets: MarketDef[];
  perps: { keys: PerpsKeys; oracle: PublicKey; markets: StockMarket[] } | null;
  spot: { feeBps: number; assets: SpotAsset[] } | null;
  kofre: { programId: PublicKey } | null;
  guardiao: { programId: PublicKey; state: PublicKey; authority: PublicKey } | null;
}

const pk = (s: string) => new PublicKey(s);
const toKeys = <T>(r: Record<string, string>): T =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, pk(v)])) as T;

/** Converte o JSON do setup em chaves prontas (separado do fetch para os testes usarem). */
export function parseConfig(raw: RawConfig, rpc: string): FeiraConfig {
  const tokens: FeiraConfig["tokens"] = {
    USDC: { symbol: "USDC", mint: pk(raw.mints.usdc), program: pk(raw.mints.tokenProgramUsdc), native: false },
    BRS: { symbol: "BRS", mint: pk(raw.mints.brs), program: pk(raw.mints.tokenProgramBrs), native: false },
  };
  if (raw.mints.sol) {
    tokens.SOL = { symbol: "SOL", mint: pk(raw.mints.sol), program: pk(raw.mints.tokenProgramSol!), native: true };
  }
  const rawPools = raw.pools ?? { "USDC-BRS": raw.pool };
  const pools: PoolDef[] = Object.entries(rawPools).map(([id, r]) => {
    const [a, b] = id.split("-") as [Sym, Sym];
    return { id, a, b, keys: toKeys<PoolKeys>(r) };
  });
  const stake: FeiraConfig["stake"] = {};
  for (const [sym, r] of Object.entries(raw.stake)) stake[sym as Sym] = toKeys<StakeKeys>(r);
  const symbols = (["SOL", "USDC", "BRS"] as Sym[]).filter((s) => tokens[s]);
  return {
    rpc,
    // A rede vem do devnet.json (o app pode falar com o RPC por /api/rpc, que não diz qual rede é)
    cluster: ((c: string) => (c.includes("devnet") ? "devnet" : c.includes("mainnet") ? "mainnet-beta" : "custom"))(`${raw.cluster ?? ""} ${rpc}`),
    testMints: raw.testMints ?? true,
    tokens, symbols, pools, stake,
    pulse: raw.pulse
      ? { programId: pk(raw.pulse.program), market: pk(raw.pulse.market), pdaAuth: pk(raw.pulse.pdaAuth), mint: pk(raw.pulse.mint), vault: pk(raw.pulse.vault),
          treasury: pk(raw.pulse.treasury), tokenProgram: pk(raw.pulse.tokenProgram), price: pk(raw.pulse.price) }
      : null,
    markets: Object.values(raw.markets ?? {}).map((m) => ({ slug: m.slug, question: m.question, rules: m.rules, source: m.source, endTs: m.endTs, keys: toKeys<PmKeys>(m.keys) })),
    perps: raw.perps
      ? {
          keys: { programId: pk(raw.perps.program), vault: pk(raw.perps.vault), pdaAuth: pk(raw.perps.pdaAuth), mint: pk(raw.perps.mint),
            vaultToken: pk(raw.perps.vaultToken), tokenProgram: pk(raw.perps.tokenProgram) },
          oracle: pk(raw.perps.oracle),
          markets: raw.perps.markets.map((m) => ({ symbol: m.symbol, name: m.name, cg: m.cg, b3: m.b3, market: pk(m.market) })),
        }
      : null,
    spot: raw.spot
      ? {
          feeBps: raw.spot.feeBps,
          assets: raw.spot.assets.map((a) => ({
            symbol: a.symbol, token: a.token, name: a.name, cg: a.cg, decimals: a.decimals,
            keys: { programId: pk(raw.spot!.program), desk: pk(a.desk), pdaAuth: pk(a.pdaAuth), usdcMint: pk(raw.mints.usdc), assetMint: pk(a.mint),
              usdcVault: pk(a.usdcVault), assetVault: pk(a.assetVault), market: pk(a.market), tokenProgram: pk(raw.spot!.tokenProgram) },
          })),
        }
      : null,
    kofre: raw.kofre ? { programId: pk(raw.kofre.program) } : null,
    guardiao: raw.guardiao ? { programId: pk(raw.guardiao.program), state: pk(raw.guardiao.state), authority: pk(raw.guardiao.authority) } : null,
  };
}

export async function loadConfig(): Promise<FeiraConfig> {
  const res = await fetch(`${import.meta.env.BASE_URL}devnet.json`, { cache: "no-store" });
  const text = res.ok ? await res.text() : "";
  if (!text.trim().startsWith("{"))
    throw new Error("Configuração não encontrada: falta o arquivo public/devnet.json. Rode npm run sync-config e recarregue.");
  // RPC: VITE_RPC_URL se existir; senão o /api/rpc do próprio site (a chave fica no servidor);
  // em "npm run dev" o /api/rpc também existe (vite.config.ts). Só cai no RPC público se nada disso der.
  const rpc = import.meta.env.VITE_RPC_URL || (typeof window !== "undefined" ? `${window.location.origin}${import.meta.env.BASE_URL}api/rpc` : clusterApiUrl("devnet"));
  return parseConfig(JSON.parse(text) as RawConfig, rpc);
}

export const poolFor = (cfg: FeiraConfig, x: Sym, y: Sym) =>
  cfg.pools.find((p) => (p.a === x && p.b === y) || (p.a === y && p.b === x));
