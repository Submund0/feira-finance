import "./polyfills";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// Fontes servidas pelo próprio site (sem Google Fonts): carregam junto com o CSS e não mandam o IP de ninguém para fora.
import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-600.css";
import "@fontsource/space-grotesk/latin-500.css";
import "@fontsource/space-grotesk/latin-600.css";
import "@fontsource/space-grotesk/latin-700.css";
import "./index.css";
import App from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
