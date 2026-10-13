/**
 * Open the leveraged long in one transaction. Always rehearses on a local mainnet fork first; sends for
 * real only with --execute (mode "live", state "funded").
 *
 *   npm run open-long                      # rehearse with the planned equity from `npm run deposits`
 *   npm run open-long -- --equity 1000 --fund   # rehearse 1000 USDC with fork-funded balances
 *   npm run open-long -- --execute         # rehearse, then open for real
 */
import { parseArgs } from "node:util";
import { formatUnits, parseUnits } from "viem";
import { sendCalls } from "../chain/send.ts";
import { planLong } from "../strategy/long.ts";
import { openContext, pct, runCli, usd } from "./context.ts";
import { rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { execute: { type: "boolean", default: false }, fund: { type: "boolean", default: false }, equity: { type: "string" } } });
  const ctx = await openContext();
  const { config, market, key, store, log } = ctx;
  const state = store.load();
  const equityUsd = values.equity !== undefined ? Number(values.equity) : state.capital?.lendingEquity;
  if (!equityUsd || !(equityUsd > 0)) throw new Error("no equity to deploy: run `npm run deposits` first or pass --equity");
  if (values.execute && state.stage !== "funded") throw new Error(`state is "${state.stage}"; opening for real needs "funded"`);
  const deposit = config.strategy.depositAsset;

  await rehearseThenExecute(ctx, { execute: values.execute, fundUsdc: values.fund ? parseUnits(equityUsd.toFixed(deposit.decimals), deposit.decimals) : undefined }, async (v) => {
    const plan = await planLong({ config, market, lending: v.lending, client: v.client, chainId: 1, executor: v.executor, user: v.user, equityUsd });
    const L = config.strategy.targetLeverage;
    console.log(`Open ${L}x long on ${key}: ${usd(equityUsd)} equity + ${formatUnits(plan.debt, market.loan.decimals)} ${market.loan.symbol} flash-borrowed`);
    for (const q of plan.open.quotes) {
      console.log(`  swap ${q.amountInUsd.toFixed(2)} USD → ${q.amountOutUsd.toFixed(2)} USD of ${market.collateral.symbol} (cost ${pct(1 - q.amountOutUsd / q.amountInUsd)})`);
    }
    console.log(`  expected LTV ${pct(plan.expected.ltv)} (worst ${pct(plan.worstCase.ltv)}) · price room ${pct(plan.expected.priceDropToLiquidation)} (worst ${pct(plan.worstCase.priceDropToLiquidation)})`);
    for (const i of plan.issues) console.log(`  Blocked: ${i}`);
    if (plan.issues.length) throw new Error("plan failed its safety checks; nothing sent");

    const receipts = await sendCalls(v.client, v.wallet, plan.open.calls, {
      gasMultiplier: config.execution.gasMultiplier,
      onSent: (c, r) => console.log(`  ✓ ${c.description} (gas ${r.gasUsed})`),
    });
    const pos = await v.lending.readPosition(v.user);
    console.log(
      `  Position: ${formatUnits(pos.collateral, market.collateral.decimals)} ${market.collateral.symbol} · ` +
        `${formatUnits(pos.debt, market.loan.decimals)} ${market.loan.symbol} debt · LTV ${pct(pos.ltv)} · price room ${pct(pos.priceDropToLiquidation)}`,
    );
    log.info("open_long", { live: v.live, equityUsd, debt: plan.debt, collateral: pos.collateral, ltv: pos.ltv, txs: receipts.map((r) => r.transactionHash) });
    if (v.live) {
      store.save({
        ...store.load(),
        stage: "long-open",
        long: { openedAt: new Date().toISOString(), collateral: String(pos.collateral), debt: String(pos.debt), txHash: receipts.at(-1)!.transactionHash },
      });
      console.log(`State is now "long-open". Next: open the ${market.hedge.coin} short.`);
    }
  });
});
