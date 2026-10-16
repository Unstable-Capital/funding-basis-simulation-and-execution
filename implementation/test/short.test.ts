import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
/**
 * The Hyperliquid account checks before a start or an open sends anything (src/strategy/short.ts: checkShortAccount,
 * checkHedgeAccount) on a HyperliquidTrader over fake clients. The short itself is the engine's (exec/actions.ts
 * ensureShort): P6's single-leg executors went with P6b's one execution path, and P6's hedged open with its own unwind
 * is the engine's start goal (a short that fails after L0 goes flat: test/unit/engine, test/fork/start-rewind).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExchangeClient, InfoClient } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import { HyperliquidTrader } from "../src/perp/hyperliquid.ts";
import { checkHedgeAccount, checkShortAccount } from "../src/strategy/short.ts";

const OWNER = privateKeyToAccount(generateDisposableKey());
const AGENT = privateKeyToAccount(generateDisposableKey());
const ACCOUNT = OWNER.address;

// A HyperliquidTrader on fake clients: a one-coin market at 2500 and an account with `short` ETH open. Anything sent
// to the exchange is recorded (the checks send nothing).
function fakes(account: { abstraction: string; withdrawable: number; spotUsdc: number; short?: number; signer?: typeof OWNER; agentOf?: string }) {
  const sent: string[] = [];
  const position = -(account.short ?? 0);
  const info = {
    metaAndAssetCtxs: async () => [{ universe: [{ name: "ETH", szDecimals: 4, maxLeverage: 25 }] }, [{ midPx: "2500", markPx: "2500", funding: "0" }]],
    userAbstraction: async () => account.abstraction,
    userRole: async () => (account.agentOf ? { role: "agent", data: { user: account.agentOf } } : { role: "missing" }),
    clearinghouseState: async () => ({
      marginSummary: { accountValue: String(account.withdrawable) },
      withdrawable: String(account.withdrawable),
      assetPositions: position
        ? [{ position: { coin: "ETH", szi: String(position), entryPx: "2500", liquidationPx: "3300", marginUsed: "100", leverage: { type: "isolated", value: 20 }, unrealizedPnl: "0" } }]
        : [],
    }),
    spotClearinghouseState: async () => ({ balances: [{ coin: "USDC", total: String(account.spotUsdc), hold: "0" }] }),
  } as unknown as InfoClient;
  const record = (what: string) => async () => void sent.push(what);
  const exchange = { config_: { wallet: account.signer ?? OWNER }, updateLeverage: record("leverage"), updateIsolatedMargin: record("margin"), usdClassTransfer: record("transfer"), order: record("order") } as unknown as ExchangeClient;
  return { trader: new HyperliquidTrader("testnet", ACCOUNT, exchange, info), sent };
}

// The default targets on ETH, 1 ETH at 2500: 18.32% of notional with 2% headroom = 467.16; filling at 6x 417.79.
const SHORT = { coin: "ETH", marginUsd: 467.16 };

test("checkShortAccount: perps holding the margin need no transfer; a standard account moves the missing margin from spot, as far as spot holds it; a unified one never", async () => {
  assert.deepEqual(await checkShortAccount(fakes({ abstraction: "default", withdrawable: 1000, spotUsdc: 0 }).trader, SHORT), { transfer: 0 });
  // 467.16 wanted, 300.123 in perps → 167.04 (whole cents, rounded up); with 150.009 in spot, 150.00 (at least the
  // 417.79 filling takes).
  assert.deepEqual(await checkShortAccount(fakes({ abstraction: "default", withdrawable: 300.123, spotUsdc: 1000 }).trader, SHORT), { transfer: 167.04 });
  assert.deepEqual(await checkShortAccount(fakes({ abstraction: "default", withdrawable: 300.123, spotUsdc: 150.009 }).trader, { ...SHORT, minimumUsd: 417.79 }), { transfer: 150 });
  assert.deepEqual(await checkShortAccount(fakes({ abstraction: "unifiedAccount", withdrawable: 0, spotUsdc: 1000 }).trader, SHORT), { transfer: 0 });
});

test("checkShortAccount: too little USDC is refused, at the minimum when one is given; nothing is sent", async () => {
  const poor = fakes({ abstraction: "default", withdrawable: 100, spotUsdc: 100 });
  await assert.rejects(checkShortAccount(poor.trader, { ...SHORT, minimumUsd: 417.79 }), /200\.00 USDC free.*needs 417\.79/);
  await assert.rejects(checkShortAccount(fakes({ abstraction: "default", withdrawable: 450, spotUsdc: 0 }).trader, SHORT), /450\.00 USDC free.*needs 467\.16/);
  assert.deepEqual(poor.sent, []);
});

test("checkShortAccount: refuses an existing position, portfolio margin, and a signer that trades another account", async () => {
  const cases: [Parameters<typeof fakes>[0], RegExp][] = [
    [{ abstraction: "default", withdrawable: 1000, spotUsdc: 0, short: 0.5 }, /already has a ETH position/],
    [{ abstraction: "portfolioMargin", withdrawable: 1000, spotUsdc: 0 }, /portfolio margin/],
    [{ abstraction: "default", withdrawable: 1000, spotUsdc: 0, signer: AGENT }, /neither .* nor an API wallet.*role: missing/],
    [{ abstraction: "default", withdrawable: 1000, spotUsdc: 0, signer: AGENT, agentOf: disposableAccountFromKey(generateDisposableKey()).address }, /nor an API wallet approved for it/],
  ];
  for (const [account, error] of cases) {
    const f = fakes(account);
    await assert.rejects(checkShortAccount(f.trader, SHORT), error);
    assert.deepEqual(f.sent, []);
  }
});

test("checkShortAccount: an API wallet trades for its master but cannot move spot USDC to perps", async () => {
  assert.deepEqual(await checkShortAccount(fakes({ abstraction: "default", withdrawable: 1000, spotUsdc: 0, signer: AGENT, agentOf: ACCOUNT }).trader, SHORT), { transfer: 0 });
  await assert.rejects(checkShortAccount(fakes({ abstraction: "default", withdrawable: 500, spotUsdc: 1000, signer: AGENT, agentOf: ACCOUNT }).trader, { coin: "ETH", marginUsd: 850 }), /move 350\.00 USDC from spot to perps/);
  // Perps holding the minimum is enough: no transfer.
  assert.deepEqual(await checkShortAccount(fakes({ abstraction: "default", withdrawable: 430, spotUsdc: 1000, signer: AGENT, agentOf: ACCOUNT }).trader, { ...SHORT, minimumUsd: 417.79 }), { transfer: 0 });
});

test("checkHedgeAccount (what a start checks before its transfer): a position in the coin or portfolio margin is refused; another coin's position is not", () => {
  const position = (coin: string, size: number) => ({ coin, size, entryPrice: 2500, liquidationPrice: 3300, marginUsed: 100, leverage: { type: "isolated" as const, value: 20 } });
  assert.throws(() => checkHedgeAccount({ abstraction: "default", positions: [position("BTC", -0.02)] }, "BTC"), /the Hyperliquid account already has a BTC position/);
  assert.throws(() => checkHedgeAccount({ abstraction: "default", positions: [position("BTC", 0.01)] }, "BTC"), /already has a BTC position/);
  assert.throws(() => checkHedgeAccount({ abstraction: "portfolioMargin", positions: [] }, "BTC"), /portfolio margin/);
  checkHedgeAccount({ abstraction: "unifiedAccount", positions: [position("ETH", -1)] }, "BTC");
});
