import { bundleName } from "./store.ts";
import { replayWatch, retained, scheduledSlots, type WatchEvent, type WatchRequest } from "./model.ts";

export function watchIndex(request: WatchRequest, events: readonly WatchEvent[]) {
  const state = replayWatch(request, events);
  const attempts = state.attempts.map(a => ({ ...a.start, output: bundleName(a.start.number), result: a.result ?? null }));
  const reference = (a: typeof attempts[number] | undefined) => a?.result?.bundle ? { number: a.number, output: a.output, cutoff: a.cutoff,
    ...a.result.bundle, status: a.result.status, recovered: a.result.recovered } : null;
  const final = attempts.find(a => a.slot === null);
  const unserved = state.stopping ? Math.max(0, scheduledSlots(request, state.stopping.cutoff) - state.nextSlot) : 0;
  const lateClosure = state.closed && !!state.stopping && state.effectiveAt > state.stopping.deadline;
  const clean = (a: typeof attempts[number]) => a.result?.status === "exited" && a.result.exitCode === 0 && a.result.bundle?.outcome === "complete";
  return {
    schema: "lfa-report-watch-index.v1", watchId: request.watchId, head: { seq: events.length, sha256: events.at(-1)?.sha256 ?? null },
    qualification: "reporting-only; no trading shutdown, flatness or stage pass", requestedWindow: { since: request.since, until: request.until },
    closed: state.closed, stopping: state.stopping ?? null, lateClosure, asOf: state.lastClock.utcMs,
    coverage: state.closed && state.stopping?.reason === "expiry" && state.stopping.cutoff === request.until && final && clean(final) &&
      !lateClosure && state.missed === 0 && state.nextSlot === scheduledSlots(request) && attempts.every(clean) ? "complete" : state.closed ? "attention" : "in-progress",
    missedSlots: state.missed + unserved, unservedSlots: unserved ? { firstSlot: state.nextSlot, lastSlot: state.nextSlot + unserved - 1 } : null,
    attempted: attempts.length, retainedLogicalBytes: retained(request, state), maxRetainedBytes: request.maxRetainedBytes,
    latestVerifiedBundle: reference(attempts.findLast(a => a.result?.bundle)),
    latestCompleteBundle: reference(attempts.findLast(a => a.result?.bundle?.outcome === "complete")),
    latestAttempt: attempts.at(-1) ?? null, attempts,
  };
}
export function watchMarkdown(index: ReturnType<typeof watchIndex>): string {
  const utc = (n: number) => new Date(n).toISOString();
  const lines = ["# Reporting watch", "", index.closed ? "Reporting window closed." : "Reporting is in progress.", "",
    "This report does not certify trading shutdown, flat positions or a passing trading stage.", "",
    `Requested window: ${utc(index.requestedWindow.since)} → ${utc(index.requestedWindow.until)}.`,
    `Checkpoint time: ${utc(index.asOf)}. Coverage: **${index.coverage}**. Missed scheduled reports: **${index.missedSlots}**.`,
    `Retained logical bytes plus metadata allowance: ${index.retainedLogicalBytes} / ${index.maxRetainedBytes}.`, ""];
  if (index.stopping) lines.push(`Stop reason: ${index.stopping.reason}. Actual reporting cutoff: ${utc(index.stopping.cutoff)}. Fixed final deadline: ${utc(index.stopping.deadline)}.`, "");
  if (index.unservedSlots) lines.push(`Scheduled slots ${index.unservedSlots.firstSlot}–${index.unservedSlots.lastSlot} were not served before the recorded stop.`, "");
  if (index.lateClosure) lines.push("Reporting closure exceeded its original final deadline; this window needs attention.", "");
  for (const [label, ref] of [["Latest verified bundle", index.latestVerifiedBundle], ["Latest complete bundle", index.latestCompleteBundle]] as const) {
    lines.push(ref ? `${label}: [${ref.output}](${ref.output}/${ref.outcome === "error" ? "manifest.json" : "health-report.md"}) through ${utc(ref.cutoff)}; generation=${ref.outcome}, attempt=${ref.status}${ref.recovered ? ", recovered after interruption" : ""}.` : `${label}: unavailable.`);
  }
  lines.push("", "Bundle integrity was verified when each result was recorded and when this watch was resumed. Use report-watch --verify for a current integrity check.",
    "An older complete report does not erase later failures, interruptions or missing intervals.", "", "| Attempt | Cutoff | Result | Output |", "|---|---|---|---|");
  for (const a of index.attempts) lines.push(`| ${a.number}${a.slot === null ? " (final)" : ""} | ${utc(a.cutoff)} | ${a.result ? `${a.result.status}; ${a.result.bundle?.outcome ?? "unverified"}${a.result.recovered ? "; recovered" : ""}` : "unfinished / interrupted if owner is gone"} | ${a.result?.bundle ? `[report](${a.output}/${a.result.bundle.outcome === "error" ? "manifest.json" : "health-report.md"})` : a.output} |`);
  lines.push("", `Evidence head: ${index.head.seq} / ${index.head.sha256 ?? "empty"}.`, ""); return lines.join("\n");
}
