/** Numeric assertions shared by the tests. */
import assert from "node:assert/strict";

/** `a` within `eps` (absolute) of `b`. */
export const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

/** `a` within `eps` of `b`, relative to |b| (absolute below 1). */
export const closeRel = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} != ${b}`);
