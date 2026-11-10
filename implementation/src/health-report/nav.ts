import type { Sample, Window } from "./model.ts";

/** Endpoint comparison is allowed across known missing intervals, but never across identity scopes. */
export function navOf(samples: readonly Sample[], window: Window, maxGapMs: number, canIntegrate: (a: Sample, b: Sample) => boolean = () => true) {
  const selected = samples.filter(s => s.atMs >= window.since && s.atMs <= window.until);
  const reasons: Record<string, number> = {};
  const processes = new Map<string, Sample[]>();
  for (const s of selected) {
    const reason = !s.strategyNav ? "missing-metric" : s.strategyNav.status === "unavailable" ? s.strategyNav.reason! : !s.readable ? "unreadable-snapshot" : undefined;
    if (reason) reasons[reason] = (reasons[reason] ?? 0) + 1;
    const id = s.processRunId ?? "unknown";
    const rows = processes.get(id) ?? []; rows.push(s); processes.set(id, rows);
  }
  type Segment = { firstAtMs: number; lastAtMs: number; observations: number; firstUsd: number; lastUsd: number; peakUsd: number; sampledDrawdownUsd: number };
  type Scope = { processRunId: string; observationScopeId: string; configHash: string; basis: string; abstraction: string;
    firstAtMs: number; lastAtMs: number; firstUsd: number; lastUsd: number; observations: number; segments: Segment[]; clockDiscontinuous: boolean };
  const scopes: Scope[] = [];
  let observedSamples = 0;
  for (const [processRunId, rows] of processes) {
    const ordered = rows.every(r => r.eventSeq !== undefined) ? rows.toSorted((a, b) => a.eventSeq! - b.eventSeq!) : rows;
    const clockDiscontinuous = ordered.some((r, i) => i > 0 && r.atMs < ordered[i - 1]!.atMs);
    let scope: Scope | undefined, scopeKey: string | undefined;
    let previous: Sample | undefined, previousKey: string | undefined, segment: Segment | undefined;
    for (const s of ordered) {
      const n = s.strategyNav;
      if (scope && s.configHash !== scope.configHash) { scope = undefined; scopeKey = undefined; }
      const key = n && s.configHash ? `${s.configHash}/${n.observationScopeId}/${n.basis}/${n.abstraction}` : undefined;
      if (key !== undefined && key !== scopeKey) { scope = undefined; scopeKey = key; }
      if (!s.readable || !n || n.status !== "observed" || !s.configHash || !s.processRunId) {
        previous = undefined; previousKey = undefined; segment = undefined; continue;
      }
      observedSamples++;
      if (!scope) {
        scope = { processRunId, observationScopeId: n.observationScopeId, configHash: s.configHash, basis: n.basis, abstraction: n.abstraction!,
          firstAtMs: s.atMs, lastAtMs: s.atMs, firstUsd: n.usd!, lastUsd: n.usd!, observations: 0, segments: [], clockDiscontinuous };
        scopes.push(scope);
      }
      scope.lastAtMs = s.atMs; scope.lastUsd = n.usd!; scope.observations++;
      if (!segment || !previous || previousKey !== key || clockDiscontinuous || s.atMs <= previous.atMs || s.atMs - previous.atMs > maxGapMs || !canIntegrate(previous, s)) {
        segment = { firstAtMs: s.atMs, lastAtMs: s.atMs, observations: 1, firstUsd: n.usd!, lastUsd: n.usd!, peakUsd: n.usd!, sampledDrawdownUsd: 0 };
        scope.segments.push(segment);
      } else {
        segment.lastAtMs = s.atMs; segment.lastUsd = n.usd!; segment.observations++;
        segment.peakUsd = Math.max(segment.peakUsd, n.usd!);
        segment.sampledDrawdownUsd = Math.max(segment.sampledDrawdownUsd, segment.peakUsd - n.usd!);
      }
      previous = s; previousKey = key;
    }
  }
  return { basis: "restricted marked account NAV; excludes native assets, held standard spot and external-flow adjustment",
    totalSamples: selected.length, observedSamples, unavailableSamples: selected.length - observedSamples, reasons,
    scopes: scopes.map(s => ({ ...s,
      endpointChangeUsd: s.observations >= 2 && !s.clockDiscontinuous ? s.lastUsd - s.firstUsd : undefined,
      endpointChangeCensored: s.segments.length > 1 || s.clockDiscontinuous,
      sampledDrawdownUsd: s.segments.some(x => x.observations >= 2) && !s.clockDiscontinuous ? s.segments.reduce((max, x) => Math.max(max, x.sampledDrawdownUsd), 0) : undefined,
      sampleCoveredMs: s.segments.reduce((n, x) => n + Math.max(0, x.lastAtMs - x.firstAtMs), 0),
      missingIntervals: s.segments.slice(1).map((x, i) => ({ fromMs: s.segments[i]!.lastAtMs, toMs: x.firstAtMs })),
    })),
    qualification: "Endpoint change may cross explicitly censored intervals within one scope. Drawdown uses contiguous samples only; neither is cash-flow-adjusted P&L or proof of the path between observations. No cross-scope total is computed." };
}
