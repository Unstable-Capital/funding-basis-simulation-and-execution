/**
 * Read-only status: config, RPC endpoints, lending market and position, Hyperliquid account, state.
 * Sends no transactions.
 *
 *   npm run status
 */
import { erc20Abi, formatEther, formatUnits } from "viem";
import { redactUrl } from "../chain/rpc.ts";
import { readAccount, readPerpMarket } from "../perp/hyperliquid.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import { openContext, pct, runCli, usd } from "./context.ts";

runCli(async () => {
  const { proxied, config, env, key, market, chainCfg, chain, lending, info, store, log } = await openContext();
  const { targetLeverage: L, perpLeverage: p } = config.strategy;

  const startLtv = (L - 1) / L;
  const lendingShare = 1 / (1 + L / p);
  console.log(`Mode: ${config.mode}${proxied ? " (outbound via proxy)" : ""}`);
  console.log(`Market: ${key} — ${market.collateral.symbol} → ${market.loan.symbol} on ${market.chain}, LLTV ${pct(market.lltv)}`);
  console.log(`Leverage ${L}x: start LTV ${pct(startLtv)}, price fall to liquidation ${pct(1 - startLtv / market.lltv)}`);
  console.log(`Hedge: ${market.hedge.coin} short on ${market.hedge.venue} (${config.hyperliquid.network}) at ${p}x; capital split ${pct(lendingShare)} lending / ${pct(1 - lendingShare)} perp margin`);
  console.log(`Bands (price move left): warn < ${pct(config.bands.warn)}, rebalance < ${pct(config.bands.rebalance)}, emergency < ${pct(config.bands.emergency)}`);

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
    const deposit = config.strategy.depositAsset;
    const [eth, usdc, pos] = await Promise.all([
      chain.client.getBalance({ address: wallet.address }),
      chain.client.readContract({ address: deposit.address, abi: erc20Abi, functionName: "balanceOf", args: [wallet.address] }),
      lending.readPosition(wallet.address),
    ]);
    console.log(`  ETH ${formatEther(eth)} · ${deposit.symbol} ${formatUnits(usdc, deposit.decimals)}`);
    if (pos.collateral > 0n || pos.debt > 0n) {
      console.log(
        `  Position: ${formatUnits(pos.collateral, market.collateral.decimals)} ${market.collateral.symbol} collateral · ` +
          `${formatUnits(pos.debt, market.loan.decimals)} ${market.loan.symbol} debt · LTV ${pct(pos.ltv)} · ` +
          `health ${pos.healthFactor.toFixed(2)} · price fall to liquidation ${pct(pos.priceDropToLiquidation)}`,
      );
    } else {
      console.log("  Position: none");
    }
  }

  const hlAccount = env.HL_ACCOUNT_ADDRESS;
  console.log(`\nHyperliquid account: ${hlAccount ?? "not configured (set HL_ACCOUNT_ADDRESS)"}`);
  const perp = await readPerpMarket(info, market.hedge.coin);
  console.log(`  ${perp.coin} mid ${perp.mid} · max leverage ${perp.maxLeverage}x`);
  if (hlAccount) {
    const a = await readAccount(info, hlAccount);
    console.log(`  ${a.abstraction} account · perp equity ${usd(a.perpEquity)} · withdrawable ${usd(a.withdrawable)} · free spot ${usd(a.spotUsdc)}`);
    for (const pos of a.positions) {
      console.log(`  Position: ${pos.coin} ${pos.size} @ ${pos.entryPrice} · liquidation ${pos.liquidationPrice ?? "none"} · ${pos.leverage.type} ${pos.leverage.value}x`);
    }
  }

  console.log(`\nState: ${store.load().stage} (${store.path})`);
});
