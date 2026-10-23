/** Typed local precondition evidence and scoped operator control, outside the frozen episode/key schemas. */
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Config } from "../config/schema.ts";
import { isAddress } from "viem";
import { Journal, type JournalEntry } from "../state/journal.ts";
import { EpisodeLog, type EpisodeState } from "./episode.ts";
import { ActionError, parseEpisodeStep, type EpisodePlan, type StepFailed } from "./types.ts";

export const FAILURE_CONTROL_KIND = "engineFailure";
const CODE = "repay-wallet-shortfall" as const;
const BACKOFF = { first: 60_000, max: 3_600_000 };
const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const newControlId = () => `${FAILURE_CONTROL_KIND}-${randomBytes(16).toString("hex")}`;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const seq = z.number().int().positive();
const binding = z.union([hash, z.literal("unbound")]);
const prefixSchema = z.array(z.enum(["resizeLong", "resizeShort", "borrow", "repay", "addMargin", "removeMargin", "bridge:toHyperCore", "bridge:fromHyperCore"])).min(1);
const shape = (plan: EpisodePlan) => plan.steps.map(s => s.kind === "bridge" ? `${s.kind}:${s.direction}` : s.kind);
const matches = (prefix: string[], plan: EpisodePlan) => { const candidate = shape(plan); return prefix.every((p, i) => candidate[i] === p); };
const observation = z.strictObject({
  version: z.literal(1), code: z.literal(CODE), journal: hash, binding, market: z.string().min(1),
  episode: z.string().min(1), step: z.number().int().nonnegative(), attempt: z.number().int().nonnegative(),
  failedSeq: seq, failedHash: hash, context: hash, prefix: prefixSchema,
});
const hold = observation.extend({ prior: seq, strikes: seq, until: z.number().finite() });
const ack = z.strictObject({ version: z.literal(1), holdSeq: seq, binding, token: hash, note: z.string().min(15).max(1_000), pid: seq });
type Observation = z.infer<typeof observation>;
type HoldData = z.infer<typeof hold>;
type AckData = z.infer<typeof ack>;
type Evidence = { entry: JournalEntry; data: Observation | HoldData };
const isHold = (e: Evidence): e is { entry: JournalEntry; data: HoldData } => "prior" in e.data;

/** Only this explicit local guard is deterministic. Transport/refusal/stale text is never classified. */
export class RepayWalletShortfall extends ActionError {
  constructor(message: string) { super("infeasible", message); }
}

const rows = (j: Journal) => j.actions().flatMap(a => a.steps).sort((a, b) => a.seq - b.seq);
const urgent = (kind: string) => kind === "emergency" || kind === "hedge" || kind === "flat";

function realm(j: Journal, all: JournalEntry[], initialControlId?: string) {
  const first = all[0];
  if (!first) throw new Error("failure control has no journal anchor");
  // The first control's random128-bit action ID is the durable logical-journal anchor, even if its failed row
  // was never appended. Identity entries and fixed clocks are identical across independent journals. A literal
  // copy/move continues the same logical journal and retains this anchor; the filesystem path is not its identity.
  const anchor = j.actions(FAILURE_CONTROL_KIND)[0]?.id ?? initialControlId;
  if (!anchor || !/^engineFailure-[a-f0-9]{32}$/.test(anchor)) throw new Error("failure control has no valid unique journal anchor");
  const associations = j.actions("hlIdentity");
  let identity = "unbound";
  if (associations.length > 0) {
    const a = associations[0]!;
    const d = a.data;
    if (associations.length !== 1 || a.id !== "hl-identity-v1" || !a.done || a.steps.length !== 1 || d.version !== 1 || (d.network !== "mainnet" && d.network !== "testnet") || typeof d.account !== "string" || !isAddress(d.account) || typeof d.signer !== "string" || !isAddress(d.signer)) throw new Error("invalid immutable account binding for failure control");
    identity = digest({ version: 1, network: d.network, account: d.account.toLowerCase(), signer: d.signer.toLowerCase() });
  }
  return { journal: digest({ anchor, id: first.id, kind: first.kind, at: first.at }), binding: identity };
}

/** Every observation links the exact strict failed entry. An interrupted write-ahead record is harmless. */
function read(j: Journal) {
  const controls = j.actions(FAILURE_CONTROL_KIND);
  if (controls.length === 0) return undefined;
  const all = rows(j);
  const bySeq = new Map(all.map(e => [e.seq, e]));
  const current = realm(j, all);
  const evidence: Evidence[] = [];
  const acks: { entry: JournalEntry; data: AckData }[] = [];
  for (const a of controls) {
    if (!a.done || a.steps.length !== 1) throw new Error("invalid failure control action");
    const entry = a.steps[0]!;
    if (entry.step === "ack") { acks.push({ entry, data: ack.parse(entry.data) }); continue; }
    const data = entry.step === "observed" ? observation.parse(entry.data) : entry.step === "hold" ? hold.parse(entry.data) : undefined;
    if (!data || data.journal !== current.journal || data.failedSeq !== entry.seq + 1) throw new Error("invalid failure control observation");
    const failed = bySeq.get(data.failedSeq);
    if (!failed || failed.id !== data.episode || failed.kind !== "episode" || failed.step !== `step:${data.step}:failed` || failed.data.attempt !== data.attempt || failed.data.class !== "infeasible" || digest(failed.data) !== data.failedHash) continue;
    if ("prior" in data) {
      const prior = evidence.find(x => x.entry.seq === data.prior);
      if (!prior || prior.data.market !== data.market || JSON.stringify(prior.data.prefix) !== JSON.stringify(data.prefix) || (prior.data.binding !== "unbound" && prior.data.binding !== data.binding)) throw new Error("failure hold has no matching prior evidence");
    }
    evidence.push({ entry, data });
  }
  for (const a of acks) if (!evidence.some(e => isHold(e) && e.entry.seq === a.data.holdSeq && e.entry.seq < a.entry.seq)) throw new Error("failure acknowledgement has no matching hold");
  return { all, current, evidence, acks };
}

/** A successful repay breaks evidence of a recurring guard; unrelated successful actions do not certify it. */
function lastRepay(j: Journal, market: string): number {
  let latest = 0;
  const log = new EpisodeLog(j);
  for (const id of log.ids()) {
    const entries = log.entries(id);
    const first = entries[0]!;
    if (first.phase !== "planned") throw new Error("failure control episode has no plan");
    if ((first.data.config as unknown as Config).strategy.market !== market) continue;
    const steps: { kind: string }[] = [];
    for (const e of entries) {
      if (e.phase === "planned" || e.phase === "replanned") steps.push(...e.data.plan.steps);
      else if (e.phase === "recovery" && e.data.steps) steps.push(...e.data.steps);
      else if (e.phase === "done" && steps[e.index!]?.kind === "repay") latest = Math.max(latest, e.seq);
    }
  }
  return latest;
}

export interface FailureHold {
  seq: number; code: typeof CODE; market: string; until: number; strikes: number; token: string;
  prefix: string[]; acknowledged: boolean; retryEpisode?: string; retryPlanSeq?: number;
}

/** Current generations per logical prefix. Goal/config toggles cannot escape the same held prefix. */
export function failureHolds(j: Journal, market: string): FailureHold[] {
  const state = read(j);
  if (!state) return [];
  const matching = state.evidence.filter(e => e.data.market === market && (e.data.binding === "unbound" || e.data.binding === state.current.binding));
  const generations = new Map<string, { entry: JournalEntry; data: HoldData }>();
  for (const e of matching.filter(isHold)) generations.set(JSON.stringify(e.data.prefix), e);
  return [...generations.values()].map(latest => {
    const acknowledgement = state.acks.find(a => a.data.holdSeq === latest.entry.seq && a.data.binding === state.current.binding);
    const token = digest({ journal: state.current.journal, binding: state.current.binding, market, hold: latest.entry.seq, failed: latest.data.failedSeq });
    if (acknowledgement && acknowledgement.data.token !== token) throw new Error("failure acknowledgement scope differs");
    // The first matching normal plan consumes one retry. Unrelated plans and invariants do not consume it.
    const retry = acknowledgement && state.all.find(e => {
      if (e.seq <= acknowledgement.entry.seq || e.kind !== "episode" || (e.step !== "planned" && e.step !== "replanned")) return false;
      const first = j.action(e.id)!.steps[0]!;
      const plan = e.data.plan as EpisodePlan;
      return (first.data.config as Config).strategy.market === market && !urgent(plan.kind) && plan.steps.length > 0 && matches(latest.data.prefix, plan);
    });
    return { seq: latest.entry.seq, code: CODE, market, until: latest.data.until, strikes: latest.data.strikes, token, prefix: latest.data.prefix, acknowledged: !!acknowledgement, ...(retry && { retryEpisode: retry.id, retryPlanSeq: retry.seq }) };
  });
}

export function failureWait(j: Journal, market: string, plan: EpisodePlan, now: number, episode?: string, planSeq?: number): string | undefined {
  const h = failureHolds(j, market).find(h => matches(h.prefix, plan) && now < h.until && !(h.acknowledged && (!h.retryEpisode || (h.retryEpisode === episode && h.retryPlanSeq === planSeq))));
  if (!h) return;
  return `deterministic ${h.code} repeated; normal work backs off until ${new Date(h.until).toISOString()}; inspect lfa failures`;
}

/** Write-ahead metadata immediately before its failed entry, under the journal's single writer. No await between them. */
export function recordRepayFailure(j: Journal, ep: EpisodeState, index: number, attempt: number, failed: StepFailed): void {
  const entries = j.action(ep.id)!.steps;
  if (urgent(ep.plan.kind) || entries.some(e => parseEpisodeStep(e.step)?.phase === "fault" && parseEpisodeStep(e.step)?.index === index && e.data.attempt === attempt)) return;
  const all = rows(j);
  const id = newControlId();
  const current = realm(j, all, id);
  const state = read(j);
  const market = (ep.config as Config).strategy.market;
  const prefix = shape(ep.plan).slice(0, index - ep.planBase + 1) as z.infer<typeof prefixSchema>;
  const context = digest({ goal: ep.goal.kind, config: ep.configHash, prefix });
  const evidence = state?.evidence.filter(e => e.data.market === market && (e.data.binding === "unbound" || e.data.binding === current.binding)) ?? [];
  const success = lastRepay(j, market);
  const priorHold = evidence.filter(isHold).findLast(e => e.data.failedSeq > success && JSON.stringify(e.data.prefix) === JSON.stringify(prefix));
  const lastFailed = entries.findLast(e => parseEpisodeStep(e.step)?.phase === "failed");
  const prior = priorHold ?? evidence.findLast(e => e.data.episode === ep.id && e.data.context === context && e.data.failedSeq === lastFailed?.seq && e.data.failedSeq > success);
  const data: Observation = { version: 1, code: CODE, ...current, market, episode: ep.id, step: index, attempt, failedSeq: all.at(-1)!.seq + 2, failedHash: digest(failed), context, prefix };
  const strikes = priorHold ? priorHold.data.strikes + 1 : 1;
  j.end(id, FAILURE_CONTROL_KIND, prior ? "hold" : "observed", {
    ...data, ...(prior && { prior: prior.entry.seq, strikes, until: j.time() + Math.min(BACKOFF.first * 2 ** (strikes - 1), BACKOFF.max) }),
  });
}

/** Acknowledges just the new backoff generation, never an episode/key or an old breaker. */
export function acknowledgeFailure(j: Journal, market: string, token: string, note: string): FailureHold {
  const active = failureHolds(j, market).filter(h => j.time() < h.until);
  if (active.length === 0) throw new Error("no active failure backoff to acknowledge");
  const h = active.find(h => h.token === token);
  if (!h) throw new Error("failure hold changed since it was inspected; token is stale");
  if (h.acknowledged) throw new Error("this failure generation already has its one acknowledged retry");
  const text = note.trim();
  if (text.length < 15 || text.length > 1_000 || /^<.*>$/.test(text)) throw new Error("--note needs 15–1000 characters describing what was found or fixed");
  const log = new EpisodeLog(j);
  if (log.openIds().length > 0 || j.open().some(a => String(a.data.note ?? "").includes("CHECK MANUALLY"))) throw new Error("end open episodes and resolve open keys/CHECK MANUALLY transfers before acknowledging; acknowledgement never unhalts or resolves them");
  const current = realm(j, rows(j));
  j.end(newControlId(), FAILURE_CONTROL_KIND, "ack", { version: 1, holdSeq: h.seq, binding: current.binding, token, note: text, pid: process.pid });
  return h;
}
