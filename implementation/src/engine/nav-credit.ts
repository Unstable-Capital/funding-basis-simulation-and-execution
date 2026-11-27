/** Diagnostic balance visibility only. Never used for planning, execution or credit-wait deadlines. */
import { formatUnits } from "viem";
import { BRIDGE_KIND, transferFromJournal, type Direction } from "../bridge/types.ts";
import { preOf } from "../exec/snapshot.ts";
import { NAV_MAX_READ_AGE_MS, observedActionReadSchema } from "../log/strategy-nav.ts";
import type { JournalAction, JournalEntry } from "../state/journal.ts";
import { transfersIn } from "./arrivals.ts";
import { EPISODE_KIND, parseEpisodeStep, type ActionKey, type EngineSnapshot, type LegState, type PriceStamp } from "./types.ts";

import { matchesNavCredit, navInventoryHash, type HistoricalNavCredit, type HistoricalNavCredits } from "./nav-credit-history.ts";

const FIELDS = { toHyperCore: ["freeMargin", "rawMargin", "short"], fromHyperCore: ["wallet", "collateral", "debt"] } as const;
type Worth = { cash: number; other: number; size: number; borrowShares?: string; collateral?: number; walletCollateral?: number };
type Pending = { identity: string; direction: Direction; usd: number; last?: Worth; outgoing: number; currentAllowed: boolean };
const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const shares = (x: unknown): x is string => typeof x === "string" && /^[1-9][0-9]{0,77}$/.test(x);
/** Exact principal identity only when the raw position agrees with the snapshot quantities; no zero placeholders. */
export function navBorrowShares(s: EngineSnapshot, collateralDecimals: number, loanDecimals: number): string | undefined {
  try {
    const p = s.balances.lendingPosition;
    if (s.down.base || typeof p.borrowShares !== "bigint" || p.borrowShares <= 0n || typeof p.debt !== "bigint" || p.debt <= 0n || typeof p.collateral !== "bigint" || p.collateral < 0n ||
      ![collateralDecimals, loanDecimals].every(n => Number.isInteger(n) && n >= 0 && n <= 36) ||
      Number(formatUnits(p.debt, loanDecimals)) !== s.policy.debt || Number(formatUnits(p.collateral, collateralDecimals)) !== s.policy.collateral) return;
    const value = String(p.borrowShares); return shares(value) ? value : undefined;
  } catch { return; }
}
function complete(direction: Direction, leg: LegState | undefined, walletCollateral?: number, borrowShares?: string): Worth | undefined {
  if (!leg) return;
  const [a, b, c] = FIELDS[direction], cash = leg[a], other = leg[b], size = leg[c];
  if (![cash, other, size].every(finite)) return;
  if (direction === "fromHyperCore" && !(finite(walletCollateral) && walletCollateral >= 0)) return;
  return direction === "toHyperCore" ? { cash: cash!, other: other!, size: -size! } : { cash: cash!, other: -size!, size: other! + walletCollateral!, collateral: other!, walletCollateral,
    ...(size! > 0 && shares(borrowShares) && { borrowShares }) };
}
// Base worth is wallet + collateral * oracle - debt; HL worth is free + raw margin - short * mark.
function rise(a: Worth, b: Worth, price: number | undefined): number {
  const delta = b.size - a.size;
  if (delta !== 0 && !(finite(price) && price > 0)) return -Infinity;
  return b.cash - a.cash + b.other - a.other + delta * (price ?? 0);
}
const enough = (increase: number, usd: number) => finite(increase) && increase + 0.000001 >= usd;
function visible(a: Worth, b: Worth, price: number | undefined, outgoing: number, usd: number): boolean {
  if (enough(rise(a, b, price) + outgoing, usd)) return true;
  // Same exact Morpho principal and both collateral quantities: interest can grow debt without funding wallet cash.
  return a.borrowShares !== undefined && a.borrowShares === b.borrowShares && b.other <= a.other && a.collateral === b.collateral && a.walletCollateral === b.walletCollateral &&
    enough(b.cash - a.cash + outgoing, usd);
}
const lowerBound = (rows: readonly JournalEntry[], seq: number): number => {
  let lo = 0, hi = rows.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (rows[mid]!.seq < seq) lo = mid + 1; else hi = mid; }
  return lo;
};

export class NavCreditVisibility {
  constructor(private readonly decimals: { collateral: number; loan: number } = { collateral: 8, loan: 6 }, private readonly historical?: HistoricalNavCredits, private readonly account = historical?.account) {
    this.byBridge = new Map(historical?.credits.map(p => [p.bridge, p]));
  }
  private readonly byBridge: ReadonlyMap<string, HistoricalNavCredit>;
  private baseFloor = 0;
  private coreFloor = 0;
  private readonly shown = new Set<string>();
  private lastSeq = -1;
  private lastInventory = "";
  private inventoryHash?: string;

  recoveryAnchor() {
    if (this.inventoryHash && this.account) return { account: this.account, throughSeq: this.lastSeq, inventorySha256: this.inventoryHash };
  }
  private blocked = true;
  private pending: Pending[] = [];

  /** Called on the inventory already acquired BEFORE polling. A newly arrived poll stays censored this tick. */
  prepare(actions: readonly JournalAction[]): void {
    try {
      const seq = actions.reduce((n, a) => Math.max(n, a.steps.at(-1)?.seq ?? 0), 0);
      const bridgeActions = actions.filter(a => a.kind === BRIDGE_KIND);
      const inventory = JSON.stringify(bridgeActions.map(a => [a.id, a.step, a.done, a.data.chain, a.data.route, a.data.network, a.data.recipient, a.data.direction, a.data.amount, a.data.fee, a.data.sourceTx, a.data.destinationTx, a.data.messageNonce, a.data.feeExecuted, a.data.sourceMoved, a.data.hlNonce, a.steps[0]?.seq, a.steps.at(-1)?.seq]));
      if (seq === this.lastSeq && inventory === this.lastInventory) return;
      this.lastSeq = seq;
      if (inventory !== this.lastInventory && this.account) {
        this.inventoryHash = bridgeActions.length && bridgeActions.every(a => a.done) ? navInventoryHash(bridgeActions) : undefined;
      }
      this.lastInventory = inventory;
      this.pending = [];
      this.baseFloor = 0; this.coreFloor = 0;
      this.blocked = false;
      const anchors = new Set<unknown>(), duplicates = new Set<unknown>();
      if (this.historical) for (const a of bridgeActions) for (const key of [a.data.sourceTx, a.data.destinationTx, a.data.messageNonce]) {
        if (typeof key !== "string") continue;
        const canonical = key.toLowerCase(); if (anchors.has(canonical)) duplicates.add(canonical); anchors.add(canonical);
      }
      const ours = transfersIn(actions);
      const transfers = bridgeActions.map(a => ({ a, t: transferFromJournal(a), sent: ours.get(a.id) }));
      const entries = actions.filter(a => a.kind === EPISODE_KIND).flatMap(a => a.steps).sort((a, b) => a.seq - b.seq);
      for (const direction of ["toHyperCore", "fromHyperCore"] as const) {
        const side = transfers.filter(x => x.t.direction === direction).sort((a, b) => (a.sent?.seq ?? a.a.steps[0]!.seq) - (b.sent?.seq ?? b.a.steps[0]!.seq));
        for (let i = 0; i < side.length; i++) {
          const { a, t, sent } = side[i]!;
          if (!a.done) { this.blocked = true; continue; }
          if (a.step !== "arrived") { if (a.step !== "failed" || t.sourceTx || t.sourceMoved || t.hlNonce !== undefined) this.blocked = true; continue; }
          const usd = Number(formatUnits(t.amount - t.fee, 6));
          const identity = JSON.stringify([a.id, t.chain, t.route, a.data.network, t.recipient, direction, String(t.amount), String(t.fee), a.steps[0]!.seq, a.steps.at(-1)!.seq, sent?.seq]);
          const publicProof = this.byBridge.get(a.id);
          if (publicProof && [t.sourceTx, t.destinationTx, t.messageNonce].every(k => k && !duplicates.has(k.toLowerCase())) &&
              matchesNavCredit(publicProof, a, this.historical!.account, this.historical!.throughSeq)) {
            if (publicProof.direction === "fromHyperCore") this.baseFloor = Math.max(this.baseFloor, publicProof.block);
            else this.coreFloor = Math.max(this.coreFloor, publicProof.ledgerUtcMs);
            continue;
          }
          if (this.shown.has(identity)) continue;
          if (!sent || !finite(usd) || usd <= 0) { this.blocked = true; continue; }
          const next = side[i + 1], until = next ? next.sent?.seq ?? next.a.steps[0]!.seq : Infinity;
          const p: Pending = { identity, direction, usd, outgoing: 0, currentAllowed: until === Infinity };
          const keys = new Map<string, ActionKey>();
          let proved = false;
          for (let j = lowerBound(entries, sent.seq); j < entries.length && entries[j]!.seq < until; j++) {
            const e = entries[j]!, name = parseEpisodeStep(e.step);
            if (name?.index === undefined) continue;
            const step = `${e.id}:${name.index}`;
            let seen: LegState | undefined;
            let walletCollateral: number | undefined;
            let borrowShares: string | undefined, price: number | undefined;
            if (name.phase === "intent") {
              keys.set(step, e.data.key as ActionKey);
              const provenance = e.data.preRead as { base?: boolean; hl?: boolean; prices?: PriceStamp; walletCollateral?: number; borrowShares?: string } | undefined;
              const venue = direction === "toHyperCore" ? "hl" : "base";
              if (provenance?.[venue] !== true) { p.last = undefined; p.outgoing = 0; continue; }
              seen = e.data.pre as LegState;
              price = direction === "toHyperCore" ? provenance.prices?.mark : provenance.prices?.oracle;
              walletCollateral = provenance.walletCollateral;
              borrowShares = provenance.borrowShares;
            }
            else if (name.phase === "done" || name.phase === "failed") {
              seen = e.data.observed as LegState | undefined;
              const evidence = observedActionReadSchema.safeParse(e.data.observedRead);
              if (!evidence.success) {
                if (seen && FIELDS[direction].some(k => seen![k] !== undefined)) { p.last = undefined; p.outgoing = 0; }
                continue;
              }
              price = direction === "toHyperCore" ? evidence.data.mark : undefined;
              const key = keys.get(step);
              if (name.phase === "done" && key?.kind === "bridge" && key.direction !== direction) {
                if (!finite(key.usd) || key.usd < 0) { p.last = undefined; break; }
                p.outgoing += key.usd;
              }
            }
            if (!seen || !FIELDS[direction].some(k => seen![k] !== undefined)) continue;
            const current = complete(direction, seen, walletCollateral, borrowShares);
            // Never fill missing quantities from an older, possibly pre-action observation.
            if (!current) { p.last = undefined; p.outgoing = 0; continue; }
            if (p.last && visible(p.last, current, price, p.outgoing, usd)) { proved = true; break; }
            p.last = current; p.outgoing = 0;
          }
          if (proved) this.shown.add(identity);
          else this.pending.push(p);
        }
      }
      if (transfers.some(x => x.t.direction !== "toHyperCore" && x.t.direction !== "fromHyperCore")) this.blocked = true;
    } catch {
      this.blocked = true; this.pending = []; this.inventoryHash = undefined; this.lastSeq = -1;
    }
  }

  /** O(unresolved transfers), using only this fresh snapshot and prepared history; no journal or venue calls. */
  observe(s: EngineSnapshot, observedAtMs = s.prices.ts): boolean {
    if (s.down.base || s.down.hl || s.inFlight.length || s.policy.inFlight) return false;
    // Receipt/ledger history cannot qualify a fresh response from a venue that still precedes that credit.
    const coreTime = s.hlAccountAtMs;
    if (this.baseFloor > 0 && !(s.prices.block >= this.baseFloor)) return false;
    if (this.coreFloor > 0 && !(coreTime !== undefined && Number.isSafeInteger(coreTime) && coreTime >= this.coreFloor &&
        coreTime <= observedAtMs && observedAtMs - coreTime <= NAV_MAX_READ_AGE_MS)) return false;
    try {
      const raw = preOf(s);
      const principal = navBorrowShares(s, this.decimals.collateral, this.decimals.loan);
      this.pending = this.pending.filter(p => {
        const current = complete(p.direction, raw, s.policy.walletCollateral, principal), price = p.direction === "toHyperCore" ? s.policy.mark : s.policy.oracle;
        if (p.currentAllowed && p.last && current && visible(p.last, current, price, p.outgoing, p.usd)) {
          this.shown.add(p.identity); return false;
        }
        return true;
      });
      return !this.blocked && this.pending.length === 0;
    } catch { return false; }
  }
}
