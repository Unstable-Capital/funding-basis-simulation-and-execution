/**
 * Public account association for opaque Hyperliquid keys. This metadata deliberately lives outside the frozen
 * ActionKey/signed-payload schemas. It never changes the signed bytes. Older binaries ignore it and must not be
 * used to rotate this journal's account or signer.
 */
import { createHash } from "node:crypto";
import { createL1ActionHash } from "@nktkas/hyperliquid/signing";
import { isAddress, recoverTypedDataAddress, zeroAddress } from "viem";
import { EpisodeLog } from "../engine/episode.ts";
import type { ActionKey, SignedHlAction } from "../engine/types.ts";
import type { HlIdentity } from "../perp/keyed.ts";
import { Journal } from "./journal.ts";

export const HL_IDENTITY_KIND = "hlIdentity";
export const HL_KEY_IDENTITY_KIND = "hlKeyIdentity";
const BINDING_ID = "hl-identity-v1";
export type HlJournalKey = Extract<ActionKey, { kind: "hlOrder" | "hlMargin" | "hlLeverage" }>;
export const isHlJournalKey = (k: ActionKey): k is HlJournalKey => k.kind === "hlOrder" || k.kind === "hlMargin" || k.kind === "hlLeverage";

function normalized(i: HlIdentity): HlIdentity {
  if ((i.network !== "mainnet" && i.network !== "testnet") || !isAddress(i.account) || !isAddress(i.signer)) throw new Error("invalid Hyperliquid journal identity");
  return { network: i.network, account: i.account.toLowerCase() as HlIdentity["account"], signer: i.signer.toLowerCase() as HlIdentity["signer"] };
}

const equal = (a: HlIdentity, b: HlIdentity) => a.network === b.network && a.account === b.account && a.signer === b.signer;
const migration = () => new Error("Hyperliquid journal identity is unproven: legacy API-wallet or unsigned keys require explicit account-association migration evidence (migration is not implemented); restore the original credentials and retain all keys and nonce reservations. Read-only inspection remains available");

/** An immutable association, if present; malformed/conflicting metadata fails closed. */
export function storedHlIdentity(journal: Journal): HlIdentity | undefined {
  const bindings = journal.actions(HL_IDENTITY_KIND);
  if (bindings.length === 0) return undefined;
  if (bindings.length !== 1 || bindings[0]!.id !== BINDING_ID || !bindings[0]!.done || bindings[0]!.steps.length !== 1 || bindings[0]!.data.version !== 1) throw new Error("invalid Hyperliquid journal identity metadata");
  return normalized(bindings[0]!.data as unknown as HlIdentity);
}

/** Refuse changed credentials before any recovery/read targeting a different account. */
export function assertHlIdentity(journal: Journal, identity: HlIdentity): HlIdentity | undefined {
  const current = normalized(identity);
  const stored = storedHlIdentity(journal);
  if (stored && !equal(stored, current)) throw new Error(`Hyperliquid journal identity mismatch: restore the original ${stored.network} account ${stored.account} and signer ${stored.signer}; account/signer rotation is refused`);
  return stored;
}

/** Recover exactly the SDK's L1 phantom-agent signature, without canonicalizing/reordering the opaque action. */
export async function ownerSigned(key: HlJournalKey, identity: HlIdentity): Promise<boolean> {
  if (identity.account !== identity.signer || !key.signed) return false;
  const signed: SignedHlAction = key.signed;
  // Only this trader's direct-account action forms are understood. Unknown fields may carry an effective target
  // (vault/subaccount/multisig): recovering an owner signature alone does not prove the action acted on that owner.
  const fields = key.kind === "hlOrder" ? ["type", "orders", "grouping"] : key.kind === "hlMargin" ? ["type", "asset", "isBuy", "ntli"] : ["type", "asset", "isCross", "leverage"];
  const type = key.kind === "hlOrder" ? "order" : key.kind === "hlMargin" ? "updateIsolatedMargin" : "updateLeverage";
  if (signed.action.type !== type || Object.keys(signed.action).some((f) => !fields.includes(f)) || fields.some((f) => !(f in signed.action))) return false;
  if ((signed as SignedHlAction & { vaultAddress?: unknown }).vaultAddress != null) return false;
  if (key.kind === "hlOrder") {
    const orders = signed.action.orders;
    if (signed.action.grouping !== "na" || !Array.isArray(orders) || orders.length !== 1 || !orders[0] || typeof orders[0] !== "object" || Object.keys(orders[0]).some(f => !["a", "b", "p", "s", "r", "t", "c"].includes(f))) return false;
    const order = orders[0] as Record<string, unknown>;
    const t = order.t as { limit?: { tif?: unknown } } | undefined;
    if (!Number.isInteger(order.a) || (order.a as number) < 0 || order.b !== (key.side === "buy") || order.s !== key.size || typeof order.p !== "string" || order.r !== key.reduceOnly || order.c !== key.cloid || signed.expiresAfter !== key.expiresAfter || !t || Object.keys(t).length !== 1 || !t.limit || Object.keys(t.limit).length !== 1 || t.limit.tif !== "Ioc") return false;
  } else if (!Number.isInteger(signed.action.asset) || (signed.action.asset as number) < 0 || (key.kind === "hlMargin"
    ? signed.action.isBuy !== false || signed.action.ntli !== Math.round(key.usd * 1e6)
    : signed.action.isCross !== false || signed.action.leverage !== key.leverage)) {
    return false;
  }
  try {
    const signer = await recoverTypedDataAddress({
      domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: zeroAddress },
      types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
      primaryType: "Agent",
      message: { source: identity.network === "testnet" ? "b" : "a", connectionId: createL1ActionHash(signed) },
      signature: { r: signed.signature.r, s: signed.signature.s, v: BigInt(signed.signature.v) },
    });
    return signer.toLowerCase() === identity.signer;
  } catch { return false; }
}

/**
 * Enroll only at a verified flat/no-open-key transition, or from owner-signed legacy history proving account AND
 * network. An API signer proves its own nonce lane, not its historical owner, so it cannot enroll legacy keys.
 * flat is supplied only by the venue's startup wiring; recovery can never guess flat from missing evidence.
 */
export async function ensureHlIdentity(journal: Journal, identity: HlIdentity, flat?: () => Promise<boolean>): Promise<HlIdentity> {
  const current = normalized(identity);
  if (assertHlIdentity(journal, current)) return current;
  const log = new EpisodeLog(journal);
  const episodes = log.ids().map((id) => log.load(id));
  const open = episodes.flatMap((e) => e.open.map((o) => o.key));
  const hl = episodes.flatMap((e) => e.steps.flatMap((s) => s.intents.map((i) => i.key))).filter(isHlJournalKey);
  let basis: string;
  if (hl.length > 0 && (await Promise.all(hl.map((k) => ownerSigned(k, current)))).every(Boolean)) {
    basis = "legacy-owner-signatures";
  } else if (open.length === 0 && !journal.open().some((a) => a.kind !== "episode") && flat && await flat()) {
    basis = "flat-no-open-keys";
  } else {
    throw migration();
  }
  // A concurrent call may have enrolled while a read/signature check was awaited. Journal has one writer, and the
  // immutable final action prevents a second association from replacing it.
  if (!assertHlIdentity(journal, current)) journal.end(BINDING_ID, HL_IDENTITY_KIND, "bound", { version: 1, ...current, basis });
  return current;
}

/** Normalize only the unsigned envelope's field order: schema replay may reorder it. Opaque action order is kept. */
const digest = (key: HlJournalKey) => {
  const signed = key.signed && { action: key.signed.action, nonce: key.signed.nonce, expiresAfter: key.signed.expiresAfter, signature: { r: key.signed.signature.r, s: key.signed.signature.s, v: key.signed.signature.v } };
  const fields = key.kind === "hlOrder" ? { cloid: key.cloid, expiresAfter: key.expiresAfter, side: key.side, size: key.size, reduceOnly: key.reduceOnly }
    : key.kind === "hlMargin" ? { usd: key.usd, pre: { rawMargin: key.pre.rawMargin } } : { leverage: key.leverage, pre: { leverage: key.pre.leverage } };
  return createHash("sha256").update(JSON.stringify({ kind: key.kind, ...fields, signed })).digest("hex");
};

/** Write-ahead association for a NEW key, fsynced before its intent and external send. Orphan metadata is harmless. */
export function recordHlKeyIdentity(journal: Journal, identity: HlIdentity, key: HlJournalKey): void {
  const current = normalized(identity);
  if (!assertHlIdentity(journal, current)) throw migration();
  const keyDigest = digest(key);
  const id = `hl-key-v1-${keyDigest}`;
  const prior = journal.action(id);
  if (prior) {
    if (prior.kind !== HL_KEY_IDENTITY_KIND || prior.steps.length !== 1 || !prior.done || prior.data.version !== 1 || prior.data.keyDigest !== keyDigest || !equal(normalized(prior.data as unknown as HlIdentity), current)) throw new Error("invalid Hyperliquid key identity metadata");
    return;
  }
  journal.end(id, HL_KEY_IDENTITY_KIND, "bound", { version: 1, ...current, keyDigest });
}

/** Guard every status/fence/resubmit/settlement, including manual resolution, before any key can be erased. */
export async function checkHlKeyIdentity(journal: Journal, identity: HlIdentity, key: HlJournalKey): Promise<void> {
  const current = await ensureHlIdentity(journal, identity);
  const keyDigest = digest(key);
  const prior = journal.action(`hl-key-v1-${keyDigest}`);
  if (prior) {
    // Validates stored evidence without changing it.
    recordHlKeyIdentity(journal, current, key);
    return;
  }
  if (!(await ownerSigned(key, current))) throw migration();
  // Persist proven legacy association before touching the venue; no new action or signed bytes are created.
  recordHlKeyIdentity(journal, current, key);
}
