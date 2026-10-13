/**
 * Watch both legs: price room before liquidation, hedge balance, leverage and carry. Alerts when the band
 * changes, the hedge drifts, or readings keep failing, and when the rebalance it would do changes. Read-only:
 * rebalancing is decided and alerted on, not executed.
 *
 *   npm run monitor            # loop every monitor.intervalSeconds
 *   npm run monitor -- --once  # one reading, then exit
 */
import { parseArgs } from "node:util";
import { redactUrls } from "../chain/rpc.ts";
import { createAlerter } from "../monitor/alerts.ts";
import { evaluate, initialMemory, recordFailure } from "../monitor/evaluate.ts";
import { computeHealth } from "../monitor/health.ts";
import { hourly, lidoStakingApy, readSnapshot } from "../monitor/snapshot.ts";
import { readPerpMarket } from "../perp/hyperliquid.ts";
import { decideRebalance, rebalanceAlert, rebalancePolicy, type RebalanceAction } from "../rebalance/decide.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import { openContext, pct, runCli, usd } from "./context.ts";

const errorLine = (err: unknown) => redactUrls((err instanceof Error ? err.message : String(err)).split("\n")[0]!);

runCli(async () => {
  const { values } = parseArgs({ options: { once: { type: "boolean", default: false } } });
  const ctx = await openContext();
  const { config, env, market, chain, lending, info, store, log } = ctx;
  const user = loadStrategyWallet(env)?.address;
  const hlAccount = env.HL_ACCOUNT_ADDRESS;
  if (!user || !hlAccount) throw new Error("set STRATEGY_ADDRESS and HL_ACCOUNT_ADDRESS to monitor");
  const telegram = env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID ? { token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID } : undefined;
  console.log(`monitoring ${user} and Hyperliquid ${config.hyperliquid.network} ${hlAccount}; alerts to the log${telegram ? " and Telegram" : ""}`);
  const alerter = createAlerter(log, telegram);
  const stakingApy =
    market.collateralYield === "lido" ? hourly(lidoStakingApy, (err) => log.warn("monitor.staking_apr_failed", { error: errorLine(err) })) : async () => 0;
  const policy = rebalancePolicy(config, market.lltv, (await readPerpMarket(info, market.hedge.coin)).maxLeverage);
  let memory = initialMemory();
  let lastAction = "none";

  // Never throws in the loop: a failed reading is counted and alerted on; only --once rethrows it.
  const tick = async () => {
    try {
      const snap = await readSnapshot({ config, market, lending, client: chain.client, info, user, hlAccount, stakingApy });
      const h = computeHealth(snap.input);
      const { coin } = market.hedge;
      console.log(
        `${snap.at} ${h.band.padEnd(9)} room ${pct(h.room)} (${h.tightestLeg}) · long ${pct(h.longRoom)} · short ${pct(h.shortRoom)} · ` +
          `${snap.input.longExposure.toFixed(4)} ${coin} long vs ${(snap.input.short?.size ?? 0).toFixed(4)} short · ` +
          `leverage ${h.leverage.toFixed(2)}x on ${usd(h.equityUsd)} · carry ${pct(h.carryApr)} APR`,
      );
      log.info("monitor.reading", { ...h, mark: snap.input.markPrice, funding: snap.input.fundingRateHourly, borrowApy: snap.input.borrowApy, stakingApy: snap.input.stakingApy });
      const { alerts, next } = evaluate(memory, h, config.monitor);
      memory = next;
      for (const a of alerts) await alerter.send(a.severity, a.text);

      // Rebalancing is decided and alerted on, not executed yet. A failed decision is not a failed reading.
      let action: RebalanceAction | { kind: "failed"; reason: string };
      try {
        action = decideRebalance(snap.input, h, policy);
      } catch (err) {
        action = { kind: "failed", reason: errorLine(err) };
      }
      log.info("monitor.rebalance_decision", { ...action });
      if (action.kind !== "none") console.log(`  would rebalance: ${action.reason}`);
      const alert = rebalanceAlert(lastAction, action);
      lastAction = action.kind;
      if (alert) await alerter.send(alert.severity, alert.text);
      try {
        const { band, room, tightestLeg, netDeltaRatio, leverage, carryApr } = h;
        store.save({ ...store.load(), monitor: { at: snap.at, band, room, tightestLeg, netDeltaRatio, leverage, carryApr, rebalance: action.kind } });
      } catch (err) {
        log.warn("monitor.state_write_failed", { error: errorLine(err) }); // not a failed reading
      }
    } catch (err) {
      const message = errorLine(err);
      log.warn("monitor.read_failed", { error: message });
      const { alerts, next } = recordFailure(memory, message, config.monitor.failuresBeforeAlert);
      memory = next;
      for (const a of alerts) await alerter.send(a.severity, a.text);
      if (values.once) throw err;
    }
  };

  await tick();
  if (values.once) return;
  for (;;) {
    await new Promise((r) => setTimeout(r, config.monitor.intervalSeconds * 1000));
    await tick();
  }
});
