/**
 * Check the USDC deposited on both sides and plan how much to deploy. Read-only, except for the
 * state file: a ready check moves "idle" (or "funded") to "funded" with the current plan, and a failed
 * one moves "funded" back to "idle". Later stages are left alone.
 *
 *   npm run deposits
 */
import { readDepositBalances } from "../capital/balances.ts";
import { checkDeposits, freePerpUsdc } from "../capital/deposits.ts";
import { requiredDeposits } from "../capital/plan.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import { openContext, pct, runCli, usd } from "./context.ts";

runCli(async () => {
  const { config, env, key, market, chain, lending, info, store, log } = await openContext();
  const wallet = loadStrategyWallet(env);
  const hlAccount = env.HL_ACCOUNT_ADDRESS;
  const { targetLeverage: L, perpLeverage: p } = config.strategy;
  const { reserveFraction, minNotionalUsd } = config.capital;
  if (!wallet || !hlAccount) {
    const need = requiredDeposits(minNotionalUsd, L, p, reserveFraction);
    console.log("Set STRATEGY_ADDRESS and HL_ACCOUNT_ADDRESS in .env first.");
    console.log(`Smallest position (${usd(minNotionalUsd)} per leg) needs ${usd(need.lendingUsdc)} on Ethereum and ${usd(need.perpUsdc)} on Hyperliquid.`);
    process.exitCode = 1;
    return;
  }

  await lending.verify();
  const balances = await readDepositBalances(config, chain.client, lending, info, wallet.address, hlAccount);
  const check = checkDeposits(config, balances, market.hedge.coin);
  const { plan } = check;
  const hl = balances.hyperliquid;

  console.log(`Ethereum wallet ${wallet.address}: ${usd(balances.walletUsdc)} · ${balances.walletEth} ETH for gas`);
  console.log(`Hyperliquid ${hlAccount} (${hl.abstraction}): ${usd(freePerpUsdc(hl))} free (perp withdrawable ${usd(hl.withdrawable)} · spot ${usd(hl.spotUsdc)})`);
  console.log(`\nPlan at ${L}x lending / ${p}x perp, keeping ${pct(reserveFraction)} of each side in reserve:`);
  console.log(`  Long:  ${usd(plan.lendingEquity)} equity → ${usd(plan.notional)} of ${market.collateral.symbol} on ${key}`);
  console.log(`  Short: ${usd(plan.perpMargin)} margin → ${usd(plan.notional)} ${market.hedge.coin} short`);
  console.log(`  Idle:  ${usd(plan.lendingIdle)} on Ethereum · ${usd(plan.perpIdle)} on Hyperliquid (size limited by the ${plan.limitedBy} side)`);
  for (const n of check.notes) console.log(`  Note: ${n}`);
  for (const i of check.issues) console.log(`  Blocked: ${i}`);
  log.info("deposits.check", { ready: check.ready, plan, issues: check.issues, notes: check.notes });

  const state = store.load();
  if (check.ready && (state.stage === "idle" || state.stage === "funded")) {
    const { lendingEquity, perpMargin, notional } = plan;
    store.save({ ...state, stage: "funded", market: key, capital: { lendingEquity, perpMargin, notional } });
    console.log(`\nReady. State is "funded" with this plan.`);
  } else if (!check.ready && state.stage === "funded") {
    store.save({ ...state, stage: "idle", capital: undefined });
    console.log(`\nNot ready. State moved back from "funded" to "idle".`);
  } else {
    console.log(`\n${check.ready ? "Ready" : "Not ready"}. State is "${state.stage}"; left unchanged.`);
  }
  if (!check.ready) process.exitCode = 1;
});
