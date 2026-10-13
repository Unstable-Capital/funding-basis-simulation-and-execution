/**
 * Phase-1 status check: validates config, probes RPC endpoints, and reads wallet and Hyperliquid
 * account balances. Read-only: sends no transactions.
 *
 *   npm run status
 */
import { erc20Abi, formatEther, formatUnits } from "viem";
import { installProxyFromEnv } from "../net/proxy.ts";
import { loadConfig, resolvePath, selectMarket } from "../config/load.ts";
import { createChainClient, redactUrl } from "../chain/rpc.ts";
import { loadHyperliquidAccount, loadStrategyWallet } from "../wallet/accounts.ts";
import { StateStore } from "../state/store.ts";
import { createLogger } from "../log/logger.ts";

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

async function hyperliquidInfo(apiUrl: string, body: object): Promise<unknown> {
  const res = await fetch(`${apiUrl}/info`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid /info ${res.status} ${res.statusText}`);
  return res.json();
}

async function main() {
  const proxied = installProxyFromEnv();
  const { config, env } = loadConfig();
  const log = createLogger({ dir: resolvePath(config.paths.logs), stdout: false });
  const { key, market } = selectMarket(config);
  const chainCfg = config.chains[market.chain]!;
  const { targetLeverage: L, perpLeverage: p } = config.strategy;

  const startLtv = (L - 1) / L;
  const lendingShare = 1 / (1 + L / p);
  console.log(`Mode: ${config.mode}${proxied ? " (outbound via proxy)" : ""}`);
  console.log(`Market: ${key} — ${market.collateral.symbol} → ${market.loan.symbol} on ${market.chain}, LLTV ${pct(market.lltv)}`);
  console.log(`Leverage ${L}x: start LTV ${pct(startLtv)}, price fall to liquidation ${pct(1 - startLtv / market.lltv)}`);
  console.log(`Hedge: ${market.hedge.coin} short on ${market.hedge.venue} at ${p}x; capital split ${pct(lendingShare)} lending / ${pct(1 - lendingShare)} perp margin`);
  console.log(`Bands (price move left): warn < ${pct(config.bands.warn)}, rebalance < ${pct(config.bands.rebalance)}, emergency < ${pct(config.bands.emergency)}`);

  console.log(`\nRPC endpoints (${market.chain}, max head age ${chainCfg.maxHeadAgeSeconds}s):`);
  let chain;
  try {
    chain = await createChainClient(env.ETH_RPC_URLS, chainCfg.chainId, chainCfg.maxHeadAgeSeconds);
  } catch (err) {
    console.log(`  ${(err as Error).message}`);
    log.error("status.rpc_unavailable", { error: err });
    process.exitCode = 1;
    return;
  }
  for (const e of chain.endpoints) {
    const used = chain.healthy.includes(e) ? "used" : "skipped";
    const detail = e.ok ? `block ${e.blockNumber}, head ${e.headAgeSeconds}s old, ${e.latencyMs}ms` : e.error;
    console.log(`  [${used}] ${redactUrl(e.url)} — ${detail}`);
  }
  log.info("status.rpc", {
    endpoints: chain.endpoints.map((e) => ({ ...e, url: redactUrl(e.url) })),
  });

  const wallet = loadStrategyWallet(env);
  console.log(`\nStrategy wallet: ${wallet ? `${wallet.address}${wallet.signer ? " (can sign)" : " (read-only)"}` : "not configured (set STRATEGY_ADDRESS)"}`);
  if (wallet) {
    const deposit = config.strategy.depositAsset;
    const [eth, usdc] = await Promise.all([
      chain.client.getBalance({ address: wallet.address }),
      chain.client.readContract({ address: deposit.address as `0x${string}`, abi: erc20Abi, functionName: "balanceOf", args: [wallet.address] }),
    ]);
    console.log(`  ETH ${formatEther(eth)} · ${deposit.symbol} ${formatUnits(usdc, deposit.decimals)}`);
  }

  const hlAccount = loadHyperliquidAccount(env);
  console.log(`\nHyperliquid account: ${hlAccount ?? "not configured (set HL_ACCOUNT_ADDRESS)"}`);
  try {
    const mids = (await hyperliquidInfo(config.hyperliquid.apiUrl, { type: "allMids" })) as Record<string, string>;
    console.log(`  API reachable · ${market.hedge.coin} mid ${mids[market.hedge.coin] ?? "n/a"}`);
    if (hlAccount) {
      const s = (await hyperliquidInfo(config.hyperliquid.apiUrl, { type: "clearinghouseState", user: hlAccount })) as {
        marginSummary: { accountValue: string };
        withdrawable: string;
      };
      console.log(`  Account value ${s.marginSummary.accountValue} USDC · withdrawable ${s.withdrawable} USDC`);
    }
  } catch (err) {
    console.log(`  API error: ${(err as Error).message}`);
    process.exitCode = 1;
  }

  const store = new StateStore(resolvePath(config.paths.state));
  console.log(`\nState: ${store.load().stage} (${store.path})`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
