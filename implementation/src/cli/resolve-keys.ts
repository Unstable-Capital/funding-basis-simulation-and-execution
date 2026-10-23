/**
 * `lfa resolve` (SERVICE-PLAN decision 5, L5): the operator's settlement of an action key the engine could not settle
 * itself (an outcome unknown: Hyperliquid unreachable past a horizon, an ambiguous margin move, a transfer marked
 * CHECK MANUALLY). Without a flag it lists every open key (Episode.open, by keyRef `<episode>:<step>:<intent>`) with
 * what it is and the exact commands; `--applied|--none <ref> --note <why>` journals `step:<i>:settled {by: "operator"}`
 * for it. The engine then goes on: a halted episode with no key left open ends `aborted` on its next tick.
 *
 * Refused where the venue contradicts the operator, so that a settlement never leaves a gap or a double:
 * - a Base tx by TxLane's own lookup (chain/txlane.ts lookupNonce: on one endpoint, the nonce NONCE_DEPTH blocks deep
 *   and the receipts of every journaled transaction at it, the key's cancels and the bridge's included, a used nonce
 *   with none of ours asked again FOREIGN_RECHECKS times): `--none` only once its nonce is used on chain (resolved
 *   while still free, it leaves a gap the next transaction queues behind) and the key's own transaction did not mine
 *   successfully; `--applied` only with that receipt. Either way the settlement carries the block that showed it (the
 *   receipt's, or the one whose nonce count settled it), so the next reads pin at it;
 * - an HL order, margin or leverage key `--none` only past its settle horizon (hlSettleAt: until then it may still be
 *   placed or land);
 * - a bridge key by the transfer the actions adopt for it (exec/actions.ts transferOfIntent: the first of its route,
 *   direction and amount journaled after its intent): `--none` only while that one moved nothing (transferSettlement
 *   none: none journaled, or one that failed before its burn); `--applied` names it.
 */
import { recoverTransactionAddress, type PublicClient, type TransactionSerialized } from "viem";
import type { BridgeNetwork, EvmChain } from "../bridge/addresses.ts";
import type { StandIn } from "../bridge/types.ts";
import { NonceAllocator } from "../chain/nonce.ts";
import type { PinnedReader } from "../chain/rpc.ts";
import { lookupNonce, NONCE_DEPTH, nonceSettlement } from "../chain/txlane.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { EPISODE_KIND, hlSettleAt, keyRef, type ActionKey, type KnownSettlement, type OpenAction } from "../engine/types.ts";
import { transferOfIntent, transferSettlement } from "../exec/actions.ts";
import type { Journal } from "../state/journal.ts";
import type { HlIdentity } from "../perp/keyed.ts";
import { isPaperSignedAction } from "../perp/paper.ts";
import { checkHlKeyIdentity, HL_KEY_IDENTITY_KIND, storedHlIdentity } from "../state/hl-identity.ts";
import { sleep } from "../time.ts";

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
  /** CLI writers require the selected real account/signer; stand-in tests may omit this guard. */
  hlIdentity?: HlIdentity;
  requireHlIdentity?: boolean;
  /**
   * The chain the Base txs are on (the market's): `reader` a PinnedReader over its RPCs (each endpoint its own client:
   * the nonce and the receipts are read on one), `client` its chain id for the journal's transactions, `chain` the
   * bridge chain whose journaled transactions share the account's nonces.
   */
  base?: { reader: PinnedReader; client: PublicClient; chain: EvmChain };
  /** The bridge whose transfers the journal's bridge keys adopt (the venue's route). */
  route?: { chain: string; network: BridgeNetwork | StandIn };
  now?: () => number;
  /** The pause between FOREIGN_RECHECKS (a test's simulated one). */
  sleep?: (ms: number) => Promise<void>;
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
      if (!c.base) throw new Error("settling a Base tx needs the chain (its nonce and receipts are checked)");
      const sender = await recoverTransactionAddress({ serializedTransaction: k.raw as TransactionSerialized });
      const nonces = new NonceAllocator({ client: c.base.client, account: sender, journal, bridge: { chain: c.base.chain, network: "mainnet" } });
      const seen = await lookupNonce({ reader: c.base.reader, nonces, sleep: c.sleep ?? sleep }, k);
      if (!seen) {
        if (status === "applied") throw new Error(`${k.hash} has no receipt on chain: it did not apply (yet), and its nonce ${k.nonce} is still unused; settle it once the nonce is used (the engine cancels past the deadline)`);
        throw new Error(
          `nonce ${k.nonce} of ${sender} is still unused on chain (${NONCE_DEPTH} blocks deep): settled none now it would leave a gap every later transaction queues behind; wait until it is used (the engine cancels past the deadline) or broadcast its bytes`,
        );
      }
      const s = nonceSettlement(k, seen);
      // The block that showed it: the receipt's, or the one whose nonce count settled it (the next reads pin there).
      const block = Number(seen.mined?.receipt.blockNumber ?? (seen.head > NONCE_DEPTH ? seen.head - NONCE_DEPTH : 0n));
      if (s.status === "applied" && status === "none") throw new Error(`${k.hash} mined successfully in block ${block}: it applied (${s.note}); use --applied`);
      if (s.status === "none" && status === "applied") throw new Error(`${k.hash} did not apply: ${s.note}; use --none`);
      return { status, note: `${note} (${s.note})`, block };
    }
    case "hlOrder":
    case "hlMargin":
    case "hlLeverage": {
      const paper = !storedHlIdentity(journal) && journal.actions(HL_KEY_IDENTITY_KIND).length === 0 && isPaperSignedAction(k.signed);
      if (c.requireHlIdentity && !c.hlIdentity && !paper) throw new Error("Hyperliquid resolution requires the original account and signer identity; unproven legacy keys require explicit account-association migration evidence. Read-only inspection remains available");
      const expiresAfter = k.kind === "hlOrder" ? k.expiresAfter : k.signed.expiresAfter;
      if (status === "none" && now < hlSettleAt(expiresAfter)) {
        throw new Error(`${describeKey(k)} may still land until ${new Date(hlSettleAt(expiresAfter)).toISOString()} (its settle horizon); settle it none after that`);
      }
      if (c.hlIdentity && !paper) await checkHlKeyIdentity(journal, c.hlIdentity, k);
      return { status, note };
    }
    case "bridge": {
      if (!c.route) throw new Error("settling a bridge key needs the venue's bridge route (whose transfers it adopts)");
      const intent = journal.action(o.episode)?.steps.filter((e) => e.kind === EPISODE_KIND && e.step === `step:${o.step}:intent`)[o.intent];
      if (!intent) throw new Error(`intent ${o.intent} of ${o.episode}:${o.step} is not in the journal`);
      const t = transferOfIntent(journal, c.route, intent);
      if (status === "none") {
        if (t && transferSettlement(t).status !== "none") throw new Error(`transfer ${t.id} (${t.status}) was journaled for this key after its intent: it moved funds, so the key applied; use --applied`);
        return { status, note };
      }
      if (!t) throw new Error(`no ${k.direction} transfer of ${k.usd} USDC was journaled after this key's intent: nothing to apply; --none`);
      if (transferSettlement(t).status === "none") throw new Error(`transfer ${t.id} failed before its burn: nothing moved, nothing to apply; --none`);
      return { status, note, transferId: t.id };
    }
  }
}
