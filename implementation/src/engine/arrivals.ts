/**
 * Our transfers' arrivals, from the journal (decision 5, "Bridge rules"; K4): which transfers are ours (a bridge step
 * of an episode started them), the arrival goal run plans next, and the destination's balance as our own steps left it
 * since a transfer was sent (what its credit is judged against). The engine (engine.ts), the plan check
 * (acceptance/expect.ts) and the supervisor's daemon phase (acceptance/processes.ts) read the same rules.
 */
import { ARRIVAL_CASH_KIND, arrivalCashId, validArrivalCashRecord } from "./arrival-cash-record.ts";
import { formatUnits } from "viem";
import { BRIDGE_KIND, transferFromJournal, type Direction } from "../bridge/types.ts";
import { arrivedAt, creditSide, type InFlightCredit } from "../exec/snapshot.ts";
import type { Journal, JournalAction } from "../state/journal.ts";
import { EPISODE_KIND, EXECUTION, parseEpisodeStep, type ActionKey, type LegState, type OpenAction, type PriceStamp } from "./types.ts";

/** A transfer of ours that arrived: its id, direction, net amount (amount − fee, USD) and when it arrived (ms). */
export interface Arrival {
  id: string;
  direction: Direction;
  usd: number;
  arrivedAt: number;
}

/** The bridge intent that started each journaled transfer of ours (by the transferId its settlement names), with that intent's journal seq. */
export function ourTransfers(journal: Pick<Journal, "actions">): Map<string, OpenAction & { seq: number }> {
  return transfersIn(journal.actions(EPISODE_KIND));
}

/** Same association from an inventory already folded by the caller; no journal read. */
export function transfersIn(actions: readonly JournalAction[]): Map<string, OpenAction & { seq: number }> {
  const out = new Map<string, OpenAction & { seq: number }>();
  for (const a of actions) {
    if (a.kind !== EPISODE_KIND) continue;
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
export function ourArrivals(journal: Pick<Journal, "actions">, ours = ourTransfers(journal)): { arrival: Arrival; action: JournalAction; sent: OpenAction & { seq: number } }[] {
  return journal
    .actions(BRIDGE_KIND)
    .filter((a) => a.step === "arrived" && ours.has(a.id))
    .map((a) => ({ arrival: arrivalOf(a), action: a, sent: ours.get(a.id)! }));
}

/**
 * What our transfers not final yet may still credit, USD (amount − fee) by the balance it lands in (creditSide): every
 * transfer the bridge's journal has not closed (arrived, or failed), whatever started it. Each is ours: the bridge
 * sends only between the strategy wallet and its own Hyperliquid account, for an episode's bridge step (one sent earlier
 * in the same group included, and one whose burn is not confirmed yet, its key pending) or the operator's `lfa bridge`.
 * Its credit may show on the destination before the bridge reports it (live CCTP fast: Hyperliquid shows it ~10 s
 * before Iris; the journal's status moves only when polled), so the engine hands this to every action's
 * compare-and-set (ActionContext.credit). Its check between two steps (expect.ts diverges) needs none: an expected
 * post-state carries no cash field (expectedPost).
 */
export function creditInFlight(journal: Journal): InFlightCredit {
  const out = { wallet: 0, freeMargin: 0 };
  for (const a of journal.open(BRIDGE_KIND)) {
    const t = transferFromJournal(a);
    out[creditSide(t.direction)] += Number(formatUnits(t.amount - t.fee, 6));
  }
  return out;
}

/** The actual CCTP burn fee is fixed by attestation. A quote alone cannot establish the full destination credit. */
export function deliveredUnits(a: JournalAction): bigint | undefined {
  const t = transferFromJournal(a);
  let fee = t.fee;
  if (["cctp-fast", "cctp-standard", "cctp-withdraw"].includes(t.route)) {
    const actual = a.data.feeExecuted;
    if (typeof actual !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(actual) || !t.sourceTx || !t.messageNonce ||
        (!t.destinationTx && !a.steps.some(row => row.step === "minted"))) return;
    fee = BigInt(actual);
  } else if (t.route !== "fake" && (!(t.route === "across" || t.route === "testnet-float") || !t.destinationTx)) return;
  if (fee >= 0n && fee <= t.fee && t.amount > fee) return t.amount - fee;
}

function cashRetained(marker: JournalAction | undefined, action: JournalAction, sentSeq: number, configHash: unknown): boolean {
  if (marker?.steps.length !== 1 || !validArrivalCashRecord(marker.steps[0]!)) return false;
  const m = marker.data, net = deliveredUnits(action);
  return net !== undefined && m.transferId === action.id && m.configHash === configHash && m.arrivalSeq === action.steps.at(-1)!.seq &&
    m.intentSeq === sentSeq && m.direction === action.data.direction && m.netUnits === String(net);
}

/** The latest unconsumed transfer that arrived after the last episode was planned: what goal run plans next. */
export function pendingArrival(journal: Pick<Journal, "actions">): Arrival | undefined {
  const episodes = journal.actions(EPISODE_KIND);
  const planned = Math.max(0, ...episodes.map((a) => a.steps[0]!.seq));
  let found: { seq: number; action: JournalAction } | undefined;
  const markers = new Map(journal.actions(ARRIVAL_CASH_KIND).map(a => [a.id, a]));
  for (const { action, sent } of ourArrivals(journal, transfersIn(episodes))) {
    const last = action.steps.at(-1)!.seq;
    if (last <= planned || (found && found.seq > last)) continue;
    const marker = markers.get(arrivalCashId(last));
    if (marker && cashRetained(marker, action, sent.seq, episodes.find(e => e.id === sent.episode)?.steps[0]?.data.configHash)) continue;
    found = { seq: last, action };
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

/** The fields of a venue's worth (creditBaseline): what our own steps there move only against each other. */
const WORTH = { freeMargin: ["freeMargin", "rawMargin", "short"], wallet: ["wallet", "collateral", "debt"] } as const;

/**
 * How much a venue's worth rose from reading `a` to reading `b` (creditBaseline), each quantity's change valued at
 * `price` (the mark on Hyperliquid, the oracle on the chain): on Hyperliquid free USDC + rawMargin − short × mark, on the
 * chain the wallet + collateral × oracle − debt. A field one of the two lacks moved nothing; a quantity that moved with
 * no price to value it at tells nothing (−Infinity).
 */
function worthRise(side: "freeMargin" | "wallet", a: LegState, b: LegState, price: number | undefined): number {
  const d = (k: keyof LegState) => (a[k] !== undefined && b[k] !== undefined ? b[k] - a[k] : 0);
  const [cash, other, size] = side === "freeMargin" ? ([d("freeMargin"), d("rawMargin"), -d("short")] as const) : ([d("wallet"), -d("debt"), d("collateral")] as const);
  if (size !== 0 && price === undefined) return -Infinity;
  return cash + other + size * (price ?? 0);
}

/**
 * The destination's balance of a transfer as our own steps left it since it was sent (K4's baseline), or "shown" once
 * a reading of ours since the send showed its credit. Our readings of the destination venue since the send, in
 * journal order across episodes: each step's pre-state (the engine's reading before it) and read-back (its `done`, a
 * failed attempt's observed). Our own steps move the balance as much as a credit does (the group's Hyperliquid steps
 * put free USDC on the short, a cut of the short releases margin to free, a borrow puts USDC in the wallet), so the
 * credit is told by the venue's worth (worthRise), which they leave whole but for fees: an order moves rawMargin by
 * what it trades and the margin it frees to free USDC, a margin move rawMargin and free USDC the other way, a borrow or
 * repay the wallet and the debt alike, a resize of the long its collateral against its debt; each quantity's change
 * is valued at the price its step's read-back journaled (a price move between two readings moves no quantity), and a
 * transfer we sent from that venue in between is added back. A rise of half the credit or more between two readings is
 * the credit's ("shown": a step since may have spent it): whether the bridge reported the arrival yet or not (CCTP fast
 * shows on Hyperliquid ~10 s before Iris reports it, live 2026-10-19), and whether it landed between two steps, between
 * a step's reading and its compare-and-set (which takes it: ActionContext.credit), or before the step's read-back,
 * mixed with what the step itself moved. Undefined: no reading of the balance since the send.
 */
export function creditBaseline(journal: Journal, x: { arrival: Pick<Arrival, "direction" | "usd">; sent: { seq: number } }): number | "shown" | undefined {
  const side = creditSide(x.arrival.direction);
  const entries = journal
    .actions(EPISODE_KIND)
    .flatMap((a) => a.steps)
    .filter((e) => e.seq >= x.sent.seq)
    .sort((a, b) => a.seq - b.seq);
  /** Each step's latest key (by episode and step index): its `done` tells what it sent. */
  const keys = new Map<string, ActionKey>();
  /** The destination's worth fields as our readings left them (each reading's own over the last). */
  let last: LegState | undefined;
  let price: number | undefined;
  /** USD our transfers sent from the destination venue since `last` (a withdrawal from Hyperliquid, a burn on the chain). */
  let sent = 0;
  for (const e of entries) {
    const name = parseEpisodeStep(e.step);
    if (name?.index === undefined) continue;
    const step = `${e.id}:${name.index}`;
    let seen: LegState | undefined;
    if (name.phase === "intent") {
      keys.set(step, e.data.key as ActionKey);
      seen = e.data.pre as LegState;
    } else if (name.phase === "done" || name.phase === "failed") {
      seen = e.data.observed as LegState | undefined;
      const p = e.data.prices as PriceStamp | undefined;
      price = (side === "freeMargin" ? p?.mark : p?.oracle) ?? price;
      const key = keys.get(step);
      // A send the other way leaves from the destination venue (x itself leaves from the other one).
      if (name.phase === "done" && key?.kind === "bridge" && key.direction !== x.arrival.direction) sent += key.usd;
    }
    const fields = Object.fromEntries(WORTH[side].flatMap((k) => (seen?.[k] !== undefined ? [[k, seen[k]]] : []))) as LegState;
    if (Object.keys(fields).length === 0) continue;
    const next = { ...last, ...fields };
    if (last?.[side] !== undefined && worthRise(side, last, next, price) + sent >= x.arrival.usd / 2) return "shown";
    last = next;
    sent = 0;
  }
  return last?.[side];
}
