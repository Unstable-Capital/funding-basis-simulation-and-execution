/**
 * Bridge module: USDC between the strategy's wallet on Base or Ethereum and its HyperCore perps balance.
 *
 * - `HyperCoreBridge` (bridge.ts): CCTP fast/standard or Across to HyperCore, CCTP back (forwarded or self-minted).
 * - `FakeBridge` (fake.ts): same interface for fork tests and paper trading.
 * - Config block: `bridgeConfigSchema` / `BRIDGE_DEFAULTS` (config.ts); pinned addresses in addresses.ts.
 * - Steps are journaled in src/state/journal.ts; `resume()` reconciles open transfers at start-up.
 */
export * from "./types.ts";
export { HyperCoreBridge, type HyperCoreBridgeDeps } from "./bridge.ts";
export { FakeBridge, forkUsdc, type FakeBridgeOptions } from "./fake.ts";
export { BRIDGE_DEFAULTS, bridgeConfigSchema, bridgeEnvSchema, feeCap, feeCapUsd, type BridgeConfig, type BridgeEnv } from "./config.ts";
export { bridgeAddresses, CCTP_CHAINS, type BridgeAddresses, type BridgeNetwork, type EvmChain } from "./addresses.ts";
