import "./polyfills";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// Fontes servidas pelo próprio site (sem Google Fonts): carregam junto com o CSS e não mandam o IP de ninguém para fora.
// Lilita One: letreiro (logotipo, títulos, valores em plaquinha, botão principal). Figtree: todo o resto.
import "@fontsource/lilita-one/latin-400.css";
import "@fontsource/figtree/latin-400.css";
import "@fontsource/figtree/latin-500.css";
import "@fontsource/figtree/latin-600.css";
import "@fontsource/figtree/latin-700.css";
import "@fontsource/figtree/latin-800.css";
import "./index.css";
import "./styles/pages.css";
import "./styles/swap.css";
import "./styles/trade-perfil.css";
import "./styles/mercados-cofre-guia.css";
import "./styles/stake-pools.css";
import App from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
