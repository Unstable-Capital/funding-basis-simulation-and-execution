/** Optional historical credit evidence for the funded pilot. Never used by the trading engine's admission/settlement rules. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import type { JournalAction } from "../state/journal.ts";

const hex = z.string().regex(/^0x[0-9a-f]{64}$/), digest = z.string().regex(/^[0-9a-f]{64}$/);
const common = { bridge: z.string().min(1).max(180), rowsSha256: digest, destinationTx: hex, blockHash: hex, block: z.number().int().positive().safe(),
  messageNonce: hex, creditedUsdcUnits: z.string().regex(/^[1-9][0-9]{0,77}$/) };
const credit = z.discriminatedUnion("direction", [
  z.object({ ...common, direction: z.literal("fromHyperCore"), finalizedBlock: z.number().int().positive().safe(), finalizedBlockHash: hex }).strict(),
  z.object({ ...common, direction: z.literal("toHyperCore"), ledgerHash: hex, ledgerUtcMs: z.number().int().positive().safe() }).strict(),
]);
export type HistoricalNavCredit = z.infer<typeof credit>;
const artifact = z.object({ kind: z.literal("lfa-historical-nav-credits.v3"), account: z.string().regex(/^0x[0-9a-f]{40}$/),
  network: z.literal("mainnet"), throughSeq: z.number().int().nonnegative().safe(), examined: z.number().int().nonnegative(), checked: z.number().int().nonnegative(), reused: z.number().int().nonnegative(), unprovedEligible: z.number().int().nonnegative(),
  resumeAfterSeq: z.number().int().nonnegative().safe(), ambiguousRows: z.array(digest).max(100_000), credits: z.array(credit).max(100_000) }).strict();
export type HistoricalNavCredits = z.infer<typeof artifact>;
export const navRowsHash = (a: JournalAction) => createHash("sha256").update(JSON.stringify(a.steps)).digest("hex");

/** Commit to the complete bridge inventory seen before a fresh NAV read. A changed row changes the digest. */
export function navInventoryHash(bridges: readonly JournalAction[]): string {
  const h = createHash("sha256");
  for (const b of bridges) h.update(navRowsHash(b));
  return h.digest("hex");
}

export function matchesNavCredit(p: HistoricalNavCredit, a: JournalAction, owner: string, cutoff: number): boolean {
  const d = a.data;
  return a.kind === "bridge" && a.done && a.step === "arrived" && a.steps.at(-1)!.seq <= cutoff && a.id === p.bridge &&
    d.network === "mainnet" && d.chain === "base" && typeof d.recipient === "string" && d.recipient.toLowerCase() === owner &&
    d.direction === p.direction && d.route === (p.direction === "toHyperCore" ? "cctp-fast" : "cctp-withdraw") &&
    d.messageNonce === p.messageNonce && d.destinationTx === p.destinationTx &&
    (p.direction !== "fromHyperCore" || p.finalizedBlock >= p.block && (p.finalizedBlock !== p.block || p.finalizedBlockHash === p.blockHash)) &&
    [d.amount, d.fee, d.feeExecuted].every(n => typeof n === "string" && /^(0|[1-9][0-9]{0,77})$/.test(n)) &&
    BigInt(String(d.feeExecuted)) <= BigInt(String(d.fee)) && BigInt(String(d.amount)) - BigInt(String(d.feeExecuted)) === BigInt(p.creditedUsdcUnits) &&
    p.rowsSha256 === navRowsHash(a);
}

export function uniqueCredits(proofs: HistoricalNavCredit[]): HistoricalNavCredit[] {
  const keys = (p: HistoricalNavCredit) => [p.bridge, p.destinationTx, p.messageNonce, ...(p.direction === "toHyperCore" ? [p.ledgerHash] : [])];
  const counts = new Map<string, number>();
  for (const p of proofs) for (const k of keys(p)) counts.set(k, (counts.get(k) ?? 0) + 1);
  return proofs.filter(p => keys(p).every(k => counts.get(k) === 1));
}

/** The launcher pins the artifact's bytes. At use time also bind the unchanged complete bridge rows, direction and venue floor. */
export function readNavHistory(path: string | undefined, sha: string | undefined, account: string): HistoricalNavCredits | undefined {
  try {
    if (!path || !sha || !digest.safeParse(sha).success) return;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size < 1 || st.size > (64 << 20) || st.uid !== (process.getuid?.() ?? st.uid) || (st.mode & 0o022) !== 0) return;
      bytes = Buffer.alloc(st.size);
      if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length || fstatSync(fd).size !== bytes.length) return;
    } finally { closeSync(fd); }
    if (createHash("sha256").update(bytes).digest("hex") !== sha) return;
    return parseNavHistory(JSON.parse(bytes.toString()), account);
  } catch { return; }
}

export function parseNavHistory(value: unknown, account: string): HistoricalNavCredits | undefined {
  const parsed = artifact.safeParse(value);
  if (!parsed.success) return;
  const h = parsed.data;
  if (h.account !== account.toLowerCase() || h.credits.length > h.examined || h.reused > h.credits.length || h.checked > 128 ||
    h.unprovedEligible > h.examined - h.credits.length || uniqueCredits(h.credits).length !== h.credits.length) return;
  const ambiguous = new Set(h.ambiguousRows);
  if (h.credits.some(p => ambiguous.has(p.rowsSha256))) return;
  return h;
}
