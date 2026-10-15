import {
  faultsArmed,
  faultSpecSchema,
  NO_FAULTS,
  RECOVERY_LEVELS,
  STEP_KINDS,
  type EpisodeEntry,
  type FaultKind,
  type FaultPoint,
  type Faults,
  type FaultSpec,
  type loadFaults as LoadFaults,
  type parseFaults as ParseFaults,
  type RecoveryLevel,
} from "../engine/types.ts";

/** `<kind>@<point>[×<n>][ until:<rung>]`; `x` or `*` may stand for `×` (a shell-friendly spelling). */
const SPEC = /^(?<kind>[A-Za-z]+)@(?<point>[A-Za-z:.]+?)(?:[×x*](?<times>\d+))?(?:\s+until:(?<until>\S+))?$/;

/** Points at or before the external call: a refusal there is truthful (nothing was sent). */
const BEFORE_SEND = /^(?:(?:before|after):[A-Za-z]+\.(?:quote|intent)|before:[A-Za-z]+\.send)$/;

/**
 * LFA_FAULTS → the specs it arms, each validated by faultSpecSchema. Also refused: a `reject` after the external call
 * (a refusal there would claim nothing happened when it may have: the engine would act again), and a `minOutBump`
 * anywhere but `after:resizeLong.quote` (the only step with a swap minimum, refused by the estimate's simulation).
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
    const point = bare ? (g.kind === "minOutBump" ? `after:${g.point}.quote` : `before:${g.point}.send`) : g.point;
    const parsed = faultSpecSchema.safeParse({
      kind: g.kind,
      point,
      ...(g.times !== undefined ? { times: Number(g.times) } : {}),
      ...(g.until !== undefined ? { until: g.until } : {}),
    });
    if (!parsed.success) throw new Error(`LFA_FAULTS: "${item}": ${parsed.error.issues.map((i) => `${i.path.join(".") || "spec"}: ${i.message}`).join("; ")}`);
    const f = parsed.data;
    if (f.kind === "reject" && !BEFORE_SEND.test(f.point)) throw new Error(`LFA_FAULTS: "${item}": a reject means nothing was sent, so it must come at or before before:<kind>.send, not at ${f.point}`);
    if (f.kind === "minOutBump" && f.point !== "after:resizeLong.quote") throw new Error(`LFA_FAULTS: "${item}": minOutBump applies only at after:resizeLong.quote (the swap's minimum), not at ${f.point}`);
    return f;
  });
}) satisfies typeof ParseFaults;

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
 * The only production constructor of Faults: NO_FAULTS unless both LFA_FAULTS and --drill are set. The journaled
 * episode entries of the drill replay in order: each `fault` consumes a firing (a restarted child never fires it
 * again) and each `recovery` disarms the `reject until` faults at or below its rung.
 */
export const loadFaults = ((env: NodeJS.ProcessEnv, argv: readonly string[], journaled: readonly EpisodeEntry[]): Faults => {
  if (!faultsArmed(env, argv)) return NO_FAULTS;
  const faults = new ArmedFaults(parseFaults(env.LFA_FAULTS!));
  for (const e of journaled) {
    if (e.phase === "fault") faults.fired(e.data.point, e.data.kind);
    else if (e.phase === "recovery") faults.reached(e.data.level);
  }
  return faults;
}) satisfies typeof LoadFaults;
