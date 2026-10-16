/**
 * Start-up (SERVICE-PLAN.md decision 4): from stablecoins on both venues to a hedged position at the derived targets,
 * a re-centre from all-cash that the daemon (P7) will run from state "idle". Read the USDC in the strategy wallet and
 * on Hyperliquid, bridge what the split asks to move, wait for it to arrive and show on its destination, then open
 * both legs at current prices with the hedged open of cli/lifecycle.ts (long first, short of collateral × ratio,
 * rollback).
 *
 * Journal (kind "startup", one open at a time): planned → [bridging (transfer id) → bridged] → opening → hedged
 * (final), or failed (final) when a stop mid-open left one leg. A run that finds one open resumes it: a transfer still
 * in flight is followed to its end, never sent again; once one of its transfers arrived, it is waited for on its
 * destination and the start-up sends no other ({@link resumeTransfer}); one stopped while opening first checks which
 * legs are open ({@link settleOpening}).
 */
import { formatUnits, isAddressEqual, parseUnits, type Address } from "viem";
import { HL_WITHDRAW_FEE_USD } from "../bridge/hypercore.ts";
import { startedAfter } from "../bridge/command.ts";
import { errorLine, TransferInFlightError, waitForArrival, type Bridge, type Transfer, type WaitOptions } from "../bridge/types.ts";
import { freePerpUsdc, readDepositBalances, tokenBalance } from "../capital/deposits.ts";
import type { Context } from "../cli/context.ts";
import { openPosition } from "../cli/lifecycle.ts";
import type { Venue } from "../cli/venue.ts";
import { pct, usd } from "../format.ts";
import type { Fill, PerpTrader } from "../perp/venue.ts";
import { Journal, type JournalAction } from "../state/journal.ts";
import type { StrategyState } from "../state/store.ts";
import { hedgeExposure, hedgeRatio } from "../strategy/hedge.ts";
import { MIN_FILL_RATIO } from "../strategy/open.ts";
import { deriveTargets, MARGIN_BUFFER, type Targets } from "../strategy/targets.ts";
import { planStartup, type StartBalances, type StartPlan } from "./plan.ts";

export const STARTUP_KIND = "startup";

/** The legs open now, in hedge-coin units: the long's exposure (collateral × hedge ratio) and the short's size. */
export interface OpenLegs {
  long: number;
  short: number;
  /** A transaction from the strategy wallet is still pending: the long's open may yet land. */
  pending: boolean;
}

/** What a start-up does on the venues; {@link startPosition} wires them, tests fake them. */
export interface StartupSteps {
  /** The process's one writable journal, shared with the bridge. */
  journal: Journal;
  bridge: Bridge;
  /** Read both sides and plan (planStartup); `rebalance` false: size with the balances as they are. */
  plan(rebalance: boolean): Promise<StartPlan>;
  /** The USDC on each side now (as StartPlan.usdc), to see a transfer show on its destination. */
  usdc(): Promise<StartPlan["usdc"]>;
  /** Move USDC from Hyperliquid spot to perps (a withdrawal leaves from perps). */
  spotToPerps(usd: number): Promise<void>;
  /** Record a stage in the state file (live runs only). */
  record(s: Partial<StrategyState>): void;
  /** Open both legs for this much lending equity: a failure unwinds what opened, or says UNHEDGED. */
  open(lendingEquityUsd: number): Promise<{ exposure: number; short: Fill }>;
  legs(): Promise<OpenLegs>;
  /** How a transfer is polled until it arrives, then until it shows on its destination ({@link credited}). */
  wait?: WaitOptions;
}

/** Follow transfer `id` until it arrives or fails, printing its progress; on timeout it stays journaled, to resume later. */
export async function follow(bridge: Pick<Bridge, "status">, id: string, wait: WaitOptions = {}): Promise<Transfer> {
  try {
    return await waitForArrival(bridge, id, {
      ...wait,
      onUpdate: (t) => console.log(`  transfer ${id}: ${t.status}${t.note ? ` (${t.note})` : ""}`),
      onError: (err) => console.log(`  transfer ${id}: status check failed, retrying (${errorLine(err)})`),
    });
  } catch (err) {
    throw new Error(`${errorLine(err)}; it stays journaled: run the start-up again to follow it (it is never sent twice)`);
  }
}

/**
 * Settle a start-up that a stop left while opening, from the legs open now. Both, the short covering MIN_FILL_RATIO
 * of the long's exposure: it had finished, "hedged" (final) is recorded and this returns true. One, or a short
 * covering less: "failed" (final), and this throws UNHEDGED. Neither (the open never started, or unwound both), or no
 * start-up stopped there: false, to open again; but while a wallet transaction is pending it throws and stays at
 * "opening", since that may be the long's open and opening again would open a second one.
 */
export async function settleOpening(s: Pick<StartupSteps, "journal" | "legs" | "record">): Promise<boolean> {
  const prior = s.journal.open(STARTUP_KIND).at(-1);
  if (prior?.step !== "opening") return false;
  const { long, short, pending } = await s.legs();
  if (long === 0 && short === 0) {
    if (pending) throw new Error("no leg is open, but a transaction from the strategy wallet is still pending (it may be the long's open): run the start-up again once it is mined or dropped");
    return false;
  }
  if (long > 0 && short >= long * MIN_FILL_RATIO) {
    s.record({ stage: "hedged" });
    s.journal.end(prior.id, STARTUP_KIND, "hedged", { resumed: true, exposure: long, short });
    console.log(`Both legs are open (${long.toFixed(6)} long vs ${short} short): the start-up had finished opening. State is now "hedged".`);
    return true;
  }
  const what = short === 0 ? "the long is open without its short" : long === 0 ? "the short is open without its long" : `the short (${short}) covers less than ${pct(MIN_FILL_RATIO)} of the long's ${long.toFixed(6)} exposure`;
  const note = `UNHEDGED — ${what} after a stop mid-open; check \`npm run status\`, \`npm run close -- --execute\` closes it`;
  s.journal.end(prior.id, STARTUP_KIND, "failed", { note });
  throw new Error(note);
}

/** Run a start-up, or resume the one a stopped run left open in the journal. */
export async function runStartup(s: StartupSteps): Promise<{ id: string; exposure?: number; short?: Fill }> {
  const prior = s.journal.open(STARTUP_KIND).at(-1);
  const id = prior?.id ?? Journal.newId(STARTUP_KIND);
  const step = (name: string, data: Record<string, unknown> = {}, final = false) => s.journal.append(id, STARTUP_KIND, name, data, final);
  if (prior) console.log(`Resuming start-up ${id}, stopped at "${prior.step}".`);
  if (await settleOpening(s)) return { id };

  // Transfers a stopped run left in flight are followed to their end, never sent again.
  for (const t of s.bridge.inFlight()) {
    console.log(`Transfer ${t.id} (${usd(Number(formatUnits(t.amount, 6)))} ${t.direction}) is still in flight from an earlier run.`);
    await follow(s.bridge, t.id, s.wait);
  }
  const arrived = prior ? await resumeTransfer(s, prior, step) : false;

  let plan = await s.plan(!arrived);
  const ready = (p: StartPlan) => {
    if (!p.check.ready) throw new Error(`cannot start: ${p.check.issues.join("; ")}`);
  };
  ready(plan);
  const capital = (p: StartPlan) => ({ lendingEquity: p.check.plan.lendingEquity, perpMargin: p.check.plan.perpMargin, notional: p.check.plan.notional });
  // The balances before the transfer: a resume waits for its credit from them.
  step("planned", { usdc: plan.usdc, totalUsd: plan.totalUsd, target: plan.target, transfer: plan.transfer, ...capital(plan) });

  if (plan.transfer) {
    const tid = await send(s, plan.transfer);
    step("bridging", { transfer: tid });
    const done = await follow(s.bridge, tid, s.wait);
    step("bridged", { transfer: tid, status: done.status });
    if (done.status === "failed") throw new Error(`bridge transfer ${tid} failed (${done.note}); nothing was opened`);
    await credited(s, done, plan.usdc);
    // Read again: what arrived (less the bridge fee) is what opens; the side short of its share sets the size.
    plan = await s.plan(false);
    ready(plan);
  }

  step("opening", capital(plan));
  s.record({ stage: "funded", capital: capital(plan) });
  const r = await s.open(plan.check.plan.lendingEquity);
  step("hedged", { exposure: r.exposure, short: r.short }, true);
  return { id, ...r };
}

/**
 * Where start-up `prior`'s transfer stands, every transfer in flight having been followed to its end: the one its last
 * plan sent (its `bridging` step names it; a stop during the send leaves it journaled by the bridge only: the first
 * transfer of the plan's direction and amount journaled after the plan, startedAfter) is journaled here and, if it
 * arrived, waited for on its destination. Never "the last transfer after the plan": another operation's is not its.
 * Returns whether one of the start-up's transfers arrived: it then plans with the balances as they are and sends no
 * other, since a read that missed the credit would send it again.
 */
async function resumeTransfer(s: StartupSteps, prior: JournalAction, step: (name: string, data: Record<string, unknown>) => void): Promise<boolean> {
  const planned = prior.steps.findLast((e) => e.step === "planned");
  const want = planned?.data.transfer as StartPlan["transfer"] | undefined;
  const named = planned && (prior.steps.findLast((e) => e.step === "bridging" && e.seq > planned.seq)?.data.transfer as string | undefined);
  const sent = named ?? (planned && want ? startedAfter(s.journal, planned.seq, want) : undefined);
  const earlier = prior.steps.some((e) => e.step === "bridged" && e.data.status === "arrived");
  if (!planned || !sent) return earlier;
  const t = await s.bridge.status(sent);
  if (prior.step !== "bridged") step("bridged", { transfer: t.id, status: t.status });
  if (t.status !== "arrived") {
    console.log(`Transfer ${t.id} failed (${t.note}); planning again from the balances.`);
    return earlier;
  }
  await credited(s, t, planned.data.usdc as StartPlan["usdc"]);
  return true;
}

/**
 * Wait until arrived transfer `t` shows on its destination, given the USDC on each side `before` it was sent: the
 * bridge sees the arrival on the destination chain, and HyperCore or a lagging RPC can show the balance a little
 * later. A credit lands whole, so the balance rising by half of it tells it from anything else moving the balance.
 * Polls every `wait.pollMs` (5 s) for up to `wait.timeoutMs` (5 min), then throws: planning from a balance without it
 * would open too small, or bridge it again.
 */
async function credited(s: StartupSteps, t: Transfer, before: StartPlan["usdc"]): Promise<void> {
  const { pollMs = 5_000, timeoutMs = 5 * 60_000 } = s.wait ?? {};
  const [side, where] = t.direction === "toHyperCore" ? (["hyperliquid", "Hyperliquid"] as const) : (["wallet", "the wallet"] as const);
  const want = before[side] + Number(formatUnits(t.amount - t.fee, 6)) / 2;
  const deadline = Date.now() + timeoutMs;
  for (let first = true; ; first = false) {
    const now = (await s.usdc())[side];
    if (now >= want) return;
    if (Date.now() > deadline) {
      throw new Error(`transfer ${t.id} arrived, but ${where} still shows ${usd(now)} (${usd(before[side])} before it): find where it went; run the start-up again once it shows (it waits for it, and sends no other)`);
    }
    if (first) console.log(`  waiting for it to show on ${where} (${usd(now)} now)…`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** Send the planned transfer; returns its id. One that may still go through is followed, not sent again. */
async function send(s: StartupSteps, t: NonNullable<StartPlan["transfer"]>): Promise<string> {
  if (t.spotToPerps > 0) {
    console.log(`Moving ${usd(t.spotToPerps)} on Hyperliquid from spot to perps, where withdrawals leave from.`);
    await s.spotToPerps(t.spotToPerps);
  }
  const q = await s.bridge.quote(parseUnits(t.amountUsd.toFixed(2), 6), t.direction);
  console.log(`Bridging ${usd(t.amountUsd)} ${t.direction} (${q.route}, fee up to ${usd(Number(formatUnits(q.fee, 6)))}, ~${q.etaSeconds} s)…`);
  try {
    return (await s.bridge.send(q)).id;
  } catch (err) {
    if (!(err instanceof TransferInFlightError)) throw err;
    console.log(`  ${errorLine(err)}`);
    return err.transfer.id;
  }
}

/**
 * Start the strategy on `v` (a fork rehearsal or live) from the stablecoins on both sides, bridging with `bridge`
 * (journaled in `journal`, the process's one writer): see {@link runStartup}.
 */
export async function startPosition(ctx: Context, v: Venue, o: { journal: Journal; bridge: Bridge; wait?: WaitOptions }) {
  const { config, market, log } = ctx;
  const { coin } = market.hedge;
  const perp = await v.perp();
  // Before anything is bridged to it, the signer must act for the account (a read; a paper account always does). An
  // API wallet trades for it but cannot withdraw, which the plan then refuses.
  const { apiWallet } = await perp.checkSigner();
  const result = await runStartup({
    ...o,
    plan: async (rebalance) => {
      const [perpMarket, lending, ratio, balances] = await Promise.all([ctx.perp.readMarket(coin), v.lending.readMarket(), hedgeRatio(v.client, market), readStartBalances(ctx, v, perp)]);
      const t = deriveTargets(config.rebalance, market.lltv, perpMarket.maxLeverage);
      const plan = planStartup(config, t, { ...balances, apiWallet }, coin, { mark: perpMarket.mark, ratio, oracle: lending.collateralPrice }, rebalance);
      printPlan(ctx, t, balances, plan, perp.account, rebalance);
      return plan;
    },
    usdc: async () => {
      const [wallet, account] = await Promise.all([tokenBalance(v.client, market.depositAsset, v.user), perp.readAccount(perp.account)]);
      return { wallet, hyperliquid: freePerpUsdc(account) };
    },
    spotToPerps: (usdc) => perp.transferToPerp(usdc),
    record: recordStage(ctx, v.live),
    open: (equityUsd) => openPosition(ctx, v, equityUsd),
    legs: () => readLegs(ctx, v, perp),
  });
  log.info("start", { live: v.live, network: perp.network, ...result });
  return result;
}

/** Record a stage of the start-up in the state file, on a live run only. */
export const recordStage = (ctx: Context, live: boolean) => (s: Partial<StrategyState>) => {
  if (live) ctx.store.save({ ...ctx.store.load(), market: ctx.key, ...s });
};

/** The legs open now: the long on `v.lending` (for `v.user`) and the short on `perp`. */
export async function readLegs(ctx: Context, v: Pick<Venue, "client" | "lending" | "user">, perp: PerpTrader): Promise<OpenLegs> {
  const [pos, account, mined, sent] = await Promise.all([
    v.lending.readPosition(v.user),
    perp.readAccount(perp.account),
    v.client.getTransactionCount({ address: v.user }),
    v.client.getTransactionCount({ address: v.user, blockTag: "pending" }),
  ]);
  const short = account.positions.find((p) => p.coin === ctx.market.hedge.coin && p.size < 0);
  return { long: await hedgeExposure(v.client, ctx.market, pos.collateral), short: short ? -short.size : 0, pending: sent > mined };
}

/** The deposit check's balances, plus the loan token when it is another stablecoin (USDT on the Ethereum market). */
async function readStartBalances(ctx: Context, v: Venue, perp: PerpTrader): Promise<StartBalances> {
  const { market } = ctx;
  const other = isAddressEqual(market.loan.address, market.depositAsset.address) ? undefined : market.loan;
  const [b, amount] = await Promise.all([readDepositBalances(market, v.client, v.lending, perp, v.user, perp.account), other && tokenBalance(v.client, other, v.user)]);
  return { ...b, otherStables: other ? [{ symbol: other.symbol, amount: amount! }] : [] };
}

function printPlan(ctx: Context, t: Targets, b: StartBalances, plan: StartPlan, hlAccount: Address, rebalance: boolean) {
  const { market } = ctx;
  const { chain } = market;
  const c = plan.check.plan;
  const others = b.otherStables.map((s) => ` · ${s.amount} ${s.symbol}`).join("");
  console.log(`Strategy wallet on ${chain}: ${usd(plan.usdc.wallet)}${others} · ${b.walletEth} ETH for gas`);
  console.log(`Hyperliquid ${hlAccount}: ${usd(plan.usdc.hyperliquid)} free (perps ${usd(b.hyperliquid.withdrawable)} · spot ${usd(b.hyperliquid.spotUsdc)})`);
  console.log(
    `Split of ${usd(plan.totalUsd)} at ${pct(t.lendingShare)} ${chain} / ${pct(1 - t.lendingShare)} Hyperliquid (+${pct(MARGIN_BUFFER - 1)} to open the short): ` +
      `${usd(plan.target.lendingUsdc)} on ${chain}, ${usd(plan.target.perpUsdc)} on Hyperliquid`,
  );
  const gap = Math.abs(plan.target.perpUsdc - plan.usdc.hyperliquid);
  const tr = plan.transfer;
  if (tr) console.log(`  Bridge ${usd(tr.amountUsd)} ${tr.direction === "toHyperCore" ? `${chain} → Hyperliquid` : `Hyperliquid → ${chain} (Hyperliquid also takes its ${usd(HL_WITHDRAW_FEE_USD)} fee)`}`);
  else if (gap >= 0.01) console.log(`  No transfer: ${usd(gap)} off the split${rebalance ? `, under bridge.minTransferUsd (${usd(ctx.config.bridge.minTransferUsd)})` : ""}; the side short of its share sets the size`);
  console.log(
    `  Opens ${usd(c.notional)} per leg: ${usd(c.lendingEquity)} equity → ${plan.legs.collateral.toFixed(8)} ${market.collateral.symbol}, ${plan.legs.debt.toFixed(2)} ${market.loan.symbol} debt (LTV ${pct(t.targetLtv)}) · ` +
      `${plan.legs.short.toFixed(6)} ${market.hedge.coin} short, ${usd(plan.legs.perpMargin)} margin (${pct(t.perpMarginRatio)}, ${t.perpLeverage}x)`,
  );
  for (const n of plan.check.notes) console.log(`  Note: ${n}`);
  for (const i of plan.check.issues) console.log(`  Blocked: ${i}`);
}
