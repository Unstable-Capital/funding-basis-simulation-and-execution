/**
 * The operator's transfer (`lfa bridge`, `npm run bridge`): move USDC between the strategy wallet on the market's chain
 * and the Hyperliquid account, outside any rebalance (e.g. G0 leaves USDC on both venues for the acceptance run).
 *
 * Journal (kind "bridge-command", one open at a time): planned {direction, amountUsd} → sent {transfer} → its end
 * (arrived or failed). The transfer itself is journaled by the bridge (kind "bridge"). A run that finds a command
 * open resumes it instead of acting on its own request: its transfer (the one its `sent` step names, or, stopped
 * before that step, the bridge's first transfer of its direction and amount journaled after its plan: startedAfter) is followed to
 * its end, never sent again; with none started (a stop before the send) the command is closed as not sent, and the
 * new request goes ahead.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatUnits, parseUnits } from "viem";
import type { Context } from "../cli/context.ts";
import type { Venue } from "../cli/venue.ts";
import { freePerpUsdc, tokenBalance } from "../capital/deposits.ts";
import { usd } from "../format.ts";
import type { HyperliquidAccount } from "../perp/venue.ts";
import { Journal } from "../state/journal.ts";
import { floorCents, HL_WITHDRAW_FEE_USD, maxWithdrawalUsd, spotToPerpsUsd, withdrawalDebitUsd } from "./hypercore.ts";
import { BRIDGE_KIND, errorLine, transferFromJournal, TransferInFlightError, waitForArrival, type Bridge, type Direction, type Transfer, type WaitOptions } from "./types.ts";

export const BRIDGE_COMMAND_KIND = "bridge-command";

/** `--to base|hl` with `--usd N` or `--all`. */
export interface TransferRequest {
  to: "base" | "hl";
  /** Exactly one of `usd` and `all`. */
  usd?: number;
  all?: boolean;
}

export interface TransferPlan {
  direction: Direction;
  /** USDC sent (whole cents); a withdrawal takes up to HL_WITHDRAW_RESERVE_USD more from perps. */
  amountUsd: number;
  /** Spot USDC a standard Hyperliquid account moves to perps first: a withdrawal leaves from perps. */
  spotToPerps: number;
}

/** The balances a transfer is planned on: the deposit asset (USDC) in the strategy wallet, and the Hyperliquid account. */
export interface TransferBalances {
  walletUsdc: number;
  hyperliquid: HyperliquidAccount;
}

/** Parse `--to`, `--usd` and `--all`; throws on anything else. */
export function parseTransferRequest(v: { to?: string; usd?: string; all?: boolean }): TransferRequest {
  if (v.to !== "base" && v.to !== "hl") throw new Error("--to must be base (Hyperliquid → the chain) or hl (the chain → Hyperliquid)");
  if ((v.usd === undefined) === !v.all) throw new Error("give exactly one of --usd N and --all");
  if (v.all) return { to: v.to, all: true };
  const usdc = Number(v.usd);
  if (!(usdc > 0) || floorCents(usdc) !== usdc) throw new Error(`--usd takes a positive amount of USDC in whole cents, not ${v.usd}`);
  return { to: v.to, usd: usdc };
}

/**
 * What `r` moves from `b`: to Hyperliquid, at most the wallet's USDC (`--all`: all of it); to the chain, at most what
 * perps and spot hold less the withdrawal's reserve on top of the amount (`--all`: all of it but the reserve), a
 * standard account's spot USDC moved to perps first as far as needed. Refuses an amount under bridge.minTransferUsd or
 * above what is there.
 */
export function planTransfer(r: TransferRequest, b: TransferBalances, minTransferUsd: number): TransferPlan {
  const hl = b.hyperliquid;
  let plan: TransferPlan;
  if (r.to === "hl") {
    const amountUsd = r.all ? floorCents(b.walletUsdc) : r.usd!;
    if (amountUsd > b.walletUsdc + 1e-9) throw new Error(`the strategy wallet holds ${usd(b.walletUsdc)}, less than the ${usd(amountUsd)} asked`);
    plan = { direction: "toHyperCore", amountUsd, spotToPerps: 0 };
  } else {
    // Perps plus spot pay for the withdrawal (spot moved to perps first on a standard account).
    const available = freePerpUsdc(hl);
    const amountUsd = r.all ? maxWithdrawalUsd(available) : r.usd!;
    if (withdrawalDebitUsd(amountUsd) > available + 1e-9) {
      throw new Error(
        `Hyperliquid has ${usd(available)} free; withdrawing ${usd(amountUsd)} takes up to ${usd(withdrawalDebitUsd(amountUsd))} (its ${usd(HL_WITHDRAW_FEE_USD)} fee and HyperEVM's gas on top)`,
      );
    }
    plan = { direction: "fromHyperCore", amountUsd, spotToPerps: spotToPerpsUsd(amountUsd, hl) };
  }
  if (plan.amountUsd < minTransferUsd) throw new Error(`${usd(plan.amountUsd)} is below bridge.minTransferUsd (${usd(minTransferUsd)})`);
  return plan;
}

/** What a transfer command does on the venues; {@link runTransfer} drives it, tests fake it. */
export interface TransferSteps {
  /** The process's one writable journal, shared with the bridge. */
  journal: Journal;
  bridge: Bridge;
  balances(): Promise<TransferBalances>;
  /** Move USDC from Hyperliquid spot to perps. */
  spotToPerps(usd: number): Promise<void>;
  minTransferUsd: number;
  wait?: WaitOptions;
  log?: (line: string) => void;
}

export interface TransferResult {
  id: string;
  /** The command was one a stopped run had left open: its transfer was followed, `request` not acted on. */
  resumed: boolean;
  transfer?: Transfer;
}

/**
 * Resume the transfer command a stopped run left open, if any: its transfer (see the module comment) is followed to
 * its end (never sent again) and the command closed with it; with none started, nothing was sent, and the command is
 * closed as such (undefined: the caller may go ahead with a new request).
 */
export async function resumeTransfer(s: Pick<TransferSteps, "journal" | "bridge" | "wait" | "log">): Promise<TransferResult | undefined> {
  const log = s.log ?? ((line: string) => console.log(line));
  const prior = s.journal.open(BRIDGE_COMMAND_KIND).at(-1);
  if (!prior) return undefined;
  const planned = prior.steps.find((e) => e.step === "planned");
  const sent = (prior.data.transfer as string | undefined) ?? (planned && startedAfter(s.journal, planned.seq, { direction: planned.data.direction as Direction, amountUsd: Number(planned.data.amountUsd) }));
  if (sent) {
    log(`Resuming transfer command ${prior.id} (${prior.step}): following transfer ${sent}; nothing new is sent (run again for another transfer).`);
    if (prior.step !== "sent") s.journal.append(prior.id, BRIDGE_COMMAND_KIND, "sent", { transfer: sent });
    return { id: prior.id, resumed: true, transfer: await finish(s, prior.id, sent, log) };
  }
  // The bridge journals a transfer before anything leaves: none means nothing was sent.
  s.journal.end(prior.id, BRIDGE_COMMAND_KIND, "failed", { note: "stopped before its transfer was sent; nothing was bridged" });
  log(`Transfer command ${prior.id} had stopped before sending anything: closed.`);
  return undefined;
}

/**
 * The transfer an operation stopped between its plan (journal entry `after`) and the step naming its transfer had
 * started, if any: the bridge's first transfer journaled after the plan with the plan's direction and amount (whole
 * cents). Another one (a start-up's, an episode's, an earlier one) is not its to follow. By journal order, never by
 * time: a clock stepped back cannot hide it.
 */
export function startedAfter(journal: Journal, after: number, want: { direction: Direction; amountUsd: number }): string | undefined {
  const amount = parseUnits(want.amountUsd.toFixed(2), 6);
  return journal
    .actions(BRIDGE_KIND)
    .map((a) => ({ seq: a.steps[0]!.seq, t: transferFromJournal(a) }))
    .find(({ seq, t }) => seq > after && t.direction === want.direction && t.amount === amount)?.t.id;
}

/**
 * Run a transfer command (see the module comment), or resume the one a stopped run left open ({@link resumeTransfer};
 * `request` is then not acted on). Transfers already in flight are followed to their end first. Resolves once the
 * transfer arrived; throws if it failed, or if it is still in flight when the wait ends (it stays journaled: run
 * again to follow it).
 */
export async function runTransfer(s: TransferSteps, request: TransferRequest): Promise<TransferResult> {
  const log = s.log ?? ((line: string) => console.log(line));
  const resumed = await resumeTransfer(s);
  if (resumed) return resumed;
  for (const t of s.bridge.inFlight()) {
    log(`Transfer ${t.id} (${usd(Number(formatUnits(t.amount, 6)))} ${t.direction}) is still in flight: following it first.`);
    await follow(s, t.id, log);
  }

  const plan = planTransfer(request, await s.balances(), s.minTransferUsd);
  const id = Journal.newId(BRIDGE_COMMAND_KIND);
  s.journal.append(id, BRIDGE_COMMAND_KIND, "planned", { ...plan });
  let transfer: string;
  try {
    if (plan.spotToPerps > 0) {
      log(`Moving ${usd(plan.spotToPerps)} on Hyperliquid from spot to perps, where withdrawals leave from.`);
      await s.spotToPerps(plan.spotToPerps);
    }
    const q = await s.bridge.quote(parseUnits(plan.amountUsd.toFixed(2), 6), plan.direction);
    const fee = Number(formatUnits(q.fee, 6));
    const extra = plan.direction === "fromHyperCore" ? `, and Hyperliquid's ${usd(HL_WITHDRAW_FEE_USD)} on top` : "";
    log(`Bridging ${usd(plan.amountUsd)} ${plan.direction} (${q.route}, fee up to ${usd(fee)}${extra}, ~${q.etaSeconds} s)…`);
    transfer = (await s.bridge.send(q)).id;
  } catch (err) {
    // Refused before anything left (the spot move, the quote, the send): the command ends, nothing bridged.
    if (!(err instanceof TransferInFlightError)) {
      s.journal.end(id, BRIDGE_COMMAND_KIND, "failed", { note: errorLine(err) });
      throw err;
    }
    log(`  ${errorLine(err)}`);
    transfer = err.transfer.id;
  }
  s.journal.append(id, BRIDGE_COMMAND_KIND, "sent", { transfer });
  return { id, resumed: false, transfer: await finish(s, id, transfer, log) };
}

/** Follow `transfer` to its end and close command `id` with it. */
async function finish(s: Pick<TransferSteps, "journal" | "bridge" | "wait">, id: string, transfer: string, log: (line: string) => void): Promise<Transfer> {
  const t = await follow(s, transfer, log);
  s.journal.end(id, BRIDGE_COMMAND_KIND, t.status, { transfer: t.id, ...(t.note ? { note: t.note } : {}) });
  if (t.status === "failed") throw new Error(`bridge transfer ${t.id} failed: ${t.note}`);
  log(`Transfer ${t.id} arrived: ${usd(Number(formatUnits(t.amount, 6)))} sent, at least ${usd(Number(formatUnits(t.amount - t.fee, 6)))} received (fee up to ${usd(Number(formatUnits(t.fee, 6)))}).`);
  return t;
}

async function follow(s: Pick<TransferSteps, "bridge" | "wait">, id: string, log: (line: string) => void): Promise<Transfer> {
  try {
    return await waitForArrival(s.bridge, id, {
      ...s.wait,
      onUpdate: (t) => log(`  transfer ${id}: ${t.status}${t.note ? ` (${t.note})` : ""}`),
      onError: (err) => log(`  transfer ${id}: status check failed, retrying (${errorLine(err)})`),
    });
  } catch (err) {
    throw new Error(`${errorLine(err)}; it stays journaled: run the bridge command again to follow it (it is never sent twice)`);
  }
}

/**
 * The transfer command's steps on a Venue (cli/venue.ts rehearseThenExecute): the wallet's USDC on the fork or live,
 * the Venue's Hyperliquid (a paper one on a rehearsal), spot moved to perps there, and `run`'s journal and bridge.
 */
export function venueTransferSteps(ctx: Pick<Context, "config" | "market">, v: Pick<Venue, "live" | "client" | "user" | "perp">, run: { journal: Journal; bridge: Bridge }): TransferSteps {
  return {
    ...run,
    minTransferUsd: ctx.config.bridge.minTransferUsd,
    balances: async () => {
      const perp = await v.perp();
      const [walletUsdc, hyperliquid] = await Promise.all([tokenBalance(v.client, ctx.market.depositAsset, v.user), perp.readAccount(perp.account)]);
      console.log(`Strategy wallet on ${ctx.market.chain}: ${walletUsdc} USDC · Hyperliquid ${perp.account} (${perp.network}): perps ${hyperliquid.withdrawable} · spot ${hyperliquid.spotUsdc} USDC`);
      return { walletUsdc, hyperliquid };
    },
    spotToPerps: async (usdc) => (await v.perp()).transferToPerp(usdc),
    // The rehearsal's fake bridge delivers within seconds.
    wait: v.live ? {} : { pollMs: 250 },
  };
}

/** The prefix of a bridge rehearsal's throwaway journal directory, in the temp directory. */
export const REHEARSAL_BRIDGE_PREFIX = "lfa-bridge-";

/**
 * `fn` on a rehearsal's journal and bridge: a throwaway journal file, and the Venue's fake bridge (its transfer exists
 * only on the fork). The journal is closed and its directory removed afterwards, whatever `fn` does (K6: as
 * cli/engine-venue.ts rehearsalJournal's dispose; a production rehearsal left one in /tmp every time).
 */
export async function withRehearsalTransfer<T>(v: Pick<Venue, "bridge">, fn: (run: { journal: Journal; bridge: Bridge }) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), REHEARSAL_BRIDGE_PREFIX));
  const journal = new Journal(join(dir, "journal.ndjson"));
  try {
    return await fn({ journal, bridge: await v.bridge(journal) });
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
