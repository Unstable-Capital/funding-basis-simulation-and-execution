/** Consistency checks for an already sealed stage origin. The durable store authenticates its actual ledger event. */
import { parseContract } from "./contracts.ts";
import type { LedgerStage } from "./ledger-types.ts";
import type { LifecyclePolicy } from "./lifecycle.ts";
import { canonicalJson, digest, parseUtc } from "./primitives.ts";
import type { Window } from "./types.ts";

export type BoundStartup = Pick<LedgerStage, "stageId" | "manifest" | "origin">;
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const SHA = /^[a-f0-9]{64}$/;
const fields = ["campaignId", "stageId", "plannedStartAt", "normalDurationSeconds", "startupDeadlineSeconds", "cleanupDeadlineSeconds", "maxSuccessfulHeartbeatAgeSeconds", "maxAccountingAgeSeconds", "maxClockRegressionSeconds", "preflightAnchor", "watchdogPolicy"] as const;
const check = (condition: unknown, name: string) => { if (!condition) throw new Error(`bound startup: ${name}`); };
const keys = (value: object, expected: readonly string[]) => same(Object.keys(value).sort(), [...expected].sort());

/** Input must already be detached and bounded. No file reads, ownership, event authentication or admission here. */
export function boundStartupWindow(binding: BoundStartup, policy: Omit<LifecyclePolicy, "proofMaxAgeSeconds">): Window {
  check(keys(binding, ["stageId", "manifest", "origin"]), "binding fields");
  const o = binding.origin, a = binding.manifest;
  check(keys(o, ["schemaVersion", "eventSeq", "eventSha256", "window", "manifest", "manifestIntentSha256"]), "origin fields");
  check(o.schemaVersion === 1 && Number.isSafeInteger(o.eventSeq) && o.eventSeq > 0 && typeof o.eventSha256 === "string" && SHA.test(o.eventSha256), "event identity");
  check(keys(a, ["path", "kind", "sha256"]) && typeof a.path === "string" && a.path.length > 0 && typeof a.kind === "string" && a.kind.length > 0 && a.sha256 === policy.manifestSha256, "manifest artifact");
  const m = parseContract("manifest", o.manifest);
  check(binding.stageId === policy.stageId, "stage identity");
  for (const field of fields) check(same(m[field], policy[field]), "manifest policy mismatch");
  const { coordinatorLaunchReceipt: _receipt, ...intent } = m;
  check(o.manifestIntentSha256 === policy.manifestIntentSha256 && digest(intent) === o.manifestIntentSha256, "manifest intent");
  const w = o.window, c = w.startupClockOrigin;
  parseUtc(c.utc);
  check(typeof c.bootId === "string" && c.bootId.length > 0 && typeof c.monotonicNs === "string" && c.monotonicNs.length <= 128 && /^(0|[1-9][0-9]*)$/.test(c.monotonicNs), "startup clock");
  check(keys(c, ["bootId", "utc", "monotonicNs"]), "startup clock fields");
  check(parseUtc(c.utc) >= parseUtc(policy.plannedStartAt), "origin before planned start");
  const expected: Window = { plannedStartAt: policy.plannedStartAt, startupStartedAt: c.utc,
    startupDeadlineAt: new Date(parseUtc(policy.plannedStartAt) + policy.startupDeadlineSeconds * 1000).toISOString(),
    startupClockOrigin: c, preflightAnchor: policy.preflightAnchor, readyAt: null, normalStartAnchor: null, normalDeadlineAt: null, normalClockOrigin: null,
    normalEndAnchor: null, cleanupStartedAt: null, cleanupDeadlineAt: null, cleanupEndAnchor: null,
    lastObservedUtc: c.utc, lastMonotonicNs: c.monotonicNs, clockDiscontinuities: [] };
  check(same(w, expected), "nonpristine or inconsistent origin window; resume durable state instead");
  return JSON.parse(canonicalJson(expected)) as Window;
}
