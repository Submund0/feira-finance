#!/usr/bin/env python3
"""Gera test/demo/cg-fixture.json: respostas fixas da CoinGecko para o modo demonstração (sem rede).

Valores plausíveis (SOL ~ US$ 57, dólar ~ R$ 5,74) e séries com passeio aleatório de semente fixa.
O servidor desloca os horários para terminar "agora". Rode de novo só se quiser mudar os números:
    python3 test/demo/gen-cg-fixture.py
"""
import base64
import json
import math
import os
import random
import time

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cg-fixture.json")
rng = random.Random(20261213)
NOW = int(time.time()) // 1800 * 1800 * 1000  # ms, alinhado em 30 min

# id CoinGecko -> (símbolo, nome, preço US$, variação 24h %, cor do ícone, volatilidade diária)
COINS = {
    "solana": ("sol", "Solana", 57.10, 3.42, "#9945FF", 0.045),
    "usd-coin": ("usdc", "USDC", 1.0, 0.01, "#2775CA", 0.0005),
    "bitcoin": ("btc", "Bitcoin", 94120.0, 1.87, "#F7931A", 0.025),
    "ethereum": ("eth", "Ethereum", 3245.6, 2.31, "#627EEA", 0.032),
    "tesla-xstock": ("tslax", "Tesla xStock", 419.30, -1.12, "#CC0000", 0.03),
    "nvidia-xstock": ("nvdax", "NVIDIA xStock", 183.90, 2.64, "#76B900", 0.028),
    "apple-xstock": ("aaplx", "Apple xStock", 274.80, 0.48, "#555555", 0.015),
    "sp500-xstock": ("spyx", "SP500 xStock", 681.50, 0.36, "#1A4D8F", 0.009),
    "nasdaq-xstock": ("qqqx", "Nasdaq xStock", 612.40, 0.71, "#0091DA", 0.012),
    "spacex-xstocks": ("spcxx", "SpaceX xStock", 188.60, 4.05, "#111111", 0.04),
    "anthropic-xstock": ("antx", "Anthropic xStock", 309.50, 2.90, "#D97757", 0.04),
}
BRL = 5.74


def icon(letter, color):
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="32" fill="{color}"/>'
           f'<text x="32" y="42" font-family="Arial,sans-serif" font-size="28" font-weight="700" fill="#fff" text-anchor="middle">{letter}</text></svg>')
    return "data:image/svg+xml;base64," + base64.b64encode(svg.encode()).decode()


def walk(end_price, n, step_vol):
    """Série de n preços terminando em end_price (passeio aleatório para trás)."""
    out = [end_price]
    for _ in range(n - 1):
        out.append(out[-1] / math.exp(rng.gauss(0, step_vol)))
    return out[::-1]


def candles(end_price, n, step_ms, day_vol):
    step_vol = day_vol * math.sqrt(step_ms / 86_400_000)
    closes = walk(end_price, n, step_vol)
    out, prev = [], closes[0] * math.exp(rng.gauss(0, step_vol))
    for i, c in enumerate(closes):
        o = prev
        hi = max(o, c) * (1 + abs(rng.gauss(0, step_vol / 2)))
        lo = min(o, c) * (1 - abs(rng.gauss(0, step_vol / 2)))
        r = lambda x: round(x, 2 if end_price > 10 else 4)
        out.append([NOW - (n - 1 - i) * step_ms, r(o), r(hi), r(lo), r(c)])
        prev = c
    return out


simple = {}
markets = []
ohlc = {}
chart = {}
for cid, (sym, name, px, chg, color, vol) in COINS.items():
    simple[cid] = {"usd": px, "usd_24h_change": chg}
    if cid in ("solana", "usd-coin", "bitcoin"):
        simple[cid]["brl"] = round(px * BRL, 4)
        simple[cid]["brl_24h_change"] = round(chg + (0.18 if cid != "usd-coin" else 0.21), 2)
    markets.append({"id": cid, "symbol": sym, "name": name, "image": icon(sym[0].upper(), color), "current_price": px,
                    "price_change_percentage_24h": chg})
    ohlc[cid] = {
        "1": candles(px, 48, 30 * 60_000, vol),
        "7": candles(px, 168, 60 * 60_000, vol),
        "30": candles(px, 180, 4 * 3_600_000, vol),
        "180": candles(px, 180, 86_400_000, vol),
    }
    if cid == "solana":
        pts = walk(px, 288, vol * math.sqrt(5 / 1440))
        chart[cid] = {"1": {"prices": [[NOW - (287 - i) * 300_000, round(p, 4)] for i, p in enumerate(pts)]}}

# Pools em alta na Solana (formato GeckoTerminal/CoinGecko onchain)
TRENDING = [
    ("BONK", "SOL", "Raydium", 0.00002184, 2.1, 8.4, 18_900_000, 41_200_000, 1_640_000_000, 690, "#F5A623"),
    ("WIF", "SOL", "Orca", 1.284, -1.4, 5.9, 9_400_000, 22_800_000, 1_280_000_000, 640, "#C8A27C"),
    ("PENGU", "SOL", "Meteora", 0.01922, 4.8, 17.2, 14_100_000, 9_600_000, 1_210_000_000, 360, "#7FB3F5"),
    ("JUP", "USDC", "Orca", 0.5871, 0.6, 3.1, 6_200_000, 15_400_000, 4_100_000_000, 700, "#2DD4A7"),
    ("POPCAT", "SOL", "Raydium", 0.4113, -3.2, -7.9, 5_800_000, 7_300_000, 403_000_000, 560, "#E86A5C"),
    ("FARTCOIN", "SOL", "Raydium", 0.8834, 6.4, 21.5, 31_500_000, 12_900_000, 883_000_000, 410, "#8BC34A"),
    ("TRUMP", "USDC", "Meteora", 6.92, -0.8, -2.6, 12_700_000, 38_500_000, 1_380_000_000, 330, "#D4AF37"),
    ("MEW", "SOL", "Raydium", 0.002871, 1.9, -4.4, 2_300_000, 3_900_000, 255_000_000, 620, "#9E9E9E"),
    ("GIGA", "SOL", "Raydium", 0.01412, 11.7, 34.8, 4_900_000, 1_350_000, 136_000_000, 300, "#5C6BC0"),
    ("CATANA", "SOL", "Pump.fun AMM", 0.0004127, 38.5, 162.0, 3_100_000, 92_000, 412_000, 0.6, "#FF7043"),
    ("NOVA", "SOL", "Meteora", 0.00918, -12.4, 46.3, 1_750_000, 41_000, 918_000, 1.4, "#AB47BC"),
    ("RAY", "SOL", "Raydium", 1.612, 0.4, 1.7, 3_400_000, 11_200_000, 892_000_000, 1500, "#6C5CE7"),
]
B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
addr = lambda: "".join(rng.choice(B58) for _ in range(44))
data, included = [], []
for sym, quote, dex, price, h1, h24, vol, liq, fdv, age_days, color in TRENDING:
    pool, tok = addr(), addr()
    created = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(NOW / 1000 - age_days * 86400))
    dex_id = dex.lower().replace(" ", "-").replace(".", "")
    data.append({
        "id": f"solana_{pool}", "type": "pool",
        "attributes": {
            "address": pool, "name": f"{sym} / {quote}", "base_token_price_usd": str(price), "pool_created_at": created,
            "price_change_percentage": {"h1": str(h1), "h24": str(h24)}, "volume_usd": {"h24": str(vol)},
            "reserve_in_usd": str(liq), "fdv_usd": str(fdv),
        },
        "relationships": {"base_token": {"data": {"id": f"solana_{tok}", "type": "token"}}, "dex": {"data": {"id": dex_id, "type": "dex"}}},
    })
    included.append({"id": f"solana_{tok}", "type": "token", "attributes": {"address": tok, "symbol": sym, "name": sym.title(), "image_url": icon(sym[0], color)}})
for dex in sorted({t[2] for t in TRENDING}):
    included.append({"id": dex.lower().replace(" ", "-").replace(".", ""), "type": "dex", "attributes": {"name": dex}})

fixture = {
    "_sobre": "Respostas fixas da CoinGecko para o modo demonstração (test/demo). Valores plausíveis, não reais. "
              "generatedAt = hora (ms) da geração; o servidor desloca as séries para terminar agora.",
    "generatedAt": NOW,
    "simple/price": simple,
    "coins/markets": markets,
    "market_chart": chart,
    "ohlc": ohlc,
    "onchain/networks/solana/trending_pools": {"data": data, "included": included},
}
with open(OUT, "w") as f:
    json.dump(fixture, f, separators=(",", ":"))
print(f"{OUT}: {os.path.getsize(OUT) // 1024} KB")
