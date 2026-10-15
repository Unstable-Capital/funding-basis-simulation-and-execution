/**
 * Settling Hyperliquid keys (decision 5, keys table; R0b's measurements in test/testnet/HL-RULES.md):
 *
 * - **hlOrder**: `orderStatus(cloid)`. A record with something filled is applied; one with nothing filled (refused,
 *   unmatched) is none. `unknownOid` is pending until hlSettleAt(expiresAfter) (HL may show an order accepted just
 *   before its expiry that late), none after it: the order can no longer land, and the next attempt gets a new cloid.
 * - **hlMargin / hlLeverage**: before `expiresAfter`, the identical journaled payload is re-submitted: ok means it
 *   executed now; `duplicate nonce` means it was processed before (executed, refused or expired), so the effect is
 *   confirmed from state. Past `expiresAfter` (or when the re-submission is lost), a noop fences the nonce: accepted or
 *   too low means the action never landed and never will (none); duplicate means it was processed, confirmed from
 *   state: rawMargin against pre.rawMargin (+ usd), or the leverage setting against pre.leverage. Neither → unknown.
 */
import { EXECUTION, hlSettleAt, type ActionKey, type Settlement } from "../engine/types.ts";
import { HlTransportError, type HlReply, type KeyedHyperliquid } from "../perp/keyed.ts";
import { errorLine } from "../chain/rpc.ts";

export type HlOrderKey = Extract<ActionKey, { kind: "hlOrder" }>;
export type HlSignedKey = Extract<ActionKey, { kind: "hlMargin" | "hlLeverage" }>;

export interface HlKeyDeps {
  hl: KeyedHyperliquid;
  coin: string;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Pause between polls; default 1 s. */
  pollMs?: number;
}

/** With what filled, and whether the order was found (none and not found: never placed). */
export type OrderSettlement = Settlement & { filled?: number; found?: boolean };

/** One look at an order key. */
export async function lookHlOrder(key: HlOrderKey, d: HlKeyDeps): Promise<OrderSettlement> {
  let st;
  try {
    st = await d.hl.orderStatus(key.cloid);
  } catch (err) {
    return { status: "unknown", note: `Hyperliquid unreachable for order ${key.cloid}: ${errorLine(err)}` };
  }
  if (st.status === "order") {
    if (st.filled > 0) return { status: "applied", note: `order ${st.oid} (${key.cloid}) filled ${st.filled} of ${st.origSize} (${st.venueStatus})`, filled: st.filled, found: true };
    return { status: "none", note: `order ${st.oid} (${key.cloid}) filled nothing (${st.venueStatus})`, filled: 0, found: true };
  }
  const horizon = hlSettleAt(key.expiresAfter);
  if (d.now() < horizon) return { status: "pending", note: `order ${key.cloid} not found yet; it could still show until ${new Date(horizon).toISOString()}` };
  return { status: "none", note: `order ${key.cloid} never placed: unknownOid past its settle horizon`, filled: 0, found: false };
}

/**
 * Follow an order key to a known outcome: poll orderStatus until it shows, or until hlSettleAt passes (none). While
 * Hyperliquid cannot be read, keep trying until hlSettleAt + hlReadAfterWriteMs, then give up: unknown.
 */
export async function awaitHlOrder(key: HlOrderKey, d: HlKeyDeps): Promise<OrderSettlement> {
  const giveUp = hlSettleAt(key.expiresAfter) + EXECUTION.hlReadAfterWriteMs;
  for (;;) {
    const s = await lookHlOrder(key, d);
    if (s.status === "applied" || s.status === "none") return s;
    if (s.status === "unknown" && d.now() >= giveUp) return s;
    await d.sleep(d.pollMs ?? 1_000);
  }
}

/** How far a confirmed rawMargin may sit from the expected value (funding moves it hourly): $0.01, or 10% of the move. */
const marginTolerance = (usd: number) => Math.max(0.01, 0.1 * Math.abs(usd));

/** The move was processed (executed, or refused or expired): which, from state. Applied must show within hlReadAfterWriteMs. */
async function confirm(key: HlSignedKey, d: HlKeyDeps, why: string): Promise<Settlement> {
  const until = d.now() + EXECUTION.hlReadAfterWriteMs;
  for (;;) {
    let verdict: "applied" | "none" | "other";
    let seen: string;
    try {
      if (key.kind === "hlMargin") {
        const raw = await d.hl.rawMargin(d.coin);
        const moved = raw - key.pre.rawMargin;
        const tol = marginTolerance(key.usd);
        const offApplied = Math.abs(moved - key.usd);
        const offNone = Math.abs(moved);
        verdict = offApplied <= tol && offApplied < offNone ? "applied" : offNone <= tol && offNone < offApplied ? "none" : "other";
        seen = `rawMargin ${raw} (was ${key.pre.rawMargin}, move ${key.usd})`;
      } else {
        const lev = (await d.hl.readState(d.coin)).leverage.value;
        verdict = lev === key.leverage ? "applied" : lev === key.pre.leverage ? "none" : "other";
        seen = `leverage ${lev}x (was ${key.pre.leverage}x, set ${key.leverage}x)`;
      }
    } catch (err) {
      verdict = "other";
      seen = `unreadable (${errorLine(err)})`;
    }
    if (verdict === "applied") return { status: "applied", note: `${why}; ${seen}` };
    // An unmoved state may still be a landed action not visible yet: wait it out, then it was refused or expired.
    if (d.now() >= until) {
      if (verdict === "none") return { status: "none", note: `${why}, refused or expired: ${seen}` };
      return { status: "unknown", note: `${why}, but the state is ambiguous: ${seen}` };
    }
    await d.sleep(d.pollMs ?? 1_000);
  }
}

const describe = (key: HlSignedKey) => (key.kind === "hlMargin" ? `margin move ${key.usd} (nonce ${key.signed.nonce})` : `leverage ${key.leverage}x (nonce ${key.signed.nonce})`);

/** Settle a signed margin or leverage move (see the header). Never re-signs: only the journaled payload or a fence goes out. */
export async function settleSigned(key: HlSignedKey, d: HlKeyDeps): Promise<Settlement> {
  const what = describe(key);
  if (d.now() < key.signed.expiresAfter) {
    let r: HlReply | undefined;
    try {
      r = await d.hl.resubmit(key.signed);
    } catch (err) {
      if (!(err instanceof HlTransportError)) throw err;
      // Lost again: fence it below.
    }
    if (r?.status === "ok") return { status: "applied", note: `${what}: re-submitted, applied now` };
    if (r?.status === "duplicate") return confirm(key, d, `${what}: re-submitted, already processed`);
    if (r?.status === "refused" || r?.status === "tooLow") return { status: "none", note: `${what}: re-submitted, refused: ${r.error}` };
  }
  let fence: "accepted" | "duplicate" | "tooLow";
  try {
    fence = await d.hl.fence(key.signed.nonce);
  } catch (err) {
    if (!(err instanceof HlTransportError)) throw err;
    // The fence's own outcome is unknown. Once the action can no longer land, state alone decides.
    if (d.now() >= hlSettleAt(key.signed.expiresAfter)) return confirm(key, d, `${what}: past its settle horizon (the fence was lost)`);
    return { status: "pending", note: `${what}: the noop fence was lost (${errorLine(err)}); settle again` };
  }
  if (fence === "accepted") return { status: "none", note: `${what}: fenced by a noop at its nonce; it never landed and never will` };
  if (fence === "tooLow") return { status: "none", note: `${what}: its nonce was never seen and is now below the signer's window; it can never land` };
  return confirm(key, d, `${what}: its nonce was consumed (the fence is a duplicate)`);
}
