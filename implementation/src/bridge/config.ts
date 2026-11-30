import { z } from "zod";

/**
 * The `bridge` config block for the real bridge. Kept here (not in config/schema.ts) so the bridge module stays
 * self-contained; the main schema embeds `bridgeConfigSchema` and defaults to `BRIDGE_DEFAULTS`. The fake bridge
 * is chosen by the top-level mode (fork, testnet), and the journal path belongs with the other state paths.
 */
export const bridgeConfigSchema = z.strictObject({
  // Route from the EVM chain (Base or Ethereum, a parameter of the bridge) to HyperCore. cctp-fast (seconds;
  // 1.3 bps from Base, 1 bp from Ethereum) is the one Circle documents for HyperCore; cctp-standard (~15–19 min,
  // Ethereum finality also for Base, no protocol fee) is accepted by Circle's fee API but not yet proven end to
  // end. Both pay Circle's ~0.25 USDC forwarding fee. across (~1 bp, seconds; ACROSS_API_KEY and
  // ACROSS_INTEGRATOR_ID in production).
  mode: z.enum(["cctp-fast", "cctp-standard", "across"]),
  // HyperCore → EVM chain (always CCTP): Circle mints for a fixed fee that covers the gas (0.20 USDC to Base,
  // 1.20 to Ethereum: "forwarded"), or we call receiveMessage ourselves and pay the gas in ETH ("self").
  withdrawMint: z.enum(["forwarded", "self"]),
  // A transfer is refused when its fee could exceed maxFeeUsd + maxFeeBps of the amount (fixed forwarding fee plus
  // the proportional protocol or relayer fee).
  maxFeeUsd: z.number().min(0),
  maxFeeBps: z.number().min(0).max(1000),
  // Smallest transfer worth its fixed fees.
  minTransferUsd: z.number().positive(),
  // Optional ordinary rebalances only. Startup, manual transfers and consolidation use minTransferUsd.
  minRebalanceTransferUsd: z.number().min(0.000001).optional(),
  // HyperEVM RPC, read only (find withdrawal burns, check mints); defaults to Hyperliquid's public one.
  hyperEvmRpcUrl: z.url().optional(),
});

export type BridgeConfig = z.infer<typeof bridgeConfigSchema>;

export const BRIDGE_DEFAULTS: BridgeConfig = {
  mode: "cctp-fast",
  withdrawMint: "forwarded",
  maxFeeUsd: 2,
  maxFeeBps: 10,
  minTransferUsd: 50,
};

// Empty env vars (as left by .env.example) count as unset.
const optionalEnv = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

/** Bridge environment variables (both optional; Across mode needs them in production). */
export const bridgeEnvSchema = z.object({
  ACROSS_API_KEY: optionalEnv(z.string().min(1)),
  // Across integrator ids are 2 bytes, e.g. 0xdead.
  ACROSS_INTEGRATOR_ID: optionalEnv(z.string().regex(/^0x[0-9a-fA-F]{4}$/, "expected a 2-byte hex id such as 0xdead")),
});

export type BridgeEnv = z.infer<typeof bridgeEnvSchema>;

/** The most a transfer of `amount` USDC base units may cost under this config, in base units. */
export const feeCap = (c: Pick<BridgeConfig, "maxFeeUsd" | "maxFeeBps">, amount: bigint): bigint =>
  BigInt(Math.round(c.maxFeeUsd * 1e6)) + (amount * BigInt(Math.round(c.maxFeeBps * 100))) / 1_000_000n;

/** feeCap in USD, for planning (the rebalancing policy sends a transfer only if it beats this). */
export const feeCapUsd = (c: Pick<BridgeConfig, "maxFeeUsd" | "maxFeeBps">, usd: number) => c.maxFeeUsd + (usd * c.maxFeeBps) / 10_000;
