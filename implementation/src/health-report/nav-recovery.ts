import { createHash } from "node:crypto";
import { matchesNavCredit, navRowsHash, type HistoricalNavCredits } from "../engine/nav-credit-history.ts";
import { NAV_MAX_READ_AGE_MS } from "../log/strategy-nav.ts";
import type { JournalAction } from "../state/journal.ts";
import type { Sample, Window } from "./model.ts";

export interface NavRecoveryProof {
  actions: readonly JournalAction[];
  history: HistoricalNavCredits;
}

/** Keep live samples immutable. Revalue only complete, contemporaneous components after proving every earlier credit. */
export function recoverDeferredNav(samples: readonly Sample[], window: Window, proof?: NavRecoveryProof) {
  const candidates = samples.filter(s => s.atMs >= window.since && s.atMs <= window.until && s.strategyNav?.deferred);
  const recovered: { processRunId: string; eventSeq: number; atMs: number; observationScopeId: string;
    usd: number; baseBlock: number; hlAccountAtMs: number; throughSeq: number }[] = [];
  const summary = { candidates: candidates.length, recovered };
  if (!proof || !candidates.length) return summary;
  const h = proof.history;
  const byId = new Map(h.credits.map(p => [p.bridge, p]));
  const ambiguous = new Set(h.ambiguousRows);
  // Journal.actions preserves insertion order. A checkpoint crossing any unfinished transfer fails closed.
  const bridges = proof.actions.filter(a => a.kind === "bridge");
  const inventory = createHash("sha256");
  let next = 0, through = 0, baseFloor = 0, coreFloor = 0, latest = 0, qualified = true;
  for (const s of candidates.toSorted((a, b) => a.strategyNav!.deferred!.throughSeq - b.strategyNav!.deferred!.throughSeq)) {
    const n = s.strategyNav!, d = n.deferred!, utc = n.readWindow.observedAtMs;
    if (!s.readable || s.baseDown || s.hlDown || s.inFlight !== false || !s.processRunId || !s.eventSeq || d.account !== h.account ||
        n.status !== "unavailable" || n.reason !== "bridge-credit-unverified" || d.throughSeq > h.throughSeq || utc === null ||
        utc < window.since || utc > window.until || s.atMs < utc || s.atMs - utc > NAV_MAX_READ_AGE_MS ||
        !Number.isSafeInteger(s.sourceAtMs) || s.sourceAtMs! > n.readWindow.completedAtMs! || utc - s.sourceAtMs! > NAV_MAX_READ_AGE_MS) continue;
    while (next < bridges.length && bridges[next]!.steps[0]!.seq <= d.throughSeq) {
      const a = bridges[next++]!, last = a.steps.at(-1)!;
      through = Math.max(through, last.seq);
      latest = Math.max(latest, Date.parse(last.at));
      const rowHash = navRowsHash(a);
      inventory.update(rowHash);
      if (a.done && a.step === "failed" && !a.data.sourceTx && !a.data.sourceMoved && a.data.hlNonce === undefined) continue;
      const p = byId.get(a.id);
      if (!p || ambiguous.has(rowHash) || !matchesNavCredit(p, a, h.account, h.throughSeq)) { qualified = false; continue; }
      if (p.direction === "fromHyperCore") baseFloor = Math.max(baseFloor, p.block);
      else coreFloor = Math.max(coreFloor, p.ledgerUtcMs);
    }
    if (!qualified || !next || through > d.throughSeq || !(latest <= n.readWindow.startedAtMs!) ||
        inventory.copy().digest("hex") !== d.inventorySha256 || !Number.isSafeInteger(s.baseBlock) || s.baseBlock! < baseFloor ||
        !Number.isSafeInteger(s.hlAccountAtMs) || s.hlAccountAtMs! < coreFloor || s.hlAccountAtMs! > n.readWindow.completedAtMs! || utc - s.hlAccountAtMs! > NAV_MAX_READ_AGE_MS) continue;
    const c = d.components;
    const usd = c.collateralUsd - c.debtUsd + c.walletStablesUsd + c.perpEquityUsd + c.freeSpotUsdc;
    if (Number.isFinite(usd)) recovered.push({ processRunId: s.processRunId, eventSeq: s.eventSeq, atMs: utc,
      observationScopeId: n.observationScopeId, usd, baseBlock: s.baseBlock!, hlAccountAtMs: s.hlAccountAtMs!, throughSeq: d.throughSeq });
  }
  return summary;
}
