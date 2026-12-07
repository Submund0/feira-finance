import { useEffect, useState, useSyncExternalStore } from "react";
import { getCoinImages } from "../lib/coingecko";

/* Ícones das moedas e tokens: a imagem oficial que a CoinGecko fornece para cada id (como nas DEX).
   Um pedido só para todos os ícones da tela; sem imagem (ou se falhar), fica a bolinha com a inicial. */
const imgs: Record<string, string> = {};
const listeners = new Set<() => void>();
const requested = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

function request(id: string) {
  if (!id || requested.has(id)) return;
  requested.add(id);
  if (timer) return;
  timer = setTimeout(async () => {
    timer = null;
    const ids = [...requested].filter((x) => !(x in imgs));
    if (!ids.length) return;
    try { Object.assign(imgs, await getCoinImages(ids)); } catch { /* sem rede ou sem chave: fica a inicial */ }
    for (const x of ids) if (!(x in imgs)) imgs[x] = "";
    listeners.forEach((l) => l());
  }, 60);
}
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** Ícone de um ativo. `cg` = id na CoinGecko (bitcoin, tesla-xstock, usd-coin…). */
export function AssetIcon({ cg, label, size = 20, kind = "stock" }: { cg?: string; label: string; size?: number; kind?: string }) {
  const src = useSyncExternalStore(subscribe, () => (cg ? imgs[cg] : undefined));
  const [broken, setBroken] = useState(false);
  useEffect(() => { if (cg) request(cg); }, [cg]);
  useEffect(() => { setBroken(false); }, [src]);
  if (src && !broken) {
    return <img className="asset-ic" src={src} alt="" width={size} height={size} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
  }
  return (
    <span className={`px-dot k-${kind}`} style={{ width: size, height: size, fontSize: Math.round(size * 0.5) }} aria-hidden="true">
      {label.replace(/^t(?=[A-Z])/, "").slice(0, 1)}
    </span>
  );
}

/** Ids da CoinGecko dos tokens base do app (BRS é de teste: sem ícone). */
export const BASE_CG: Record<string, string> = { SOL: "solana", USDC: "usd-coin" };
