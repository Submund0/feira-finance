import { useId, useState } from "react";
import type { Sym } from "../lib/config";
import { AssetIcon, BASE_CG } from "./AssetIcon";
import { tr } from "../lib/i18n";

const DOT: Record<Sym, string> = { USDC: "usdc", BRS: "brs", SOL: "sol" };

export function TokenPill({ symbol }: { symbol: Sym }) {
  return (
    <span className="pill">
      {BASE_CG[symbol] ? <AssetIcon cg={BASE_CG[symbol]} label={symbol} size={22} kind="crypto" /> : <span className={`dot ${DOT[symbol]}`} aria-hidden="true" />}
      {symbol}
    </span>
  );
}

/** Seletor de token: um <select> nativo (acessível e funciona bem no celular) com cara de pílula. */
export function TokenSelect({ label, value, options, onChange }: { label: string; value: Sym; options: Sym[]; onChange: (s: Sym) => void }) {
  return (
    <label className="pill select">
      {BASE_CG[value] ? <AssetIcon cg={BASE_CG[value]} label={value} size={22} kind="crypto" /> : <span className={`dot ${DOT[value]}`} aria-hidden="true" />}
      <span className="sel-val" aria-hidden="true">{value}</span>
      <span className="sr-only">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value as Sym)}>
        {options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
    </label>
  );
}

export interface Toast { id: number; kind: "ok" | "err" | "info"; title: string; body?: string; sig?: string }

export function Toasts({ items, cluster, onClose }: { items: Toast[]; cluster: string; onClose: (id: number) => void }) {
  return (
    <div className="toasts" role="status" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          <div className="row between">
            <strong>{t.title}</strong>
            <button type="button" className="x" aria-label={tr("Fechar", "Close")} onClick={() => onClose(t.id)}>×</button>
          </div>
          {t.body && <p>{t.body}</p>}
          {t.sig && (
            <a href={`https://explorer.solana.com/tx/${t.sig}?cluster=${cluster}`} target="_blank" rel="noreferrer">
              {tr("Ver no explorer", "View on explorer")}
            </a>
          )}
        </div>
      ))}
    </div>
  );
}


/** Termo difícil com explicação: sublinhado pontilhado; toque ou passe o mouse para ver. */
export function Term({ children, tip }: { children: React.ReactNode; tip: string }) {
  // Abre ao passar o mouse; tocar/clicar fixa aberto (e toca de novo para fechar)
  const [hover, setHover] = useState(false);
  const [pinned, setPinned] = useState(false);
  const open = hover || pinned;
  const id = useId();
  return (
    <span className="term" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <button type="button" className="term-btn" aria-expanded={open} aria-describedby={open ? id : undefined}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setPinned((x) => !x); }}
        onBlur={() => setPinned(false)} onKeyDown={(e) => { if (e.key === "Escape") { setPinned(false); setHover(false); } }}>{children}</button>
      {open && <span role="tooltip" id={id} className="term-tip">{tip}</span>}
    </span>
  );
}
