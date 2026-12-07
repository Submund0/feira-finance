/**
 * Português ou inglês. O idioma vem de ?lang=en|pt, depois do que a pessoa escolheu antes, depois do
 * idioma do navegador (quem não usa português vê inglês). Os textos ficam lado a lado no código:
 * tr("Trocar tokens", "Swap tokens"). Ao trocar de idioma, o App remonta as telas (key={lang}).
 */
import { useSyncExternalStore } from "react";

export type Lang = "pt" | "en";
const KEY = "defeira-lang";

function initial(): Lang {
  try {
    const q = new URLSearchParams(window.location.search).get("lang");
    if (q === "en" || q === "pt") return q;
    const s = window.localStorage.getItem(KEY);
    if (s === "en" || s === "pt") return s;
  } catch { /* navegador sem storage */ }
  return typeof navigator !== "undefined" && navigator.language && !/^pt/i.test(navigator.language) ? "en" : "pt";
}

let lang: Lang = typeof window === "undefined" ? "pt" : initial();
if (typeof document !== "undefined") document.documentElement.lang = lang === "en" ? "en" : "pt-BR";
const subs = new Set<() => void>();

export const getLang = () => lang;
export const isEn = () => lang === "en";
/** Texto no idioma atual. */
export const tr = (pt: string, en: string) => (lang === "en" ? en : pt);
/** Locale para números e datas. */
export const loc = () => (lang === "en" ? "en-US" : "pt-BR");

export function setLang(l: Lang) {
  if (l === lang) return;
  lang = l;
  try { window.localStorage.setItem(KEY, l); } catch { /* sem storage */ }
  document.documentElement.lang = l === "en" ? "en" : "pt-BR";
  subs.forEach((f) => f());
}

export function useLang(): Lang {
  return useSyncExternalStore((cb) => { subs.add(cb); return () => { subs.delete(cb); }; }, getLang, getLang);
}

/** Prefixo de dólar: "US$ " em português, "$" em inglês. */
export const usdSym = () => (lang === "en" ? "$" : "US$ ");
