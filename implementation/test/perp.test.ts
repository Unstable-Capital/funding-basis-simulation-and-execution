import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExchangeClient, InfoClient } from "@nktkas/hyperliquid";
import { planPerpOrder, sendPerpOrder } from "../src/perp/hyperliquid.ts";
import { planShort } from "../src/strategy/short.ts";

// Minimal stand-in for the two info calls planPerpOrder makes.
const info = {
  allMids: async () => ({ BTC: "60000", ETH: "2487.05", OLD: "1" }),
  meta: async () => ({
    universe: [
      { name: "BTC", szDecimals: 5, maxLeverage: 40 },
      { name: "ETH", szDecimals: 4, maxLeverage: 25 },
      { name: "OLD", szDecimals: 0, maxLeverage: 3, isDelisted: true },
    ],
  }),
} as unknown as InfoClient;

test("sell order: asset index, truncated size, limit price below mid", async () => {
  const o = await planPerpOrder(info, { coin: "ETH", size: 0.963560848, slippageBps: 50, side: "sell" });
  assert.equal(o.asset, 1);
  assert.equal(o.size, "0.9635"); // truncated to 4 decimals, never rounded up
  assert.equal(o.limitPrice, "2474.6"); // 2487.05 × 0.995, 5 significant figures
  assert.ok(Math.abs(o.notionalUsd - 0.9635 * 2487.05) < 1e-9);
  assert.equal(o.maxLeverage, 25);
});

test("buy order: limit price above mid", async () => {
  const o = await planPerpOrder(info, { coin: "ETH", size: 1, slippageBps: 50, side: "buy" });
  assert.equal(o.limitPrice, "2499.4");
});

test("rejects unknown or delisted coins and sizes below one lot", async () => {
  await assert.rejects(planPerpOrder(info, { coin: "DOGE", size: 1, slippageBps: 50, side: "sell" }), /no perp market/);
  await assert.rejects(planPerpOrder(info, { coin: "OLD", size: 1, slippageBps: 50, side: "sell" }), /no perp market/);
  await assert.rejects(planPerpOrder(info, { coin: "ETH", size: 0.00001, slippageBps: 50, side: "sell" }), /too small/);
});

test("short plan: margin at leverage with headroom; rejects fractional or excessive leverage", async () => {
  const s = await planShort(info, { coin: "ETH", size: 1, leverage: 3, slippageBps: 50 });
  assert.ok(Math.abs(s.marginUsd - (2487.05 / 3) * 1.02) < 1e-9);
  await assert.rejects(planShort(info, { coin: "ETH", size: 1, leverage: 2.5, slippageBps: 50 }), /whole number from 1 to 25/);
  await assert.rejects(planShort(info, { coin: "ETH", size: 1, leverage: 26, slippageBps: 50 }), /whole number from 1 to 25/);
});

test("an IOC that comes back resting is an error, not an empty fill", async () => {
  const o = await planPerpOrder(info, { coin: "ETH", size: 1, slippageBps: 50, side: "sell" });
  const exchange = { order: async () => ({ response: { data: { statuses: [{ resting: { oid: 7 } }] } } }) } as unknown as ExchangeClient;
  await assert.rejects(sendPerpOrder(exchange, o), /unexpected status.*resting/);
});
