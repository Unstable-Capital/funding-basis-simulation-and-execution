import { z } from "zod";

/** Prospective ordering decision on one snapshot, before the execution-time guards run. */
export const growthOrderSchema = z.strictObject({
  reason: z.enum(["release-first", "unmatched-or-unobserved", "below-resize-minimum", "full-sell-unfunded", "release-unneeded", "ordinary-margin-floor"]),
  targetCollateral: z.number().finite().positive(),
  targetShort: z.number().finite().nonnegative(),
  freeUsdc: z.number().finite(),
  releaseUsdc: z.number().finite().nonnegative().optional(),
  projectedMarginUsdc: z.number().finite().optional(),
  adverseTriggerFloorUsdc: z.number().finite().nonnegative().optional(),
});
export type GrowthOrder = z.infer<typeof growthOrderSchema>;
