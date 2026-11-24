/** Numeric, market-bound threshold profiles for an operator's long-running execution test. */
import { createHash } from "node:crypto";
import { constants, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { parseConfig } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import type { Journal } from "../state/journal.ts";

const side = z.strictObject({ trigger: z.number().finite().gt(0).lt(1), gap: z.number().finite().gt(0).lt(1) });
export const thresholdProfileSchema = z.strictObject({
  version: z.literal(1),
  market: z.string().min(1),
  lending: side.optional(),
  perp: side.optional(),
});
export type ThresholdProfile = z.infer<typeof thresholdProfileSchema>;

/** All omitted settings, including explicit emergency levels, come from the ordinary configuration. */
export function applyThresholdProfile(base: Config, input: unknown): Config {
  const p = thresholdProfileSchema.parse(input);
  if (p.market !== base.strategy.market) throw new Error("threshold profile market does not match strategy.market");
  // Parsed configurations contain derived fields that the input schema intentionally rejects.
  const { rebalance: _derived, ...raw } = structuredClone(base);
  const markets = Object.fromEntries(Object.entries(raw.markets).map(([id, m]) => {
    const { target: _lendingTarget, ...lending } = m.rebalance.lending;
    const { target: _perpTarget, ...perp } = m.rebalance.perp;
    return [id, { ...m, rebalance: { ...m.rebalance,
      lending: { ...lending, ...(id === p.market && p.lending) },
      perp: { ...perp, ...(id === p.market && p.perp) },
    } }];
  }));
  return parseConfig({ ...raw, markets });
}

/** Read one bounded regular file; never accept price, balance, emergency, fee or execution overrides. */
export function readThresholdBytes(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 4096) throw new Error("threshold profile must be a regular JSON file of at most 4096 bytes");
    const buffer = Buffer.alloc(4097);
    let length = 0;
    while (length < buffer.length) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
    }
    const bytes = buffer.subarray(0, length);
    if (bytes.byteLength > 4096) throw new Error("threshold profile exceeds 4096 bytes");
    return bytes;
  } finally { closeSync(fd); }
}

export function readThresholdProfile(path: string, base: Config, expectedSha256?: string): { config: Config; profile: ThresholdProfile; sha256: string } {
    const bytes = readThresholdBytes(path);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (expectedSha256 !== undefined && sha256 !== expectedSha256) throw new Error("threshold profile SHA-256 differs from the pinned profile");
    let input: unknown;
    try { input = JSON.parse(bytes.toString("utf8")); }
    catch { throw new Error("threshold profile is not valid JSON"); }
    const parsed = thresholdProfileSchema.safeParse(input);
    if (!parsed.success) throw new Error("invalid threshold profile: expected version, market and optional lending/perp {trigger, gap}");
    return { config: applyThresholdProfile(base, parsed.data), profile: parsed.data, sha256 };
}

export function thresholdDelay(value: string | undefined, hasProfile: boolean): number {
  if (value !== undefined && !hasProfile) throw new Error("--threshold-after requires --thresholds");
  const seconds = value === undefined ? 0 : Number(value);
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > 604800 || value?.trim() === "")
    throw new Error("--threshold-after must be seconds between 0 and 604800");
  return seconds;
}

const activationSchema = z.strictObject({
  version: z.literal(1), baselineHash: z.string().regex(/^[a-f0-9]{64}$/),
  profileHash: z.string().regex(/^[a-f0-9]{64}$/), active: z.boolean(), dueAtMs: z.number().int().nonnegative().safe(),
});
type Activation = z.infer<typeof activationSchema>;

/** The journal's writer owns this checkpoint. A restart never silently repeats a delayed baseline→profile cycle. */
export class ThresholdActivation {
  private readonly id: string;
  private state?: Activation;
  constructor(private readonly journal: Journal, path: string, private baselineHash: string, private profileHash: string) {
    this.id = `threshold-profile-${createHash("sha256").update(resolve(path)).digest("hex")}`;
    const prior = journal.action(this.id);
    if (prior) {
      if (prior.kind !== "threshold-profile" || !prior.steps.length) throw new Error("invalid threshold activation checkpoint");
      this.state = activationSchema.parse(prior.steps.at(-1)!.data);
      if (this.state.baselineHash !== baselineHash || this.state.profileHash !== profileHash)
        throw new Error("threshold configuration differs from its restart checkpoint; restore the recorded profile/config before resuming (use a new profile path for a separate run)");
    }
  }
  get active(): boolean { return this.state?.active ?? false; }

  /** Start the clock only once the daemon is ready. Downtime counts toward an already armed delay. */
  arm(seconds: number, now: number): number | undefined {
    if (!this.state) this.save({ version: 1, baselineHash: this.baselineHash, profileHash: this.profileHash,
      active: false, dueAtMs: now + Math.ceil(seconds * 1000) });
    return this.state!.active ? undefined : Math.max(0, this.state!.dueAtMs - now);
  }

  /** Called by beforeTick, after a config was built but before any engine action under it. Failure stops the daemon. */
  applied(active: boolean, baselineHash: string, profileHash: string): void {
    if (!this.state) throw new Error("threshold activation was not armed");
    const next = { ...this.state, active, baselineHash, profileHash };
    if (JSON.stringify(next) !== JSON.stringify(this.state)) this.save(next);
    this.baselineHash = baselineHash;
    this.profileHash = profileHash;
  }
  private save(next: Activation): void {
    const parsed = activationSchema.parse(next);
    this.journal.append(this.id, "threshold-profile", "checkpoint", parsed);
    this.state = parsed;
  }
}
