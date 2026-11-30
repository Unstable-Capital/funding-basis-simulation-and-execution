import { localReadQualification } from "../log/strategy-nav.ts";
import { label, number, timestamp, type Row, type Sample, type Window } from "./model.ts";
import { intervalHasTelemetryBreak, type TelemetryRunCoverage } from "./telemetry.ts";

type Arrival = { bridge: string; journalSeq: number; atMs: number };
type SamplePoint = { eventSeq: number; atMs: number; baseBlock: number | null; hlAccountAtMs: number | null };
type FollowUp = {
  processRunId: string; observationScopeId: string; configHash: string | null;
  withheld: SamplePoint; originalUsd: null; bracketedArrival: Arrival | null;
  nextObserved: (SamplePoint & { usd: number; delayMs: number; sinceArrivalMs: number | null }) | null;
};
type VenueGap = {
  processRunId: string; observationScopeId: string; configHash: string | null; withheld: SamplePoint;
  failedRequestsInReadWindow: { eventSeq: number; atMs: number; venue: string; endpoint: string; method: string; attribution: "hyperliquid-endpoint" | "rpc-chain-unrecorded" }[];
  nextObserved: (SamplePoint & { usd: number; delayMs: number }) | null;
};
type ReadFailure = { processRunId: string; eventSeq: number; atMs: number; venue: string; endpoint: string; method: string;
  episode: string | null; step: number | null; attempt: number | null;
  nextSuccess: { eventSeq: number; atMs: number; delayMs: number } | null };

function point(s: Sample): SamplePoint {
  return { eventSeq: s.eventSeq!, atMs: s.atMs,
    baseBlock: s.baseBlock ?? null, hlAccountAtMs: s.hlAccountAtMs ?? null };
}
function validWindow(s: Sample, window: Window) {
  const w = s.strategyNav?.readWindow;
  if (!w || w.startedAtMs === null || w.completedAtMs === null || w.observedAtMs === null || w.elapsedMs === null) return false;
  return w.observedAtMs >= window.since && w.observedAtMs <= s.atMs && s.atMs - w.observedAtMs <= w.maxAgeMs &&
    !localReadQualification({ readStartedAtMs: w.startedAtMs, readCompletedAtMs: w.completedAtMs, observedAtMs: w.observedAtMs, readElapsedMs: w.elapsedMs });
}

/** Temporal context only: exactly one terminal journal arrival between an in-flight sample and the next read's start. */
function bracketArrival(arrivals: Arrival[], previous: Sample, startedAtMs: number) {
  let lo = 0, hi = arrivals.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (arrivals[mid]!.atMs <= previous.atMs) lo = mid + 1; else hi = mid;
  }
  const candidate = arrivals[lo];
  return candidate && candidate.atMs <= startedAtMs && (!arrivals[lo + 1] || arrivals[lo + 1]!.atMs > startedAtMs) ? candidate : null;
}

const hlReads = new Set("meta metaAndAssetCtxs allMids userAbstraction clearinghouseState spotClearinghouseState activeAssetData userRole userFunding orderStatus openOrders frontendOpenOrders userFills userFillsByTime".split(" "));

/** Input is validated by decodeTelemetry, which groups by process and orders by event sequence. */
export function observationDiagnostics(rows: readonly Row[], samples: readonly Sample[], prefix: readonly Row[], reliableJournal: boolean,
    runs: Map<string, TelemetryRunCoverage>, window: Window, maxSampleGapMs: number) {
  const arrivals: Arrival[] = [];
  if (reliableJournal && prefix.every((r, i) => r.seq === i + 1)) {
    for (const r of prefix) {
      const bridge = label(r.id), atMs = timestamp(r.at);
      if (bridge && r.kind === "bridge" && r.step === "arrived" && r.final === true && atMs !== undefined && atMs >= window.since && atMs <= window.until)
        arrivals.push({ bridge, journalSeq: Number(r.seq), atMs });
    }
  }
  const byIdentity = new Map(samples.map(s => [`${s.processRunId}/${s.eventSeq}`, s]));
  const bridgeCreditFollowUps: FollowUp[] = [], readFailures: ReadFailure[] = [];
  let pendingNav: FollowUp[] = [], previous: Sample | undefined, previousKey: string | undefined;
  const pendingReads = new Map<string, ReadFailure[]>();
  const venueNavGaps: VenueGap[] = [];
  let pendingVenue: VenueGap[] = [], errorsSinceSnapshot: ReadFailure[] = [];
  // Pending reads share the same contiguous scope. Accept only an observation past all its pending
  // read/chain checkpoints. A stale candidate leaves pending rows available for a later fresh read.
  let readFloor = -Infinity, baseFloor = -Infinity, hlFloor = -Infinity;
  function clearNav() {
    pendingNav = []; pendingVenue = []; readFloor = -Infinity; baseFloor = -Infinity; hlFloor = -Infinity;
  }
  let priorRun: string | undefined, priorSeq: number | undefined;
  for (const row of rows) {
    const run = label(row.processRunId), seq = number(row.eventSeq);
    if (!run || !seq) continue;
    const reset = priorRun !== run || priorSeq === undefined || intervalHasTelemetryBreak(runs.get(run), priorSeq, seq) ||
      row.event === "daemon.reload" || row.event === "daemon.start";
    priorRun = run; priorSeq = seq;
    if (reset) { errorsSinceSnapshot = []; pendingReads.clear(); clearNav(); previous = undefined; previousKey = undefined; }
    if (row.event === "profile.request") {
      const atMs = timestamp(row.ts), venue = label(row.venue), endpoint = label(row.endpoint), method = label(row.method);
      if (atMs === undefined || atMs < window.since || atMs > window.until || !venue || !endpoint || !method ||
          !(venue === "rpc" ? method !== "eth_sendRawTransaction" && method !== "other" : hlReads.has(method))) continue;
      const episode = label(row.episode) ?? null, step = number(row.step) ?? null, attempt = number(row.attempt) ?? null;
      const key = JSON.stringify([venue, endpoint, method, episode, step, attempt]);
      if (row.outcome === "error") {
        const failure: ReadFailure = { processRunId: run, eventSeq: seq, atMs, venue, endpoint, method, episode, step, attempt, nextSuccess: null };
        readFailures.push(failure); errorsSinceSnapshot.push(failure);
        const group = pendingReads.get(key) ?? []; group.push(failure); pendingReads.set(key, group);
      } else if (row.outcome === "ok") {
        for (const f of pendingReads.get(key) ?? []) if (atMs >= f.atMs) f.nextSuccess = { eventSeq: seq, atMs, delayMs: atMs - f.atMs };
        pendingReads.delete(key);
      }
      continue;
    }
    if (row.event !== "telemetry.snapshot") continue;
    const recentErrors = errorsSinceSnapshot; errorsSinceSnapshot = [];
    const s = byIdentity.get(`${run}/${seq}`), n = s?.strategyNav;
    const key = s?.configHash && n?.abstraction ? JSON.stringify([s.configHash, n.observationScopeId, n.basis, n.abstraction]) : undefined;
    if (!key || key !== previousKey) { clearNav(); previous = undefined; pendingReads.clear(); }
    previousKey = key;
    if (!s || !n) { previous = undefined; continue; }
    const elapsed = previous ? s.atMs - previous.atMs : undefined;
    if (elapsed !== undefined && (elapsed <= 0 || elapsed > maxSampleGapMs)) { clearNav(); previous = undefined; }
    if (s.atMs >= window.since && n.reason === "venue-unavailable") {
      const qualified = !!key && validWindow(s, window), w = n.readWindow;
      const outage: VenueGap = { processRunId: run, observationScopeId: n.observationScopeId, configHash: s.configHash ?? null,
        withheld: point(s), nextObserved: null, failedRequestsInReadWindow: [] };
      if (qualified) {
        // The endpoint and time bracket associate observations; parallel requests prohibit causal inference.
        outage.withheld.atMs = w.observedAtMs!;
        outage.failedRequestsInReadWindow = recentErrors.filter(f => f.atMs >= w.startedAtMs! && f.atMs <= w.completedAtMs! &&
          f.episode === (s.episode ?? null) && ((s.hlDown && f.venue === "hyperliquid") || (s.baseDown && f.venue === "rpc")))
          .map(({ eventSeq, atMs, venue, endpoint, method }) => ({ eventSeq, atMs, venue, endpoint, method,
            attribution: venue === "rpc" ? "rpc-chain-unrecorded" : "hyperliquid-endpoint" }));
        pendingVenue.push(outage);
        readFloor = Math.max(readFloor, outage.withheld.atMs);
        baseFloor = Math.max(baseFloor, outage.withheld.baseBlock ?? -Infinity);
        hlFloor = Math.max(hlFloor, outage.withheld.hlAccountAtMs ?? -Infinity);
      }
      venueNavGaps.push(outage);
    } else if (s.atMs >= window.since && n.reason === "bridge-credit-unverified") {
      const qualified = key && s.readable && s.inFlight === false && validWindow(s, window);
      const arrival = qualified && previous?.inFlight === true ? bracketArrival(arrivals, previous, n.readWindow.startedAtMs!) : null;
      const withheld = point(s);
      if (qualified) withheld.atMs = n.readWindow.observedAtMs!;
      const result: FollowUp = { processRunId: run, observationScopeId: n.observationScopeId, configHash: s.configHash ?? null,
        withheld, originalUsd: null, bracketedArrival: arrival, nextObserved: null };
      bridgeCreditFollowUps.push(result);
      if (qualified) {
        pendingNav.push(result);
        readFloor = Math.max(readFloor, withheld.atMs);
        baseFloor = Math.max(baseFloor, withheld.baseBlock ?? -Infinity);
        hlFloor = Math.max(hlFloor, withheld.hlAccountAtMs ?? -Infinity);
      }
    } else if ((pendingNav.length || pendingVenue.length) && s.readable && s.inFlight === false && n.status === "observed" && validWindow(s, window) &&
        n.readWindow.startedAtMs! >= readFloor && (s.baseBlock ?? -Infinity) >= baseFloor && (s.hlAccountAtMs ?? -Infinity) >= hlFloor) {
      const p = { ...point(s), atMs: n.readWindow.observedAtMs! };
      for (const f of pendingNav) {
        f.nextObserved = { ...p, usd: n.usd!, delayMs: p.atMs - f.withheld.atMs, sinceArrivalMs: f.bracketedArrival ? p.atMs - f.bracketedArrival.atMs : null };
      }
      for (const gap of pendingVenue) gap.nextObserved = { ...p, usd: n.usd!, delayMs: p.atMs - gap.withheld.atMs };
      clearNav();
    }
    previous = s;
  }
  return { bridgeCreditFollowUps, readFailures, venueNavGaps };
}
