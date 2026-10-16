import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
/**
 * The isolated short's helpers (src/strategy/short.ts: openShort, closeShort, checkShortAccount) on a HyperliquidTrader
 * over fake clients. (P6's hedged open with its own unwind, tested here before P6b, is the engine's start goal now:
 * a short that fails after L0 goes flat, test/unit/engine and test/fork/start-rewind.fork.test.ts.)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExchangeClient, InfoClient } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import { HyperliquidTrader } from "../src/perp/hyperliquid.ts";
import { checkShortAccount, closeShort, openShort } from "../src/strategy/short.ts";

const OWNER = privateKeyToAccount(generateDisposableKey());
const AGENT = privateKeyToAccount(generateDisposableKey());
const ACCOUNT = OWNER.address;

// A HyperliquidTrader on fake clients for openShort / closeShort: a one-coin market at 2500 and an account whose
// ETH position follows the orders sent (`fillRatio` of each order fills), its margin the initial margin plus top-ups.
function fakes(account: { abstraction: string; withdrawable: number; spotUsdc: number; short?: number; signer?: typeof OWNER; agentOf?: string; fillRatio?: number }) {
  const sent: string[] = [];
  let position = -(account.short ?? 0);
  let leverage = 20;
  let margin = (-position * 2500) / leverage;
  const info = {
    metaAndAssetCtxs: async () => [{ universe: [{ name: "ETH", szDecimals: 4, maxLeverage: 25 }] }, [{ midPx: "2500", markPx: "2500", funding: "0" }]],
    userAbstraction: async () => account.abstraction,
    userRole: async () => (account.agentOf ? { role: "agent", data: { user: account.agentOf } } : { role: "missing" }),
    clearinghouseState: async () => ({
      marginSummary: { accountValue: String(account.withdrawable) },
      withdrawable: String(account.withdrawable),
      assetPositions: position
        ? [{ position: { coin: "ETH", szi: String(position), entryPx: "2500", liquidationPx: "3300", marginUsed: String(margin), leverage: { type: "isolated", value: leverage }, unrealizedPnl: "0" } }]
        : [],
    }),
    spotClearinghouseState: async () => ({ balances: [{ coin: "USDC", total: String(account.spotUsdc), hold: "0" }] }),
  } as unknown as InfoClient;
  const exchange = {
    config_: { wallet: account.signer ?? OWNER },
    updateLeverage: async (a: { leverage: number; isCross: boolean }) => {
      leverage = a.leverage;
      sent.push(`leverage ${a.leverage} ${a.isCross ? "cross" : "isolated"}`);
    },
    updateIsolatedMargin: async (a: { isBuy: boolean; ntli: number }) => {
      margin += a.ntli / 1e6;
      sent.push(`margin ${a.ntli / 1e6} on the ${a.isBuy ? "long" : "short"}`);
    },
    usdClassTransfer: async (a: { amount: string }) => void sent.push(`toPerp ${a.amount}`),
    order: async (a: { orders: { b: boolean; s: string; p: string; r: boolean }[] }) => {
      const o = a.orders[0]!;
      sent.push(`${o.b ? "buy" : "sell"} ${o.s} @ ${o.p}${o.r ? " reduce-only" : ""}`);
      const filled = Number(o.s) * (account.fillRatio ?? 1);
      position += o.b ? filled : -filled;
      if (!o.b) margin += (filled * 2500) / leverage;
      return { response: { data: { statuses: [{ filled: { totalSz: String(filled), avgPx: "2500", oid: 1 } }] } } };
    },
  } as unknown as ExchangeClient;
  return { trader: new HyperliquidTrader("testnet", ACCOUNT, exchange, info), sent };
}

// The default targets on ETH: 6x isolated, topped up to 18.32% of notional.
const SHORT = { coin: "ETH", size: 1, leverage: 6, marginRatio: 0.1832, slippageBps: 50 };

test("short: isolated leverage, an IOC sell below mid, then margin topped up to the target; no transfer when perps hold the margin", async () => {
  const f = fakes({ abstraction: "default", withdrawable: 1000, spotUsdc: 0 });
  const r = await openShort(f.trader, SHORT);
  // 2500 / 6 = 416.67 taken at the fill; 18.32% of 2500 = 458 → add 41.34 (whole cents, rounded up).
  assert.deepEqual(f.sent, ["leverage 6 isolated", "sell 1 @ 2487.5", "margin 41.34 on the short"]);
  assert.deepEqual(r.filled, { size: 1, avgPrice: 2500 });
  assert.ok(Math.abs(r.margin - 458.0067) < 1e-3 && r.notional === 2500, `${r.margin} on ${r.notional}`);
});

test("short: a standard account moves only the missing margin from spot to perps, as far as spot holds it", async () => {
  const f = fakes({ abstraction: "default", withdrawable: 300.123, spotUsdc: 1000 });
  await openShort(f.trader, SHORT);
  // 2500 × 18.32% × 1.02 = 467.16 wanted, 300.123 in perps → move 167.04 (whole cents, rounded up).
  assert.deepEqual(f.sent, ["toPerp 167.04", "leverage 6 isolated", "sell 1 @ 2487.5", "margin 41.34 on the short"]);
  const thin = fakes({ abstraction: "default", withdrawable: 300.123, spotUsdc: 150.009 });
  await openShort(thin.trader, SHORT);
  assert.deepEqual(thin.sent.slice(0, 2), ["toPerp 150.00", "leverage 6 isolated"]);
});

test("short: a unified account never transfers; too little USDC to fill is refused before any order", async () => {
  const unified = fakes({ abstraction: "unifiedAccount", withdrawable: 0, spotUsdc: 1000 });
  await openShort(unified.trader, SHORT);
  assert.deepEqual(unified.sent, ["leverage 6 isolated", "sell 1 @ 2487.5", "margin 41.34 on the short"]);
  // Filling 2500 at 6x takes 416.67 plus the fee; the full 467.16 is what the check before the long asks.
  const poor = fakes({ abstraction: "default", withdrawable: 100, spotUsdc: 100 });
  await assert.rejects(openShort(poor.trader, SHORT), /200\.00 USDC free.*needs 417\.79/);
  assert.deepEqual(poor.sent, []);
  await assert.rejects(checkShortAccount(fakes({ abstraction: "default", withdrawable: 450, spotUsdc: 0 }).trader, { coin: "ETH", marginUsd: 467.16 }), /450\.00 USDC free.*needs 467\.16/);
});

test("short: refuses an existing position, portfolio margin, and a signer that trades another account", async () => {
  const cases: [Parameters<typeof fakes>[0], RegExp][] = [
    [{ abstraction: "default", withdrawable: 1000, spotUsdc: 0, short: 0.5 }, /already has a ETH position/],
    [{ abstraction: "portfolioMargin", withdrawable: 1000, spotUsdc: 0 }, /portfolio margin/],
    [{ abstraction: "default", withdrawable: 1000, spotUsdc: 0, signer: AGENT }, /neither .* nor an API wallet.*role: missing/],
    [{ abstraction: "default", withdrawable: 1000, spotUsdc: 0, signer: AGENT, agentOf: disposableAccountFromKey(generateDisposableKey()).address }, /nor an API wallet approved for it/],
  ];
  for (const [account, error] of cases) {
    const f = fakes(account);
    await assert.rejects(openShort(f.trader, SHORT), error);
    assert.deepEqual(f.sent, []);
  }
});

test("short: an API wallet trades for its master but cannot move spot USDC to perps", async () => {
  const ok = fakes({ abstraction: "default", withdrawable: 1000, spotUsdc: 0, signer: AGENT, agentOf: ACCOUNT });
  await openShort(ok.trader, SHORT);
  assert.deepEqual(ok.sent, ["leverage 6 isolated", "sell 1 @ 2487.5", "margin 41.34 on the short"]);
  const needsTransfer = fakes({ abstraction: "default", withdrawable: 500, spotUsdc: 1000, signer: AGENT, agentOf: ACCOUNT });
  await assert.rejects(checkShortAccount(needsTransfer.trader, { coin: "ETH", marginUsd: 850 }), /move 350\.00 USDC from spot to perps/);
  assert.deepEqual(needsTransfer.sent, []);
  // Once the long is open, perps holding enough to fill is enough: no transfer, the top-up takes what perps have.
  const fills = fakes({ abstraction: "default", withdrawable: 430, spotUsdc: 1000, signer: AGENT, agentOf: ACCOUNT });
  await openShort(fills.trader, SHORT);
  assert.deepEqual(fills.sent.slice(0, 2), ["leverage 6 isolated", "sell 1 @ 2487.5"]);
});

test("closing: reduce-only buy of the whole short above mid; nothing to do without a short", async () => {
  const f = fakes({ abstraction: "default", withdrawable: 0, spotUsdc: 0, short: 1.25 });
  const fill = await closeShort(f.trader, { coin: "ETH", slippageBps: 50 });
  assert.deepEqual(f.sent, ["buy 1.25 @ 2512.5 reduce-only"]);
  assert.equal(fill?.size, 1.25);
  const flat = fakes({ abstraction: "default", withdrawable: 0, spotUsdc: 0 });
  assert.equal(await closeShort(flat.trader, { coin: "ETH", slippageBps: 50 }), null);
  assert.deepEqual(flat.sent, []);
});

test("closing: a partly filled buy-back is an error, not a closed short", async () => {
  const f = fakes({ abstraction: "default", withdrawable: 0, spotUsdc: 0, short: 1, fillRatio: 0.5 });
  await assert.rejects(closeShort(f.trader, { coin: "ETH", slippageBps: 50 }), /bought back 0\.5 ETH but 0\.5 of the short is still open/);
});
