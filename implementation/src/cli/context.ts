import { resolve } from "node:path";
import { createChainClient, redactUrls } from "../chain/rpc.ts";
import { dataDir, existingDataDir, takeDataDirFlag } from "../config/data-dir.ts";
import { loadConfig, rpcUrls, selectMarket } from "../config/load.ts";
import { createLendingMarket } from "../markets/index.ts";
import { installProxyFromEnv } from "../net/proxy.ts";
import { HyperliquidVenue, retryHlInfo } from "../perp/hyperliquid.ts";
import { StateStore } from "../state/store.ts";
import { deriveTargets, type Targets } from "../strategy/targets.ts";
import { createLogger } from "../log/logger.ts";

/**
 * Everything a CLI command needs: config, clients for both venues (the market's chain and Hyperliquid), state and
 * log, all from the data directory (`dataDir`, which must exist; see config/data-dir.ts), which it prints first.
 * `perp` reads Hyperliquid testnet in mode "testnet" and mainnet otherwise (a paper short is priced on mainnet); where
 * orders go is `Venue.perp`.
 */
export async function openContext(loaded?: ReturnType<typeof loadConfig>) {
  const dir = existingDataDir(dataDir());
  console.log(`Data directory: ${dir}`);
  const { config, env } = loaded ?? loadConfig(dir);
  // After loadConfig: the data directory's .env may set the proxy.
  const proxied = installProxyFromEnv();
  const { key, market, chain: chainCfg } = selectMarket(config);
  const chain = await createChainClient(rpcUrls(env, chainCfg), chainCfg.chainId, chainCfg.maxHeadAgeSeconds);
  return {
    proxied,
    dataDir: dir,
    /** A path from config (e.g. config.paths.journal), relative to the data directory. */
    path: (p: string) => resolve(dir, p),
    config,
    env,
    key,
    market,
    chainCfg,
    chain,
    lending: createLendingMarket(key, market, chain.client),
    perp: new HyperliquidVenue(config.mode === "testnet" ? "testnet" : "mainnet"),
    store: new StateStore(resolve(dir, config.paths.state)),
    log: createLogger({ dir: resolve(dir, config.paths.logs), stdout: false,
      ...(config.mode === "live" && process.env.LFA_PILOT_LOG_DIR && {
        pilot: { dir: process.env.LFA_PILOT_LOG_DIR, daemon: process.env.LFA_PILOT_PHASE === "run" },
      }) }),
  };
}

export type Context = Awaited<ReturnType<typeof openContext>>;

/**
 * The derived targets (strategy/targets.ts) of the traded market, at its hedge coin's max leverage on Hyperliquid (its
 * info read retried on a timeout: retryHlInfo; `o` a test's clock).
 */
export async function contextTargets(ctx: Pick<Context, "config" | "market" | "perp">, o: Parameters<typeof retryHlInfo>[2] = {}): Promise<Targets> {
  const market = await retryHlInfo("market read", () => ctx.perp.readMarket(ctx.market.hedge.coin), o);
  return deriveTargets(ctx.config.rebalance, ctx.market.lltv, market.maxLeverage);
}

/**
 * Run a CLI entry point (no top-level await, so that it bundles to CommonJS for the binary): take `--data-dir` out of
 * the arguments first, and print errors with RPC URLs redacted (viem quotes them, API key included).
 */
export function runCli(main: () => Promise<void>) {
  const run = async () => {
    takeDataDirFlag();
    await main();
  };
  run().catch((err) => {
    console.error(redactUrls(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
}
