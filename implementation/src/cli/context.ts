import { resolve } from "node:path";
import { createChainClient, redactUrls } from "../chain/rpc.ts";
import { loadConfig, ROOT, selectMarket } from "../config/load.ts";
import { createLendingMarket } from "../markets/index.ts";
import { installProxyFromEnv } from "../net/proxy.ts";
import { createInfoClient } from "../perp/hyperliquid.ts";
import { StateStore } from "../state/store.ts";
import { createLogger } from "../log/logger.ts";

/** Everything a CLI command needs: config, clients for both venues, state and log. */
export async function openContext() {
  const proxied = installProxyFromEnv();
  const { config, env } = loadConfig();
  const { key, market } = selectMarket(config);
  const chainCfg = config.chains[market.chain]!;
  const chain = await createChainClient(env.ETH_RPC_URLS, chainCfg.chainId, chainCfg.maxHeadAgeSeconds);
  return {
    proxied,
    config,
    env,
    key,
    market,
    chainCfg,
    chain,
    lending: createLendingMarket(key, market, chain.client),
    info: createInfoClient(config.hyperliquid.network),
    store: new StateStore(resolve(ROOT, config.paths.state)),
    log: createLogger({ dir: resolve(ROOT, config.paths.logs), stdout: false }),
  };
}

export const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
export const usd = (x: number) => `${x.toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC`;

/** Run a CLI entry point; print errors with RPC URLs redacted (viem quotes them, API key included). */
export function runCli(main: () => Promise<void>) {
  main().catch((err) => {
    console.error(redactUrls(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
}
