import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
const primaryActor = disposableAccountFromKey(generateDisposableKey()).address;
/** The fake bridge's fees per direction, latency, its credit by time, and the FakeBridgeFaults modes (bridge/fake.ts). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { FAKE_BRIDGE_FEES, fakeBridgeFees, FakeBridge, HL_GAS_ONLY_WITHDRAW_FEE, type FakeBridgeOptions } from "../src/bridge/fake.ts";
import { BRIDGE_KIND, readsLandCredits, transferFromJournal, type Direction } from "../src/bridge/types.ts";
import { Journal } from "../src/state/journal.ts";

const ME: Address = primaryActor;

function setup(o: Partial<FakeBridgeOptions> = {}) {
  const path = join(mkdtempSync(join(tmpdir(), "lfa-fake-bridge-")), "journal.ndjson");
  const clock = { t: 1_000_000 };
  const moves: string[] = [];
  const options: FakeBridgeOptions = {
    journal: new Journal(path),
    chain: "base",
    delayMs: { toHyperCore: 60_000, fromHyperCore: 30_000 },
    fee: FAKE_BRIDGE_FEES,
    recipients: { toHyperCore: ME, fromHyperCore: ME },
    debit: async (t, total) => void moves.push(`debit ${t.direction} ${total}`),
    credit: async (t, amount) => void moves.push(`credit ${t.direction} ${amount}`),
    now: () => clock.t,
    ...o,
  };
  return { bridge: new FakeBridge(options), options, clock, moves, path };
}

const send = async (b: FakeBridge, amount: bigint, d: Direction) => b.send(await b.quote(amount, d));

test("fake bridge, Hyperliquid's withdrawal fee as gas alone (fakeBridgeFees \"gas\": its ledger's $0.001631 after the first withdrawal): debited on top of the amount instead of $1; the routes' own fees unchanged", async () => {
  assert.equal(fakeBridgeFees(), FAKE_BRIDGE_FEES);
  assert.equal(fakeBridgeFees("flat"), FAKE_BRIDGE_FEES);
  const gas = fakeBridgeFees("gas");
  assert.equal(HL_GAS_ONLY_WITHDRAW_FEE, 1_631n);
  assert.deepEqual(gas, { toHyperCore: FAKE_BRIDGE_FEES.toHyperCore, fromHyperCore: { fixed: 200_000n, sourceDebit: 1_631n } });
  const { bridge, moves, options } = setup({ fee: gas });
  const t = await send(bridge, 100_000_000n, "fromHyperCore");
  assert.deepEqual(moves, ["debit fromHyperCore 100001631"]);
  assert.equal(t.fee, 200_000n);
  assert.equal(String(options.journal.action(t.id)!.steps[0]!.data.sourceDebit), "1631", "journaled with the transfer");
});

test("fake bridge: in 0.25 USDC + 1.3 bps, out 0.20 USDC with Hyperliquid's $1 debited on top; latency per direction", async () => {
  const { bridge, clock, moves } = setup();
  const qin = await bridge.quote(1_000_000_000n, "toHyperCore");
  assert.deepEqual([qin.fee, qin.etaSeconds], [250_000n + 130_000n, 60]);
  const qout = await bridge.quote(100_000_000n, "fromHyperCore");
  assert.deepEqual([qout.fee, qout.etaSeconds], [200_000n, 30]);
  // 1.3 bps rounds up: 1 USDC base unit pays 1.
  assert.equal((await bridge.quote(1n, "toHyperCore")).fee, 250_001n);
  const tin = await bridge.send(qin);
  const tout = await bridge.send(qout);
  assert.deepEqual(moves, ["debit toHyperCore 1000000000", "debit fromHyperCore 101000000"]);
  clock.t += 30_000;
  assert.deepEqual((await bridge.resume()).map((t) => [t.id, t.status]), [
    [tin.id, "sent"],
    [tout.id, "arrived"],
  ]);
  clock.t += 30_000;
  assert.equal((await bridge.status(tin.id)).status, "arrived");
  assert.deepEqual(moves.slice(2), ["credit fromHyperCore 99800000", "credit toHyperCore 999620000"]);
});

test("fake bridge: fail at quote or send refuses with nothing moved; clear() disarms what has not fired", async () => {
  const { bridge, options, moves } = setup();
  bridge.faults.fail("quote", 2);
  await assert.rejects(bridge.quote(100_000_000n, "toHyperCore"), /refused the quote/);
  await assert.rejects(bridge.quote(100_000_000n, "toHyperCore"), /refused the quote/);
  const q = await bridge.quote(100_000_000n, "toHyperCore");
  bridge.faults.fail("send");
  await assert.rejects(bridge.send(q), /refused the send \(armed fault\); nothing was bridged/);
  const [failed] = options.journal.actions(BRIDGE_KIND);
  assert.deepEqual([failed!.steps.map((s) => s.step), failed!.done], [["intent", "failed"], true]);
  assert.deepEqual([moves, bridge.inFlight()], [[], []]);
  assert.equal((await bridge.send(q)).status, "sent");
  bridge.faults.fail("send", 3);
  bridge.faults.clear();
  assert.equal((await bridge.send(q)).status, "sent");
  assert.throws(() => bridge.faults.fail("send", 0), /positive count/);
  assert.throws(() => bridge.faults.late(-1), /delay ≥ 0/);
});

test("fake bridge: failed after the burn is debited and held in flight with CHECK MANUALLY, across a restart, until clear()", async () => {
  const { bridge, options, clock, moves } = setup();
  bridge.faults.fail("afterBurn");
  const t = await send(bridge, 100_000_000n, "toHyperCore");
  assert.equal(t.status, "sent");
  assert.match(t.note!, /^CHECK MANUALLY: /);
  assert.deepEqual(moves, ["debit toHyperCore 100000000"]);
  clock.t += 10 * 60_000;
  assert.equal((await bridge.status(t.id)).status, "sent");
  const restarted = new FakeBridge(options);
  assert.equal((await restarted.status(t.id)).status, "sent");
  // The next transfer is not affected.
  assert.equal((await send(restarted, 100_000_000n, "toHyperCore")).note, undefined);
  restarted.faults.clear();
  const done = await restarted.status(t.id);
  assert.deepEqual([done.status, done.note], ["arrived", undefined]);
});

test("fake bridge: stuck stays sent (no manual-check note) past its eta until clear(); late arrives that much after its eta", async () => {
  const { bridge, options, clock } = setup();
  bridge.faults.stuck();
  const stuck = await send(bridge, 100_000_000n, "toHyperCore");
  assert.ok(stuck.note && !stuck.note.startsWith("CHECK MANUALLY"));
  bridge.faults.late(45_000);
  const late = await send(bridge, 100_000_000n, "fromHyperCore");
  const onTime = await send(bridge, 100_000_000n, "fromHyperCore");
  clock.t += 30_000;
  assert.deepEqual((await bridge.resume()).map((x) => x.status), ["sent", "sent", "arrived"]);
  clock.t += 44_999;
  assert.equal((await new FakeBridge(options).status(late.id)).status, "sent");
  clock.t += 1;
  assert.equal((await bridge.status(late.id)).status, "arrived");
  clock.t += 3_600_000;
  assert.equal((await new FakeBridge(options).status(stuck.id)).status, "sent"); // held across a restart
  bridge.faults.clear();
  assert.deepEqual((await bridge.status(stuck.id)).status, "arrived");
  assert.equal(onTime.status, "sent");
});

test("fake bridge, credit by time (creditMs: live CCTP fast shows on Hyperliquid ~10 s before Iris reports it): the destination is credited at the first creditDue() once due, journaled minted (attested), once; the journal says arrived only when status() is asked after its delay, without crediting again; a late transfer credits late, a held one not until clear()", async () => {
  const { bridge, options, clock, moves } = setup({ creditMs: { toHyperCore: 5_000 } });
  const t = await send(bridge, 100_000_000n, "toHyperCore");
  // A direction without a credit time credits on arrival, as before.
  const out = await send(bridge, 50_000_000n, "fromHyperCore");
  assert.deepEqual(moves, ["debit toHyperCore 100000000", "debit fromHyperCore 51000000"]);
  clock.t += 4_999;
  await bridge.creditDue();
  assert.equal(moves.length, 2, "not due yet");
  clock.t += 1;
  await Promise.all([bridge.creditDue(), bridge.creditDue()]);
  assert.deepEqual(moves.slice(2), ["credit toHyperCore 99737000"], "credited once, by time, however many reads ask at once");
  const a = options.journal.action(t.id)!;
  assert.deepEqual([a.step, a.done, transferFromJournal(a).status], ["minted", false, "attested"]);
  assert.deepEqual(bridge.uncredited().map((x) => x.id), [out.id], "credited: on its venue, no longer only in flight");
  assert.deepEqual(bridge.inFlight().map((x) => x.id), [t.id, out.id], "still in flight: the bridge has not reported it");
  // Polled before its delay: still attested; after it: arrived, with no second credit.
  assert.equal((await bridge.status(t.id)).status, "attested");
  clock.t += 55_000;
  await bridge.creditDue();
  assert.deepEqual((await bridge.resume()).map((x) => x.status), ["arrived", "arrived"]);
  assert.deepEqual(moves.slice(2), ["credit toHyperCore 99737000", "credit fromHyperCore 49800000"]);
  // A restarted bridge on the same journal keeps each transfer's credit time; late and held transfers credit later.
  const again = new FakeBridge({ ...options, creditMs: 5_000 });
  again.faults.late(10_000);
  const late = await send(again, 100_000_000n, "toHyperCore");
  again.faults.stuck();
  const held = await send(again, 100_000_000n, "toHyperCore");
  clock.t += 5_000;
  await new FakeBridge(options).creditDue();
  assert.equal(moves.length, 6, "the late one is not due, the held one is held");
  clock.t += 10_000;
  await new FakeBridge(options).creditDue();
  assert.equal(moves.at(-1), "credit toHyperCore 99737000");
  assert.deepEqual(again.uncredited().map((x) => x.id), [held.id]);
  again.faults.clear();
  await again.creditDue();
  assert.deepEqual(again.uncredited(), [], "released: its credit, long due, lands at the next read");
  assert.equal((await again.status(late.id)).status, "attested");
});

test("readsLandCredits (the rehearsal's and sim-world's venue reads): a balance read lands the fake bridge's due credit first, so it shows the credit; with nothing due the read is called at once (reads started together keep their order); another method, or a bridge with no creditDue (the real one), reads as it is", async () => {
  const venue = {
    free: 0,
    order: [] as string[],
    async balance() {
      this.order.push("balance");
      return this.free;
    },
    async market() {
      this.order.push("market");
      return 1;
    },
  };
  const { bridge, clock } = setup({ creditMs: 1_000, credit: async (_t, amount) => void (venue.free += Number(amount) / 1e6) });
  const seen = readsLandCredits(venue, bridge, ["balance"]);
  assert.equal(readsLandCredits(venue, {}, ["balance"]), venue, "no creditDue: the venue itself");
  await send(bridge, 10_000_000n, "toHyperCore");
  await Promise.all([seen.balance(), seen.market()]);
  assert.deepEqual(venue.order, ["balance", "market"], "nothing due: called at once, in order");
  clock.t += 1_000;
  assert.equal(await seen.market(), 1);
  assert.equal(venue.free, 0, "another method lands nothing");
  assert.equal(await seen.balance(), 9.7487, "the balance read shows the credit (10 less 0.25 + 1.3 bps)");
  assert.equal(await seen.balance(), 9.7487, "once");
});
