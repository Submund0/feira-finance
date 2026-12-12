import { useEffect, useState } from "react";

export type Page = "swap" | "pools" | "stake" | "mercados" | "acoes" | "radar" | "perfil" | "pulse" | "kofre" | "guia";
const PAGES: Page[] = ["swap", "pools", "stake", "mercados", "acoes", "radar", "perfil", "pulse", "kofre", "guia"];

/** Rotas por hash (#/swap, #/pools…): funcionam em qualquer hospedagem estática, sem configurar o servidor.
 *  Links antigos (#swap, #stake) também levam à página certa. */
function parse(): Page {
  const h = location.hash.replace(/^#\/?/, "").split(/[/?]/)[0] as Page;
  return PAGES.includes(h) ? h : "swap";
}

export function useRoute(enabled: (p: Page) => boolean) {
  const [page, setPage] = useState<Page>(parse);
  useEffect(() => {
    const on = () => { setPage(parse()); window.scrollTo({ top: 0 }); };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return enabled(page) ? page : "swap";
}

export const href = (p: Page) => `#/${p}`;

/** Seção do guia que explica cada página (link "Como usar esta página"). */
export const GUIDE_FOR: Partial<Record<Page, string>> = {
  swap: "swap", pools: "pools", stake: "stake", acoes: "trade", mercados: "mercados", perfil: "perfil", radar: "trending", kofre: "cofre",
};
export const guideHref = (section: string) => `${href("guia")}?s=${section}`;
