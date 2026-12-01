import { getAddress, type Hex } from "viem";
import { z } from "zod";
import { bridgeConfigSchema, bridgeEnvSchema } from "../bridge/config.ts";
import { acceptanceConfigSchema, engineConfigSchema, type EngineConfig } from "../engine/types.ts";

// Addresses are normalised to their checksummed form.
const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "expected a 0x-prefixed 20-byte address")
  .transform((a) => getAddress(a));
const bytes32 = (what: string) => z.string().regex(/^0x[0-9a-fA-F]{64}$/, `expected a 0x-prefixed 32-byte ${what}`);
const fraction = z.number().gt(0).lt(1);
// Empty env vars (as left by .env.example) count as unset.
const optionalEnv = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

// Config objects are strict: a misspelt or outdated key (e.g. from an old config/local.json) is an error, not
// silently dropped in favour of the default.
const token = z.strictObject({
  symbol: z.string().min(1),
  address,
  decimals: z.number().int().min(0).max(36),
});

// One side's rebalancing distances (price move left before liquidation, see strategy/targets.ts): act below
// `trigger`, re-centre on target = trigger + gap, shrink at once below `emergency` (default trigger / 2).
const side = z
  .strictObject({ trigger: fraction, gap: z.number().gt(0), emergency: fraction.optional() })
  .transform((s) => ({ ...s, emergency: s.emergency ?? s.trigger / 2, target: s.trigger + s.gap }))
  .refine((s) => s.emergency < s.trigger && s.target < 1, "distances must satisfy 0 < emergency < trigger < trigger + gap < 1");

// The engine's limits (decision 5; engine/types.ts engineConfigSchema), as config/acceptance.live.json sets them for a
// ~$200 run. A config without the block (every config before P5d) gets these; a partial block overrides field by field
// and stays strict (an unknown key is an error).
export const ENGINE_DEFAULTS: EngineConfig = {
  maxUnhedgedSeconds: 60,
  maxRetries: 3,
  maxReplans: 3,
  gasCapGwei: 0.5,
  lowEthAlert: 0.0015,
  maxEpisodeCostUsd: 3,
  maxDailyCostUsd: 30,
};
const engine = z.preprocess((v) => (v === undefined ? ENGINE_DEFAULTS : typeof v === "object" && v !== null && !Array.isArray(v) ? { ...ENGINE_DEFAULTS, ...v } : v), engineConfigSchema);

// Rebalancing setup, as simulated: per side a trigger and a gap (the targets fix leverage and the capital split,
// see strategy/targets.ts); both legs are re-levered when leverage falls below its target × (1 − relever).
const rebalance = z.strictObject({ lending: side, perp: side, relever: fraction });

const market = z.strictObject({
  protocol: z.enum(["morpho-blue"]),
  chain: z.string().min(1),
  marketId: bytes32("market id"),
  collateral: token,
  loan: token,
  lltv: fraction,
  // The stablecoin deposited on the market's chain and turned into the long (taken at 1 USD).
  depositAsset: token,
  // `ratio`: hedge-coin units per collateral unit. "contract": the token's official rate, a no-argument view returning
  // a WAD (e.g. wstETH.stEthPerToken(), stETH taken 1:1 with ETH), never a market price; "fixed": a constant (1 for
  // cbBTC → BTC).
  hedge: z.strictObject({
    venue: z.enum(["hyperliquid"]),
    coin: z.string().min(1),
    ratio: z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("fixed"), value: z.number().positive() }),
      z.strictObject({ type: z.literal("contract"), address, method: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }),
    ]),
  }),
  // Yield the collateral earns by itself (counted in carry): "lido" = stETH staking APR.
  collateralYield: z.enum(["lido"]).optional(),
  // The market's rebalancing setup: its LLTV and its hedge coin's maintenance margin differ, and each was simulated
  // on its own.
  rebalance,
});

export const configSchema = z
  .strictObject({
    // Where things run. "fork": the long on a local fork of the market's chain, the short on a paper Hyperliquid;
    // "testnet": the short on Hyperliquid testnet instead; "live": the market's chain and Hyperliquid mainnet (sent
    // only with --execute, after a rehearsal on a fork with a paper short).
    mode: z.enum(["fork", "testnet", "live"]).refine((mode): boolean => mode === "fork", "Portfolio sample permits fork mode only"),
    // rpcEnv: the environment variable listing the chain's RPC URLs.
    chains: z.record(
      z.string(),
      z.strictObject({ chainId: z.number().int().positive(), maxHeadAgeSeconds: z.number().positive(), rpcEnv: z.enum(["ETH_RPC_URLS", "BASE_RPC_URLS"]) }),
    ),
    markets: z.record(z.string(), market),
    strategy: z.strictObject({ market: z.string().min(1) }),
    // Smallest leg worth opening; ETH kept for gas. maxEquityUsd (optional): the most total equity (both venues) a
    // start-up deploys; stablecoins beyond it stay where they are, idle (e.g. a first live run on a small slice).
    capital: z.strictObject({ minNotionalUsd: z.number().positive(), minGasEth: z.number().min(0), maxEquityUsd: z.number().positive().optional() }),
    // Max swap slippage in basis points. maxOracleDeviationBps: the least output a swap may deliver, valued at the
    // Morpho oracle price (stablecoins at 1:1), may fall at most this far below its input's value — the aggregator's
    // calldata is opaque, so this bounds what a bad or tampered route can cost. Gas estimates are padded by
    // gasMultiplier (Morpho accrual can be skipped in estimates). Swaps are quoted by the local aggregator-service
    // at swapServiceUrl, or in-process by the same library when it does not answer; either way RFQ/PMM and other
    // off-chain-priced sources are excluded (their quotes expire before inclusion and fail on a fork).
    execution: z
      .strictObject({
        slippageBps: z.number().int().min(1).max(500),
        maxOracleDeviationBps: z.number().int().min(1).max(1000),
        // Opt-in while the bounded reduction projection is validated across capital/lot sizes.
        reductionFundingProjection: z.boolean().optional(),
        gasMultiplier: z.number().min(1).max(3),
        swapServiceUrl: z.url(),
      })
      // Otherwise every swap's minimum falls beyond the oracle bound, and every open and close (an emergency's
      // included) is refused.
      .refine((e) => e.slippageBps < e.maxOracleDeviationBps, { path: ["slippageBps"], message: "must be below maxOracleDeviationBps" }),
    // maxNetDeltaRatio: alert when |long − short| exceeds this share of the long. failuresBeforeAlert: consecutive
    // failed reads before a critical alert.
    monitor: z.strictObject({
      intervalSeconds: z.number().positive(),
      maxNetDeltaRatio: z.number().gt(0).lt(1),
      failuresBeforeAlert: z.number().int().min(1),
    }),
    // Moving USDC between the market's chain and Hyperliquid (src/bridge/config.ts); the fake bridge is used in
    // fork and testnet modes.
    bridge: bridgeConfigSchema,
    // `journal`: the append-only step journal shared by every multi-step action (bridging, rebalancing, start-up).
    paths: z.strictObject({ state: z.string().min(1), logs: z.string().min(1), journal: z.string().min(1) }),
    engine,
    // Only an acceptance run's config carries it (P8a, config/acceptance.live.json).
    acceptance: acceptanceConfigSchema.optional(),
  })
  .superRefine((cfg, ctx) => {
    const m = cfg.markets[cfg.strategy.market];
    if (!m) {
      ctx.addIssue({ code: "custom", path: ["strategy", "market"], message: `unknown market "${cfg.strategy.market}"` });
      return;
    }
    if (!cfg.chains[m.chain]) {
      ctx.addIssue({ code: "custom", path: ["markets", cfg.strategy.market, "chain"], message: `unknown chain "${m.chain}"` });
    }
  })
  // The traded market's rebalancing setup (runs only once the market is known to exist).
  .transform((cfg) => ({ ...cfg, rebalance: cfg.markets[cfg.strategy.market]!.rebalance }));

export type Config = z.infer<typeof configSchema>;
export type MarketConfig = z.infer<typeof market>;
export type ChainConfig = Config["chains"][string];

// A comma-separated list of RPC URLs, in priority order.
const rpcUrls = z
  .string()
  .transform((s) => s.split(",").map((u) => u.trim()).filter(Boolean))
  .pipe(z.array(z.url()));

export const envSchema = z.object({
  // RPC URLs per chain (chains.<chain>.rpcEnv); only the traded market's chain needs them.
  ETH_RPC_URLS: optionalEnv(rpcUrls),
  BASE_RPC_URLS: optionalEnv(rpcUrls),
  STRATEGY_ADDRESS: optionalEnv(address),
  STRATEGY_PRIVATE_KEY: optionalEnv(bytes32("private key").transform((k) => k as Hex)),
  HL_ACCOUNT_ADDRESS: optionalEnv(address),
  // Optional Telegram alerts.
  TELEGRAM_BOT_TOKEN: optionalEnv(z.string().min(1)),
  TELEGRAM_CHAT_ID: optionalEnv(z.string().min(1)),
  // Key that signs Hyperliquid orders: the account's own key, or an API wallet approved for it (preferred:
  // an API wallet can trade but not withdraw).
  HL_SIGNER_PRIVATE_KEY: optionalEnv(bytes32("private key").transform((k) => k as Hex)),
  ...bridgeEnvSchema.shape,
});

export type Env = z.infer<typeof envSchema>;
