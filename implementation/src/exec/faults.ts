import {
  faultsArmed,
  faultSpecSchema,
  NO_FAULTS,
  RECOVERY_LEVELS,
  STEP_KINDS,
  STEP_VENUE,
  type EpisodeEntry,
  type FaultKind,
  type FaultPoint,
  type Faults,
  type FaultSpec,
  type LoadFaults,
  type ParseFaults,
  type RecoveryLevel,
} from "../engine/types.ts";

/** `<kind>@<point>[×<n>][ until:<rung>]`; `x` or `*` may stand for `×` (a shell-friendly spelling). */
const SPEC = /^(?<kind>[A-Za-z]+)@(?<point>[A-Za-z:.]+?)(?:[×x*](?<times>\d+))?(?:\s+until:(?<until>\S+))?$/;

const POINT = /^(?<side>before|after):(?<kind>[A-Za-z]+)\.(?<phase>[a-z]+)$/;
const isBase = (kind: string) => (STEP_VENUE as Record<string, string>)[kind] === "base";

/**
 * Where a reject is truthful (nothing was sent): at or before the external call, and for a Base step before its
 * intent. TxLane signs a Base tx at its allocated nonce and journals it at the intent: a reject from there on would
 * either settle a journaled nonce that never gets used (every later Base transaction, the bridge's too, waits behind
 * the gap) or leave the key open for resume to broadcast, so the rejected action happens anyway.
 */
function rejectRefusal(point: FaultSpec["point"]): string | undefined {
  const { side, kind, phase } = POINT.exec(point)!.groups!;
  if (phase === "quote" || (side === "before" && phase === "intent")) return undefined;
  if (phase === "sent" || phase === "confirmed" || (side === "after" && phase === "send")) return `a reject means nothing was sent, so it must come at or before before:${kind}.send, not at ${point}`;
  if (isBase(kind!)) return `a reject on a Base step must come at or before before:${kind}.intent (its tx is signed at its nonce and journaled there), not at ${point}`;
  return undefined;
}

/** Whether a drilled reject is truthful at `point` (rejectRefusal finds nothing wrong): the one rule parseFaults and fireFault apply. */
export const rejectAllowed = (point: FaultPoint) => rejectRefusal(point) === undefined;

/**
 * LFA_FAULTS → the specs it arms, each validated by faultSpecSchema. A bare step kind is `before:<kind>.send`, except a
 * `minOutBump` (`after:<kind>.quote`) and a `reject` of a Base step (`before:<kind>.intent`). Also refused: a `reject`
 * where nothing-sent would be untrue (rejectRefusal), and a `minOutBump` anywhere but `after:resizeLong.quote` (the
 * only step with a swap minimum, refused by the estimate's simulation).
 */
export const parseFaults = ((spec: string): FaultSpec[] => {
  const items = spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) throw new Error("LFA_FAULTS: no fault given");
  return items.map((item) => {
    const m = SPEC.exec(item);
    if (!m) throw new Error(`LFA_FAULTS: "${item}" is not <kind>@<point>[×<n>][ until:<recovery|L0…L5>]`);
    const g = m.groups!;
    const bare = (STEP_KINDS as string[]).includes(g.point!);
    const point = !bare
      ? g.point
      : g.kind === "minOutBump"
        ? `after:${g.point}.quote`
        : g.kind === "reject" && isBase(g.point!)
          ? `before:${g.point}.intent`
          : `before:${g.point}.send`;
    const parsed = faultSpecSchema.safeParse({
      kind: g.kind,
      point,
      ...(g.times !== undefined ? { times: Number(g.times) } : {}),
      ...(g.until !== undefined ? { until: g.until } : {}),
    });
    if (!parsed.success) throw new Error(`LFA_FAULTS: "${item}": ${parsed.error.issues.map((i) => `${i.path.join(".") || "spec"}: ${i.message}`).join("; ")}`);
    const f = parsed.data;
    const refusal = f.kind === "reject" ? rejectRefusal(f.point) : undefined;
    if (refusal) throw new Error(`LFA_FAULTS: "${item}": ${refusal}`);
    if (f.kind === "minOutBump" && f.point !== "after:resizeLong.quote") throw new Error(`LFA_FAULTS: "${item}": minOutBump applies only at after:resizeLong.quote (the swap's minimum), not at ${f.point}`);
    return f;
  });
}) satisfies ParseFaults;

/** "recovery" is any rung past L0. */
const rung = (u: NonNullable<FaultSpec["until"]>) => (u === "recovery" ? 1 : RECOVERY_LEVELS.indexOf(u));

interface Armed {
  spec: FaultSpec;
  /** Firings left (a `times` fault); a `reject until` keeps firing while armed. */
  left: number;
  disarmed: boolean;
}

/** The armed faults of one drill run: consumed as they fire, `reject until` disarmed at its rung or the stage deadline. */
export class ArmedFaults implements Faults {
  readonly armed = true;
  private readonly faults: Armed[];

  constructor(specs: readonly FaultSpec[]) {
    this.faults = specs.map((spec) => ({ spec, left: spec.until ? Infinity : (spec.times ?? 1), disarmed: false }));
  }

  at(point: FaultPoint): FaultKind | undefined {
    const f = this.faults.find((x) => x.spec.point === point && !x.disarmed && x.left > 0);
    if (!f) return undefined;
    f.left--;
    return f.spec.kind;
  }

  /** A journaled firing of `kind` at `point` (a restarted run): consumed as if it fired here. */
  fired(point: FaultPoint, kind: FaultKind): void {
    const f = this.faults.find((x) => x.spec.point === point && x.spec.kind === kind && !x.disarmed && x.left > 0);
    if (f) f.left--;
  }

  reached(level: RecoveryLevel): void {
    const at = RECOVERY_LEVELS.indexOf(level);
    for (const f of this.faults) if (f.spec.until && at >= rung(f.spec.until)) f.disarmed = true;
  }

  expire(): void {
    for (const f of this.faults) if (f.spec.until) f.disarmed = true;
  }

  /** What is still armed, for logs and tests. */
  remaining(): { point: FaultPoint; kind: FaultKind; left: number }[] {
    return this.faults.filter((f) => !f.disarmed && f.left > 0).map((f) => ({ point: f.spec.point, kind: f.spec.kind, left: f.left }));
  }
}

/**
 * LFA_FAULTS_SINCE: the journal seq the drill run began after (the acceptance parent sets it at each stage's start to
 * the journal's last seq, for every child of the stage, restarted ones included), or undefined when unset. Anything
 * but a non-negative integer is refused: a typo must not widen the replay to an older drill's entries.
 */
export function faultsSince(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.LFA_FAULTS_SINCE;
  if (raw === undefined || raw === "") return undefined;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`LFA_FAULTS_SINCE: "${raw}" is not a journal seq number (a non-negative integer)`);
  return Number(raw.trim());
}

/**
 * The only production constructor of Faults: NO_FAULTS unless both LFA_FAULTS and --drill are set. The journaled
 * episode entries of the drill replay in order: each `fault` consumes a firing (a restarted child never fires it
 * again) and each `recovery` disarms the `reject until` faults at or below its rung. With LFA_FAULTS_SINCE set, only
 * the entries after that seq replay (faultsSince): an earlier drill's firings and recoveries, journaled before this
 * drill run began, neither consume a later `×n` nor disarm a later `reject until`. Unset, every entry given replays.
 */
export const loadFaults = ((env: NodeJS.ProcessEnv, argv: readonly string[], journaled: readonly EpisodeEntry[]): Faults => {
  if (!faultsArmed(env, argv)) return NO_FAULTS;
  const faults = new ArmedFaults(parseFaults(env.LFA_FAULTS!));
  const since = faultsSince(env);
  for (const e of since === undefined ? journaled : journaled.filter((x) => x.seq > since)) {
    if (e.phase === "fault") faults.fired(e.data.point, e.data.kind);
    else if (e.phase === "recovery") faults.reached(e.data.level);
  }
  return faults;
}) satisfies LoadFaults;
