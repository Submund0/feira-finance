// Tema antes da primeira pintura (sem "piscar"): escolha salva, senão o do sistema.
(function () {
  var t = null;
  try { t = localStorage.getItem("defeira-tema"); } catch (e) {}
  if (t !== "light" && t !== "dark") t = matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]').content = t === "light" ? "#F5F6F2" : "#0B0F14";
})();
