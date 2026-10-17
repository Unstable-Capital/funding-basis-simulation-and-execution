/**
 * Our transfers' arrivals, from the journal (decision 5, "Bridge rules"; K4): which transfers are ours (a bridge step
 * of an episode started them), the arrival goal run plans next, and the destination's balance as our own steps left it
 * since a transfer was sent (what its credit is judged against). The engine (engine.ts), the plan check
 * (acceptance/expect.ts) and the supervisor's daemon phase (acceptance/processes.ts) read the same rules.
 */
import { formatUnits } from "viem";
import { BRIDGE_KIND, transferFromJournal, type Direction } from "../bridge/types.ts";
import { arrivedAt, creditSide } from "../exec/snapshot.ts";
import type { Journal, JournalAction } from "../state/journal.ts";
import { EPISODE_KIND, EXECUTION, parseEpisodeStep, type ActionKey, type LegState, type OpenAction } from "./types.ts";

/** A transfer of ours that arrived: its id, direction, net amount (amount − fee, USD) and when it arrived (ms). */
export interface Arrival {
  id: string;
  direction: Direction;
  usd: number;
  arrivedAt: number;
}

/** The bridge intent that started each journaled transfer of ours (by the transferId its settlement names), with that intent's journal seq. */
export function ourTransfers(journal: Journal): Map<string, OpenAction & { seq: number }> {
  const out = new Map<string, OpenAction & { seq: number }>();
  for (const a of journal.actions(EPISODE_KIND)) {
    const intents = new Map<number, typeof a.steps>();
    for (const e of a.steps) {
      const name = parseEpisodeStep(e.step);
      if (name?.index === undefined) continue;
      const i = name.index;
      if (name.phase === "intent") intents.set(i, [...(intents.get(i) ?? []), e]);
      else if (name.phase === "settled" && typeof e.data.transferId === "string") {
        const intent = intents.get(i)?.[e.data.intent as number];
        if (intent) out.set(e.data.transferId, { episode: a.id, step: i, intent: e.data.intent as number, attempt: intent.data.attempt as number, key: intent.data.key as ActionKey, since: intent.at, seq: intent.seq });
      }
    }
  }
  return out;
}

const arrivalOf = (a: JournalAction): Arrival => {
  const t = transferFromJournal(a);
  return { id: a.id, direction: t.direction, usd: Number(formatUnits(t.amount - t.fee, 6)), arrivedAt: arrivedAt(a) };
};

/** Our transfers that arrived, oldest first, each with the bridge intent that sent it. */
export function ourArrivals(journal: Journal, ours = ourTransfers(journal)): { arrival: Arrival; action: JournalAction; sent: OpenAction & { seq: number } }[] {
  return journal
    .actions(BRIDGE_KIND)
    .filter((a) => a.step === "arrived" && ours.has(a.id))
    .map((a) => ({ arrival: arrivalOf(a), action: a, sent: ours.get(a.id)! }));
}

/** The latest transfer of ours that arrived after the last episode was planned: what goal run plans next (planArrival). */
export function pendingArrival(journal: Journal): Arrival | undefined {
  const planned = Math.max(0, ...journal.actions(EPISODE_KIND).map((a) => a.steps[0]!.seq));
  let found: { seq: number; action: JournalAction } | undefined;
  for (const { action } of ourArrivals(journal)) {
    const last = action.steps.at(-1)!.seq;
    if (last > planned && !(found && found.seq > last)) found = { seq: last, action };
  }
  return found && arrivalOf(found.action);
}

/**
 * A pending arrival (pendingArrival) that goal run may still be waiting to plan: one that arrived less than
 * EXECUTION.creditWaitMs ago (K4: its credit may not show yet, and the waiting ticks journal nothing).
 */
export const arrivalPending = (journal: Journal, now: number): Arrival | undefined => {
  const a = pendingArrival(journal);
  return a && now < a.arrivedAt + EXECUTION.creditWaitMs ? a : undefined;
};

/**
 * The destination's balance of a transfer as our own steps left it since it was sent (K4's baseline): its bridge
 * step's pre-state, then each later step's pre-state and read-back of that balance, in journal order. Our own steps
 * after the send move it as much as a credit does (the group's Hyperliquid steps put free USDC on the short, a cut of
 * the short releases margin to free): only a rise between two of our readings is the credit's. "shown": a step of ours
 * after the arrival read the credit already (its pre-state up by half of it from the balance before it), which that
 * step (an emergency's, say) may have spent since. undefined: nothing to compare with.
 */
export function creditBaseline(journal: Journal, x: { arrival: Arrival; action: JournalAction; sent: OpenAction & { seq: number } }): number | "shown" | undefined {
  const side = creditSide(x.arrival.direction);
  const arrived = x.action.steps.find((e) => e.step === "arrived")?.seq ?? x.action.steps.at(-1)!.seq;
  const entries = journal
    .actions(EPISODE_KIND)
    .flatMap((a) => a.steps)
    .filter((e) => e.seq >= x.sent.seq)
    .sort((a, b) => a.seq - b.seq);
  let before: number | undefined;
  for (const e of entries) {
    const name = parseEpisodeStep(e.step);
    if (name?.index === undefined) continue;
    if (name.phase === "intent") {
      const seen = (e.data.pre as LegState)[side];
      if (seen === undefined) continue;
      if (e.seq > arrived && before !== undefined && seen >= before + x.arrival.usd / 2) return "shown";
      before = seen;
    } else if (name.phase === "done" || name.phase === "failed") {
      const seen = (e.data.observed as LegState | undefined)?.[side];
      if (seen !== undefined) before = seen;
    }
  }
  return before;
}
