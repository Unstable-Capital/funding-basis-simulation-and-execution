import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
const paperActor = disposableAccountFromKey(generateDisposableKey()).address;
/**
 * The paper Hyperliquid (src/perp/paper.ts) against each row of test/testnet/HL-RULES.md, R0b's testnet measurements:
 * orders and margin, fees and funding, cloids, re-sends, the noop fence, expiresAfter and nonces; then the paper's own
 * faults and fromAccount.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";
import { cloidFor, type SignedHlAction } from "../src/engine/types.ts";
import { HlTransportError, type KeyedOrder } from "../src/perp/keyed.ts";
import { PaperHyperliquid } from "../src/perp/paper.ts";
import { TAKER_FEE, type HyperliquidAccount, type PerpMarket } from "../src/perp/venue.ts";

const ME = paperActor;
const BTC = { coin: "BTC", asset: 0, mark: 80_000, fundingRateHourly: 0, maxLeverage: 40, szDecimals: 5 };
const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const T0 = 1_800_000_000_000;

function venue(usdc = 1_000) {
  const clock = { t: T0 };
  const hl = new PaperHyperliquid(ME, BTC, usdc, { now: () => clock.t });
  return { hl, clock };
}
const state = async (hl: PaperHyperliquid) => hl.readState("BTC");
const pos = async (hl: PaperHyperliquid) => (await state(hl)).position!;
const free = async (hl: PaperHyperliquid) => (await state(hl)).account.withdrawable;
let n = 0;
const cloid = () => cloidFor("paper-rules", n++, 0);
/** An IOC order at the mid ± 50 bps (the limit allows the fill). */
function ioc(hl: PaperHyperliquid, side: "buy" | "sell", size: number, o: Partial<KeyedOrder> = {}) {
  const px = side === "sell" ? 79_000 : 81_000;
  return hl.placeOrder({ asset: 0, side, size: size.toFixed(5), limitPrice: String(px), reduceOnly: false, cloid: cloid(), expiresAfter: hl.now() + 30_000, ...o });
}
const filled = async (p: ReturnType<typeof ioc>) => {
  const r = await p;
  assert.equal(r.status, "filled", JSON.stringify(r));
  return r as Extract<typeof r, { status: "filled" }>;
};
const sendOpts = (hl: PaperHyperliquid, sink: SignedHlAction[] = []) => ({ expiresAfter: hl.now() + 30_000, beforeSend: (s: SignedHlAction) => void sink.push(s) });
const moveMargin = (hl: PaperHyperliquid, usd: number, sink?: SignedHlAction[]) => hl.sendMargin({ asset: 0, isBuy: false, usd }, sendOpts(hl, sink));
const setLeverage = (hl: PaperHyperliquid, leverage: number, sink?: SignedHlAction[]) => hl.sendLeverage({ asset: 0, leverage }, sendOpts(hl, sink));
/** Margin to `ratio` × notional at the mark (marginUsed, unrealized PnL included). */
async function toRatio(hl: PaperHyperliquid, ratio: number) {
  const p = await pos(hl);
  const n = Math.abs(p.size) * (await hl.readMarket("BTC")).mark;
  return moveMargin(hl, Math.round((ratio * n - p.margin) * 1e6) / 1e6);
}

// ── Orders and margin ────────────────────────────────────────────────────────────────────────────────────────────

test("HL rule: every order under $10 is refused, reduce-only included; an order for at least the whole remaining size is exempt and never flips", async () => {
  const { hl } = venue();
  await setLeverage(hl, 10);
  await filled(ioc(hl, "sell", 0.0003)); // $24
  for (const [side, o] of [
    ["sell", {}],
    ["buy", {}],
    ["buy", { reduceOnly: true }],
  ] as const) {
    const r = await ioc(hl, side, 0.00006, o); // ~$4.8
    assert.deepEqual(r, { status: "refused", error: "Order must have minimum value of $10." });
  }
  // A remainder of 0.0001 (~$8): an exact-size plain order closes it; so do reduce-only orders of 1.1× and 2×.
  for (const [factor, reduceOnly] of [
    [1, false],
    [1, true],
    [1.1, true],
    [2, true],
  ] as const) {
    if ((await state(hl)).position) await filled(ioc(hl, "buy", -(await pos(hl)).size, { reduceOnly: true }));
    await filled(ioc(hl, "sell", 0.0003));
    await filled(ioc(hl, "buy", 0.0002, { reduceOnly: true })); // $16: leaves 0.0001
    const r = await filled(ioc(hl, "buy", Number((0.0001 * factor).toFixed(5)), { reduceOnly }));
    assert.equal(r.size, 0.0001, `factor ${factor}: fills only the position`);
    assert.equal((await state(hl)).position, null);
  }
});

test("HL rule: lowering leverage needs margin ≥ notional / new leverage on the position (no 10% floor) and moves no USDC; raising keeps the margin", async () => {
  const { hl } = venue();
  await setLeverage(hl, 20);
  await filled(ioc(hl, "sell", 0.0006)); // $48 at 20x: margin ≈ 5% − fee
  const LOWER = /^Isolated position does not have sufficient margin available to decrease leverage\. To decrease leverage, add margin to the position\.$/;
  assert.match(((await setLeverage(hl, 15)) as { error: string }).error, LOWER);
  for (const lev of [15, 5]) {
    await toRatio(hl, 0.98 / lev);
    assert.match(((await setLeverage(hl, lev)) as { error: string }).error, LOWER);
    await toRatio(hl, 1.02 / lev);
    const [raw0, free0] = [(await pos(hl)).rawMargin, await free(hl)];
    assert.deepEqual(await setLeverage(hl, lev), { status: "ok" });
    assert.deepEqual([(await state(hl)).leverage.value, (await pos(hl)).rawMargin, await free(hl)], [lev, raw0, free0]);
  }
  const raw = (await pos(hl)).rawMargin;
  assert.deepEqual(await setLeverage(hl, 20), { status: "ok" });
  assert.equal((await pos(hl)).rawMargin, raw);
});

test("HL rule: margin (unrealized PnL included) is removable down to max(notional / leverage, 10% of notional): 10% at 10x and 20x, N/9 at 9x", async () => {
  const REFUSED = "Position does not have sufficient margin for reduction.";
  for (const [lev, floor] of [
    [10, 0.1],
    [20, 0.1],
    [9, 1 / 9],
  ] as const) {
    const { hl } = venue();
    await setLeverage(hl, lev);
    await filled(ioc(hl, "sell", 0.0006));
    await toRatio(hl, 0.15);
    assert.deepEqual(await toRatio(hl, floor * 0.99), { status: "refused", error: REFUSED });
    assert.deepEqual(await toRatio(hl, floor * 1.01), { status: "ok" });
  }
});

test("HL rule: unrealized profit is removable (the floor counts it); the deposit then sits under the floor; 98% of the floor is still refused", async () => {
  const { hl } = venue();
  await setLeverage(hl, 10);
  await filled(ioc(hl, "sell", 0.00075)); // $60
  await toRatio(hl, 0.1001);
  hl.setMark(79_900); // the short gains 0.075
  const p0 = await pos(hl);
  const deposit0 = p0.rawMargin + p0.size * p0.entryPrice;
  const removal = Math.round((p0.margin - 0.1 * 0.00075 * 79_900 - 0.015) * 1e6) / 1e6;
  const free0 = await free(hl);
  assert.deepEqual(await moveMargin(hl, -removal), { status: "ok" });
  const p1 = await pos(hl);
  close(p0.rawMargin - p1.rawMargin, removal);
  close((await free(hl)) - free0, removal);
  assert.ok(p1.rawMargin + p1.size * p1.entryPrice < 0.1 * 0.00075 * 80_000, `deposit ${deposit0} → ${p1.rawMargin + p1.size * p1.entryPrice} is under the floor at entry`);
  assert.equal(((await toRatio(hl, 0.098)) as { status: string }).status, "refused");
});

test("HL rule: growing with too little free USDC fills the whole lots it covers, then is refused", async () => {
  const { hl } = venue(10.009);
  await setLeverage(hl, 1);
  const r = await filled(ioc(hl, "sell", 0.0003)); // $24 at 1x with $10 free
  assert.equal(r.size, 0.00012); // 12 lots of $0.80
  assert.ok((await free(hl)) < 0.8, "paper-rules.test.ts:137: (await free(hl)) < 0.8");
  assert.deepEqual(await ioc(hl, "sell", 0.0002), { status: "refused", error: "Insufficient margin to place order." });
});

test("HL rule: reducing a share k at fill price P takes the fee off the margin, then releases k of the margin at P (realized PnL included); re-adding is exact", async () => {
  const { hl } = venue();
  await setLeverage(hl, 10);
  await filled(ioc(hl, "sell", 0.0006));
  await toRatio(hl, 0.2);
  hl.setMark(80_030, 80_000); // fill (the book) 30 under the mark
  const p0 = await pos(hl);
  const free0 = await free(hl);
  const r = await filled(ioc(hl, "buy", 0.0002, { reduceOnly: true }));
  const fee = r.size * r.avgPrice * TAKER_FEE;
  const atP = p0.rawMargin - fee + p0.size * r.avgPrice;
  const released = (await free(hl)) - free0;
  close(released, (1 / 3) * atP);
  close((await pos(hl)).rawMargin, (2 / 3) * (p0.rawMargin - fee));
  assert.deepEqual(await moveMargin(hl, Math.round(released * 1e6) / 1e6), { status: "ok" });
  close(await free(hl), free0, 1e-6);
});

// ── Fees and funding ─────────────────────────────────────────────────────────────────────────────────────────────

test("HL rule: opening takes size × (mark × (1 + 1/lev) − fill) of free USDC, so a new short holds notional at the mark / lev − fee; the fee comes off rawUsd; a round trip nets closed PnL minus both fees", async () => {
  const { hl } = venue();
  await setLeverage(hl, 10);
  hl.setMark(80_036, 80_000); // the fill 36 under the mark
  const r = await filled(ioc(hl, "sell", 0.0004)); // ~$32
  const moved = 1_000 - (await free(hl));
  close(moved, 0.0004 * (80_036 * 1.1 - 80_000));
  const p = await pos(hl);
  const fee = 0.0004 * r.avgPrice * TAKER_FEE;
  close(p.margin, (0.0004 * 80_036) / 10 - fee);
  close(p.rawMargin, 0.0004 * 80_036 * 1.1 - fee);
  hl.setMark(80_000);
  const c = await filled(ioc(hl, "buy", 0.0004, { reduceOnly: true }));
  const closedPnl = 0.0004 * (r.avgPrice - c.avgPrice);
  close((await free(hl)) - 1_000, closedPnl - fee - c.size * c.avgPrice * TAKER_FEE);
});

test("HL rule: hourly funding settles into the isolated rawUsd, never free USDC", async () => {
  const { hl } = venue();
  await setLeverage(hl, 10);
  await filled(ioc(hl, "sell", 0.00024));
  const [raw0, free0] = [(await pos(hl)).rawMargin, await free(hl)];
  hl.payFunding(-0.000616); // shorts pay
  close((await pos(hl)).rawMargin - raw0, -0.00024 * 80_000 * 0.000616);
  assert.equal(await free(hl), free0);
});

// ── Cloids ───────────────────────────────────────────────────────────────────────────────────────────────────────

test("HL rule: an order is found by its cloid; a cloid never placed is unknownOid; refused orders are recorded; cloids are not unique (the newer shows)", async () => {
  const { hl } = venue();
  await setLeverage(hl, 10);
  const c1 = cloid();
  const placed = await filled(ioc(hl, "sell", 0.0002, { cloid: c1 }));
  const found = await hl.orderStatus(c1);
  assert.ok(found.status === "order" && found.oid === placed.oid && found.venueStatus === "filled" && found.filled === 0.0002, "paper-rules.test.ts:196: found.status === 'order' && found.oid === placed.oid && found.venueStatus === 'filled' && ");
  assert.deepEqual(await hl.orderStatus(cloid()), { status: "unknownOid" });
  const c3 = cloid();
  assert.equal((await ioc(hl, "sell", 0.0002, { cloid: c3, limitPrice: "82400" })).status, "refused");
  const c4 = cloid();
  assert.equal((await ioc(hl, "sell", 0.00005, { cloid: c4 })).status, "refused");
  assert.equal(((await hl.orderStatus(c3)) as { venueStatus: string }).venueStatus, "iocCancelRejected");
  assert.equal(((await hl.orderStatus(c4)) as { venueStatus: string }).venueStatus, "minTradeNtlRejected");
  // A new order reusing c1 trades again: it closes the short; orderStatus(c1) now names it.
  const reused = await filled(ioc(hl, "buy", 0.0002, { cloid: c1, reduceOnly: true }));
  assert.equal((await state(hl)).position, null);
  const now = await hl.orderStatus(c1);
  assert.ok(now.status === "order" && now.oid === reused.oid && reused.oid !== placed.oid, "paper-rules.test.ts:208: now.status === 'order' && now.oid === reused.oid && reused.oid !== placed.oid");
});

// ── Replays, expiry and nonces ───────────────────────────────────────────────────────────────────────────────────

test("HL rule: re-sending a signed action (same nonce) is refused as a duplicate and changes nothing, an order the venue refused too; the same action at a new nonce executes again", async () => {
  const { hl } = venue();
  await setLeverage(hl, 10);
  await filled(ioc(hl, "sell", 0.0004));
  const sink: SignedHlAction[] = [];
  assert.deepEqual(await moveMargin(hl, 1, sink), { status: "ok" });
  const raw = (await pos(hl)).rawMargin;
  const signed = sink[0]!;
  assert.deepEqual(await hl.resubmit(signed), { status: "duplicate", error: `Invalid nonce: duplicate nonce ${signed.nonce}` });
  assert.equal((await pos(hl)).rawMargin, raw);
  // A refused action's nonce is used up too.
  const refusedSink: SignedHlAction[] = [];
  assert.equal((await moveMargin(hl, 10_000, refusedSink)).status, "refused");
  assert.equal((await hl.resubmit(refusedSink[0]!)).status, "duplicate");
  // Re-signed (new nonce): applied again.
  assert.deepEqual(await moveMargin(hl, 1), { status: "ok" });
  close((await pos(hl)).rawMargin - raw, 1);
  // A payload changed after signing no longer carries a valid signature.
  const forged = { ...signed, nonce: signed.nonce + 1_000 };
  assert.match(((await hl.resubmit(forged)) as { error: string }).error, /does not exist/);
});

test("HL rule: a noop with a lost action's nonce fences it out (accepted; the late action is a duplicate); on a landed or an expired action's nonce the fence is the duplicate", async () => {
  const { hl, clock } = venue();
  await setLeverage(hl, 10);
  await filled(ioc(hl, "sell", 0.0004));
  const raw0 = (await pos(hl)).rawMargin;
  // Lost before it reached the venue, then fenced.
  hl.faults.timeoutBeforeApply();
  const held: SignedHlAction[] = [];
  await assert.rejects(moveMargin(hl, 1, held), HlTransportError);
  assert.equal(await hl.fence(held[0]!.nonce), "accepted");
  assert.equal((await hl.resubmit(held[0]!)).status, "duplicate");
  assert.equal((await pos(hl)).rawMargin, raw0);
  // Landed: the fence is the duplicate.
  const landed: SignedHlAction[] = [];
  await moveMargin(hl, 1, landed);
  assert.equal(await hl.fence(landed[0]!.nonce), "duplicate");
  // Expired: refused, its nonce burned (the fence is a duplicate), an order's cloid stays unknownOid.
  const c = cloid();
  const expired = await ioc(hl, "sell", 0.0002, { cloid: c, expiresAfter: clock.t - 5_000 });
  assert.deepEqual(expired, { status: "refused", error: "Action already expired" });
  const lastNonce = hl.processed.at(-1)!.nonce;
  assert.equal(await hl.fence(lastNonce), "duplicate");
  assert.deepEqual(await hl.orderStatus(c), { status: "unknownOid" });
  assert.deepEqual(await hl.sendMargin({ asset: 0, isBuy: false, usd: 1 }, { expiresAfter: clock.t - 1, beforeSend: () => {} }), { status: "refused", error: "Action already expired", expired: true });
});

test("HL rule: a nonce must be under now + 1 day − 120.5 s and at or above the smallest of the signer's 100 highest; gaps are accepted; seen nonces stay used", async () => {
  const { hl, clock } = venue();
  const noop = (nonce: number) => hl.fence(nonce).catch((e: Error) => e.message);
  assert.match(String(await noop(clock.t + 86_400_000)), /nonce too high/);
  const base = clock.t + 10_000;
  for (let i = 0; i < 100; i++) assert.equal(await noop(base + 2 * i), "accepted");
  assert.equal(await noop(base - 1), "tooLow");
  assert.equal(await noop(base - 1), "duplicate"); // refused as too low, and now seen
  assert.equal(await noop(base + 1), "accepted"); // a gap above the smallest: evicts base
  assert.equal(await noop(base), "duplicate"); // evicted from the 100, still used
  assert.equal(await noop(base + 100), "duplicate");
  assert.equal(await noop(base + 3), "accepted");
});

// ── The paper's faults ───────────────────────────────────────────────────────────────────────────────────────────

test("paper faults: rejectNext refuses new actions (not fences); rejectUntil holds until its rung is reached; partialFill fills whole lots of a share", async () => {
  const { hl } = venue();
  await setLeverage(hl, 10);
  hl.faults.rejectNext(2);
  const c = cloid();
  assert.equal((await ioc(hl, "sell", 0.0002, { cloid: c })).status, "refused");
  assert.equal(((await hl.orderStatus(c)) as { venueStatus: string }).venueStatus, "rejected");
  assert.equal((await setLeverage(hl, 12)).status, "refused");
  assert.equal(await hl.fence(hl.now() + 1_000), "accepted");
  await filled(ioc(hl, "sell", 0.0002));
  hl.faults.rejectUntil("recovery");
  assert.equal((await ioc(hl, "sell", 0.0002)).status, "refused");
  hl.faults.reached("L0");
  assert.equal((await ioc(hl, "sell", 0.0002)).status, "refused");
  hl.faults.reached("L2");
  await filled(ioc(hl, "sell", 0.0002));
  hl.faults.partialFill(0.5);
  const c2 = cloid();
  assert.equal((await filled(ioc(hl, "sell", 0.00025, { cloid: c2 }))).size, 0.00012);
  const st = await hl.orderStatus(c2);
  assert.ok(st.status === "order" && st.venueStatus === "canceled" && st.filled === 0.00012 && st.origSize === 0.00025, "paper-rules.test.ts:297: st.status === 'order' && st.venueStatus === 'canceled' && st.filled === 0.00012 && st.orig");
});

test("paper faults: timeoutAfterApply applies then loses the reply; timeoutBeforeApply loses the request, or delivers it later as of then (visible after a lag); down fails reads too", async () => {
  const { hl, clock } = venue();
  await setLeverage(hl, 10);
  hl.faults.timeoutAfterApply();
  const c1 = cloid();
  await assert.rejects(ioc(hl, "sell", 0.0002, { cloid: c1 }), HlTransportError);
  assert.equal((await pos(hl)).size, -0.0002);
  assert.equal(((await hl.orderStatus(c1)) as { filled: number }).filled, 0.0002);
  // Lost on the way, then delivered 20 s later, shown 10 s after that.
  const c2 = cloid();
  hl.faults.timeoutBeforeApply({ deliverAt: clock.t + 20_000, visibleAfterMs: 10_000 });
  await assert.rejects(ioc(hl, "sell", 0.0002, { cloid: c2 }), HlTransportError);
  assert.equal((await pos(hl)).size, -0.0002);
  clock.t += 20_000;
  assert.equal((await pos(hl)).size, -0.0004);
  assert.deepEqual(await hl.orderStatus(c2), { status: "unknownOid" });
  clock.t += 10_000;
  assert.equal(((await hl.orderStatus(c2)) as { venueStatus: string }).venueStatus, "filled");
  // Delivered after its expiry: refused as expired, nothing traded.
  const c3 = cloid();
  hl.faults.timeoutBeforeApply({ deliverAt: (s) => s.expiresAfter + 1 });
  await assert.rejects(ioc(hl, "sell", 0.0002, { cloid: c3 }), HlTransportError);
  clock.t += 60_000;
  assert.equal((await pos(hl)).size, -0.0004);
  assert.deepEqual(await hl.orderStatus(c3), { status: "unknownOid" });
  assert.equal(hl.processed.at(-1)!.error, "Action already expired");
  hl.faults.down();
  await assert.rejects(hl.readState("BTC"), HlTransportError);
  await assert.rejects(hl.orderStatus(c1), HlTransportError);
  await assert.rejects(ioc(hl, "sell", 0.0002), HlTransportError);
  hl.faults.up();
  await hl.readState("BTC");
});

test("paper fromAccount mirrors a live account's market, free and spot USDC, position (deposit from marginUsed) and setting", async () => {
  const market: PerpMarket = { ...BTC, mid: 79_990, mark: 80_000 };
  const account: HyperliquidAccount = {
    abstraction: "default",
    perpEquity: 112,
    withdrawable: 100,
    spotUsdc: 7,
    positions: [{ coin: "BTC", size: -0.001, entryPrice: 81_000, liquidationPrice: 88_000, marginUsed: 12, leverage: { type: "isolated", value: 9 } }],
  };
  const real = { network: "testnet" as const, account: ME as Hex, readMarket: async () => market, readAccount: async () => account };
  const paper = await PaperHyperliquid.fromAccount(real, "BTC", { now: () => T0 });
  const s = await paper.readState("BTC");
  assert.deepEqual([s.account.withdrawable, s.account.spotUsdc, s.leverage.value, s.position!.size, s.position!.entryPrice], [100, 7, 9, -0.001, 81_000]);
  close(s.position!.margin, 12);
  // rawUsd = marginUsed − szi × mark.
  close(s.position!.rawMargin, 12 + 0.001 * 80_000);
  assert.equal((await paper.readMarket("BTC")).mid, 79_990);
  await assert.rejects(PaperHyperliquid.fromAccount({ ...real, readAccount: async () => ({ ...account, positions: [{ ...account.positions[0]!, leverage: { type: "cross", value: 9 } }] }) }, "BTC"), /cross-margined/);
});
