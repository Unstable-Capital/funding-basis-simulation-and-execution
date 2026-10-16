/**
 * `lfa resolve` (SERVICE-PLAN decision 5, L5): the operator's settlement of an action key the engine could not settle
 * itself (an outcome unknown: Hyperliquid unreachable past a horizon, an ambiguous margin move, a transfer marked
 * CHECK MANUALLY). Without a flag it lists every open key (Episode.open, by keyRef `<episode>:<step>:<intent>`) with
 * what it is and the exact commands; `--applied|--none <ref> --note <why>` journals `step:<i>:settled {by: "operator"}`
 * for it. The engine then goes on: a halted episode with no key left open ends `aborted` on its next tick.
 *
 * Refused where the venue contradicts the operator, so that a settlement never leaves a gap or a double:
 * - a Base tx `--none` only once its nonce is used on chain (resolved while still free, it leaves a gap the next
 *   transaction queues behind) and its own hash has no successful receipt; `--applied` only with that receipt (its
 *   block goes in the settlement, so the next reads pin at it);
 * - an HL order, margin or leverage key `--none` only past its settle horizon (hlSettleAt: until then it may still be
 *   placed or land);
 * - a bridge key `--none` only while no transfer of its direction and amount was journaled after its intent (one that
 *   moved funds applied); `--applied` names that transfer.
 */
import { parseUnits, recoverTransactionAddress, TransactionReceiptNotFoundError, type Address, type PublicClient, type TransactionSerialized } from "viem";
import { BRIDGE_KIND, transferFromJournal, transferOf, type StandIn, type Transfer } from "../bridge/types.ts";
import type { BridgeNetwork } from "../bridge/addresses.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { EPISODE_KIND, hlSettleAt, keyRef, type ActionKey, type KnownSettlement, type OpenAction } from "../engine/types.ts";
import type { Journal } from "../state/journal.ts";

/** One open key as `lfa resolve` lists it. */
export interface OpenKeyLine {
  ref: string;
  open: OpenAction;
  /** What it is, in a line. */
  what: string;
  /** The exact commands that settle it. */
  commands: string[];
}

/** What a key is, for the listing. */
export function describeKey(k: ActionKey): string {
  switch (k.kind) {
    case "baseTx":
      return `Base tx ${k.hash} at nonce ${k.nonce}${k.cancelOf ? ` (a cancel of ${k.cancelOf})` : ""}, deadline ${new Date(k.deadline).toISOString()}`;
    case "hlOrder":
      return `Hyperliquid ${k.reduceOnly ? "reduce-only " : ""}${k.side} of ${k.size} (cloid ${k.cloid}), settles by ${new Date(hlSettleAt(k.expiresAfter)).toISOString()}`;
    case "hlMargin":
      return `Hyperliquid margin move of ${k.usd} USDC (nonce ${k.signed.nonce}; rawMargin ${k.pre.rawMargin} before)`;
    case "hlLeverage":
      return `Hyperliquid leverage ${k.leverage}x (nonce ${k.signed.nonce}; ${k.pre.leverage}x before)`;
    case "bridge":
      return `bridge ${k.direction} of ${k.usd} USDC (step ${k.stepKey})`;
  }
}

/** Every open key of every episode, oldest first. */
export function listOpenKeys(journal: Journal): OpenKeyLine[] {
  const log = new EpisodeLog(journal);
  return log.ids().flatMap((id) =>
    log.load(id).open.map((o) => {
      const ref = keyRef(o);
      return { ref, open: o, what: describeKey(o.key), commands: [`lfa resolve --applied ${ref} --note "<what the venue shows>"`, `lfa resolve --none ${ref} --note "<what the venue shows>"`] };
    }),
  );
}

/** What resolve reads of the venues to check the operator's word. */
export interface ResolveChecks {
  /** The chain the Base txs are on (the market's), for the nonce and the receipt. */
  client?: PublicClient;
  /** The bridge whose transfers the journal's bridge keys adopt (the venue's route). */
  route?: { chain: string; network: BridgeNetwork | StandIn };
  now?: () => number;
}

/** `<episode>:<step>:<intent>`, the episode id itself holding colons-free text (Journal.newId). */
export function parseKeyRef(ref: string): { episode: string; step: number; intent: number } {
  const m = /^(.+):(\d+):(\d+)$/.exec(ref);
  if (!m) throw new Error(`"${ref}" is not <episode>:<step>:<intent> (as \`lfa resolve\` lists them)`);
  return { episode: m[1]!, step: Number(m[2]), intent: Number(m[3]) };
}

/**
 * Journal the operator's settlement of open key `ref` (see the module comment for the checks), returning it. Throws
 * without writing anything when the key is not open or the venue contradicts `status`.
 */
export async function resolveKey(journal: Journal, ref: string, status: KnownSettlement["status"], note: string, c: ResolveChecks = {}): Promise<KnownSettlement & { intent: number }> {
  if (!note.trim()) throw new Error("--note <why> is required: what the venue shows that settles it");
  const { episode, step, intent } = parseKeyRef(ref);
  const log = new EpisodeLog(journal);
  if (!journal.action(episode) || journal.action(episode)!.kind !== EPISODE_KIND) throw new Error(`no episode ${episode} in the journal`);
  const ep = log.load(episode);
  const open = ep.open.find((o) => o.step === step && o.intent === intent);
  if (!open) {
    const listed = ep.open.map(keyRef);
    throw new Error(`${ref} is not an open key${listed.length ? ` (open in ${episode}: ${listed.join(", ")})` : ` (${episode} has none open)`}`);
  }
  const by = `operator: ${note.trim()}`;
  const settled = await checked(journal, open, status, by, c);
  log.append(episode, "settled", { intent, by: "operator", ...settled }, step);
  return { ...settled, intent };
}

async function checked(journal: Journal, o: OpenAction, status: KnownSettlement["status"], note: string, c: ResolveChecks): Promise<KnownSettlement> {
  const k = o.key;
  const now = (c.now ?? Date.now)();
  switch (k.kind) {
    case "baseTx": {
      if (!c.client) throw new Error("settling a Base tx needs the chain (its nonce and receipt are checked)");
      const receipt = await c.client.getTransactionReceipt({ hash: k.hash }).catch((err: unknown) => {
        if (err instanceof TransactionReceiptNotFoundError) return undefined;
        throw err;
      });
      if (status === "applied") {
        if (receipt?.status !== "success") throw new Error(`${k.hash} has ${receipt ? "a reverted receipt" : "no receipt"} on chain: it did not apply${receipt ? "" : " (yet)"}; --none once its nonce ${k.nonce} is used by another transaction`);
        return { status, note, block: Number(receipt.blockNumber) };
      }
      if (receipt?.status === "success") throw new Error(`${k.hash} mined successfully in block ${receipt.blockNumber}: it applied; use --applied`);
      const sender = await recoverTransactionAddress({ serializedTransaction: k.raw as TransactionSerialized });
      const used = await c.client.getTransactionCount({ address: sender as Address, blockTag: "latest" });
      if (used <= k.nonce) {
        throw new Error(`nonce ${k.nonce} of ${sender} is still unused on chain (the next is ${used}): settled none now it would leave a gap every later transaction queues behind; wait until it is used (the engine cancels past the deadline) or broadcast its bytes`);
      }
      return { status, note: `${note} (nonce ${k.nonce} used on chain, no receipt of ours at it)` };
    }
    case "hlOrder":
    case "hlMargin":
    case "hlLeverage": {
      const expiresAfter = k.kind === "hlOrder" ? k.expiresAfter : k.signed.expiresAfter;
      if (status === "none" && now < hlSettleAt(expiresAfter)) {
        throw new Error(`${describeKey(k)} may still land until ${new Date(hlSettleAt(expiresAfter)).toISOString()} (its settle horizon); settle it none after that`);
      }
      return { status, note };
    }
    case "bridge": {
      const t = transferAfter(journal, o, c.route);
      if (status === "none") {
        if (t && !(t.status === "failed" && !t.sourceTx && !t.sourceMoved)) throw new Error(`transfer ${t.id} (${t.status}) was journaled for this key after its intent: it moved funds, so the key applied; use --applied`);
        return { status, note };
      }
      if (!t) throw new Error(`no ${k.direction} transfer of ${k.usd} USDC was journaled after this key's intent: nothing to apply; --none`);
      return { status, note, transferId: t.id };
    }
  }
}

/** The transfer the bridge key's intent started: the first of its direction and amount journaled after it (journal order). */
function transferAfter(journal: Journal, o: OpenAction, route?: ResolveChecks["route"]): Transfer | undefined {
  if (o.key.kind !== "bridge") return undefined;
  const key = o.key;
  const intents = journal.action(o.episode)?.steps.filter((e) => e.kind === EPISODE_KIND && e.step === `step:${o.step}:intent`) ?? [];
  const at = intents[o.intent]?.seq ?? Infinity;
  const amount = parseUnits(key.usd.toFixed(6), 6);
  const a = journal
    .actions(BRIDGE_KIND)
    .filter((x) => !route || transferOf(x, route.chain, route.network))
    .find((x) => x.steps[0]!.seq > at && transferFromJournal(x).direction === key.direction && transferFromJournal(x).amount === amount);
  return a && transferFromJournal(a);
}
