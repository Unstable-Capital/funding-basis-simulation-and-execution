import { z } from "zod";
import type { JournalEntry } from "../state/journal.ts";

/** Terminal observation of an arrival retained as destination cash. It grants no transaction authority. */
export const ARRIVAL_CASH_KIND = "arrival-cash";
export const arrivalCashId = (arrivalSeq: number) => `arrival-cash:${arrivalSeq}`;
const units = z.number().int().safe().nonnegative();
const data = z.strictObject({
  version: z.literal(1), transferId: z.string().regex(/^[A-Za-z0-9_.:-]{1,180}$/),
  arrivalSeq: units.positive(), intentSeq: units.positive(), direction: z.enum(["toHyperCore", "fromHyperCore"]),
  configHash: z.string().regex(/^[0-9a-f]{64}$/), netUnits: z.string().regex(/^[1-9][0-9]{0,77}$/),
  beforeUnits: units, afterUnits: units, baseBlock: units, observedAtMs: units,
});

export function validArrivalCashRecord(row: JournalEntry): boolean {
  const parsed = data.safeParse(row.data);
  if (!parsed.success) return false;
  const d = parsed.data;
  return row.kind === ARRIVAL_CASH_KIND && row.step === "retained" && row.final === true &&
    row.id === arrivalCashId(d.arrivalSeq) && d.intentSeq < d.arrivalSeq && d.arrivalSeq < row.seq &&
    d.observedAtMs <= Date.parse(row.at) && BigInt(d.afterUnits - d.beforeUnits) >= BigInt(d.netUnits);
}
