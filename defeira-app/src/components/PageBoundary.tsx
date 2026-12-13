import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { tr } from "../lib/i18n";

/** Cada página carrega em um arquivo separado. Depois de um deploy novo, os arquivos antigos somem:
 *  quem estava com o site aberto e troca de página recebe este erro, e recarregar resolve. */
const isStaleChunk = (e: unknown) =>
  /dynamically imported module|Importing a module script failed|error loading dynamically imported|Failed to fetch/i.test(String((e as Error)?.message ?? e));

/** Se uma página quebrar, mostra o que houve e um botão para recarregar, em vez de deixar a tela branca. */
export class PageBoundary extends Component<{ children: ReactNode }, { error: unknown }> {
  state = { error: null as unknown };

  static getDerivedStateFromError(error: unknown) { return { error }; }

  componentDidCatch(error: unknown, info: ErrorInfo) { console.error("página quebrou", error, info.componentStack); }

  render() {
    if (!this.state.error) return this.props.children;
    const stale = isStaleChunk(this.state.error);
    return (
      <div className="banner err page-error" role="alert">
        <p><strong>{stale ? tr("O site foi atualizado.", "The site was updated.") : tr("Esta página não abriu.", "This page didn't load.")}</strong>{" "}
          {stale
            ? tr("Recarregue para abrir a versão nova. Seus fundos não são afetados.", "Reload to open the new version. Your funds are not affected.")
            : tr("Recarregue a página. Se continuar, tente outra página pelo menu. Seus fundos não são afetados.", "Reload the page. If it keeps happening, try another page from the menu. Your funds are not affected.")}</p>
        <button type="button" className="btn primary" onClick={() => location.reload()}>{tr("Recarregar", "Reload")}</button>
      </div>
    );
  }
}
