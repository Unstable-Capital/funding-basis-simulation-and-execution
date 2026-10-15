/**
 * The operator's transfer (`lfa bridge`, `npm run bridge`): move USDC between the strategy wallet on the market's chain
 * and the Hyperliquid account, outside any rebalance (e.g. G0 leaves USDC on both venues for the acceptance run).
 *
 * Journal (kind "bridge-command", one open at a time): planned {direction, amountUsd} → sent {transfer} → its end
 * (arrived or failed). The transfer itself is journaled by the bridge (kind "bridge"). A run that finds a command
 * open resumes it instead of acting on its own request: the transfer the bridge started after the command was
 * planned is followed to its end, never sent again; with none started (a stop before the send) the command is
 * closed as not sent, and the new request goes ahead.
 */
import { formatUnits, parseUnits } from "viem";
import { freePerpUsdc } from "../capital/deposits.ts";
import { usd } from "../format.ts";
import type { HyperliquidAccount } from "../perp/venue.ts";
import { Journal } from "../state/journal.ts";
import { HL_WITHDRAW_FEE_USD, maxWithdrawalUsd, withdrawalDebitUsd } from "./hypercore.ts";
import { BRIDGE_KIND, errorLine, TransferInFlightError, waitForArrival, type Bridge, type Direction, type Transfer, type WaitOptions } from "./types.ts";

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
  /** USDC sent (whole cents); a withdrawal takes HL_WITHDRAW_FEE_USD more from perps. */
  amountUsd: number;
  /** Spot USDC a standard Hyperliquid account moves to perps first: a withdrawal leaves from perps. */
  spotToPerps: number;
}

/** The balances a transfer is planned on: the deposit asset (USDC) in the strategy wallet, and the Hyperliquid account. */
export interface TransferBalances {
  walletUsdc: number;
  hyperliquid: HyperliquidAccount;
}

const cents = (x: number) => Math.floor(x * 100 + 1e-6) / 100;

/** Parse `--to`, `--usd` and `--all`; throws on anything else. */
export function parseTransferRequest(v: { to?: string; usd?: string; all?: boolean }): TransferRequest {
  if (v.to !== "base" && v.to !== "hl") throw new Error("--to must be base (Hyperliquid → the chain) or hl (the chain → Hyperliquid)");
  if ((v.usd === undefined) === !v.all) throw new Error("give exactly one of --usd N and --all");
  if (v.all) return { to: v.to, all: true };
  const usdc = Number(v.usd);
  if (!(usdc > 0) || cents(usdc) !== usdc) throw new Error(`--usd takes a positive amount of USDC in whole cents, not ${v.usd}`);
  return { to: v.to, usd: usdc };
}

/**
 * What `r` moves from `b`: to Hyperliquid, at most the wallet's USDC (`--all`: all of it); to the chain, at most what
 * perps hold less Hyperliquid's fee on top of the amount (`--all`: all of it but the fee), a standard account's spot
 * USDC moved to perps first as far as needed. Refuses an amount under bridge.minTransferUsd or above what is there.
 */
export function planTransfer(r: TransferRequest, b: TransferBalances, minTransferUsd: number): TransferPlan {
  const hl = b.hyperliquid;
  let plan: TransferPlan;
  if (r.to === "hl") {
    const amountUsd = r.all ? cents(b.walletUsdc) : r.usd!;
    if (amountUsd > b.walletUsdc + 1e-9) throw new Error(`the strategy wallet holds ${usd(b.walletUsdc)}, less than the ${usd(amountUsd)} asked`);
    plan = { direction: "toHyperCore", amountUsd, spotToPerps: 0 };
  } else {
    const unified = hl.abstraction === "unifiedAccount";
    // What perps can hold for the withdrawal: a unified account's one balance, else perps plus all of spot.
    const available = unified ? freePerpUsdc(hl) : hl.withdrawable + hl.spotUsdc;
    const amountUsd = r.all ? maxWithdrawalUsd(available) : r.usd!;
    if (withdrawalDebitUsd(amountUsd) > available + 1e-9) {
      throw new Error(`Hyperliquid has ${usd(available)} free; withdrawing ${usd(amountUsd)} takes ${usd(withdrawalDebitUsd(amountUsd))} (its ${usd(HL_WITHDRAW_FEE_USD)} fee on top)`);
    }
    const short = Math.ceil((withdrawalDebitUsd(amountUsd) - hl.withdrawable) * 100 - 1e-6) / 100;
    plan = { direction: "fromHyperCore", amountUsd, spotToPerps: unified ? 0 : Math.max(0, Math.min(short, cents(hl.spotUsdc))) };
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
 * Resume the transfer command a stopped run left open, if any: the transfer the bridge started after it was planned is
 * followed to its end (never sent again) and the command closed with it; with none started, nothing was sent, and the
 * command is closed as such (undefined: the caller may go ahead with a new request).
 */
export async function resumeTransfer(s: Pick<TransferSteps, "journal" | "bridge" | "wait" | "log">): Promise<TransferResult | undefined> {
  const log = s.log ?? ((line: string) => console.log(line));
  const prior = s.journal.open(BRIDGE_COMMAND_KIND).at(-1);
  if (!prior) return undefined;
  const planned = prior.steps.find((e) => e.step === "planned");
  const sent = planned && s.journal.actions(BRIDGE_KIND).findLast((a) => a.steps[0]!.seq > planned.seq);
  if (sent) {
    log(`Resuming transfer command ${prior.id} (${prior.step}): following transfer ${sent.id}; nothing new is sent (run again for another transfer).`);
    if (prior.step !== "sent") s.journal.append(prior.id, BRIDGE_COMMAND_KIND, "sent", { transfer: sent.id });
    return { id: prior.id, resumed: true, transfer: await finish(s, prior.id, sent.id, log) };
  }
  // The bridge journals a transfer before anything leaves: none means nothing was sent.
  s.journal.end(prior.id, BRIDGE_COMMAND_KIND, "failed", { note: "stopped before its transfer was sent; nothing was bridged" });
  log(`Transfer command ${prior.id} had stopped before sending anything: closed.`);
  return undefined;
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
