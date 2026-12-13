#!/usr/bin/env python3
"""Screenshots de todas as páginas da Feira no modo demonstração (servidor test/demo/server.ts rodando).

    python3 test/demo/shoot.py PASTA_DE_SAIDA [--url http://127.0.0.1:4180] [--pages swap,trade] [--boas-vindas]

Para cada página × {desktop 1440x900 (página inteira), celular 390x844} × {claro, escuro} × {desconectado,
conectado} salva PASTA/<pagina>-<desktop|celular>-<claro|escuro>-<desconectado|conectado>.png e escreve
PASTA/report.txt com erros JS (pageerror + console.error) e violações de CSP de cada página.
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
# rota (hash) -> nome do arquivo
PAGES = [("acoes", "trade"), ("swap", "swap"), ("stake", "stake"), ("pools", "pools"), ("radar", "trending"),
         ("mercados", "prediction-markets"), ("perfil", "portfolio"), ("kofre", "cofre"), ("guia", "guia")]
VIEWS = [("desktop", {"width": 1440, "height": 900}, False), ("celular", {"width": 390, "height": 844}, True)]
THEMES = [("claro", "light"), ("escuro", "dark")]

# Captura violações de CSP e erros sem tratamento (roda antes do app)
PROBE = """
window.__demo = { csp: [], errors: [] };
document.addEventListener('securitypolicyviolation', (e) => {
  window.__demo.csp.push(`${e.violatedDirective} bloqueou ${e.blockedURI || '(inline)'} em ${e.sourceFile || '?'}:${e.lineNumber || 0}`);
});
"""


def mock_ws(ws):
    """Websocket da devnet (confirmações) simulado: responde às inscrições e confirma assinaturas na hora."""
    sub = [100]

    def on_msg(msg):
        try:
            req = json.loads(msg)
        except Exception:
            return
        for r in req if isinstance(req, list) else [req]:
            sub[0] += 1
            m = r.get("method", "")
            if m.endswith("Unsubscribe"):
                ws.send(json.dumps({"jsonrpc": "2.0", "result": True, "id": r.get("id")}))
                continue
            ws.send(json.dumps({"jsonrpc": "2.0", "result": sub[0], "id": r.get("id")}))
            if m == "signatureSubscribe":
                ws.send(json.dumps({"jsonrpc": "2.0", "method": "signatureNotification",
                                    "params": {"result": {"context": {"slot": 1}, "value": {"err": None}}, "subscription": sub[0]}}))

    ws.on_message(on_msg)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--url", default="http://127.0.0.1:4180")
    ap.add_argument("--pages", default="", help="filtra por nome de arquivo (ex.: swap,trade)")
    ap.add_argument("--boas-vindas", action="store_true", help="mostra o banner de boas-vindas (padrão: escondido)")
    ap.add_argument("--wait", type=float, default=3.0, help="segundos de espera por página")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    pages = [p for p in PAGES if not a.pages or p[1] in a.pages.split(",")]
    info = json.load(urllib.request.urlopen(a.url + "/demo.json"))
    wallet_js = open(os.path.join(HERE, "wallet.js"), encoding="utf8").read()
    report, total_err = [], 0

    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for conn in ("desconectado", "conectado"):
            for theme_name, theme in THEMES:
                for view_name, vp, mobile in VIEWS:
                    ctx = browser.new_context(viewport=vp, color_scheme=theme, is_mobile=mobile, has_touch=mobile,
                                              device_scale_factor=2 if mobile else 1, locale="pt-BR", timezone_id="America/Sao_Paulo")
                    ctx.route_web_socket(re.compile(r"wss://api\.devnet\.solana\.com.*"), mock_ws)
                    storage = {"defeira-tema": theme}
                    if not a.boas_vindas:
                        storage["feira-bemvindo"] = "1"
                    if conn == "conectado":
                        storage["kit-wallet"] = f"Carteira Demo:{info['wallet']}"
                        storage[f"defeira-kofre:{info['kofreProgram']}"] = json.dumps({
                            "seed": info["kofreSeed"], "backedUp": True,
                            "tokens": {m: {"head": 0} for m in info["mints"].values()}})
                    ctx.add_init_script(PROBE + "".join(
                        f"try{{localStorage.setItem({json.dumps(k)},{json.dumps(v)})}}catch(e){{}}\n" for k, v in storage.items()))
                    ctx.add_init_script(wallet_js)
                    page = ctx.new_page()
                    errs = []
                    page.on("pageerror", lambda e: errs.append(f"pageerror: {e}"))
                    page.on("console", lambda m: errs.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
                    page.goto(a.url + "/#/" + pages[0][0], wait_until="load")
                    page.wait_for_timeout(1500)
                    for route, name in pages:
                        errs.clear()
                        page.evaluate("(r) => { window.__demo.csp = []; location.hash = '#/' + r; }", route)
                        page.wait_for_timeout(int(a.wait * 1000))
                        page.evaluate("window.scrollTo(0, 0)")
                        fn = f"{name}-{view_name}-{theme_name}-{conn}.png"
                        page.screenshot(path=os.path.join(a.out, fn), full_page=True)
                        csp = page.evaluate("window.__demo.csp")
                        csp += [e for e in errs if "Content Security Policy" in e]
                        js = [e for e in errs if "Content Security Policy" not in e]
                        total_err += len(js) + len(csp)
                        report.append(f"{fn}: {'OK' if not js and not csp else ''}")
                        for e in js:
                            report.append(f"    JS  {e[:400]}")
                        for e in csp:
                            report.append(f"    CSP {e[:400]}")
                        print(report[-1 - len(js) - len(csp)], flush=True)
                    ctx.close()
        browser.close()

    head = [f"Feira Finance · modo demonstração · {time.strftime('%Y-%m-%d %H:%M:%S')} · {a.url}",
            f"{len(report) and sum(1 for r in report if r.endswith('.png: OK'))} de {sum(1 for r in report if '.png:' in r)} telas sem erro JS nem violação de CSP; {total_err} ocorrência(s).", ""]
    with open(os.path.join(a.out, "report.txt"), "w", encoding="utf8") as f:
        f.write("\n".join(head + report) + "\n")
    print("\n".join(head))
    return 0


if __name__ == "__main__":
    sys.exit(main())
