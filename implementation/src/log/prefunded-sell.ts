/** Numeric provenance of a locally rejected growth sell. No signed or account material belongs here. */
import { z } from "zod";

const positive = z.number().finite().positive();
const unsigned = z.number().finite().nonnegative();

export const prefundedSellRefusalSchema = z.strictObject({
  version: z.literal(1),
  initialReadAtMs: unsigned.int(), readAtMs: unsigned.int(),
  initialMark: positive, mark: positive, mid: positive, leverage: positive,
  heldShort: unsigned, targetShort: positive, orderSize: positive, lots: positive.int(), lotSize: positive,
  freeUsdc: unsigned, initialMarkRequiredUsdc: unsigned, currentMarkRequiredUsdc: unsigned, toleranceUsdc: unsigned,
  engineReadAtMs: unsigned.int().optional(), engineFreeUsdc: unsigned.optional(), engineLeverage: positive.optional(),
}).refine(v => Math.max(v.initialMarkRequiredUsdc, v.currentMarkRequiredUsdc) - v.freeUsdc > v.toleranceUsdc, "requires an observed funding shortfall");
export type PrefundedSellRefusal = z.infer<typeof prefundedSellRefusalSchema>;
