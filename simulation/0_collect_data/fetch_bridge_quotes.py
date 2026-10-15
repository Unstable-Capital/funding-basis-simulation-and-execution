"""Bridge fees and times between Hyperliquid and Ethereum / Base, from live quotes.

  - Circle CCTP v2: fee per route and finality level (iris-api fees endpoint). Fast transfers settle
    in seconds for a fee; standard transfers are free but wait for the source chain's finality.
    Hyperliquid connects through HyperEVM (CCTP domain 19); HyperCore deposits and withdrawals go
    through Circle's CoreDepositWallet.
  - Across: all-in relayer fee, expected fill time and the largest amount it will fill now.
  - Relay: all-in quote straight to / from Hyperliquid's perp USDC balance.
Appends one snapshot to data/bridges/quotes.csv.

Usage:
    python 0_collect_data/fetch_bridge_quotes.py
"""

import os
import time

import pandas as pd
import requests

OUT = os.path.join(os.path.dirname(__file__), "..", "data", "bridges", "quotes.csv")
SIZES = [10_000, 100_000, 500_000, 1_000_000]
CCTP_DOMAIN = {"ethereum": 0, "base": 6, "hyperliquid": 19}
CHAIN_ID = {"ethereum": 1, "base": 8453, "hyperliquid": 999}
USDC = {"ethereum": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "base": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        "hyperliquid": "0xb88339CB7199b77E23DB6E890353E22632Ba630f"}  # HyperEVM USDC for Across
ROUTES = [("ethereum", "hyperliquid"), ("hyperliquid", "ethereum"), ("base", "hyperliquid"), ("hyperliquid", "base")]
import secrets

DUMMY = "0x" + secrets.token_hex(20)  # quotes only; nothing is sent


def get_json(method, url, **kw):
    for attempt in range(3):
        try:
            return requests.request(method, url, timeout=40, **kw).json()
        except (requests.RequestException, ValueError):
            time.sleep(2 * (attempt + 1))
    return {}


def main():
    at = pd.Timestamp.now("UTC").strftime("%Y-%m-%d %H:%M:%S")
    rows = []
    for src, dst in ROUTES:
        fees = get_json("GET", f"https://iris-api.circle.com/v2/burn/USDC/fees/{CCTP_DOMAIN[src]}/{CCTP_DOMAIN[dst]}")
        for f in fees if isinstance(fees, list) else []:
            kind = "fast" if f["finalityThreshold"] <= 1000 else "standard"
            rows.append({"at": at, "provider": f"CCTP {kind}", "from": src, "to": dst, "size_usd": None,
                         "fee_bps": float(f["minimumFee"]), "time_s": None, "max_usd": None})
        for usd in SIZES:
            amt = usd * 10 ** 6
            a = get_json("GET", "https://app.across.to/api/suggested-fees", params={
                "inputToken": USDC[src], "outputToken": USDC[dst], "originChainId": CHAIN_ID[src],
                "destinationChainId": CHAIN_ID[dst], "amount": amt})
            if "totalRelayFee" in a:
                rows.append({"at": at, "provider": "Across", "from": src, "to": dst, "size_usd": usd,
                             "fee_bps": int(a["totalRelayFee"]["total"]) / amt * 1e4, "time_s": a.get("estimatedFillTimeSec"),
                             "max_usd": int(a.get("limits", {}).get("maxDeposit", 0)) / 1e6 or None})
            else:
                rows.append({"at": at, "provider": "Across", "from": src, "to": dst, "size_usd": usd, "note": str(a.get("message", ""))[:120]})
            # Relay: Hyperliquid perp USDC is chain 1337, currency 0x0 (8 decimals)
            o_chain, d_chain = (1337 if src == "hyperliquid" else CHAIN_ID[src]), (1337 if dst == "hyperliquid" else CHAIN_ID[dst])
            o_cur = "0x00000000000000000000000000000000" if src == "hyperliquid" else USDC[src]
            d_cur = "0x00000000000000000000000000000000" if dst == "hyperliquid" else USDC[dst]
            r = get_json("POST", "https://api.relay.link/quote", json={
                "user": DUMMY, "recipient": DUMMY, "originChainId": o_chain, "destinationChainId": d_chain, "originCurrency": o_cur,
                "destinationCurrency": d_cur, "amount": str(usd * 10 ** (8 if src == "hyperliquid" else 6)), "tradeType": "EXACT_INPUT"})
            d = r.get("details") or {}
            if d:
                cin, cout = float(d["currencyIn"]["amountUsd"]), float(d["currencyOut"]["amountUsd"])
                rows.append({"at": at, "provider": "Relay", "from": src, "to": dst, "size_usd": usd, "fee_bps": (1 - cout / cin) * 1e4,
                             "time_s": d.get("timeEstimate"), "max_usd": None})
            else:
                rows.append({"at": at, "provider": "Relay", "from": src, "to": dst, "size_usd": usd, "note": str(r.get("message", ""))[:120]})
            time.sleep(0.5)
    df = pd.DataFrame(rows)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    df.to_csv(OUT, mode="a", header=not os.path.exists(OUT), index=False)
    with pd.option_context("display.width", 200, "display.max_colwidth", 70):
        print(df.drop(columns="at").round(2).to_string(index=False))


if __name__ == "__main__":
    main()
