/**
 * Read-only status: data directory, config, RPC endpoints, lending market and position, Hyperliquid account, state.
 * Sends no transactions.
 *
 *   npm run status
 *   npm run status -- --data-dir /path/to/data     # any command takes --data-dir (or LFA_DATA_DIR)
 */
import { parseArgs } from "node:util";
import { fundedEndState } from "./funded-end-state.ts";
import { erc20Abi, formatEther, formatUnits } from "viem";
import { redactUrl } from "../chain/rpc.ts";
import { longAmounts, pct, usd } from "../format.ts";
import { deriveTargets, MARGIN_BUFFER, type Distances } from "../strategy/targets.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import { retryHlInfo } from "../perp/hyperliquid.ts";
import { openContext, runCli } from "./context.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { "settlement-since": { type: "string" } } });
  const ctx = await openContext();
  const { proxied, config, env, key, market, chainCfg, chain, lending, perp, store, log } = ctx;
  // Hyperliquid's info reads asked again on a timeout (retryHlInfo): the operator reads this between acceptance stages.
  const perpMarket = await retryHlInfo("market read", () => perp.readMarket(market.hedge.coin));
  const t = deriveTargets(config.rebalance, market.lltv, perpMarket.maxLeverage);
  const distances = (d: Distances) => `trigger ${pct(d.trigger)} → target ${pct(d.target)}, emergency ${pct(d.emergency)}`;

  console.log(`Mode: ${config.mode} (short on ${config.mode === "fork" ? "a paper Hyperliquid" : `Hyperliquid ${perp.network}`})${proxied ? " · outbound via proxy" : ""}`);
  console.log(`Market: ${key} — ${market.collateral.symbol} → ${market.loan.symbol} on ${market.chain}, LLTV ${pct(market.lltv)}`);
  console.log(`Price room before liquidation: lending ${distances(t.lending)} · perp ${distances(t.perp)}`);
  console.log(`Derived: target LTV ${pct(t.targetLtv)} · ${market.hedge.coin} short margin ${pct(t.perpMarginRatio)} of notional (${t.perpLeverage}x isolated + top-up) · ${t.leverage.toFixed(2)}x on total equity`);
  console.log(
    `Capital split: ${pct(t.lendingShare)} on ${market.chain} / ${pct(1 - t.lendingShare)} on Hyperliquid (plus ${pct(MARGIN_BUFFER - 1)} of that to open the short); ` +
      `re-lever below ${(t.leverage * (1 - t.relever)).toFixed(2)}x`,
  );
  for (const w of t.warnings) console.log(`Warning: ${w}`);

  console.log(`\nRPC endpoints (${market.chain}, max head age ${chainCfg.maxHeadAgeSeconds}s):`);
  for (const e of chain.endpoints) {
    const used = chain.healthy.includes(e) ? "used" : "skipped";
    const detail = e.ok ? `block ${e.blockNumber}, head ${e.headAgeSeconds}s old, ${e.latencyMs}ms` : e.error;
    console.log(`  [${used}] ${redactUrl(e.url)} — ${detail}`);
  }
  log.info("status.rpc", { endpoints: chain.endpoints.map((e) => ({ ...e, url: redactUrl(e.url) })) });

  await lending.verify();
  const m = await lending.readMarket();
  const loanAmt = (x: bigint) => `${(Number(formatUnits(x, market.loan.decimals)) / 1e6).toFixed(1)}M ${market.loan.symbol}`;
  console.log(`\nLending market (verified on-chain):`);
  console.log(`  Supplied ${loanAmt(m.totalSupplyAssets)} · borrowed ${loanAmt(m.totalBorrowAssets)} · available ${loanAmt(m.availableAssets)} · utilization ${pct(m.utilization)}`);
  console.log(`  Borrow APY ${pct(m.borrowApy)} · supply APY ${pct(m.supplyApy)} · oracle ${market.collateral.symbol} = ${m.collateralPrice.toFixed(2)} ${market.loan.symbol}`);

  const wallet = loadStrategyWallet(env);
  console.log(`\nStrategy wallet: ${wallet ? `${wallet.address}${wallet.signer ? " (can sign)" : " (read-only)"}` : "not configured (set STRATEGY_ADDRESS)"}`);
  if (wallet) {
    const deposit = market.depositAsset;
    const [eth, usdc, pos] = await Promise.all([
      chain.client.getBalance({ address: wallet.address }),
      chain.client.readContract({ address: deposit.address, abi: erc20Abi, functionName: "balanceOf", args: [wallet.address] }),
      lending.readPosition(wallet.address),
    ]);
    console.log(`  ETH ${formatEther(eth)} · ${deposit.symbol} ${formatUnits(usdc, deposit.decimals)}`);
    if (pos.collateral > 0n || pos.debt > 0n) {
      console.log(`  Position: ${longAmounts(market, pos)} · LTV ${pct(pos.ltv)} · health ${pos.healthFactor.toFixed(2)} · price fall to liquidation ${pct(pos.priceDropToLiquidation)}`);
    } else {
      console.log("  Position: none");
    }
  }

  const hlAccount = env.HL_ACCOUNT_ADDRESS;
  console.log(`\nHyperliquid account: ${hlAccount ?? "not configured (set HL_ACCOUNT_ADDRESS)"}`);
  console.log(`  ${perpMarket.coin} mid ${perpMarket.mid} · mark ${perpMarket.mark} · max leverage ${perpMarket.maxLeverage}x (${perp.network})`);
  if (hlAccount) {
    const a = await retryHlInfo("account read", () => perp.readAccount(hlAccount));
    console.log(`  ${a.abstraction} account · perp equity ${usd(a.perpEquity)} · withdrawable ${usd(a.withdrawable)} · free spot ${usd(a.spotUsdc)}`);
    for (const pos of a.positions) {
      console.log(`  Position: ${pos.coin} ${pos.size} @ ${pos.entryPrice} · liquidation ${pos.liquidationPrice ?? "none"} · ${pos.leverage.type} ${pos.leverage.value}x`);
    }
  }

  console.log(`\nState: ${store.load().stage} (${store.path})`);
  if (values["settlement-since"] !== undefined) {
    if (!wallet) throw new Error("missing settlement wallet");
    console.log(JSON.stringify(await fundedEndState(ctx, wallet.address, Date.parse(values["settlement-since"]))));
  }
});
