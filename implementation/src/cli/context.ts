import { resolve } from "node:path";
import { createChainClient, redactUrls } from "../chain/rpc.ts";
import { loadConfig, ROOT, rpcUrls, selectMarket } from "../config/load.ts";
import { createLendingMarket } from "../markets/index.ts";
import { installProxyFromEnv } from "../net/proxy.ts";
import { HyperliquidVenue } from "../perp/hyperliquid.ts";
import { StateStore } from "../state/store.ts";
import { deriveTargets, type Targets } from "../strategy/targets.ts";
import { createLogger } from "../log/logger.ts";

/**
 * Everything a CLI command needs: config, clients for both venues (the market's chain and Hyperliquid), state and
 * log. `perp` reads Hyperliquid testnet in mode "testnet" and mainnet otherwise (a paper short is priced on
 * mainnet); where orders go is `Venue.perp`.
 */
export async function openContext() {
  const proxied = installProxyFromEnv();
  const { config, env } = loadConfig();
  const { key, market, chain: chainCfg } = selectMarket(config);
  const chain = await createChainClient(rpcUrls(env, chainCfg), chainCfg.chainId, chainCfg.maxHeadAgeSeconds);
  return {
    proxied,
    config,
    env,
    key,
    market,
    chainCfg,
    chain,
    lending: createLendingMarket(key, market, chain.client),
    perp: new HyperliquidVenue(config.mode === "testnet" ? "testnet" : "mainnet"),
    store: new StateStore(resolve(ROOT, config.paths.state)),
    log: createLogger({ dir: resolve(ROOT, config.paths.logs), stdout: false }),
  };
}

export type Context = Awaited<ReturnType<typeof openContext>>;

/** The derived targets (strategy/targets.ts) of the traded market, at its hedge coin's max leverage on Hyperliquid. */
export async function contextTargets(ctx: Context): Promise<Targets> {
  return deriveTargets(ctx.config.rebalance, ctx.market.lltv, (await ctx.perp.readMarket(ctx.market.hedge.coin)).maxLeverage);
}

/** Run a CLI entry point; print errors with RPC URLs redacted (viem quotes them, API key included). */
export function runCli(main: () => Promise<void>) {
  main().catch((err) => {
    console.error(redactUrls(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
}
