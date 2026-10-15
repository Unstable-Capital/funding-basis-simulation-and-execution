import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
const primaryActor = disposableAccountFromKey(generateDisposableKey()).address;
const alternativeActor = disposableAccountFromKey(generateDisposableKey()).address;
/**
 * TxLane (chain/txlane.ts) and the nonce allocator (chain/nonce.ts) against an in-memory chain: the journaled Base
 * key of decision 5 (estimate → sign → record → broadcast; same bytes before the deadline, a cancel at the nonce
 * after it; whichever mines settles both), resumed from every journal step, and shared with the bridge.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InfoClient } from "@nktkas/hyperliquid";
import { createPublicClient, createWalletClient, keccak256, parseTransaction, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { bridgeAddresses } from "../src/bridge/addresses.ts";
import { HyperCoreBridge } from "../src/bridge/bridge.ts";
import type { IrisFees } from "../src/bridge/cctp.ts";
import { BRIDGE_DEFAULTS } from "../src/bridge/config.ts";
import { BRIDGE_KIND, TransferInFlightError } from "../src/bridge/types.ts";
import { NonceAllocator } from "../src/chain/nonce.ts";
import { TxLane, TxPendingError, TxRefusedError, type BaseTxKey, type TxPoint } from "../src/chain/txlane.ts";
import { EXECUTION } from "../src/engine/types.ts";
import type { Call } from "../src/markets/types.ts";
import { Journal } from "../src/state/journal.ts";
import { Crash, keyRecorder, type KeyRecorder } from "./helpers/episode-keys.ts";
import { FakeChain, type FakeChainOptions } from "./helpers/fake-chain.ts";

const TARGET: Address = alternativeActor.toLowerCase() as Address;
const ME: Address = primaryActor;
const call = (data: Hex = "0x1234"): Call => ({ to: TARGET, data, description: "test call" });
const BASE_FEES: IrisFees = [
  { finalityThreshold: 1000, minimumFee: 1.3, forwardFee: { low: 230691, med: 243699, high: 256706 } },
  { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 230691, med: 243699, high: 256706 } },
];

/** A chain, a signer, a journal on disk and a clock that advances only when the lane sleeps. */
function world(o: FakeChainOptions = {}) {
  const chain = new FakeChain(o);
  const path = join(mkdtempSync(join(tmpdir(), "lfa-txlane-")), "journal.ndjson");
  const account = privateKeyToAccount(generatePrivateKey());
  const client = createPublicClient({ chain: base, transport: chain.transport(), pollingInterval: 5 }) as PublicClient;
  const wallet = createWalletClient({ account, chain: base, transport: chain.transport(), pollingInterval: 5 });
  const clock = { t: 1_800_000_000_000 };
  const w = {
    chain,
    clock,
    account,
    client,
    wallet,
    journal: new Journal(path),
    /** Runs after every sleep of a lane (one poll). */
    onSleep: undefined as undefined | (() => void),
    allocator: () => new NonceAllocator({ client, account: account.address, journal: w.journal, bridge: { chain: "base", network: "mainnet" } }),
    lane: undefined as unknown as TxLane,
    makeLane() {
      return new TxLane({
        client,
        wallet,
        nonces: w.allocator(),
        now: () => clock.t,
        sleep: async (ms) => {
          clock.t += ms;
          w.onSleep?.();
        },
        pollMs: 1_000,
        rebroadcastMs: 5_000,
      });
    },
    /** The process died: the journal is reopened from disk, with a new lane on it. */
    restart() {
      w.journal.close();
      w.journal = new Journal(path);
      w.lane = w.makeLane();
    },
    bridge() {
      return new HyperCoreBridge({
        network: "mainnet",
        chain: "base",
        config: BRIDGE_DEFAULTS,
        journal: w.journal,
        evm: { client, account: account.address, wallet },
        hyperliquid: { info: { config_: { transport: { isTestnet: false } } } as unknown as InfoClient, account: ME },
        hyperEvm: { getChainId: async () => 999 } as unknown as PublicClient,
        apis: { iris: { fees: async () => BASE_FEES, messages: async () => [] } },
      });
    },
    count: (raw: Hex) => chain.broadcasts.filter((r) => r === raw).length,
  };
  w.lane = w.makeLane();
  return w;
}
type World = ReturnType<typeof world>;

/** Crash the send at `point`. */
const crashAt = (point: TxPoint) => (p: TxPoint) => {
  if (p === point) throw new Crash(p);
};

const fees = (raw: Hex) => {
  const t = parseTransaction(raw);
  return { maxFeePerGas: t.maxFeePerGas!, tip: t.maxPriorityFeePerGas! };
};

/** Settle every open key of the step (as the engine's resume does) and return each one's settlement status. */
async function resume(w: World, rec: KeyRecorder): Promise<string[]> {
  const out: string[] = [];
  for (const k of rec.open()) out.push((await w.lane.settle(k, rec)).status);
  return out;
}

/** Exactly one transaction mined at `nonce`, it is `hash`, and among the step's keys only it (if ours) settled applied. */
function assertOnePerNonce(w: World, rec: KeyRecorder, nonce: number, hash: Hex) {
  const mined = w.chain.minedAt(w.account.address, nonce);
  assert.deepEqual(mined.map((t) => t.hash), [hash]);
  assert.deepEqual(rec.open(), []);
  const applied = [...rec.settlements()].filter(([h, s]) => s.status === "applied" && rec.keys().some((k) => k.hash === h && k.nonce === nonce));
  assert.ok(applied.length <= 1);
  if (rec.keys().some((k) => k.hash === hash)) assert.deepEqual(applied.map(([h]) => h), [hash]);
}

// ---------------------------------------------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------------------------------------------

test("send: simulated, signed at the allocator's nonce with 3 × base fee + tip, journaled before its broadcast, settled by its receipt", async () => {
  const w = world({ automine: true });
  const rec = keyRecorder(w.journal);
  const journaledFirst: boolean[] = [];
  w.chain.onBroadcast = (tx) => journaledFirst.push(rec.keys().some((k) => k.hash === tx.hash));
  const start = w.clock.t;
  const out = await w.lane.send(call(), rec);
  assert.equal(out.status, "success");
  const key = out.key;
  assert.deepEqual([key.kind, key.nonce, key.hash, key.deadline], ["baseTx", 0, keccak256(key.raw), start + EXECUTION.baseDeadlineMs.normal]);
  assert.deepEqual(journaledFirst, [true]);
  const tx = parseTransaction(key.raw);
  assert.deepEqual([tx.to, tx.data, tx.gas, tx.chainId, tx.value ?? 0n], [TARGET, "0x1234", 65_000n, 8453, 0n]); // 50,000 × 1.3
  assert.deepEqual(fees(key.raw), { maxFeePerGas: 3n * w.chain.baseFee + w.chain.tip, tip: w.chain.tip });
  const s = rec.settlements().get(key.hash)!;
  assert.deepEqual(s, { status: "applied", note: "mined in block 101", block: 101 });
  assert.equal(out.costWei, 21_000n * (w.chain.baseFee + w.chain.tip));
  assertOnePerNonce(w, rec, 0, key.hash);

  // The next key takes the next nonce; an emergency's fee headroom is 10 × and its deadline 30 s.
  const urgent = keyRecorder(w.journal, { episode: rec.episode, step: 1, urgent: true });
  const u = await w.lane.send(call(), urgent);
  assert.equal(u.key.nonce, 1);
  assert.equal(fees(u.key.raw).maxFeePerGas, 10n * w.chain.baseFee + w.chain.tip);
  assert.equal(u.key.deadline, w.clock.t + EXECUTION.baseDeadlineMs.urgent);
});

test("send: a refused simulation signs, journals and sends nothing, and leaves the nonce free; the re-quote runs once, before the estimate", async () => {
  const w = world({ automine: true, refuses: (c) => c.data === "0xdead" });
  const rec = keyRecorder(w.journal);
  await assert.rejects(w.lane.send(call("0xdead"), rec), (err: unknown) => err instanceof TxRefusedError && /refused by its simulation .*nothing was sent/.test(err.message));
  assert.deepEqual([rec.keys(), w.chain.broadcasts], [[], []]);

  // Call.refresh (P4's re-quote of a swap) runs before the estimate, never after signing.
  const order: string[] = [];
  const quoted: Call = { ...call("0xdead"), refresh: async () => (order.push(`refresh after ${w.chain.calls.filter((m) => m === "eth_estimateGas").length} estimates`), "0xbeef") };
  const out = await w.lane.send(quoted, rec);
  assert.deepEqual(order, ["refresh after 1 estimates"]); // only the refused call's estimate came before it
  assert.equal(parseTransaction(out.key.raw).data, "0xbeef");
  assert.equal(out.key.nonce, 0); // the refused call used up nothing
});

test("send: not mined → the same bytes again (also after the node dropped them); past the deadline a cancel at the nonce, fees × 1.5, recorded before its broadcast; the cancel mines: tx none, cancel applied", async () => {
  const w = world();
  const rec = keyRecorder(w.journal);
  const spike = 1_000n * w.chain.baseFee;
  let between = 0n;
  let dropped = false;
  const cancelJournaledFirst: boolean[] = [];
  w.chain.onBroadcast = (tx) => {
    if (tx.to?.toLowerCase() === w.account.address.toLowerCase()) cancelJournaledFirst.push(rec.keys().some((k) => k.hash === tx.hash && k.cancelOf));
  };
  w.onSleep = () => {
    const [key, cancel] = rec.keys();
    if (!dropped && key && w.clock.t - key.deadline > -110_000) {
      w.chain.drop(key.hash); // anvil_dropTransaction: the node forgot it
      dropped = true;
    }
    if (!cancel) return void w.chain.mine({ baseFee: spike }); // a base-fee spike above its maxFee: stuck
    between ||= (fees(key!.raw).maxFeePerGas + fees(cancel.raw).maxFeePerGas) / 2n;
    w.chain.mine({ baseFee: between }); // the cancel pays it, the tx does not
  };
  const out = await w.lane.send(call(), rec);
  const [key, cancel] = rec.keys() as [BaseTxKey, BaseTxKey];
  assert.equal(out.status, "cancelled");
  assert.equal(out.receipt?.transactionHash, cancel.hash);
  assert.ok(w.count(key.raw) >= 2 && dropped, "the same signed bytes went out again after the drop");
  assert.ok(w.chain.broadcasts.every((r) => r === key.raw || r === cancel.raw), "nothing but the tx and its cancel was signed");
  // The cancel: a 0-value self-send at the nonce, both fees × 1.5, recorded (as a cancel of the tx) before its broadcast.
  const c = parseTransaction(cancel.raw);
  assert.deepEqual([c.to?.toLowerCase(), c.value ?? 0n, c.data ?? "0x", c.gas, c.nonce], [w.account.address.toLowerCase(), 0n, "0x", 21_000n, key.nonce]);
  assert.deepEqual(fees(cancel.raw), { maxFeePerGas: (fees(key.raw).maxFeePerGas * 3n) / 2n, tip: (fees(key.raw).tip * 3n) / 2n });
  assert.equal(cancel.cancelOf, key.hash);
  assert.ok(cancelJournaledFirst.length > 0 && cancelJournaledFirst.every(Boolean));
  assert.ok(cancel.deadline - EXECUTION.baseDeadlineMs.normal >= key.deadline, "cancelled only once past the deadline");
  const s = rec.settlements();
  assert.equal(s.get(key.hash)!.status, "none");
  assert.match(s.get(key.hash)!.note, /^cancelled: 0x[0-9a-f]{64} took nonce 0/);
  assert.equal(s.get(cancel.hash)!.status, "applied");
  assertOnePerNonce(w, rec, 0, cancel.hash);
});

test("send: the tx mines after its cancel was recorded (the cancel never reached the pool): tx applied, cancel none", async () => {
  const w = world({ loses: (tx) => tx.data === "0x" });
  const rec = keyRecorder(w.journal);
  w.onSleep = () => {
    const [, cancel] = rec.keys();
    w.chain.mine(cancel ? {} : { baseFee: 1_000n * w.chain.baseFee });
  };
  const out = await w.lane.send(call(), rec);
  const [key, cancel] = rec.keys() as [BaseTxKey, BaseTxKey];
  assert.equal(out.status, "success");
  assert.equal(cancel.cancelOf, key.hash);
  assert.deepEqual(
    [...rec.settlements()].map(([h, s]) => [h, s.status]),
    [
      [key.hash, "applied"],
      [cancel.hash, "none"],
    ],
  );
  assert.match(rec.settlements().get(cancel.hash)!.note, /mined first at nonce 0/);
  assertOnePerNonce(w, rec, 0, key.hash);
});

test("send: neither mines by the cancel's deadline: TxPendingError with both keys open; resume broadcasts the cancel only, then settles both", async () => {
  const w = world();
  const rec = keyRecorder(w.journal);
  w.onSleep = () => void w.chain.mine({ baseFee: 1_000n * w.chain.baseFee });
  const err = await w.lane.send(call(), rec).then(
    () => assert.fail("expected TxPendingError"),
    (e: unknown) => e,
  );
  assert.ok(err instanceof TxPendingError);
  const [key, cancel] = rec.open() as [BaseTxKey, BaseTxKey];
  assert.equal(cancel.cancelOf, key.hash);
  const sent = w.chain.broadcasts.length;
  assert.deepEqual(await resume(w, rec), ["pending", "pending"]);
  assert.deepEqual(w.chain.broadcasts.slice(sent), [cancel.raw, cancel.raw]);
  w.chain.mine();
  assert.deepEqual(await resume(w, rec), ["none", "applied"]);
  assertOnePerNonce(w, rec, 0, cancel.hash);
});

// ---------------------------------------------------------------------------------------------------------------
// Resume from every journal step
// ---------------------------------------------------------------------------------------------------------------

test("resume: crash before the intent: nothing journaled or sent, and the next send takes the same nonce", async () => {
  const w = world({ automine: true });
  const rec = keyRecorder(w.journal);
  await assert.rejects(w.lane.send(call(), { ...rec, at: crashAt("before:intent") }), Crash);
  w.restart();
  const again = keyRecorder(w.journal, { episode: rec.episode });
  assert.deepEqual([again.keys(), w.chain.broadcasts], [[], []]);
  const out = await w.lane.send(call(), again);
  assert.equal(out.key.nonce, 0);
});

for (const late of [false, true]) {
  test(`resume: crash after the intent, before the broadcast; resumed ${late ? "past the deadline: cancelled, never broadcast" : "before the deadline: the journaled bytes go out"}`, async () => {
    const w = world();
    const rec = keyRecorder(w.journal);
    await assert.rejects(w.lane.send(call(), { ...rec, at: crashAt("after:intent") }), Crash);
    assert.deepEqual(w.chain.broadcasts, []);
    w.restart();
    const r = keyRecorder(w.journal, { episode: rec.episode });
    const [key] = r.open() as [BaseTxKey];
    if (late) w.clock.t = key.deadline;
    assert.deepEqual(await resume(w, r), ["pending"]);
    if (!late) {
      assert.deepEqual(w.chain.broadcasts, [key.raw]);
      w.chain.mine();
      assert.deepEqual(await resume(w, r), ["applied"]);
      return assertOnePerNonce(w, r, 0, key.hash);
    }
    const [, cancel] = r.keys() as [BaseTxKey, BaseTxKey];
    assert.equal(cancel.cancelOf, key.hash);
    assert.deepEqual(w.chain.broadcasts, [cancel.raw]); // the tx itself is never broadcast past its deadline
    w.chain.mine();
    assert.deepEqual(await resume(w, r), ["none", "applied"]);
    assertOnePerNonce(w, r, 0, cancel.hash);
  });
}

test("resume: crash after the broadcast, before the receipt: the same bytes again, then settled by the receipt", async () => {
  const w = world();
  const rec = keyRecorder(w.journal);
  await assert.rejects(w.lane.send(call(), { ...rec, at: crashAt("after:send") }), Crash);
  w.restart();
  const r = keyRecorder(w.journal, { episode: rec.episode });
  const [key] = r.open() as [BaseTxKey];
  assert.deepEqual(await resume(w, r), ["pending"]);
  assert.deepEqual(w.chain.broadcasts, [key.raw, key.raw]);
  w.chain.mine();
  assert.deepEqual(await resume(w, r), ["applied"]);
  assertOnePerNonce(w, r, 0, key.hash);
});

test("resume: crash after the receipt, before its settlement: settled applied, nothing sent again", async () => {
  const w = world({ automine: true });
  const rec = keyRecorder(w.journal);
  await assert.rejects(w.lane.send(call(), { ...rec, at: crashAt("before:confirmed") }), Crash);
  w.restart();
  const r = keyRecorder(w.journal, { episode: rec.episode });
  const sent = w.chain.broadcasts.length;
  assert.deepEqual(await resume(w, r), ["applied"]);
  assert.equal(w.chain.broadcasts.length, sent);
  assertOnePerNonce(w, r, 0, r.keys()[0]!.hash);
});

test("resume: crash after the cancel was recorded, before its broadcast: the journaled cancel goes out; whichever mines settles both", async () => {
  const w = world();
  const rec = keyRecorder(w.journal, { crashAfterRecord: (k) => k.cancelOf !== undefined });
  w.onSleep = () => void w.chain.mine({ baseFee: 1_000n * w.chain.baseFee });
  await assert.rejects(w.lane.send(call(), rec), Crash);
  w.onSleep = undefined;
  w.restart();
  const r = keyRecorder(w.journal, { episode: rec.episode });
  const [key, cancel] = r.open() as [BaseTxKey, BaseTxKey];
  assert.equal(cancel.cancelOf, key.hash);
  assert.ok(!w.chain.broadcasts.includes(cancel.raw));
  w.clock.t = cancel.deadline + 1; // past the cancel's own deadline too: never a second cancel, never a fee bump
  assert.deepEqual(await resume(w, r), ["pending", "pending"]);
  assert.equal(r.keys().length, 2);
  assert.ok(w.count(cancel.raw) >= 1);
  w.chain.mine();
  assert.deepEqual(await resume(w, r), ["none", "applied"]);
  assertOnePerNonce(w, r, 0, cancel.hash);
});

test("resume: crash between the two settlements: the other key settles from the same receipt, once", async () => {
  const w = world();
  const rec = keyRecorder(w.journal, { crashAfterSettled: () => true });
  w.onSleep = () => {
    const [, cancel] = rec.keys();
    w.chain.mine(cancel ? {} : { baseFee: 1_000n * w.chain.baseFee });
  };
  await assert.rejects(w.lane.send(call(), rec), Crash);
  w.onSleep = undefined;
  w.restart();
  const r = keyRecorder(w.journal, { episode: rec.episode });
  const [key, cancel] = r.keys() as [BaseTxKey, BaseTxKey];
  assert.deepEqual(r.open().map((k) => k.hash), [key.hash]); // the cancel (mined) was settled first
  assert.deepEqual(await resume(w, r), ["none"]);
  assertOnePerNonce(w, r, 0, cancel.hash);
});

test("resume: the nonce went to a transaction the journal does not know: pending until it is 5 blocks deep, then none", async () => {
  const w = world();
  const rec = keyRecorder(w.journal);
  await assert.rejects(w.lane.send(call(), { ...rec, at: crashAt("after:intent") }), Crash);
  w.restart();
  const r = keyRecorder(w.journal, { episode: rec.episode });
  const [key] = r.open() as [BaseTxKey];
  // The same key signs something else at that nonce outside the service (e.g. by hand), and it mines.
  const foreign = await w.wallet.signTransaction({ to: TARGET, data: "0x99", gas: 50_000n, nonce: 0, maxFeePerGas: 10n ** 12n, maxPriorityFeePerGas: 1n, chain: base });
  w.chain.drop(key.hash);
  await w.client.sendRawTransaction({ serializedTransaction: foreign });
  w.chain.mine();
  w.chain.drop(key.hash);
  for (let i = 0; i < 4; i++) w.chain.mine();
  assert.deepEqual(await resume(w, r), ["pending"]); // 5 blocks deep only after one more
  w.chain.mine();
  assert.deepEqual(await resume(w, r), ["none"]);
  assert.match(r.settlements().get(key.hash)!.note, /nonce 0 went to a transaction not in the journal/);
});

// ---------------------------------------------------------------------------------------------------------------
// The allocator, shared with the bridge
// ---------------------------------------------------------------------------------------------------------------

test("nonce allocator: max(pending, highest journaled + 1); only this bridge's transfers count; concurrent senders never share one", async () => {
  const w = world({ automine: true });
  const nonces = w.allocator();
  assert.equal(await nonces.next(), 0);
  assert.equal(await nonces.next(4), 4);
  // A TxLane key journaled at 3 and never broadcast (pending is still 0): the next is 4.
  const rec = keyRecorder(w.journal);
  rec.record({ kind: "baseTx", nonce: 3, raw: "0x01", hash: keccak256("0x01"), deadline: 1 });
  assert.equal(await nonces.next(), 4);
  // The bridge's signed transactions count, for its own chain and network only.
  const transfer = (id: string, data: Record<string, unknown>, tx: { nonce: number }) => {
    w.journal.append(id, BRIDGE_KIND, "intent", { route: "cctp-fast", chain: "base", network: "mainnet", direction: "toHyperCore", amount: 1n, fee: 0n, recipient: ME, ...data });
    w.journal.append(id, BRIDGE_KIND, "sending", { tx: { ...tx, hash: keccak256(`0x0${tx.nonce}`), raw: "0x02" } });
  };
  transfer("bridge-a", {}, { nonce: 6 });
  assert.equal(await nonces.next(), 7);
  transfer("bridge-b", { network: "testnet" }, { nonce: 20 });
  transfer("bridge-c", { chain: "ethereum" }, { nonce: 21 });
  transfer("bridge-d", { route: "fake" }, { nonce: 22 });
  assert.equal(await nonces.next(), 7);
  assert.deepEqual(nonces.journaled().map((t) => [t.source, t.nonce]), [["txlane", 3], ["bridge", 6]]);

  // In one process, senders that overlap take distinct nonces (the lock spans sign + record).
  const fresh = world({ automine: true });
  const recs = [0, 1, 2].map((step) => keyRecorder(fresh.journal, { step, episode: "episode-x" }));
  const outs = await Promise.all(recs.map((r) => fresh.lane.send(call(), r)));
  assert.deepEqual(outs.map((o) => o.key.nonce).sort(), [0, 1, 2]);
  assert.ok(outs.every((o) => o.status === "success"));
});

test("TxLane and the bridge interleaved across a crash never share a nonce; the bridge's journaled hashes count as ours", async () => {
  const a = bridgeAddresses("mainnet", "base");
  const w = world({ loses: (tx) => tx.to?.toLowerCase() === a.evm.tokenMessenger.toLowerCase() && w.chain.broadcasts.filter((r) => r === tx.raw).length === 1 });
  // 1. TxLane journals nonce 0 and dies before broadcasting it.
  const rec = keyRecorder(w.journal);
  await assert.rejects(w.lane.send(call(), { ...rec, at: crashAt("after:intent") }), Crash);
  // 2. The bridge signs its burn: the RPC's pending nonce is still 0, but the journal holds TxLane's 0, so it takes 1;
  //    its broadcast is lost (in flight, never resent as a new burn).
  let bridge = w.bridge();
  const err = await bridge.send(await bridge.quote(100_000_000n, "toHyperCore")).then(
    () => assert.fail("expected the lost broadcast"),
    (e: unknown) => e,
  );
  assert.ok(err instanceof TransferInFlightError);
  const burn = w.journal.action(err.transfer.id)!.data.tx as { nonce: number; hash: Hex; raw: Hex };
  assert.equal(burn.nonce, 1);
  // 3. Restart: a new TxLane send (the next step) takes 2, past both journaled nonces.
  w.restart();
  bridge = w.bridge();
  const r0 = keyRecorder(w.journal, { episode: rec.episode });
  const r1 = keyRecorder(w.journal, { episode: rec.episode, step: 1 });
  const [k0] = r0.open() as [BaseTxKey];
  assert.deepEqual(await resume(w, r0), ["pending"]); // its bytes go out
  assert.equal((await bridge.status(err.transfer.id)).status, "pending"); // the bridge's too
  w.onSleep = () => void w.chain.mine();
  const k2 = await w.lane.send(call("0x5678"), r1);
  assert.equal(k2.key.nonce, 2);
  assert.deepEqual([0, 1, 2].map((n) => w.chain.minedAt(w.account.address, n).map((t) => t.hash)), [[k0.hash], [burn.hash], [k2.key.hash]]);
  assert.deepEqual(await resume(w, r0), ["applied"]);
  assert.equal((await bridge.status(err.transfer.id)).status, "sent");

  // 4. The other order: the bridge's journaled burn at 3 (lost), then a TxLane send in the same process takes 4.
  const b2 = await bridge.send(await bridge.quote(100_000_000n, "toHyperCore")).then(
    () => assert.fail("expected the lost broadcast"),
    (e: unknown) => e as TransferInFlightError,
  );
  const burn2 = w.journal.action(b2.transfer.id)!.data.tx as { nonce: number; hash: Hex };
  const r2 = keyRecorder(w.journal, { episode: rec.episode, step: 2 });
  w.onSleep = () => void bridge.status(b2.transfer.id).then(() => w.chain.mine());
  const k4 = await w.lane.send(call("0x9abc"), r2);
  assert.deepEqual([burn2.nonce, k4.key.nonce], [3, 4]);
  assert.deepEqual(w.chain.minedAt(w.account.address, 3).map((t) => t.hash), [burn2.hash]);

  // 5. A TxLane key whose nonce a journaled bridge transaction took settles none at once, naming the transfer.
  const r3 = keyRecorder(w.journal, { episode: rec.episode, step: 3 });
  w.onSleep = undefined;
  await assert.rejects(w.lane.send(call(), { ...r3, at: crashAt("after:intent") }), Crash);
  const [k5] = r3.open() as [BaseTxKey];
  const signed = await w.wallet.signTransaction({ to: a.evm.tokenMessenger, data: "0x01", gas: 50_000n, nonce: k5.nonce, maxFeePerGas: 10n ** 12n, maxPriorityFeePerGas: 1n, chain: base });
  w.journal.append("bridge-manual", BRIDGE_KIND, "intent", { route: "cctp-fast", chain: "base", network: "mainnet", direction: "toHyperCore", amount: 1n, fee: 0n, recipient: ME });
  w.journal.append("bridge-manual", BRIDGE_KIND, "sending", { tx: { nonce: k5.nonce, hash: keccak256(signed), raw: signed } });
  // The fake loses each burn's first broadcast: the second goes through.
  await w.client.sendRawTransaction({ serializedTransaction: signed }).catch(() => w.client.sendRawTransaction({ serializedTransaction: signed }));
  w.chain.mine();
  assert.deepEqual(await resume(w, r3), ["none"]);
  assert.match(r3.settlements().get(k5.hash)!.note, new RegExp(`nonce ${k5.nonce} went to ${keccak256(signed)} \\(bridge bridge-manual\\)`));
});

test("txlane: refuses a node-held signer, another account's allocator, a client on another chain, and a record() that journals elsewhere", async () => {
  const w = world({ automine: true });
  const other = privateKeyToAccount(generatePrivateKey());
  assert.throws(
    () => new TxLane({ client: w.client, wallet: createWalletClient({ account: other.address, chain: base, transport: w.chain.transport() }) as never, nonces: w.allocator() }),
    /must be a local \(private-key\) account/,
  );
  assert.throws(() => new TxLane({ client: w.client, wallet: createWalletClient({ account: other, chain: base, transport: w.chain.transport() }), nonces: w.allocator() }), /is not the allocator's account/);
  const wrong = world({ chainId: 1, automine: true });
  const lane = new TxLane({ client: wrong.client, wallet: w.wallet, nonces: w.allocator() });
  await assert.rejects(lane.send(call(), keyRecorder(w.journal)), /the client is on chain 1, the signer on 8453/);
  // A record() that does not land in the allocator's journal never reaches the broadcast.
  const elsewhere = world();
  const stray = keyRecorder(elsewhere.journal);
  await assert.rejects(w.lane.send(call(), stray), /did not journal 0x[0-9a-f]{64} in the allocator's journal/);
  assert.deepEqual(w.chain.broadcasts, []);
});
