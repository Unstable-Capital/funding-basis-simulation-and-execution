/**
 * Check the USDC deposited on both sides and plan how much to deploy. Read-only, except for the
 * state file: a ready check moves "idle" (or "funded") to "funded" with the current plan, and a failed
 * one moves "funded" back to "idle". Later stages are left alone.
 *
 *   npm run deposits
 */
import { checkDeposits, freePerpUsdc, readDepositBalances } from "../capital/deposits.ts";
import { requiredDeposits } from "../capital/plan.ts";
import { pct, usd } from "../format.ts";
import { MARGIN_BUFFER } from "../strategy/targets.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import { contextTargets, openContext, runCli } from "./context.ts";

runCli(async () => {
  const ctx = await openContext();
  const { config, env, key, market, chain, lending, perp, store, log } = ctx;
  const wallet = loadStrategyWallet(env);
  const hlAccount = env.HL_ACCOUNT_ADDRESS;
  const { minNotionalUsd } = config.capital;
  const t = await contextTargets(ctx);
  if (!wallet || !hlAccount) {
    const need = requiredDeposits(minNotionalUsd, t);
    console.log("Set STRATEGY_ADDRESS and HL_ACCOUNT_ADDRESS in .env first.");
    console.log(`Smallest position (${usd(minNotionalUsd)} per leg) needs ${usd(need.lendingUsdc)} on ${market.chain} and ${usd(need.perpUsdc)} on Hyperliquid.`);
    process.exitCode = 1;
    return;
  }

  await lending.verify();
  const balances = await readDepositBalances(market, chain.client, lending, perp, wallet.address, hlAccount);
  const check = checkDeposits(config, t, balances, market.hedge.coin);
  const { plan } = check;
  const hl = balances.hyperliquid;

  console.log(`Strategy wallet ${wallet.address} on ${market.chain}: ${usd(balances.walletUsdc)} · ${balances.walletEth} ETH for gas`);
  console.log(`Hyperliquid ${hlAccount} (${hl.abstraction}): ${usd(freePerpUsdc(hl))} free (perp withdrawable ${usd(hl.withdrawable)} · spot ${usd(hl.spotUsdc)})`);
  console.log(`\nPlan at the derived split, ${pct(t.lendingShare)} ${market.chain} / ${pct(1 - t.lendingShare)} Hyperliquid, ${t.leverage.toFixed(2)}x on total equity:`);
  console.log(`  Long:  ${usd(plan.lendingEquity)} equity → ${usd(plan.notional)} of ${market.collateral.symbol} on ${key} at LTV ${pct(t.targetLtv)}`);
  console.log(
    `  Short: ${usd(plan.perpMargin)} margin (and ${pct(MARGIN_BUFFER - 1)} more free to open it) → ${usd(plan.notional)} ${market.hedge.coin} short, ` +
      `${t.perpLeverage}x isolated topped up to ${pct(t.perpMarginRatio)} of notional`,
  );
  console.log(`  Idle:  ${usd(plan.lendingIdle)} on ${market.chain} · ${usd(plan.perpIdle)} on Hyperliquid (size limited by the ${plan.limitedBy} side)`);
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
