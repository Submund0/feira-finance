import { useEffect } from "react";
import { GUIDE } from "../lib/guide";
import type { T } from "../lib/guide";
import { href } from "../lib/route";
import { tr } from "../lib/i18n";

const t = (x: T) => tr(x[0], x[1]);

function go(id: string, smooth = true) {
  document.getElementById(`g-${id}`)?.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
}

export function GuidePage() {
  // #/guia?s=swap abre direto na seção
  useEffect(() => {
    const jump = () => {
      const s = new URLSearchParams(location.hash.split("?")[1] ?? "").get("s");
      if (s) requestAnimationFrame(() => go(s, false));
    };
    jump();
    window.addEventListener("hashchange", jump);
    return () => window.removeEventListener("hashchange", jump);
  }, []);

  return (
    <div className="guide">
      <nav className="guide-toc card" aria-label={tr("Seções do guia", "Guide sections")}>
        <p className="small muted">{tr("Nesta página", "On this page")}</p>
        <ol>
          {GUIDE.map((s) => (
            <li key={s.id}><button type="button" className="link-btn" onClick={() => go(s.id)}>{t(s.title)}</button></li>
          ))}
        </ol>
      </nav>

      <div className="guide-body">
        {GUIDE.map((s) => (
          <article key={s.id} id={`g-${s.id}`} className="card guide-sec" aria-labelledby={`gh-${s.id}`}>
            <h2 id={`gh-${s.id}`} className="h-card">{t(s.title)}</h2>
            {s.what.map((p, i) => <p key={i}>{t(p)}</p>)}

            {s.steps.map((g, i) => (
              <section key={i} className="guide-steps">
                <h3 className="h-sub">{g.title ? t(g.title) : tr("Passo a passo", "Step by step")}</h3>
                <ol>{g.items.map((x, j) => <li key={j}>{t(x)}</li>)}</ol>
              </section>
            ))}

            {s.careful.length > 0 && (
              <section className="guide-care">
                <h3 className="h-sub">{tr("Cuidados", "Watch out")}</h3>
                <ul>{s.careful.map((x, j) => <li key={j}>{t(x)}</li>)}</ul>
              </section>
            )}

            {s.page && s.open && <a className="btn secondary guide-open" href={href(s.page)}>{t(s.open)}</a>}
          </article>
        ))}
        <p className="note">{tr(
          "Tudo na Feira roda na devnet, com tokens de teste sem valor. Os números que podem mudar (taxas, APR, alavancagem máxima) aparecem na tela de cada função, lidos da rede; confira lá antes de confirmar.",
          "Everything on Feira runs on devnet with test tokens that have no value. Numbers that can change (fees, APR, max leverage) show on each feature's screen, read from the network; check them there before you confirm.")}</p>
      </div>
    </div>
  );
}
