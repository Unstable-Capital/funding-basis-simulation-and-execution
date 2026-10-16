import type { BaseTxKey } from "../../src/chain/txlane.ts";
import { configHash, EPISODE_KIND, episodeEntrySchema, episodeStep, type ActionKey, type KnownSettlement, type LegState, type Staged } from "../../src/engine/types.ts";
import type { Step } from "../../src/rebalance/policy.ts";
import { Journal, type JournalEntry } from "../../src/state/journal.ts";

/** A simulated crash: thrown at a chosen point, after which a test "restarts" from the journal. */
export class Crash extends Error {}

const PLANNED = {
  goal: { kind: "run" },
  fingerprint: "test",
  plan: { kind: "recentre", steps: [{ kind: "borrow", usd: 10 }], reason: "test" },
  config: {},
  configHash: configHash({}),
  staged: { chainUsd: 0, hlUsd: 0 },
};

/** Append an episode step and check it against the frozen episode schema. */
export function append(journal: Journal, id: string, step: string, data: Record<string, unknown>): JournalEntry {
  const e = journal.append(id, EPISODE_KIND, step, data);
  episodeEntrySchema.parse(e);
  return e;
}

/** A step's phases in the episode journal (engine/types.ts STEP_PHASES). */
export type StepPhase = "intent" | "settled" | "done" | "failed" | "fault";

/** One step's journal entries of one phase (`step:<i>:<phase>`), in order. */
export function entries(journal: Journal, episode: string, phase: StepPhase, step: number): JournalEntry[] {
  return journal.action(episode)?.steps.filter((e) => e.step === episodeStep(phase, step)) ?? [];
}

/** How a key is told apart from the step's other keys: a tx by its hash, an order by its cloid, a signed move by its nonce. */
export const keyId = (k: ActionKey): string => {
  switch (k.kind) {
    case "baseTx":
      return k.hash;
    case "hlOrder":
      return `hlOrder:${k.cloid}`;
    case "hlMargin":
    case "hlLeverage":
      return `${k.kind}:${k.signed.nonce}`;
    case "bridge":
      return `bridge:${k.stepKey}:${k.direction}:${k.usd}`;
  }
};

/** What each intent journals besides its key. */
export interface IntentData {
  target: Step;
  attempt: number;
  pre: LegState;
  expectedPost: LegState;
  staged: Staged;
}

export interface RecorderOptions<K extends ActionKey> {
  episode?: string;
  step?: number;
  urgent?: boolean;
  /** Default: a borrow of 10 at attempt 0, nothing compared, nothing staged. */
  intent?: IntentData;
  crashAfterRecord?: (k: K) => boolean;
  crashAfterSettled?: (k: K) => boolean;
  /** What a crash throws; default Crash. */
  crash?: (after: "record" | "settled", k: K) => Error;
}

/**
 * What the engine's ActionContext does with keys (P5d builds the real one), for one step of one episode: `record`
 * journals `step:<i>:intent` before the action and refuses a key while another is open (a cancel beside open txs
 * excepted); `settled` journals `step:<i>:settled` once per intent (a key recorded again, as a bridge key across
 * attempts, settles its open intent first). State lives only in the journal, so a recorder made again on a reopened
 * journal continues where a crashed one stopped. `crashAfterRecord` / `crashAfterSettled` throw right after the
 * journal write, as a process killed there.
 */
export function keyRecorder<K extends ActionKey = BaseTxKey>(journal: Journal, o: RecorderOptions<K> = {}) {
  const episode = o.episode ?? Journal.newId(EPISODE_KIND);
  const step = o.step ?? 0;
  const intent: IntentData = o.intent ?? { target: { kind: "borrow", usd: 10 }, attempt: 0, pre: {}, expectedPost: {}, staged: { chainUsd: 0, hlUsd: 0 } };
  const crash = o.crash ?? ((after, k) => new Crash(`crash after ${after === "record" ? "recording" : "settling"} ${keyId(k)}`));
  if (!journal.action(episode)) append(journal, episode, "planned", PLANNED);
  const keys = () => entries(journal, episode, "intent", step).map((e) => e.data.key as K);
  const settledIntents = () => new Set(entries(journal, episode, "settled", step).map((e) => e.data.intent as number));
  const open = () => keys().filter((_, i) => !settledIntents().has(i));
  return {
    episode,
    step,
    urgent: o.urgent ?? false,
    record(key: ActionKey) {
      const others = open();
      // A cancel goes beside the step's open txs: of the open tx, a further one at its nonce, or one clearing a lower
      // journaled nonce that blocks it (TxLane unblock).
      const cancel = key.kind === "baseTx" && key.cancelOf !== undefined;
      if (others.length > 0 && !(cancel && others.every((k) => k.kind === "baseTx"))) throw new Error(`step ${step} has an open key ${keyId(others[0]!)}`);
      append(journal, episode, episodeStep("intent", step), { ...intent, key });
      if (o.crashAfterRecord?.(key as K)) throw crash("record", key as K);
    },
    settled(key: ActionKey, s: KnownSettlement) {
      const done = settledIntents();
      const match = keys().flatMap((k, i) => (keyId(k) === keyId(key) ? [i] : []));
      const i = match.find((x) => !done.has(x)) ?? match[0];
      if (i === undefined) throw new Error(`settled for a key never recorded: ${keyId(key)}`);
      if (done.has(i)) throw new Error(`intent ${i} (${keyId(key)}) settled twice`);
      append(journal, episode, episodeStep("settled", step), { intent: i, by: "engine", ...s });
      if (o.crashAfterSettled?.(key as K)) throw crash("settled", key as K);
    },
    keys,
    open,
    /** Each key's settlement, by keyId (a tx's: its hash). */
    settlements(): Map<string, KnownSettlement> {
      const ks = keys();
      return new Map(entries(journal, episode, "settled", step).map((e) => [keyId(ks[e.data.intent as number]!), { status: e.data.status, note: e.data.note, ...(e.data.block !== undefined ? { block: e.data.block } : {}) } as KnownSettlement]));
    },
  };
}
export type KeyRecorder = ReturnType<typeof keyRecorder<BaseTxKey>>;
