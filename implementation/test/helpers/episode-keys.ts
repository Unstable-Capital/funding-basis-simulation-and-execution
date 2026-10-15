import type { Hex } from "viem";
import { configHash, EPISODE_KIND, episodeEntrySchema, episodeStep, type ActionKey, type KnownSettlement } from "../../src/engine/types.ts";
import { Journal, type JournalEntry } from "../../src/state/journal.ts";

export type BaseTxKey = Extract<ActionKey, { kind: "baseTx" }>;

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

/** Append a step and check it against the frozen episode schema. */
function append(journal: Journal, id: string, step: string, data: Record<string, unknown>): JournalEntry {
  const e = journal.append(id, EPISODE_KIND, step, data);
  episodeEntrySchema.parse(e);
  return e;
}

/**
 * What the engine's ActionContext does with keys (P5d builds the real one), for one step of one episode: `record`
 * journals `step:<i>:intent` before the action and refuses a key while another is open (a cancel of the open tx
 * excepted); `settled` journals `step:<i>:settled` once per intent. State lives only in the journal, so a recorder
 * made again on a reopened journal continues where a crashed one stopped. `crashAfterRecord` / `crashAfterSettled`
 * throw Crash right after the journal write, as a process killed there.
 */
export function keyRecorder(
  journal: Journal,
  o: { episode?: string; step?: number; urgent?: boolean; crashAfterRecord?: (k: BaseTxKey) => boolean; crashAfterSettled?: (k: BaseTxKey) => boolean } = {},
) {
  const episode = o.episode ?? Journal.newId(EPISODE_KIND);
  const step = o.step ?? 0;
  if (!journal.action(episode)) append(journal, episode, "planned", PLANNED);
  const entries = (phase: "intent" | "settled") => journal.action(episode)!.steps.filter((e) => e.step === episodeStep(phase, step));
  const keys = () => entries("intent").map((e) => e.data.key as BaseTxKey);
  const settledIntents = () => new Set(entries("settled").map((e) => e.data.intent as number));
  const open = () => keys().filter((_, i) => !settledIntents().has(i));
  return {
    episode,
    step,
    urgent: o.urgent ?? false,
    record(key: ActionKey) {
      if (key.kind !== "baseTx") throw new Error(`unexpected key ${key.kind}`);
      const others = open();
      if (others.length > 0 && !(key.cancelOf && others.every((k) => k.hash === key.cancelOf))) throw new Error(`step ${step} has an open key ${others[0]!.hash}`);
      append(journal, episode, episodeStep("intent", step), {
        target: { kind: "borrow", usd: 10 },
        attempt: 0,
        pre: {},
        expectedPost: {},
        key,
        staged: { chainUsd: 0, hlUsd: 0 },
      });
      if (o.crashAfterRecord?.(key)) throw new Crash(`crash after recording ${key.hash}`);
    },
    settled(key: ActionKey, s: KnownSettlement) {
      if (key.kind !== "baseTx") throw new Error(`unexpected key ${key.kind}`);
      const intent = keys().findIndex((k) => k.hash === key.hash);
      if (intent < 0) throw new Error(`settled for a key never recorded: ${key.hash}`);
      if (settledIntents().has(intent)) throw new Error(`intent ${intent} (${key.hash}) settled twice`);
      append(journal, episode, episodeStep("settled", step), { intent, by: "engine", ...s });
      if (o.crashAfterSettled?.(key)) throw new Crash(`crash after settling ${key.hash}`);
    },
    keys,
    open,
    /** Each key's settlement, by hash. */
    settlements(): Map<Hex, KnownSettlement> {
      const ks = keys();
      return new Map(entries("settled").map((e) => [ks[e.data.intent as number]!.hash, { status: e.data.status, note: e.data.note, ...(e.data.block !== undefined ? { block: e.data.block } : {}) } as KnownSettlement]));
    },
  };
}
export type KeyRecorder = ReturnType<typeof keyRecorder>;
