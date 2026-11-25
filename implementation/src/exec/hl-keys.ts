/**
 * Settling Hyperliquid keys (decision 5, keys table; R0b's measurements in test/testnet/HL-RULES.md):
 *
 * - **hlOrder**: `orderStatus(cloid)`. A record with something filled is applied, with what filled (`filled`: what it
 *   left is known without a reading); one with nothing filled (refused, unmatched) is none. `unknownOid` is pending
 *   until the settle horizon (HL may show an order accepted just before its expiry that late), none after it: the order
 *   can no longer land, and the next attempt gets a new cloid. On resume (settleOrder), an order whose signed payload
 *   is journaled has its nonce fenced by a noop first: accepted or too low, it never landed and never will (none at
 *   once, no waiting out the horizon); duplicate, it was processed and orderStatus tells its fill. It is never re-sent
 *   after a restart: its limit price and compare-and-set are stale.
 * - **hlMargin / hlLeverage**: before `expiresAfter`, the identical journaled payload is re-submitted: ok means it
 *   executed now; `duplicate nonce` means it was processed before (executed, refused or expired), so the effect is
 *   confirmed from state. Past `expiresAfter` (or when the re-submission is lost), a noop fences the nonce: accepted or
 *   too low means the action never landed and never will (none); duplicate means it was processed, confirmed from
 *   state: rawMargin against pre.rawMargin (+ usd), net of the funding settled since the key was signed, or the
 *   isolated setting against pre.leverage. Neither → unknown.
 *
 * The settle horizon is hlSettleAt(expiresAfter), which allows Hyperliquid's clock to run up to hlClockSkewMs behind
 * ours; a measured skew beyond that (`skewMs`) extends it.
 */
import { EXECUTION, hlSettleAt, checkSettlementMode, type ActionKey, type Settlement, type SettlementMode } from "../engine/types.ts";
import { HlTransportError, type HlReply, type KeyedHyperliquid } from "../perp/keyed.ts";
import { errorLine } from "../chain/rpc.ts";
import { fundingSlack, hlLegs, readHl, type PollDeps } from "./snapshot.ts";
import { rethrowSubmissionDenial } from "./admission.ts";

export type HlOrderKey = Extract<ActionKey, { kind: "hlOrder" }>;
/** The frozen journal keeps a direct IOC acknowledgement's price in its settlement note. */
export function ackFillNote(oid: number, key: HlOrderKey, filled: number, price: number): string {
  return `order ${oid} (${key.cloid}) filled ${filled} of ${key.size} at ${price}`;
}

/** orderStatus reconciliation records a quantity but no execution price. Only accept the complete matching acknowledgement. */
export function ackFillPrice(key: HlOrderKey, note: string, filled: number): number | undefined {
  const match = /^order (\d+) .* at (\S+)$/.exec(note);
  if (!match) return undefined;
  const oid = Number(match[1]);
  const price = Number(match[2]);
  if (!Number.isSafeInteger(oid) || !(price > 0 && Number.isFinite(price))) return undefined;
  return note === ackFillNote(oid, key, filled, price) ? price : undefined;
}

export type HlSignedKey = Extract<ActionKey, { kind: "hlMargin" | "hlLeverage" }>;

export interface HlKeyDeps extends PollDeps {
  hl: KeyedHyperliquid;
  coin: string;
  /** How far our clock runs ahead of Hyperliquid's (KeyedHyperliquid.clockSkew), asked only when a horizon decides. */
  skewMs?: () => Promise<number>;
  /** Journal intent time supplies a lower request bound for legacy unsigned order keys. */
  intentSinceMs?: number;
}

/** When a key's absence becomes final: hlSettleAt, extended by a measured clock skew beyond the one it allows. */
async function observationSkew(d: HlKeyDeps): Promise<number> {
  if (!d.skewMs) throw new Error("fresh venue clock required");
  const skew = await d.skewMs();
  // Larger offsets or malformed values are not usable evidence of a request's execution window.
  if (!Number.isFinite(skew) || Math.abs(skew) > 86_400_000) throw new Error("invalid venue clock offset");
  return skew;
}

async function horizon(expiresAfter: number, d: HlKeyDeps, mode: SettlementMode = "active"): Promise<number> {
  const skew = mode === "observe" ? await observationSkew(d) : d.skewMs ? await d.skewMs() : 0;
  return hlSettleAt(expiresAfter) + Math.max(0, skew - EXECUTION.hlClockSkewMs);
}

/** An order key's settlement, with what filled and whether the order was found (none and not found: never placed). */
export interface OrderLook {
  settlement: Settlement;
  filled?: number;
  found?: boolean;
}

/** Exact bounded decimal comparison; do not round a journaled quantity through Number. */
function quantity(value: string): bigint | undefined {
  if (value.length > 80) return;
  const m = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:e([+-]?[0-9]{1,2}))?$/.exec(value);
  if (!m || m[0] !== value) return;
  const scale = (m[2]?.length ?? 0) - Number(m[3] ?? 0);
  if (scale < -30 || scale > 30) return;
  return BigInt(m[1]! + (m[2] ?? "")) * 10n ** BigInt(30 - scale);
}

/**
 * When following an HL key whose venue cannot be read gives up (its outcome unknown): its settle horizon, and a read
 * after it. Until then a look that fails in transport is pending (asked again), never unknown.
 */
export const hlGiveUpAt = (expiresAfter: number) => hlSettleAt(expiresAfter) + EXECUTION.hlReadAfterWriteMs;

/** One look at an order key. Hyperliquid unreachable: pending until its give-up horizon (hlGiveUpAt), then unknown. */
export async function lookHlOrder(key: HlOrderKey, d: HlKeyDeps, mode: SettlementMode = "active"): Promise<OrderLook> {
  checkSettlementMode(mode);
  const requestSince = key.signed?.nonce ?? d.intentSinceMs;
  if (mode === "observe" && (!Number.isSafeInteger(requestSince) || requestSince! <= 0 || requestSince! > key.expiresAfter ||
      !Number.isSafeInteger(key.expiresAfter) || !Number.isSafeInteger(d.now()) || d.now() <= 0 ||
      (key.signed && key.signed.expiresAfter !== key.expiresAfter))) {
    return { settlement: { status: "pending", note: "invalid or unbound request window; observation retains its key" } };
  }
  let st;
  try {
    st = await d.hl.orderStatus(key.cloid);
  } catch (err) {
    const note = `Hyperliquid unreachable for order ${key.cloid}: ${errorLine(err)}`;
    if (d.now() < hlGiveUpAt(key.expiresAfter)) return { settlement: { status: "pending", note: `${note}; asked again until ${new Date(hlGiveUpAt(key.expiresAfter)).toISOString()}` } };
    return { settlement: { status: "unknown", note } };
  }
  if (mode === "observe" && (!st || !["order", "unknownOid"].includes(st.status))) {
    return { settlement: { status: "pending", note: "unrecognized order lookup is not absence evidence" } };
  }
  if (st.status === "order") {
    if (mode === "observe" && (!isTerminalHlOrderStatus(st.venueStatus) || !Number.isFinite(st.filled) || !Number.isFinite(st.origSize) || st.origSize <= 0 || st.filled < 0 || st.filled > st.origSize ||
        st.cloid?.toLowerCase() !== key.cloid.toLowerCase() || st.side !== key.side || quantity(key.size) === undefined || quantity(key.size) !== quantity(String(st.origSize)) ||
        !Number.isSafeInteger(st.oid) || st.oid < 0 || !Number.isSafeInteger(st.timestamp) || st.timestamp < 0)) {
      return { settlement: { status: "pending", note: "order identity, quantity or terminal outcome is not established; observation retains its key" }, found: true };
    }
    if (mode === "observe") {
      let skew: number;
      try { skew = await observationSkew(d); }
      catch { return { settlement: { status: "unknown", note: "order request window cannot be established without a fresh venue clock" }, found: true }; }
      const since = requestSince;
      const created = st.orderTimestamp, now = d.now() - skew, tolerance = EXECUTION.hlClockSkewMs;
      if (!Number.isSafeInteger(created) || created! < since! - skew - tolerance || created! > Math.min(key.expiresAfter, now + tolerance) ||
          st.timestamp < created! || st.timestamp > now + tolerance) {
        return { settlement: { status: "pending", note: "order creation/status time is outside the verified request window; observation retains its key" }, found: true };
      }
    }
    if (st.filled > 0) return { settlement: { status: "applied", note: `order ${st.oid} (${key.cloid}) filled ${st.filled} of ${st.origSize} (${st.venueStatus})`, filled: st.filled }, filled: st.filled, found: true };
    return { settlement: { status: "none", note: `order ${st.oid} (${key.cloid}) filled nothing (${st.venueStatus})` }, filled: 0, found: true };
  }
  let until: number;
  try {
    until = await horizon(key.expiresAfter, d, mode);
  } catch (err) {
    return { settlement: { status: "unknown", note: `order ${key.cloid} not found, and Hyperliquid's clock cannot be checked: ${errorLine(err)}` } };
  }
  if (d.now() < until) return { settlement: { status: "pending", note: `order ${key.cloid} not found yet; it could still show until ${new Date(until).toISOString()}` } };
  return { settlement: { status: "none", note: `order ${key.cloid} never placed: unknownOid past its settle horizon` }, filled: 0, found: false };
}

/**
 * Settle an order key on resume (the process that placed it stopped, or gave up following it). A journaled payload's
 * nonce is fenced by a noop: accepted or too low → none at once; duplicate (processed), or a fence that cannot be
 * sent or answered, or no payload journaled → orderStatus(cloid) and the settle horizon (lookHlOrder).
 */
export async function settleOrder(key: HlOrderKey, d: HlKeyDeps, mode: SettlementMode = "active"): Promise<Settlement> {
  checkSettlementMode(mode);
  if (mode === "observe") return (await lookHlOrder(key, d, mode)).settlement;
  if (key.signed) {
    let fence: "accepted" | "duplicate" | "tooLow" | undefined;
    try {
      fence = await d.hl.fence(key.signed.nonce);
    } catch (error) {
      rethrowSubmissionDenial(error);
      // Lost or refused: the cloid and the horizon decide, as for a key without a payload.
    }
    if (fence === "accepted") return { status: "none", note: `order ${key.cloid}: fenced by a noop at its nonce ${key.signed.nonce}; it never landed and never will` };
    if (fence === "tooLow") return { status: "none", note: `order ${key.cloid}: its nonce ${key.signed.nonce} was never seen and is now below the signer's window; it can never land` };
  }
  return (await lookHlOrder(key, d)).settlement;
}

/**
 * Follow an order key to a known outcome: poll orderStatus until it shows, or until its horizon passes (none). While
 * Hyperliquid cannot be read, keep trying until hlSettleAt + hlReadAfterWriteMs, then give up: unknown.
 */
export async function awaitHlOrder(key: HlOrderKey, d: HlKeyDeps): Promise<OrderLook> {
  const giveUp = hlGiveUpAt(key.expiresAfter);
  for (;;) {
    const look = await lookHlOrder(key, d);
    const { status } = look.settlement;
    if (status === "applied" || status === "none") return look;
    if (status === "unknown" && d.now() >= giveUp) return look;
    await d.sleep(d.pollMs ?? 1_000);
  }
}

/** The move was processed (executed, or refused or expired): which, from state. Applied must show within hlReadAfterWriteMs. */
async function confirm(key: HlSignedKey, d: HlKeyDeps, why: string): Promise<Settlement> {
  const until = d.now() + EXECUTION.hlReadAfterWriteMs;
  let unreadable = false;
  for (;;) {
    let verdict: "applied" | "none" | "other";
    let seen: string;
    unreadable = false;
    try {
      const r = await readHl(d.hl, d.coin, d.now);
      if (key.kind === "hlMargin") {
        // pre.rawMargin was read just before the key was signed (its nonce is that time): funding since then moved it too.
        const since = key.signed.nonce;
        const funding = await d.hl.fundingSince(d.coin, since);
        const raw = hlLegs(r).rawMargin!;
        const moved = raw - key.pre.rawMargin - funding;
        const tol = 0.01 + fundingSlack(r, since, r.at);
        const offApplied = Math.abs(moved - key.usd);
        const offNone = Math.abs(moved);
        verdict = offApplied <= tol && offApplied < offNone ? "applied" : offNone <= tol && offNone < offApplied ? "none" : "other";
        seen = `rawMargin ${raw} (was ${key.pre.rawMargin}, move ${key.usd}, funding since ${funding})`;
      } else {
        // The move sets isolated (isCross false in the payload): a cross setting of the same value did not apply it.
        const { type, value } = r.state.leverage;
        verdict = type === "isolated" && value === key.leverage ? "applied" : value === key.pre.leverage || type === "cross" ? "none" : "other";
        seen = `leverage ${type} ${value}x (was ${key.pre.leverage}x, set isolated ${key.leverage}x)`;
      }
    } catch (err) {
      verdict = "other";
      unreadable = true;
      seen = `unreadable (${errorLine(err)})`;
    }
    if (verdict === "applied") return { status: "applied", note: `${why}; ${seen}` };
    // An unmoved state may still be a landed action not visible yet: wait it out, then it was refused or expired.
    if (d.now() >= until) {
      if (verdict === "none") return { status: "none", note: `${why}, refused or expired: ${seen}` };
      // Never read (Hyperliquid's info API failing): asked again until its give-up horizon, not ambiguous.
      if (unreadable && d.now() < hlGiveUpAt(key.signed.expiresAfter)) return { status: "pending", note: `${why}, but Hyperliquid cannot be read: ${seen}; asked again` };
      return { status: "unknown", note: `${why}, but the state is ambiguous: ${seen}` };
    }
    await d.sleep(d.pollMs ?? 1_000);
  }
}

const describe = (key: HlSignedKey) => (key.kind === "hlMargin" ? `margin move ${key.usd} (nonce ${key.signed.nonce})` : `leverage ${key.leverage}x (nonce ${key.signed.nonce})`);

/** Settle a signed margin or leverage move (see the header). Never re-signs: only the journaled payload or a fence goes out. */
export async function settleSigned(key: HlSignedKey, d: HlKeyDeps, mode: SettlementMode = "active"): Promise<Settlement> {
  checkSettlementMode(mode);
  const what = describe(key);
  if (mode === "observe") {
    let until: number;
    try { until = await horizon(key.signed.expiresAfter, d, mode); }
    catch { return { status: "unknown", note: `${what}: cannot establish the venue-clock expiry horizon; observation retains the key` }; }
    if (d.now() < until) return { status: "pending", note: `${what}: may still execute before its settle horizon; observation neither resubmits nor fences` };
    return confirm(key, d, `${what}: observation past its verified settle horizon`);
  }
  if (d.now() < key.signed.expiresAfter) {
    let r: HlReply | undefined;
    try {
      r = await d.hl.resubmit(key.signed);
    } catch (err) {
      rethrowSubmissionDenial(err);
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
    rethrowSubmissionDenial(err);
    if (!(err instanceof HlTransportError)) throw err;
    // The fence's own outcome is unknown. Once the action can no longer land, state alone decides.
    let past = false;
    try {
      past = d.now() >= (await horizon(key.signed.expiresAfter, d));
    } catch {
      // Without Hyperliquid's clock, wait for the fence.
    }
    if (past) return confirm(key, d, `${what}: past its settle horizon (the fence was lost)`);
    return { status: "pending", note: `${what}: the noop fence was lost (${errorLine(err)}); settle again` };
  }
  if (fence === "accepted") return { status: "none", note: `${what}: fenced by a noop at its nonce; it never landed and never will` };
  if (fence === "tooLow") return { status: "none", note: `${what}: its nonce was never seen and is now below the signer's window; it can never land` };
  return confirm(key, d, `${what}: its nonce was consumed (the fence is a duplicate)`);
}

// Closed statuses in the pinned Hyperliquid SDK 0.33.3. Unknown future statuses stay pending in observe mode.
const TERMINAL_ORDER_STATUSES = new Set([
  "filled", "canceled", "rejected", "marginCanceled", "vaultWithdrawalCanceled", "openInterestCapCanceled", "selfTradeCanceled",
  "reduceOnlyCanceled", "siblingFilledCanceled", "delistedCanceled", "liquidatedCanceled", "outcomeSettledCanceled", "scheduledCancel", "internalCancel",
  "tickRejected", "minTradeNtlRejected", "perpMarginRejected", "reduceOnlyRejected", "badAloPxRejected", "iocCancelRejected", "badTriggerPxRejected",
  "marketOrderNoLiquidityRejected", "positionIncreaseAtOpenInterestCapRejected", "positionFlipAtOpenInterestCapRejected", "tooAggressiveAtOpenInterestCapRejected",
  "openInterestIncreaseRejected", "insufficientSpotBalanceRejected", "oracleRejected", "perpMaxPositionRejected", "tooManyOpenOrdersRejected",
]);
/** Shared pinned-SDK classification; callers cannot mutate the internal status set. */
export const isTerminalHlOrderStatus = (value: unknown): value is string => typeof value === "string" && TERMINAL_ORDER_STATUSES.has(value);
