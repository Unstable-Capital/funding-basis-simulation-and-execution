import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acceptanceConfigSchema,
  ACCEPTANCE_STAGES,
  breakers,
  cloidFor,
  configHash,
  createEngine,
  engineConfigSchema,
  episodeEntrySchema,
  episodePlanSchema,
  episodeStep,
  EPISODE_KIND,
  faultSpecSchema,
  faultsArmed,
  foldEpisode,
  goalSchema,
  isSafe,
  LFA_COMMANDS,
  longResizer,
  NO_FAULTS,
  parseEpisodeStep,
  parseFaults,
  recover,
  stepKey,
  type ActionKey,
  type EpisodeData,
  type EpisodePhase,
} from "../src/engine/types.ts";
import type { Plan } from "../src/rebalance/policy.ts";
import { Journal } from "../src/state/journal.ts";
import { acquireVenueLock } from "./helpers/venue-lock.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

const H32 = `0x${"ab".repeat(32)}` as const;
const signed = { action: { type: "updateIsolatedMargin", asset: 0, isBuy: false, ntli: -5_000_000 }, nonce: 1_760_000_000_000, expiresAfter: 1_760_000_030_000, signature: { r: H32, s: H32, v: 27 } };
const KEYS: ActionKey[] = [
  { kind: "baseTx", nonce: 41, raw: "0x02f8", hash: H32, deadline: 1_760_000_120_000 },
  { kind: "baseTx", nonce: 41, raw: "0x02f9", hash: H32, deadline: 1_760_000_150_000, cancelOf: H32 },
  { kind: "hlOrder", cloid: cloidFor("episode-1", 2, 0), expiresAfter: 1_760_000_030_000, side: "sell", size: "0.00123", reduceOnly: false },
  { kind: "hlMargin", signed, usd: -5, pre: { rawMargin: 64.2 } },
  { kind: "hlLeverage", signed, leverage: 10, pre: { leverage: 9 } },
  { kind: "bridge", stepKey: stepKey("episode-1", 3), direction: "toHyperCore", usd: 21.5 },
];
// Every step kind, as the policy plans it.
const plan: Plan = {
  kind: "recentre",
  cause: "perp",
  steps: [
    { kind: "resizeLong", collateral: 0.0055 },
    { kind: "borrow", usd: 21 },
    { kind: "repay", usd: 1 },
    { kind: "bridge", direction: "toHyperCore", usd: 21 },
    { kind: "resizeShort", size: 0.0055 },
    { kind: "addMargin", usd: 10 },
    { kind: "removeMargin", usd: 2 },
  ],
  reason: "perp at 7.9%, below its 8% trigger",
};
const staged = { chainUsd: 21, hlUsd: 0 };
const prices = { oracle: 81_200.5, block: 36_000_123, mark: 81_150, ts: 1_760_000_031_000 };

/** One valid entry per phase (and per key kind), as the engine would journal them. */
const valid: { phase: EpisodePhase; index?: number; data: EpisodeData<EpisodePhase> }[] = [
  { phase: "planned", data: { goal: { kind: "run" }, fingerprint: "recentre/perp/rl,b,br,rs,am", plan, config: { mode: "fork", nested: { a: 1 } }, configHash: configHash({ mode: "fork" }), staged: { chainUsd: 0, hlUsd: 0 } } },
  ...KEYS.map((key, i) => ({ phase: "intent" as const, index: i, data: { target: plan.steps[0]!, attempt: i, pre: { collateral: 0.005 }, expectedPost: { collateral: 0.0055, debt: 395 }, key } })),
  { phase: "done", index: 0, data: { observed: { collateral: 0.0055, debt: 395.2 }, prices, costUsd: 0.31, staged } },
  { phase: "failed", index: 4, data: { class: "refused", attempt: 0, error: "Order could not immediately match" } },
  { phase: "replanned", data: { plan: { kind: "flat", steps: [{ kind: "resizeLong", collateral: 0 }], reason: "start's short failed" }, fingerprint: "flat", count: 1, reason: "diverged", staged } },
  { phase: "recovery", data: { level: "L4", reason: "the short failed after L0", step: 4, goal: { kind: "flat" } } },
  { phase: "completed", data: { costUsd: 1.2 } },
  { phase: "aborted", data: { reason: "config hash changed", costUsd: 0.4, next: { kind: "local" } } },
  { phase: "aborted:drill", data: { reason: "kill drill", costUsd: 0.1, point: "after:bridge.sent" } },
  { phase: "halted", data: { reason: "order outcome unknown", costUsd: 0.2, resolve: ["lfa resolve --show episode-1:4"] } },
];
const ENDS = new Set<EpisodePhase>(["completed", "aborted", "aborted:drill", "halted"]);
const nameOf = (e: { phase: EpisodePhase; index?: number }) => (e.index === undefined ? episodeStep(e.phase as "planned") : episodeStep(e.phase as "intent", e.index));
const entry = (step: string, data: unknown, extra: Record<string, unknown> = {}) => ({ seq: 1, at: "2026-10-15T08:35:01.123Z", id: "episode-1", kind: EPISODE_KIND, step, data, ...extra });

test("engine types: every episode entry, journaled and read back, parses with its phase, index and data", () => {
  const path = join(tmp("lfa-episode-"), "journal.ndjson");
  const j = new Journal(path);
  // Each end goes on its own episode: an ended action takes no more steps.
  for (const [n, e] of valid.entries()) j.append(ENDS.has(e.phase) ? `episode-end-${n}` : "episode-1", EPISODE_KIND, nameOf(e), e.data, ENDS.has(e.phase));
  j.close();
  const entries = new Journal(path, { readOnly: true }).actions(EPISODE_KIND).flatMap((a) => a.steps);
  assert.equal(entries.length, valid.length);
  for (const [n, raw] of entries.entries()) {
    const parsed = episodeEntrySchema.safeParse(raw);
    assert.ok(parsed.success, `${raw.step}: ${parsed.error?.message}`);
    assert.equal(parsed.data.phase, valid[n]!.phase);
    assert.equal("index" in parsed.data ? parsed.data.index : undefined, valid[n]!.index);
    assert.deepEqual(parsed.data.data, valid[n]!.data);
  }
});

test("engine types: malformed episode entries are rejected", () => {
  const intent = valid.find((e) => e.phase === "intent")!.data as EpisodeData<"intent">;
  const bad: [string, unknown, RegExp][] = [
    ["unknown step", entry("step:1:sent", {}), /not an episode step/],
    ["leading zero", entry("step:01:done", valid[7]!.data), /not an episode step/],
    ["prototype key", entry("toString", {}), /not an episode step/],
    ["step phase without index", entry("intent", intent), /not an episode step/],
    ["another kind", { ...entry("planned", valid[0]!.data), kind: "bridge" }, /episode/],
    ["end without final", entry("completed", { costUsd: 1 }), /final must be true/],
    ["final on a step", entry("step:0:intent", intent, { final: true }), /final must be absent/],
    ["unknown field", entry("completed", { costUsd: 1, extra: 1 }, { final: true }), /extra/],
    ["unknown envelope field", entry("completed", { costUsd: 1 }, { final: true, note: "x" }), /note/],
    ["short cloid", entry("step:0:intent", { ...intent, key: { ...KEYS[2]!, cloid: "0x1234" } }), /16 bytes/],
    ["negative attempt", entry("step:0:intent", { ...intent, attempt: -1 }), /attempt/],
    ["unknown step kind", entry("step:0:intent", { ...intent, target: { kind: "swap", usd: 1 } }), /target/],
    ["negative size", entry("step:0:intent", { ...intent, target: { kind: "resizeShort", size: -1 } }), /size/],
    ["unknown key kind", entry("step:0:intent", { ...intent, key: { kind: "hlWithdraw" } }), /key/],
    ["bad config hash", entry("planned", { ...(valid[0]!.data as object), configHash: "0xabc" }), /sha256/],
    ["image goal without its spec", entry("planned", { ...(valid[0]!.data as object), goal: { kind: "image" } }), /goal/],
    ["unknown failure class", entry("step:4:failed", { class: "oops", attempt: 0, error: "" }), /class/],
    ["unknown recovery level", entry("recovery", { level: "L6", reason: "" }), /level/],
    ["bad fault point", entry("aborted:drill", { reason: "", costUsd: 0, point: "after:bridge.landed" }, { final: true }), /point/],
    ["non-finite cost", entry("step:0:done", { observed: {}, prices, costUsd: Infinity }), /costUsd/],
  ];
  for (const [what, raw, why] of bad) {
    const r = episodeEntrySchema.safeParse(raw);
    assert.equal(r.success, false, what);
    assert.match(JSON.stringify(r.error!.issues), why, what);
  }
});

test("engine types: step names round-trip, and a policy plan is an episode plan", () => {
  assert.equal(episodeStep("intent", 0), "step:0:intent");
  assert.equal(episodeStep("aborted:drill"), "aborted:drill");
  assert.deepEqual(parseEpisodeStep("step:12:failed"), { phase: "failed", index: 12 });
  assert.deepEqual(parseEpisodeStep("aborted:drill"), { phase: "aborted:drill" });
  assert.equal(parseEpisodeStep("step:1"), undefined);
  assert.throws(() => (episodeStep as (p: string, i?: number) => string)("done"), /episode step "done"/);
  assert.throws(() => (episodeStep as (p: string, i?: number) => string)("planned", 1), /episode step "planned"/);
  assert.throws(() => episodeStep("done", -1), /index -1/);
  assert.deepEqual(episodePlanSchema.parse(plan), plan);
  assert.ok(goalSchema.safeParse({ kind: "image", image: { kind: "drop", fraction: 0.05 } }).success);
  assert.ok(!goalSchema.safeParse({ kind: "image", image: { kind: "drop", fraction: 5 } }).success);
  assert.ok(!goalSchema.safeParse({ kind: "rewind" }).success);
});

// The merge that lands a stub's implementation deletes the stub and its case here.
test("engine types: the stubs throw until their phase implements them", () => {
  const stubs: [string, () => unknown][] = [
    ["P5d", () => createEngine({} as never)],
    ["P5d", () => recover({} as never)],
    ["P5d", () => isSafe({} as never)],
    ["P5d", () => breakers([], undefined, {} as never, 0)],
    ["P5d", () => foldEpisode([])],
    ["P5b", () => parseFaults("reject@resizeShort until:recovery")],
    ["P5c", () => longResizer.prepareGrow({} as never)],
    ["P5c", () => longResizer.prepareShrink({} as never)],
  ];
  for (const [phase, call] of stubs) assert.throws(call, new RegExp(`^Error: not implemented: ${phase} \\(`));
});

test("engine types: keys, config hash, faults gate, config blocks and commands", () => {
  // A cloid is 16 bytes, the same for the same attempt and new for the next.
  assert.match(cloidFor("episode-1", 2, 0), /^0x[0-9a-f]{32}$/);
  assert.equal(cloidFor("episode-1", 2, 0), cloidFor("episode-1", 2, 0));
  assert.notEqual(cloidFor("episode-1", 2, 0), cloidFor("episode-1", 2, 1));
  // The hash ignores key order and sees every value.
  assert.equal(configHash({ a: 1, b: { c: [1, { d: 2, e: 3 }] } }), configHash({ b: { c: [1, { e: 3, d: 2 }] }, a: 1 }));
  assert.notEqual(configHash({ a: 1 }), configHash({ a: 2 }));
  assert.match(configHash({ big: 10n ** 20n }), /^[0-9a-f]{64}$/);
  // Faults need both LFA_FAULTS and --drill.
  assert.equal(faultsArmed({ LFA_FAULTS: "kill@after:bridge.sent" }, ["--drill"]), true);
  assert.equal(faultsArmed({ LFA_FAULTS: "kill@after:bridge.sent" }, []), false);
  assert.equal(faultsArmed({}, ["--drill"]), false);
  assert.equal(NO_FAULTS.at("before:resizeShort.send"), undefined);
  assert.ok(faultSpecSchema.safeParse({ kind: "reject", point: "before:resizeShort.send", until: "recovery" }).success);
  assert.ok(faultSpecSchema.safeParse({ kind: "minOutBump", point: "before:resizeLong.send", times: 1 }).success);
  assert.ok(!faultSpecSchema.safeParse({ kind: "kill", point: "after:bridge.sent", until: "recovery" }).success);
  assert.ok(!faultSpecSchema.safeParse({ kind: "reject", point: "resizeShort" }).success);
  // config/acceptance.live.json's blocks parse; strict, and the reserve stays below the cap.
  const engine = { maxUnhedgedSeconds: 60, maxRetries: 3, maxReplans: 3, gasCapGwei: 0.5, lowEthAlert: 0.0015, maxEpisodeCostUsd: 3, maxDailyCostUsd: 30 };
  const acceptance = { maxSpendUsd: 15, flattenReserveUsd: 2, imageDrop: 0.05, stageDeadlineSeconds: 900, maxBtcMove1h: 0.015 };
  assert.deepEqual(engineConfigSchema.parse(engine), engine);
  assert.deepEqual(acceptanceConfigSchema.parse(acceptance), acceptance);
  assert.ok(!engineConfigSchema.safeParse({ ...engine, retries: 3 }).success);
  assert.ok(!engineConfigSchema.safeParse({ ...engine, maxEpisodeCostUsd: 31 }).success);
  assert.ok(!acceptanceConfigSchema.safeParse({ ...acceptance, flattenReserveUsd: 15 }).success);
  assert.deepEqual(Object.keys(LFA_COMMANDS), ["status", "start", "run", "rebalance", "close", "flatten", "resolve", "bridge", "deploy", "check", "demo", "acceptance"]);
  assert.equal(ACCEPTANCE_STAGES.length, 11);
});

const lockPath = () => join(tmp("lfa-venue-"), "nested", "venue.lock");
const holderPid = (path: string) => (JSON.parse(readFileSync(path, "utf8")) as { pid: number }).pid;
const quiet = { log: () => {} };

test("venue lock: a second holder is excluded, in this process or another, until the first releases", async () => {
  const path = lockPath();
  const lock = await acquireVenueLock({ path, label: "first", ...quiet });
  assert.equal(holderPid(path), process.pid);
  await assert.rejects(acquireVenueLock({ path, timeoutMs: 100, pollMs: 20, ...quiet }), new RegExp(`held by pid ${process.pid} \\(first\\)`));
  const child = spawnSync(process.execPath, ["--import", "tsx", "-e", `import("./test/helpers/venue-lock.ts").then((m) => m.acquireVenueLock({ path: ${JSON.stringify(path)}, timeoutMs: 300, pollMs: 50 }))`], { cwd: ROOT, encoding: "utf8" });
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, new RegExp(`held by pid ${process.pid}`));
  // A waiter gets it once it is released.
  const waiting = acquireVenueLock({ path, label: "second", pollMs: 20, ...quiet });
  setTimeout(() => lock.release(), 60);
  const second = await waiting;
  assert.equal((JSON.parse(readFileSync(path, "utf8")) as { label: string }).label, "second");
  // Releasing twice, or a stale handle, never removes another holder's lock.
  lock.release();
  assert.ok(existsSync(path));
  second.release();
  assert.equal(existsSync(path), false);
});

test("venue lock: a dead holder's lock, or one whose pid was reused, is taken over", async () => {
  const path = lockPath();
  // A process that has exited.
  const gone = spawn(process.execPath, ["-e", ""]);
  await new Promise((r) => gone.on("exit", r));
  await acquireVenueLock({ path, ...quiet }).then((l) => l.release());
  writeFileSync(path, JSON.stringify({ pid: gone.pid, token: "dead", label: "killed", since: "2026-10-15T00:00:00Z" }));
  const taken = await acquireVenueLock({ path, timeoutMs: 1_000, ...quiet });
  assert.equal(holderPid(path), process.pid);
  taken.release();
  // A live pid that started at another time is a different process.
  writeFileSync(path, JSON.stringify({ pid: process.pid, start: "1", token: "old", label: "reused", since: "2026-10-15T00:00:00Z" }));
  const again = await acquireVenueLock({ path, timeoutMs: 1_000, ...quiet });
  assert.notEqual((JSON.parse(readFileSync(path, "utf8")) as { token: string }).token, "old");
  again.release();
  // An unreadable lock is taken over too.
  writeFileSync(path, "not json");
  (await acquireVenueLock({ path, timeoutMs: 1_000, ...quiet })).release();
  assert.equal(existsSync(path), false);
});
