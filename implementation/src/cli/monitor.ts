/**
 * Watch both legs: price room before liquidation, hedge balance, leverage and carry. Alerts when the band
 * changes, the hedge drifts, or readings keep failing, and when the rebalancing plan changes. Read-only:
 * rebalancing is planned (src/rebalance/policy.ts) and alerted on, not executed.
 *
 *   npm run monitor            # loop every monitor.intervalSeconds
 *   npm run monitor -- --once  # one reading, then exit
 */
import { parseArgs } from "node:util";
import { BRIDGE_KIND, transferOf } from "../bridge/types.ts";
import { redactUrls } from "../chain/rpc.ts";
import { boundElsewhere } from "../config/data-dir.ts";
import { pct, usd } from "../format.ts";
import { createAlerter } from "../monitor/alerts.ts";
import { evaluate, initialMemory, recordFailure } from "../monitor/evaluate.ts";
import { computeHealth } from "../monitor/health.ts";
import { readSnapshot, stakingRate } from "../monitor/snapshot.ts";
import { planRebalance, rebalanceAlert, rebalancePolicy, type Plan } from "../rebalance/policy.ts";
import { Journal } from "../state/journal.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import { contextTargets, openContext, runCli } from "./context.ts";

const errorLine = (err: unknown) => redactUrls((err instanceof Error ? err.message : String(err)).split("\n")[0]!);

runCli(async () => {
  const { values } = parseArgs({ options: { once: { type: "boolean", default: false } } });
  const ctx = await openContext();
  const { config, env, market, chain, lending, perp, store, log } = ctx;
  const user = loadStrategyWallet(env)?.address;
  const hlAccount = env.HL_ACCOUNT_ADDRESS;
  if (!user || !hlAccount) throw new Error("set STRATEGY_ADDRESS and HL_ACCOUNT_ADDRESS to monitor");
  const telegram = env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID ? { token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID } : undefined;
  console.log(`monitoring ${user} and Hyperliquid ${perp.network} ${hlAccount}; alerts to the log${telegram ? " and Telegram" : ""}`);
  // Its readings are right from any directory, but not its view of transfers in flight (the journal).
  const bound = boundElsewhere(user, ctx.dataDir);
  if (bound) {
    console.warn(`Warning: strategy wallet ${user} is bound to the data directory ${bound}; this one's journal does not see its transfers`);
    log.warn("monitor.other_data_dir", { dataDir: ctx.dataDir, bound });
  }
  const alerter = createAlerter(log, telegram);
  const stakingApy = stakingRate(market, (err) => log.warn("monitor.staking_apr_failed", { error: errorLine(err) }));
  const policy = rebalancePolicy(config, await contextTargets(ctx));
  // A transfer of this market's bridge (the fake one outside mode live) that the journal has not closed: re-centres wait for it.
  const bridge = config.mode === "live" ? "mainnet" : "fake";
  const inFlight = () =>
    new Journal(ctx.path(config.paths.journal), { readOnly: true }).open(BRIDGE_KIND).some((a) => transferOf(a, market.chain, bridge));
  let memory = initialMemory();
  let lastPlan = "none";

  // Never throws in the loop: a failed reading is counted and alerted on; only --once rethrows it.
  const tick = async () => {
    try {
      const snap = await readSnapshot({ config, market, lending, client: chain.client, perp, user, hlAccount, stakingApy });
      const h = computeHealth(snap.input);
      const { coin } = market.hedge;
      console.log(
        `${snap.at} ${h.band.padEnd(9)} room ${pct(h.room)} (${h.tightestLeg}) · long ${pct(h.longRoom)} (mark ${pct(h.longMarkRoom)}) · short ${pct(h.shortRoom)} · ` +
          `${snap.input.longExposure.toFixed(6)} ${coin} long vs ${(snap.input.short?.size ?? 0).toFixed(6)} short · ` +
          `leverage ${h.leverage.toFixed(2)}x on ${usd(h.equityUsd)} · carry ${pct(h.carryApr)} APR`,
      );
      log.info("monitor.reading", { ...h, mark: snap.input.markPrice, funding: snap.input.fundingRateHourly, borrowApy: snap.input.borrowApy, stakingApy: snap.input.stakingApy });
      const { alerts, next } = evaluate(memory, h, config.monitor);
      memory = next;
      for (const a of alerts) await alerter.send(a.severity, a.text);

      // Rebalancing is planned and alerted on, not executed yet. A failed plan is not a failed reading.
      let plan: Plan | { kind: "failed"; reason: string };
      try {
        plan = planRebalance({ ...snap.legs, inFlight: inFlight() }, policy);
      } catch (err) {
        plan = { kind: "failed", reason: errorLine(err) };
      }
      log.info("monitor.rebalance_plan", { ...plan });
      if (plan.kind !== "none") console.log(`  would rebalance: ${plan.reason}`);
      const alert = rebalanceAlert(lastPlan, plan);
      lastPlan = plan.kind;
      if (alert) await alerter.send(alert.severity, alert.text);
      try {
        const { band, room, tightestLeg, netDeltaRatio, leverage, carryApr } = h;
        store.save({ ...store.load(), monitor: { at: snap.at, band, room, tightestLeg, netDeltaRatio, leverage, carryApr, rebalance: plan.kind } });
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
