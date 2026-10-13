import { getAddress, type Hex } from "viem";
import { z } from "zod";

// Addresses are normalised to their checksummed form.
const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "expected a 0x-prefixed 20-byte address")
  .transform((a) => getAddress(a));
const bytes32 = (what: string) => z.string().regex(/^0x[0-9a-fA-F]{64}$/, `expected a 0x-prefixed 32-byte ${what}`);
const fraction = z.number().gt(0).lt(1);
// Empty env vars (as left by .env.example) count as unset.
const optionalEnv = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

const token = z.object({
  symbol: z.string().min(1),
  address,
  decimals: z.number().int().min(0).max(36),
});

const market = z.object({
  protocol: z.enum(["morpho-blue"]),
  chain: z.string().min(1),
  marketId: bytes32("market id"),
  collateral: token,
  loan: token,
  lltv: fraction,
  // `rate`: a no-argument view on a contract returning hedge-coin units per collateral unit (WAD), e.g.
  // wstETH.stEthPerToken(); without it one collateral unit hedges one coin (cbBTC → BTC).
  hedge: z.object({
    venue: z.enum(["hyperliquid"]),
    coin: z.string().min(1),
    rate: z.object({ address, method: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }).optional(),
  }),
  // Yield the collateral earns by itself (counted in carry): "lido" = stETH staking APR.
  collateralYield: z.enum(["lido"]).optional(),
});

export const configSchema = z
  .object({
    mode: z.enum(["dry-run", "live"]),
    chains: z.record(
      z.string(),
      z.object({ chainId: z.number().int().positive(), maxHeadAgeSeconds: z.number().positive() }),
    ),
    markets: z.record(z.string(), market),
    strategy: z.object({
      market: z.string().min(1),
      depositAsset: token,
      targetLeverage: z.number().gt(1),
      // Hyperliquid only accepts whole-number leverage.
      perpLeverage: z.number().int().min(1),
    }),
    // Fraction of adverse price move left before a leg is liquidated: below `warn` alert,
    // below `rebalance` act, below `emergency` shrink immediately.
    bands: z
      .object({ warn: fraction, rebalance: fraction, emergency: fraction })
      .refine((b) => b.warn > b.rebalance && b.rebalance > b.emergency, "bands must satisfy warn > rebalance > emergency"),
    // Fraction of each side's USDC held back for rebalancing; smallest leg worth opening; ETH kept for gas.
    capital: z.object({ reserveFraction: z.number().min(0).lt(1), minNotionalUsd: z.number().positive(), minGasEth: z.number().min(0) }),
    // Max swap slippage in basis points. maxOracleDeviationBps: the least output a swap may deliver, valued at the
    // Morpho oracle price, may fall at most this far below its input's value — the aggregator's calldata is opaque,
    // so this bounds what a bad or tampered route can cost. Gas estimates are padded by gasMultiplier (Morpho
    // accrual can be skipped in estimates). Aggregator sources priced by off-chain signed quotes can expire before
    // inclusion and fail on a fork, so excluding them keeps rehearsals representative of live runs.
    execution: z.object({
      slippageBps: z.number().int().min(1).max(500),
      maxOracleDeviationBps: z.number().int().min(1).max(1000),
      gasMultiplier: z.number().min(1).max(3),
      excludedSources: z.array(z.string().min(1)),
    }),
    hyperliquid: z.object({ network: z.enum(["mainnet", "testnet"]) }),
    // maxNetDeltaRatio: alert when |long − short| exceeds this share of the long. failuresBeforeAlert: consecutive
    // failed reads before a critical alert.
    monitor: z.object({
      intervalSeconds: z.number().positive(),
      maxNetDeltaRatio: z.number().gt(0).lt(1),
      failuresBeforeAlert: z.number().int().min(1),
    }),
    // Rebalancing (alert-only for now): price room a leg is brought back to, and how far total leverage (notional
    // over equity on both venues) may drift from what strategy.targetLeverage and perpLeverage give, as a fraction
    // of it, before both legs are resized.
    rebalance: z.object({ targetRoom: fraction, leverageTolerance: fraction }),
    paths: z.object({ state: z.string().min(1), logs: z.string().min(1) }),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.rebalance.targetRoom <= cfg.bands.warn) {
      ctx.addIssue({ code: "custom", path: ["rebalance", "targetRoom"], message: "rebalance.targetRoom must be above bands.warn, or a rebalance would end inside the warn band" });
    }
    // Testnet pairs with a mainnet fork for testing; live trading must hedge on mainnet.
    if (cfg.mode === "live" && cfg.hyperliquid.network !== "mainnet") {
      ctx.addIssue({ code: "custom", path: ["hyperliquid", "network"], message: "live mode needs the mainnet Hyperliquid network" });
    }
    const m = cfg.markets[cfg.strategy.market];
    if (!m) {
      ctx.addIssue({ code: "custom", path: ["strategy", "market"], message: `unknown market "${cfg.strategy.market}"` });
      return;
    }
    if (!cfg.chains[m.chain]) {
      ctx.addIssue({ code: "custom", path: ["markets", cfg.strategy.market, "chain"], message: `unknown chain "${m.chain}"` });
    }
    // Starting LTV (L - 1) / L must stay below LLTV, or the position opens liquidatable.
    const startLtv = (cfg.strategy.targetLeverage - 1) / cfg.strategy.targetLeverage;
    if (startLtv >= m.lltv) {
      ctx.addIssue({
        code: "custom",
        path: ["strategy", "targetLeverage"],
        message: `leverage ${cfg.strategy.targetLeverage}x starts at LTV ${startLtv.toFixed(3)}, at or above LLTV ${m.lltv}`,
      });
    }
  });

export type Config = z.infer<typeof configSchema>;
export type MarketConfig = z.infer<typeof market>;

export const envSchema = z.object({
  ETH_RPC_URLS: z
    .string()
    .transform((s) => s.split(",").map((u) => u.trim()).filter(Boolean))
    .pipe(z.array(z.url()).min(1, "set ETH_RPC_URLS to at least one Ethereum RPC URL")),
  STRATEGY_ADDRESS: optionalEnv(address),
  STRATEGY_PRIVATE_KEY: optionalEnv(bytes32("private key").transform((k) => k as Hex)),
  HL_ACCOUNT_ADDRESS: optionalEnv(address),
  // Optional Telegram alerts.
  TELEGRAM_BOT_TOKEN: optionalEnv(z.string().min(1)),
  TELEGRAM_CHAT_ID: optionalEnv(z.string().min(1)),
  // Key that signs Hyperliquid orders: the account's own key, or an API wallet approved for it (preferred:
  // an API wallet can trade but not withdraw).
  HL_SIGNER_PRIVATE_KEY: optionalEnv(bytes32("private key").transform((k) => k as Hex)),
});

export type Env = z.infer<typeof envSchema>;
