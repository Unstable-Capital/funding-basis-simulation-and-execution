import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
const primaryActor = disposableAccountFromKey(generateDisposableKey()).address;
/** The fake bridge's fees per direction, latency, and the FakeBridgeFaults modes (bridge/fake.ts). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { FAKE_BRIDGE_FEES, fakeBridgeFees, FakeBridge, HL_GAS_ONLY_WITHDRAW_FEE, type FakeBridgeOptions } from "../src/bridge/fake.ts";
import { BRIDGE_KIND, type Direction } from "../src/bridge/types.ts";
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
