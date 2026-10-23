/**
 * One Morpho market accrual may be skipped entirely when the estimate's block timestamp equals lastUpdate.
 * Inclusion in a later block also calls the IRM and writes interest/fee shares. This is additive headroom for
 * that state-dependent path, before the usual multiplier, not permission to bypass a refused simulation.
 * Scoped to the supported Blue markets/AdaptiveCurve IRMs; see test/fork/MORPHO-GAS.md for measurements/limits.
 */
export const MORPHO_ACCRUAL_GAS_HEADROOM = 100_000n;
