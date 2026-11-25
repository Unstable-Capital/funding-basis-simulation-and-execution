/** Optional historical credit evidence for the funded pilot. Never used by the trading engine's admission/settlement rules. */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import type { JournalAction } from "../state/journal.ts";

const hex = z.string().regex(/^0x[0-9a-f]{64}$/), digest = z.string().regex(/^[0-9a-f]{64}$/);
const common = { bridge: z.string().min(1).max(180), rowsSha256: digest, destinationTx: hex, blockHash: hex, block: z.number().int().positive().safe(),
  messageNonce: hex, creditedUsdcUnits: z.string().regex(/^[1-9][0-9]{0,77}$/) };
const credit = z.discriminatedUnion("direction", [
  z.object({ ...common, direction: z.literal("fromHyperCore") }).strict(),
  z.object({ ...common, direction: z.literal("toHyperCore"), ledgerHash: hex, ledgerUtcMs: z.number().int().positive().safe() }).strict(),
]);
export type HistoricalNavCredit = z.infer<typeof credit>;
const artifact = z.object({ kind: z.literal("lfa-historical-nav-credits.v1"), account: z.string().regex(/^0x[0-9a-f]{40}$/),
  network: z.literal("mainnet"), throughSeq: z.number().int().nonnegative().safe(), examined: z.number().int().nonnegative(), credits: z.array(credit).max(128) }).strict();
export type HistoricalNavCredits = z.infer<typeof artifact>;
export const navRowsHash = (a: JournalAction) => createHash("sha256").update(JSON.stringify(a.steps)).digest("hex");

export function uniqueCredits(proofs: HistoricalNavCredit[]): HistoricalNavCredit[] {
  const keys = (p: HistoricalNavCredit) => [p.bridge, p.destinationTx, p.messageNonce, ...(p.direction === "toHyperCore" ? [p.ledgerHash] : [])];
  const counts = new Map<string, number>();
  for (const p of proofs) for (const k of keys(p)) counts.set(k, (counts.get(k) ?? 0) + 1);
  return proofs.filter(p => keys(p).every(k => counts.get(k) === 1));
}

/** The launcher pins the artifact's bytes. At use time also bind the unchanged complete bridge rows, direction and venue floor. */
export function readNavHistory(path: string | undefined, sha: string | undefined, account: string): HistoricalNavCredits | undefined {
  try {
    if (!path || !sha || !digest.safeParse(sha).success || statSync(path).size > 256 * 1024) return;
    const bytes = readFileSync(path);
    if (createHash("sha256").update(bytes).digest("hex") !== sha) return;
    const h = artifact.parse(JSON.parse(bytes.toString()));
    if (h.account !== account.toLowerCase() || h.credits.length > h.examined || uniqueCredits(h.credits).length !== h.credits.length) return;
    return h;
  } catch { return; }
}
