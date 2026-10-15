import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
const traderActor = disposableAccountFromKey(generateDisposableKey()).address;
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExchangeClient, InfoClient } from "@nktkas/hyperliquid";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { HyperliquidTrader, HyperliquidVenue } from "../src/perp/hyperliquid.ts";
import { hlNonceManager, nextHlNonce } from "../src/perp/nonce.ts";
import { planPerpOrder } from "../src/perp/venue.ts";
import { planShort } from "../src/strategy/short.ts";

// Minimal stand-in for the info call readMarket makes.
const ctx = (mid: string | null, markPx: string, funding = "0.0000125") => ({ midPx: mid, markPx, funding });
const info = {
  metaAndAssetCtxs: async () => [
    {
      universe: [
        { name: "BTC", szDecimals: 5, maxLeverage: 40 },
        { name: "ETH", szDecimals: 4, maxLeverage: 25 },
        { name: "OLD", szDecimals: 0, maxLeverage: 3, isDelisted: true },
        { name: "THIN", szDecimals: 1, maxLeverage: 5 },
      ],
    },
    [ctx("60000", "60010"), ctx("2487.05", "2487.5"), ctx("1", "1"), ctx(null, "12.5", "-0.0001")],
  ],
} as unknown as InfoClient;
const venue = new HyperliquidVenue("mainnet", info);

test("market: asset index, mid, mark, funding, leverage cap; the mark stands in for a missing mid", async () => {
  assert.deepEqual(await venue.readMarket("ETH"), { coin: "ETH", asset: 1, mid: 2487.05, mark: 2487.5, fundingRateHourly: 0.0000125, maxLeverage: 25, szDecimals: 4 });
  assert.equal((await venue.readMarket("THIN")).mid, 12.5);
});

test("sell order: asset index, truncated size, limit price below mid", async () => {
  const o = await planPerpOrder(venue, { coin: "ETH", size: 0.963560848, slippageBps: 50, side: "sell" });
  assert.equal(o.asset, 1);
  assert.equal(o.size, "0.9635"); // truncated to 4 decimals, never rounded up
  assert.equal(o.limitPrice, "2474.6"); // 2487.05 × 0.995, 5 significant figures
  assert.ok(Math.abs(o.notionalUsd - 0.9635 * 2487.05) < 1e-9);
  assert.equal(o.maxLeverage, 25);
});

test("buy order: limit price above mid", async () => {
  const o = await planPerpOrder(venue, { coin: "ETH", size: 1, slippageBps: 50, side: "buy" });
  assert.equal(o.limitPrice, "2499.4");
});

test("rejects unknown or delisted coins and sizes below one lot", async () => {
  await assert.rejects(planPerpOrder(venue, { coin: "DOGE", size: 1, slippageBps: 50, side: "sell" }), /no perp market/);
  await assert.rejects(planPerpOrder(venue, { coin: "OLD", size: 1, slippageBps: 50, side: "sell" }), /no perp market/);
  await assert.rejects(planPerpOrder(venue, { coin: "ETH", size: 0.00001, slippageBps: 50, side: "sell" }), /too small/);
});

test("short plan: free USDC for the target margin with headroom; rejects fractional or excessive leverage", async () => {
  const s = await planShort(venue, { coin: "ETH", size: 1, leverage: 6, marginRatio: 0.1832, slippageBps: 50 });
  assert.ok(Math.abs(s.marginUsd - 2487.05 * 0.1832 * 1.02) < 1e-9);
  // A leverage capped below 1 / marginRatio opens with notional / leverage, more than the target.
  const capped = await planShort(venue, { coin: "ETH", size: 1, leverage: 3, marginRatio: 0.1, slippageBps: 50 });
  assert.ok(Math.abs(capped.marginUsd - (2487.05 / 3) * 1.02) < 1e-9);
  await assert.rejects(planShort(venue, { coin: "ETH", size: 1, leverage: 2.5, marginRatio: 0.2, slippageBps: 50 }), /whole number from 1 to 25/);
  await assert.rejects(planShort(venue, { coin: "ETH", size: 1, leverage: 26, marginRatio: 0.2, slippageBps: 50 }), /whole number from 1 to 25/);
});

test("an IOC that comes back resting is an error, not an empty fill", async () => {
  const o = await planPerpOrder(venue, { coin: "ETH", size: 1, slippageBps: 50, side: "sell" });
  const exchange = { order: async () => ({ response: { data: { statuses: [{ resting: { oid: 7 } }] } } }) } as unknown as ExchangeClient;
  const trader = new HyperliquidTrader("mainnet", traderActor, exchange, info);
  await assert.rejects(trader.order(o), /unexpected status.*resting/);
});

test("one Hyperliquid nonce allocator per signer: the time, never repeated, whatever the address's case; the trader's SDK client draws from it", () => {
  const key = generatePrivateKey();
  const signer = privateKeyToAccount(key).address;
  const now = Date.now();
  const first = nextHlNonce(signer, now);
  assert.equal(first, now);
  assert.deepEqual([nextHlNonce(signer.toLowerCase(), now), nextHlNonce(signer, now - 5_000), hlNonceManager(signer)], [now + 1, now + 2, Math.max(Date.now(), now + 3)]);
  // Another signer's nonces are its own.
  assert.equal(nextHlNonce(privateKeyToAccount(generatePrivateKey()).address, now), now);
  const trader = HyperliquidTrader.fromKey("testnet", signer, key);
  assert.equal((trader as unknown as { exchange: ExchangeClient }).exchange.config_.nonceManager, hlNonceManager);
});
