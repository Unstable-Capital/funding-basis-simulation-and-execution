import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acceptanceConfigSchema,
  ACCEPTANCE_STAGES,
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
  hlSettleAt,
  keyRef,
  LFA_COMMANDS,
  loadFaults,
  longResizer,
  NO_FAULTS,
  parseEpisodeStep,
  parseFaults,
  stepKey,
  type ActionKey,
  type EpisodeData,
  type EpisodePhase,
} from "../src/engine/types.ts";
import type { Plan } from "../src/rebalance/policy.ts";
import { toJson } from "../src/log/logger.ts";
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
const config = { mode: "fork", nested: { a: 1, big: 10n ** 20n } };

/** One valid entry per phase (and per key kind), as the engine would journal them. */
const valid: { phase: EpisodePhase; index?: number; data: EpisodeData<EpisodePhase> }[] = [
  { phase: "planned", data: { goal: { kind: "run" }, fingerprint: "recentre/perp/rl,b,br,rs,am", plan, config, configHash: configHash(config), staged: { chainUsd: 0, hlUsd: 0 } } },
  ...KEYS.map((key, i) => ({ phase: "intent" as const, index: i, data: { target: plan.steps[0]!, attempt: i, pre: { collateral: 0.005 }, expectedPost: { collateral: 0.0055, debt: 395 }, key, staged } })),
  { phase: "settled", index: 0, data: { intent: 0, by: "engine", status: "applied", note: "mined", block: 36_000_123 } },
  { phase: "settled", index: 3, data: { intent: 0, by: "engine", status: "applied", note: "sent", transferId: "bridge-20261015T083501Z-3f9a1c" } },
  { phase: "settled", index: 4, data: { intent: 0, by: "operator", status: "none", note: "not on the HL fills page" } },
  { phase: "done", index: 0, data: { observed: { collateral: 0.0055, debt: 395.2 }, prices, costUsd: 0.31 } },
  { phase: "failed", index: 4, data: { class: "partial", attempt: 0, error: "filled 0.0011 of 0.0015", costUsd: 0.04, observed: { short: 0.0051 } } },
  { phase: "fault", index: 4, data: { attempt: 1, point: "before:resizeShort.send", kind: "reject" } },
  { phase: "replanned", data: { plan: { kind: "flat", steps: [{ kind: "resizeLong", collateral: 0 }], reason: "start's short failed" }, fingerprint: "flat", count: 1, reason: "diverged", staged } },
  { phase: "recovery", data: { level: "L4", reason: "the short failed after L0", step: 4, goal: { kind: "flat" } } },
  { phase: "recovery", data: { level: "L2", reason: "net long after the short failed", step: 4, steps: [{ kind: "resizeLong", collateral: 0.005 }] } },
  { phase: "halted", data: { reason: "order outcome unknown", resolve: ["lfa resolve --applied episode-1:4:1 --note …", "lfa resolve --none episode-1:4:1 --note …"] } },
  { phase: "completed", data: { costUsd: 1.2 } },
  { phase: "aborted", data: { reason: "config hash changed", costUsd: 0.4, next: { kind: "local" } } },
  { phase: "aborted:drill", data: { reason: "kill drill", costUsd: 0.1, point: "after:bridge.sent" } },
];
const ENDS = new Set<EpisodePhase>(["completed", "aborted", "aborted:drill"]);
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
    assert.deepEqual(parsed.data.data, JSON.parse(toJson(valid[n]!.data)));
  }
});

test("engine types: a halted episode stays open until its keys settle, then ends", () => {
  const path = join(tmp("lfa-halt-"), "journal.ndjson");
  const j = new Journal(path);
  const intent = valid.find((e) => e.phase === "intent" && (e.data as EpisodeData<"intent">).key.kind === "hlOrder")!.data;
  j.append("episode-1", EPISODE_KIND, "planned", valid[0]!.data);
  j.append("episode-1", EPISODE_KIND, episodeStep("intent", 4), intent);
  j.append("episode-1", EPISODE_KIND, episodeStep("failed", 4), { class: "unknown", attempt: 0, error: "HL unreachable", costUsd: 0 });
  j.append("episode-1", EPISODE_KIND, "halted", { reason: "order outcome unknown", resolve: [`lfa resolve --applied ${keyRef({ episode: "episode-1", step: 4, intent: 0 })}`] });
  // Still open: resume() keeps settling it, and the operator's settlement can follow.
  assert.deepEqual(j.open(EPISODE_KIND).map((a) => a.id), ["episode-1"]);
  j.append("episode-1", EPISODE_KIND, episodeStep("settled", 4), { intent: 0, by: "operator", status: "applied", note: "filled, per the HL UI" });
  j.end("episode-1", EPISODE_KIND, "aborted", { reason: "halted, then resolved", costUsd: 0 });
  assert.equal(j.open(EPISODE_KIND).length, 0);
  for (const raw of j.actions(EPISODE_KIND)[0]!.steps) assert.ok(episodeEntrySchema.safeParse(raw).success, raw.step);
  j.close();
});

test("engine types: malformed episode entries are rejected", () => {
  const intent = valid.find((e) => e.phase === "intent")!.data as EpisodeData<"intent">;
  const planned = valid[0]!.data as EpisodeData<"planned">;
  const { staged: _, ...unstaged } = intent;
  const bad: [string, unknown, RegExp][] = [
    ["unknown step", entry("step:1:sent", {}), /not an episode step/],
    ["leading zero", entry("step:01:done", valid.find((e) => e.phase === "done")!.data), /not an episode step/],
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
    ["bad config hash", entry("planned", { ...planned, configHash: "0xabc" }), /sha256/],
    ["the hash of another config", entry("planned", { ...planned, configHash: configHash({ mode: "fork" }) }), /not the hash of config/],
    ["image goal without its spec", entry("planned", { ...planned, goal: { kind: "image" } }), /goal/],
    ["intent without its staged balances", entry("step:0:intent", unstaged), /staged/],
    ["settled while pending", entry("step:0:settled", { intent: 0, by: "engine", status: "pending", note: "" }), /status/],
    ["settled by someone else", entry("step:0:settled", { intent: 0, by: "cron", status: "none", note: "" }), /by/],
    ["unknown failure class", entry("step:4:failed", { class: "oops", attempt: 0, error: "", costUsd: 0 }), /class/],
    ["failure without its cost", entry("step:4:failed", { class: "reverted", attempt: 0, error: "" }), /costUsd/],
    ["unknown fault kind", entry("step:4:fault", { attempt: 0, point: "before:resizeShort.send", kind: "explode" }), /kind/],
    ["unknown recovery level", entry("recovery", { level: "L6", reason: "" }), /level/],
    ["L2 without its steps", entry("recovery", { level: "L2", reason: "" }), /steps/],
    ["steps on another rung", entry("recovery", { level: "L4", reason: "", steps: [] }), /steps/],
    ["halted as an end", entry("halted", { reason: "", resolve: [] }, { final: true }), /final must be absent/],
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
  assert.deepEqual(parseEpisodeStep("step:3:settled"), { phase: "settled", index: 3 });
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
    ["P5d", () => foldEpisode([])],
    ["P5b", () => parseFaults("reject@resizeShort until:recovery")],
    ["P5b", () => loadFaults({}, [], [])],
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
  // An HL key's absence is final only after the read lag and clock skew past its expiry.
  assert.equal(hlSettleAt(1_760_000_030_000), 1_760_000_047_000);
  assert.equal(keyRef({ episode: "episode-1", step: 4, intent: 1 }), "episode-1:4:1");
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
  // The supervisor is exempt from the lock; the operator's settlement writes the journal.
  assert.equal(LFA_COMMANDS.acceptance.lock, "supervisor");
  assert.equal(LFA_COMMANDS.resolve.lock, "writer");
  assert.equal(ACCEPTANCE_STAGES.length, 11);
});

const lockPath = () => join(tmp("lfa-venue-"), "nested", "venue.lock");
const quiet = { log: () => {} };
/** A node process that takes the lock, says "held", then idles (or, with `exit`, ends without releasing it). */
const holderProcess = (path: string, exit = false) =>
  spawn(process.execPath, ["--import", "tsx", "-e", `import("./test/helpers/venue-lock.ts").then((m) => m.acquireVenueLock({ path: ${JSON.stringify(path)}, label: "child", log: () => {} })).then(() => { console.log("held"); ${exit ? "" : "setInterval(() => {}, 1000);"} })`], { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"] });

test("venue lock: a second holder is excluded, in this process or another, until the first releases", async () => {
  const path = lockPath();
  const lock = await acquireVenueLock({ path, label: "first", ...quiet });
  assert.match(readFileSync(path, "utf8"), new RegExp(`^pid ${process.pid} \\(first\\)`));
  await assert.rejects(acquireVenueLock({ path, timeoutMs: 100, ...quiet }), new RegExp(`held by pid ${process.pid} \\(first\\)`));
  const child = spawnSync(process.execPath, ["--import", "tsx", "-e", `import("./test/helpers/venue-lock.ts").then((m) => m.acquireVenueLock({ path: ${JSON.stringify(path)}, timeoutMs: 300 }))`], { cwd: ROOT, encoding: "utf8" });
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, new RegExp(`held by pid ${process.pid}`));
  // A waiter gets it once it is released.
  const waiting = acquireVenueLock({ path, label: "second", ...quiet });
  setTimeout(() => void lock.release(), 60);
  const second = await waiting;
  assert.match(readFileSync(path, "utf8"), /\(second\)/);
  // Releasing twice never touches the next holder's lock.
  await lock.release();
  assert.match(readFileSync(path, "utf8"), /\(second\)/);
  await assert.rejects(acquireVenueLock({ path, timeoutMs: 100, ...quiet }), /held by pid \d+ \(second\)/);
  await second.release();
  await (await acquireVenueLock({ path, timeoutMs: 1_000, ...quiet })).release();
});

test("venue lock: a holder that dies, by SIGKILL or by exiting without a release, frees it", async () => {
  const path = lockPath();
  for (const exit of [false, true]) {
    const holder = holderProcess(path, exit);
    await once(holder.stdout!, "data");
    if (exit) await once(holder, "exit");
    else {
      await assert.rejects(acquireVenueLock({ path, timeoutMs: 100, ...quiet }), new RegExp(`held by pid ${holder.pid} \\(child\\)`));
      holder.kill("SIGKILL");
    }
    await (await acquireVenueLock({ path, timeoutMs: 5_000, ...quiet })).release();
  }
});
