import { useEffect, useState } from "react";

export type Theme = "light" | "dark";
const KEY = "defeira-tema";

const current = (): Theme => (document.documentElement.dataset.theme === "light" ? "light" : "dark");

function apply(t: Theme) {
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t === "light" ? "#F5F6F2" : "#0B0F14");
}

/** Tema claro/escuro: começa no do sistema, segue o sistema até a pessoa escolher, e lembra a escolha. */
export function useTheme() {
  const [theme, setTheme] = useState<Theme>(current);
  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: light)");
    const onChange = () => {
      let saved: string | null = null;
      try { saved = localStorage.getItem(KEY); } catch { /* navegador sem storage */ }
      if (!saved) { const t: Theme = mq.matches ? "light" : "dark"; apply(t); setTheme(t); }
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const toggle = () => {
    const t: Theme = theme === "light" ? "dark" : "light";
    apply(t);
    setTheme(t);
    try { localStorage.setItem(KEY, t); } catch { /* ok: vale só nesta visita */ }
  };
  return { theme, toggle };
}
