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
import { createPublicClient, createWalletClient, custom, keccak256, numberToHex, parseTransaction, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { base } from "viem/chains";
import { bridgeAddresses } from "../src/bridge/addresses.ts";
import { HyperCoreBridge } from "../src/bridge/bridge.ts";
import type { IrisFees } from "../src/bridge/cctp.ts";
import { BRIDGE_DEFAULTS } from "../src/bridge/config.ts";
import { BRIDGE_KIND, TransferInFlightError } from "../src/bridge/types.ts";
import { NonceAllocator } from "../src/chain/nonce.ts";
import { newReadFloor } from "../src/chain/rpc.ts";
import { TxLane, TxPendingError, TxRefusedError, type BaseTxKey, type TxPoint } from "../src/chain/txlane.ts";
import { EPISODE_KIND, EXECUTION, type FaultPoint } from "../src/engine/types.ts";
import { ArmedFaults, parseFaults } from "../src/exec/faults.ts";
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

for (const point of ["after:intent", "after:send"] as const) test(`observe-only ${point}: expiry neither broadcasts nor cancels; later receipt settles the same key`, async t => {
  const w = world({ automine: false }); t.after(() => w.journal.close()); const rec = keyRecorder(w.journal);
  await assert.rejects(w.lane.send(call(), { ...rec, at: p => { if (p === point) throw new Crash(); } }), Crash);
  const key = rec.open()[0]!; w.restart(); const resumed = keyRecorder(w.journal, { episode: rec.episode });
  const sent = w.chain.broadcasts.length, keys = resumed.keys().length;
  for (const at of [key.deadline - 1, key.deadline + 1, key.deadline + 1_000_000]) {
    w.clock.t = at; assert.equal((await w.lane.settle(key, resumed, "observe")).status, "pending");
    assert.equal(w.chain.broadcasts.length, sent); assert.equal(resumed.keys().length, keys); assert.equal(resumed.open().length, 1);
  }
  if (point === "after:send") {
    w.chain.mine(); assert.equal((await w.lane.settle(key, resumed, "observe")).status, "applied");
    assert.deepEqual(resumed.open(), []); assert.equal(w.chain.broadcasts.length, sent);
  }
});

test("observe-only original/cancel race records the winner without replaying either request", async t => {
  const w = world({ automine: false }); t.after(() => w.journal.close()); const rec = keyRecorder(w.journal);
  await assert.rejects(w.lane.send(call(), { ...rec, at: p => { if (p === "after:send") throw new Crash(); } }), Crash);
  const key = rec.open()[0]!; w.clock.t = key.deadline + 1; await w.lane.settle(key, rec);
  const cancel = rec.keys().at(-1)!; assert.equal(cancel.cancelOf, key.hash); const sent = w.chain.broadcasts.length;
  w.clock.t = cancel.deadline + 1_000_000;
  assert.equal((await w.lane.settle(key, rec, "observe")).status, "pending"); assert.equal(w.chain.broadcasts.length, sent);
  w.chain.mine();
  assert.equal((await w.lane.settleWithReceipt(key, rec, "observe")).receipt, undefined);
  assert.equal((await w.lane.settle(cancel, rec, "observe")).status, "applied"); assert.deepEqual(rec.open(), []); assert.equal(w.chain.broadcasts.length, sent);
});

test("observe-only reverted receipt is none with its actual receipt, not a zero-fee proof", async t => {
  const w = world({ automine: false, reverts: () => true }); t.after(() => w.journal.close()); const rec = keyRecorder(w.journal);
  await assert.rejects(w.lane.send(call(), { ...rec, at: p => { if (p === "after:send") throw new Crash(); } }), Crash);
  const key = rec.open()[0]!; w.chain.mine(); const sent = w.chain.broadcasts.length;
  const result = await w.lane.settleWithReceipt(key, rec, "observe"); assert.equal(result.settlement.status, "none"); assert.equal(result.receipt!.status, "reverted");
  assert.ok(result.receipt!.gasUsed > 0n); assert.equal(w.chain.broadcasts.length, sent);
});

/** Crash the send at `point`. */
const crashAt = (point: TxPoint) => (p: TxPoint) => {
  if (p === point) throw new Crash(p);
};

const fees = (raw: Hex) => {
  const t = parseTransaction(raw);
  return { maxFeePerGas: t.maxFeePerGas!, tip: t.maxPriorityFeePerGas! };
};
/** × 1.5, rounded up (a replacement must pay at least that). */
const bumped = (fee: bigint) => (fee * 3n + 1n) / 2n;

/** A signed transaction of `account` at `nonce` for `chainId`, as the journal holds them. */
const signedAt = (account: PrivateKeyAccount, nonce: number, chainId = 8453) =>
  account.signTransaction({ type: "eip1559", chainId, nonce, to: TARGET, gas: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, value: 0n });

/** The hashes the journal holds: the episode keys' and the bridge transfers' signed transactions. */
const journaledHashes = (journal: Journal): Hex[] => [
  ...journal.actions(EPISODE_KIND).flatMap((a) => a.steps.map((e) => (e.data.key as { hash?: Hex } | undefined)?.hash)),
  ...journal.actions(BRIDGE_KIND).flatMap((a) => a.steps.map((e) => (e.data.tx as { hash?: Hex } | undefined)?.hash)),
].filter((h): h is Hex => h !== undefined);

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

test("quoted Base swap must pass eth_call with its exact gas, fees and refreshed bytes before signing or recording", async t => {
  const w = world({ automine: true });
  t.after(() => w.journal.close());
  const rec = keyRecorder(w.journal);
  // Nov 25 fork receipt on Base, block 62,143,206. Its parent's passing gas estimate was non-monotone.
  const estimate = 2_528_781n;
  const signedGas = 3_417_415n; // (estimate + 100,000 Morpho reserve) × 1.3
  w.client.estimateGas = async () => estimate;
  let route: Hex = "0xbeef";
  const swap = { ...call("0xdead"), gasHeadroom: 100_000n, refresh: async () => route };
  const sends = t.mock.method(w.account, "signTransaction");
  const checked: unknown[] = [];
  w.chain.onRequest = (method, params) => {
    if (method !== "eth_call") return;
    checked.push(params);
    if (route === "0xbeef") throw Object.assign(new Error("execution reverted: transfer reverted"), { code: 3 });
  };
  await assert.rejects(w.lane.send(swap, rec), TxRefusedError);
  assert.equal(sends.mock.callCount(), 0);
  assert.deepEqual([rec.keys(), w.chain.broadcasts], [[], []]);
  route = "0xcafe";
  const out = await w.lane.send(swap, rec);
  assert.equal(out.status, "success");
  const tx = parseTransaction(out.key.raw);
  assert.equal(tx.gas, signedGas);
  for (const [i, data] of ["0xbeef", "0xcafe"].entries()) {
    assert.deepEqual(checked[i], [{ type: "0x2", from: w.account.address, to: tx.to, data, value: "0x0",
      nonce: numberToHex(tx.nonce!), gas: numberToHex(tx.gas!), maxFeePerGas: numberToHex(tx.maxFeePerGas!),
      maxPriorityFeePerGas: numberToHex(tx.maxPriorityFeePerGas!) }, "latest"]);
  }
  assert.equal(checked.length, 2);
  assert.equal(sends.mock.callCount(), 1);
  assertOnePerNonce(w, rec, 0, out.key.hash);
});

test("protocol gas headroom is signed only after simulation and affordability, with ordinary nonce/record/deadline rules", async () => {
  let balance = 65_000n * 16_000_000n;
  const w = world({ automine: true, balance: () => balance, refuses: c => c.data === "0xdead" });
  const normal = keyRecorder(w.journal);
  const padded = { ...call(), gasHeadroom: 100_000n };
  // The balance covered the old unpadded transaction. The full new limit must be affordable before any signature.
  await assert.rejects(w.lane.send(padded, normal), TxRefusedError);
  assert.deepEqual([normal.keys(), w.chain.broadcasts], [[], []]);
  balance = 10n ** 18n;
  await assert.rejects(w.lane.send({ ...padded, data: "0xdead" }, normal), TxRefusedError);
  assert.deepEqual([normal.keys(), w.chain.broadcasts], [[], []]);
  const recorded: boolean[] = [];
  w.chain.onBroadcast = tx => recorded.push(normal.keys().some(k => k.hash === tx.hash));
  const now = w.clock.t;
  const out = await w.lane.send(padded, normal);
  assert.equal(parseTransaction(out.key.raw).gas, 195_000n); // (50,000 estimate + 100,000 protocol reserve) ×1.3
  assert.equal(out.key.nonce, 0);
  assert.equal(out.key.deadline, now + EXECUTION.baseDeadlineMs.normal);
  assert.deepEqual(recorded, [true]);
  assertOnePerNonce(w, normal, 0, out.key.hash);
  const urgent = keyRecorder(w.journal, { episode: normal.episode, step: 1, urgent: true });
  balance = 195_000n * 21_000_000n;
  const u = await w.lane.send(padded, urgent);
  assert.equal(parseTransaction(u.key.raw).gas, 195_000n);
  assert.equal(fees(u.key.raw).maxFeePerGas, 21_000_000n, "urgent fee affordability includes the reserved gas");
  assert.equal(u.key.nonce, 1);
  assert.equal(u.key.deadline, w.clock.t + EXECUTION.baseDeadlineMs.urgent);
});

test("send: a re-quote that fails its checks (Call.refresh throws) is refused: nothing signed, journaled or sent", async () => {
  const w = world({ automine: true });
  const rec = keyRecorder(w.journal);
  const quoted: Call = { ...call(), refresh: async () => Promise.reject(new Error("re-quoted open long refused: minimum below the oracle bound; not sent")) };
  await assert.rejects(w.lane.send(quoted, rec), (err: unknown) => err instanceof TxRefusedError && /re-quote refused \(re-quoted open long refused: minimum below the oracle bound; not sent\); nothing was sent/.test(err.message));
  assert.deepEqual([rec.keys(), w.chain.broadcasts, w.chain.calls.filter((m) => m === "eth_estimateGas")], [[], [], []]);
});

test("send: not mined → the same bytes again (also after the node dropped them); past the deadline a cancel at the nonce, fees × 1.5, recorded before its broadcast; the cancel mines: tx none, cancel applied", async () => {
  const w = world();
  const rec = keyRecorder(w.journal);
  const spike = 1_000n * w.chain.baseFee;
  let between = 0n;
  let dropped = false;
  let atDrop = 0;
  let backAfterDrop = false;
  const cancelJournaledFirst: boolean[] = [];
  w.chain.onBroadcast = (tx) => {
    if (tx.to?.toLowerCase() === w.account.address.toLowerCase()) cancelJournaledFirst.push(rec.keys().some((k) => k.hash === tx.hash && k.cancelOf));
  };
  w.onSleep = () => {
    const [key, cancel] = rec.keys();
    if (!dropped && key && w.clock.t - key.deadline > -110_000) {
      w.chain.drop(key.hash); // anvil_dropTransaction: the node forgot it
      dropped = true;
      atDrop = w.count(key.raw);
    }
    if (dropped && !cancel && w.chain.inPool(key!.hash)) backAfterDrop ||= w.count(key!.raw) > atDrop;
    if (!cancel) return void w.chain.mine({ baseFee: spike }); // a base-fee spike above its maxFee: stuck
    between ||= (fees(key!.raw).maxFeePerGas + fees(cancel.raw).maxFeePerGas) / 2n;
    w.chain.mine({ baseFee: between }); // the cancel pays it, the tx does not
  };
  const out = await w.lane.send(call(), rec);
  const [key, cancel] = rec.keys() as [BaseTxKey, BaseTxKey];
  assert.equal(out.status, "cancelled");
  assert.equal(out.receipt?.transactionHash, cancel.hash);
  assert.ok(dropped && backAfterDrop, "the same signed bytes went out again after the drop, and the pool holds them again");
  assert.ok(w.chain.broadcasts.every((r) => r === key.raw || r === cancel.raw), "nothing but the tx and its cancel was signed");
  // The cancel: a 0-value self-send at the nonce, both fees × 1.5, recorded (as a cancel of the tx) before its broadcast.
  const c = parseTransaction(cancel.raw);
  assert.deepEqual([c.to?.toLowerCase(), c.value ?? 0n, c.data ?? "0x", c.gas, c.nonce], [w.account.address.toLowerCase(), 0n, "0x", 21_000n, key.nonce]);
  assert.deepEqual(fees(cancel.raw), { maxFeePerGas: bumped(fees(key.raw).maxFeePerGas), tip: bumped(fees(key.raw).tip) });
  assert.equal(cancel.cancelOf, key.hash);
  assert.ok(cancelJournaledFirst.length > 0 && cancelJournaledFirst.every(Boolean));
  assert.ok(cancel.deadline - EXECUTION.baseDeadlineMs.normal >= key.deadline, "cancelled only once past the deadline");
  const s = rec.settlements();
  assert.equal(s.get(key.hash)!.status, "none");
  assert.match(s.get(key.hash)!.note, /^cancelled: 0x[0-9a-f]{64} took nonce 0/);
  assert.equal(s.get(cancel.hash)!.status, "applied");
  assertOnePerNonce(w, rec, 0, cancel.hash);
  // The cancel's gas: the block's base fee plus its whole tip (under its maxFee).
  assert.equal(out.receipt!.effectiveGasPrice, between + fees(cancel.raw).tip);
  assert.equal(out.costWei, 21_000n * out.receipt!.effectiveGasPrice);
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

test("send: neither mines by the cancel's deadline: one further cancel at the urgent multiple of the base fee now, then TxPendingError with every key open; resume broadcasts the latest cancel only (it pays the urgent price: no fee spiral), then settles all", async () => {
  const w = world();
  const rec = keyRecorder(w.journal);
  w.onSleep = () => void w.chain.mine({ baseFee: 1_000n * w.chain.baseFee });
  const err = await w.lane.send(call(), rec).then(
    () => assert.fail("expected TxPendingError"),
    (e: unknown) => e,
  );
  assert.ok(err instanceof TxPendingError);
  const [key, cancel, further] = rec.open() as [BaseTxKey, BaseTxKey, BaseTxKey];
  assert.equal(cancel.cancelOf, key.hash);
  assert.deepEqual([further.cancelOf, further.nonce], [key.hash, key.nonce]);
  // 10 × the base fee now + the tip, and both fees above the cancel's × 1.5; the urgent deadline of its own.
  assert.deepEqual(fees(further.raw), { maxFeePerGas: 10n * w.chain.baseFee + w.chain.tip, tip: bumped(fees(cancel.raw).tip) });
  assert.ok(further.deadline - EXECUTION.baseDeadlineMs.urgent >= cancel.deadline);
  const sent = w.chain.broadcasts.length;
  assert.deepEqual(await resume(w, rec), ["pending", "pending", "pending"]);
  assert.deepEqual(w.chain.broadcasts.slice(sent), [further.raw, further.raw, further.raw]);
  assert.equal(rec.keys().length, 3);
  w.chain.mine();
  assert.deepEqual(await resume(w, rec), ["none", "none", "applied"]);
  assertOnePerNonce(w, rec, 0, further.hash);
});

test("send (urgent): a lower nonce of ours stays unused (a bridge burn priced before a base-fee jump): at the 30 s deadline its own cancel and a further cancel at the lower nonce, at 10 × the base fee now; it mines, the burn's transfer fails (nothing bridged), every key settles", async () => {
  const a = bridgeAddresses("mainnet", "base");
  const w = world();
  // The bridge's burn at nonce 0, journaled and broadcast, priced just over the old base fee.
  const burn = await w.wallet.signTransaction({ to: a.evm.tokenMessenger, data: "0x01", gas: 50_000n, nonce: 0, maxFeePerGas: 6_000_000n, maxPriorityFeePerGas: 1_000_000n, chain: base });
  w.journal.append("bridge-stuck", BRIDGE_KIND, "intent", { route: "cctp-fast", chain: "base", network: "mainnet", direction: "toHyperCore", amount: 1n, fee: 0n, recipient: ME });
  w.journal.append("bridge-stuck", BRIDGE_KIND, "sending", { tx: { nonce: 0, hash: keccak256(burn), raw: burn } });
  await w.client.sendRawTransaction({ serializedTransaction: burn });
  w.chain.baseFee = 50_000_000n; // ×10: the burn can no longer pay it
  const rec = keyRecorder(w.journal, { urgent: true });
  w.onSleep = () => void w.chain.mine();
  const out = await w.lane.send(call(), rec);
  const [key, cancel, unblock] = rec.keys() as [BaseTxKey, BaseTxKey, BaseTxKey];
  assert.equal(key.nonce, 1);
  assert.deepEqual([cancel.nonce, cancel.cancelOf], [1, key.hash]);
  assert.deepEqual([unblock.nonce, unblock.cancelOf], [0, keccak256(burn)]);
  assert.deepEqual([cancel.deadline - EXECUTION.baseDeadlineMs.urgent, unblock.deadline - EXECUTION.baseDeadlineMs.urgent], [key.deadline, key.deadline], "both at the key's deadline");
  assert.deepEqual(fees(unblock.raw), { maxFeePerGas: 10n * w.chain.baseFee + w.chain.tip, tip: bumped(1_000_000n) });
  assert.equal(out.status, "cancelled");
  assert.deepEqual([0, 1].map((n) => w.chain.minedAt(w.account.address, n).map((t) => t.hash)), [[unblock.hash], [cancel.hash]]);
  assert.deepEqual(rec.open(), []);
  const s = rec.settlements();
  assert.deepEqual([key, cancel, unblock].map((k) => s.get(k.hash)!.status), ["none", "applied", "applied"]);
  // The burn's nonce went to the cancel: once it is 5 blocks deep, its transfer fails before the burn.
  for (let i = 0; i < 5; i++) w.chain.mine();
  const t = await w.bridge().status("bridge-stuck");
  assert.equal(t.status, "failed");
  assert.match(t.note!, /nonce 0 went to another transaction.*nothing was bridged/);
});

test("resume: a key journaled before a crash, resumed past its deadline after a base-fee jump: its cancel (× 1.5 the stale fees) cannot mine; past that cancel's deadline a further one at 10 × the base fee now does", async () => {
  const w = world();
  const rec = keyRecorder(w.journal);
  await assert.rejects(w.lane.send(call(), { ...rec, at: crashAt("after:intent") }), Crash);
  w.restart();
  const r = keyRecorder(w.journal, { episode: rec.episode });
  const [key] = r.open() as [BaseTxKey];
  w.chain.baseFee = 100_000_000n; // ×20
  w.clock.t = key.deadline + 1;
  assert.deepEqual(await resume(w, r), ["pending"]);
  const [, cancel] = r.keys();
  assert.deepEqual(fees(cancel!.raw), { maxFeePerGas: bumped(fees(key.raw).maxFeePerGas), tip: bumped(fees(key.raw).tip) });
  w.chain.mine();
  assert.deepEqual(w.chain.minedAt(w.account.address, 0), [], "the cancel is under the base fee");
  w.clock.t = cancel!.deadline + 1;
  assert.deepEqual(await resume(w, r), ["pending", "pending"]);
  const [, , further] = r.keys() as BaseTxKey[];
  assert.deepEqual([further!.nonce, further!.cancelOf], [0, key.hash]);
  assert.equal(fees(further!.raw).maxFeePerGas, 10n * w.chain.baseFee + w.chain.tip);
  w.chain.mine();
  assert.deepEqual(await resume(w, r), ["none", "none", "applied"]);
  assertOnePerNonce(w, r, 0, further!.hash);
});

test("send: a reverted receipt (atomic, only gas paid): outcome reverted with its gas, the key settled none; resumed after a crash before its settlement: none, nothing sent again", async () => {
  const w = world({ automine: true, reverts: (tx) => tx.data === "0xbad0" });
  const rec = keyRecorder(w.journal);
  const out = await w.lane.send(call("0xbad0"), rec);
  assert.deepEqual([out.status, out.receipt?.status], ["reverted", "reverted"]);
  assert.equal(out.costWei, 21_000n * (w.chain.baseFee + w.chain.tip));
  assert.equal(rec.settlements().get(out.key.hash)!.status, "none");
  assert.match(rec.settlements().get(out.key.hash)!.note, /^transaction 0x[0-9a-f]{64} reverted in block 101$/);

  const r1 = keyRecorder(w.journal, { episode: rec.episode, step: 1 });
  await assert.rejects(w.lane.send(call("0xbad0"), { ...r1, at: crashAt("before:confirmed") }), Crash);
  w.restart();
  const r = keyRecorder(w.journal, { episode: rec.episode, step: 1 });
  const sent = w.chain.broadcasts.length;
  assert.deepEqual(await resume(w, r), ["none"]);
  assert.equal(w.chain.broadcasts.length, sent);
  assert.match(r.settlements().get(r.keys()[0]!.hash)!.note, /reverted in block 102/);
});

test("send (urgent): stuck past its 30 s deadline, cancelled with both fees × 1.5 rounded up (odd fees) and 30 s of its own", async () => {
  const w = world({ tip: 1_000_001n });
  const rec = keyRecorder(w.journal, { urgent: true });
  let cancelledAt: number | undefined;
  w.chain.onBroadcast = (tx) => void (tx.data === "0x" && (cancelledAt ??= w.clock.t));
  w.onSleep = () => {
    const [, cancel] = rec.keys();
    w.chain.mine(cancel ? {} : { baseFee: 1_000n * w.chain.baseFee });
  };
  const start = w.clock.t;
  const out = await w.lane.send(call(), rec);
  const [key, cancel] = rec.keys() as [BaseTxKey, BaseTxKey];
  assert.equal(out.status, "cancelled");
  assert.equal(key.deadline - start, EXECUTION.baseDeadlineMs.urgent);
  assert.equal(cancelledAt, key.deadline);
  assert.equal(cancel.deadline - cancelledAt, EXECUTION.baseDeadlineMs.urgent);
  const k = fees(key.raw);
  assert.deepEqual([k.maxFeePerGas % 2n, k.tip % 2n], [1n, 1n]); // 10 × 5,000,000 + 1,000,001 and 1,000,001
  assert.deepEqual(fees(cancel.raw), { maxFeePerGas: bumped(k.maxFeePerGas), tip: bumped(k.tip) });
  assert.equal(out.costWei, 21_000n * out.receipt!.effectiveGasPrice);
});

for (const path of ["send", "resume"] as const) {
  test(`${path}: the tx mines and 7 blocks pass right after a receipt read that missed it: settled applied (the deep nonce is read before the receipts)`, async () => {
    const w = world();
    const rec = keyRecorder(w.journal);
    let missed = false;
    w.chain.onRequest = (method) => {
      // A slow head read after the receipt read came back empty: meanwhile the tx mines, 7 blocks deep.
      if (method === "eth_getTransactionReceipt" && w.chain.mined.size === 0 && w.chain.pool.size > 0) missed = true;
      if (method === "eth_blockNumber" && missed) {
        missed = false;
        for (let i = 0; i < 7; i++) w.chain.mine();
      }
    };
    if (path === "send") {
      const out = await w.lane.send(call(), rec);
      assert.equal(out.status, "success");
      return assertOnePerNonce(w, rec, 0, out.key.hash);
    }
    await assert.rejects(w.lane.send(call(), { ...rec, at: crashAt("after:send") }), Crash);
    w.restart();
    const r = keyRecorder(w.journal, { episode: rec.episode });
    assert.deepEqual(await resume(w, r), ["pending"]);
    assert.deepEqual(await resume(w, r), ["applied"]);
    assertOnePerNonce(w, r, 0, r.keys()[0]!.hash);
  });
}

test("send: a failed read is retried at the next poll: the send still settles; reads failing past both deadlines end pending, never a raw error", async () => {
  const w = world();
  const rec = keyRecorder(w.journal);
  let failures = 3;
  w.chain.onRequest = (method) => {
    if (method === "eth_getTransactionReceipt" && failures-- > 0) throw new Error("upstream request timed out");
  };
  w.onSleep = () => void w.chain.mine();
  const out = await w.lane.send(call(), rec);
  assert.ok(failures < 0, "the receipt reads failed 3 times");
  assert.equal(out.status, "success");
  assertOnePerNonce(w, rec, 0, out.key.hash);

  const r1 = keyRecorder(w.journal, { episode: rec.episode, step: 1 });
  failures = Infinity;
  w.onSleep = undefined;
  await assert.rejects(w.lane.send(call(), r1), TxPendingError);
  const [key, cancel] = r1.open() as [BaseTxKey, BaseTxKey];
  assert.equal(cancel.cancelOf, key.hash);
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

test("resume: crash after the cancel was recorded, before its broadcast: the journaled cancel goes out; past its own deadline a further cancel at the urgent multiple; whichever mines settles all", async () => {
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
  w.clock.t = cancel.deadline - 1; // within the cancel's deadline: it goes out, nothing new is signed
  assert.deepEqual(await resume(w, r), ["pending", "pending"]);
  assert.equal(r.keys().length, 2);
  assert.ok(w.count(cancel.raw) >= 1);
  w.clock.t = cancel.deadline + 1; // past it: one further cancel, then only broadcasts
  assert.deepEqual(await resume(w, r), ["pending", "pending"]);
  assert.deepEqual(await resume(w, r), ["pending", "pending", "pending"]);
  const further = r.keys()[2]!;
  assert.deepEqual([r.keys().length, further.cancelOf, fees(further.raw).maxFeePerGas], [3, key.hash, 10n * w.chain.baseFee + w.chain.tip]);
  w.chain.mine();
  assert.deepEqual(await resume(w, r), ["none", "none", "applied"]);
  assertOnePerNonce(w, r, 0, further.hash);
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
  const raw3 = await signedAt(w.account, 3);
  rec.record({ kind: "baseTx", nonce: 3, raw: raw3, hash: keccak256(raw3), deadline: 1 });
  assert.equal(await nonces.next(), 4);
  // The bridge's signed transactions count, for its own chain and network only.
  const transfer = async (id: string, data: Record<string, unknown>, nonce: number) => {
    const raw = await signedAt(w.account, nonce);
    w.journal.append(id, BRIDGE_KIND, "intent", { route: "cctp-fast", chain: "base", network: "mainnet", direction: "toHyperCore", amount: 1n, fee: 0n, recipient: ME, ...data });
    w.journal.append(id, BRIDGE_KIND, "sending", { tx: { nonce, hash: keccak256(raw), raw } });
  };
  await transfer("bridge-a", {}, 6);
  assert.equal(await nonces.next(), 7);
  await transfer("bridge-b", { network: "testnet" }, 20);
  await transfer("bridge-c", { chain: "ethereum" }, 21);
  await transfer("bridge-d", { route: "fake" }, 22);
  assert.equal(await nonces.next(), 7);
  assert.deepEqual((await nonces.journaled()).map((t) => [t.source, t.nonce]), [["txlane", 3], ["bridge", 6]]);

  // In one process, senders that overlap take distinct nonces (the lock spans sign + record).
  const fresh = world({ automine: true });
  const recs = [0, 1, 2].map((step) => keyRecorder(fresh.journal, { step, episode: "episode-x" }));
  const outs = await Promise.all(recs.map((r) => fresh.lane.send(call(), r)));
  assert.deepEqual(outs.map((o) => o.key.nonce).sort(), [0, 1, 2]);
  assert.ok(outs.every((o) => o.status === "success"));
});

test("nonce allocator: only this account's transactions for this chain count (a rotated key's, another chain's, bytes that do not parse)", async () => {
  const w = world({ automine: true });
  const nonces = w.allocator();
  const other = privateKeyToAccount(generatePrivateKey());
  const key = async (step: number, raw: Hex | Promise<Hex>, nonce: number) => {
    const r = await raw;
    keyRecorder(w.journal, { episode: "episode-old", step }).record({ kind: "baseTx", nonce, raw: r, hash: keccak256(r), deadline: 1 });
  };
  await key(0, signedAt(other, 50), 50); // the key before a rotation
  await key(1, signedAt(w.account, 60, 1), 60); // this key, on Ethereum (a market moved)
  await key(2, "0x02", 70);
  const burn = await signedAt(other, 80);
  w.journal.append("bridge-old", BRIDGE_KIND, "intent", { route: "cctp-fast", chain: "base", network: "mainnet", direction: "toHyperCore", amount: 1n, fee: 0n, recipient: ME });
  w.journal.append("bridge-old", BRIDGE_KIND, "sending", { tx: { nonce: 80, hash: keccak256(burn), raw: burn } });
  assert.deepEqual(await nonces.journaled(), []);
  assert.equal(await nonces.next(), 0);
  const out = await w.lane.send(call(), keyRecorder(w.journal));
  assert.deepEqual([out.status, out.key.nonce], ["success", 0]);
  assert.equal(await nonces.next(), 1);
});

test("the bridge signs and journals inside the allocator's lock: a burn and a TxLane send started together take distinct nonces, each journaled before its broadcast", async () => {
  const a = bridgeAddresses("mainnet", "base");
  const w = world({ automine: true });
  const bridge = w.bridge();
  const rec = keyRecorder(w.journal);
  const q = await bridge.quote(100_000_000n, "toHyperCore");
  // The bridge goes first: TxLane's estimate waits until the bridge estimates its burn (inside its nonce); that estimate
  // then waits for TxLane to ask for a nonce too (it cannot while the bridge holds the lock), or 50 ms.
  let bridgeIn = () => {};
  let laneAsks = () => {};
  const bridgeInside = new Promise<void>((r) => (bridgeIn = r));
  const laneAsked = new Promise<void>((r) => (laneAsks = r));
  let inside = false;
  w.chain.onRequest = async (method, params) => {
    const to = (params[0] as { to?: string } | undefined)?.to?.toLowerCase();
    if (method === "eth_estimateGas" && to === TARGET.toLowerCase()) await bridgeInside;
    if (method === "eth_estimateGas" && to === a.evm.tokenMessenger.toLowerCase()) {
      inside = true;
      bridgeIn();
      await Promise.race([laneAsked, new Promise((r) => setTimeout(r, 50))]);
    }
    if (method === "eth_getTransactionCount" && params[1] === "pending" && inside) laneAsks();
  };
  const journaledFirst: boolean[] = [];
  w.chain.onBroadcast = (tx) => journaledFirst.push(journaledHashes(w.journal).includes(tx.hash));
  const [t, out] = await Promise.all([bridge.send(q), w.lane.send(call(), rec)]);
  const burn = w.journal.action(t.id)!.data.tx as { nonce: number; hash: Hex; raw: Hex };
  assert.deepEqual([burn.nonce, out.key.nonce], [0, 1]);
  // Signed with TxLane's fee rule: 3 × the base fee + the tip (viem's default would be ~1.2 × the base fee).
  assert.deepEqual(fees(burn.raw), { maxFeePerGas: 3n * w.chain.baseFee + w.chain.tip, tip: w.chain.tip });
  assert.deepEqual([t.status, out.status], ["sent", "success"]);
  assert.deepEqual(journaledFirst, [true, true]);
  assert.deepEqual([0, 1].map((n) => w.chain.minedAt(w.account.address, n).map((x) => x.hash)), [[burn.hash], [out.key.hash]]);
});

test("drill: a reject on a Base step (reject@borrow) fires before its intent: nothing signed is journaled, the nonce stays free, and the retry mines", async () => {
  const w = world({ automine: true });
  const faults = new ArmedFaults(parseFaults("reject@borrow"));
  class Rejected extends Error {}
  const rec = keyRecorder(w.journal);
  const drill = {
    ...rec,
    at: (p: TxPoint) => {
      const [side, phase] = p.split(":");
      if (faults.at(`${side}:borrow.${phase}` as FaultPoint) === "reject") throw new Rejected(`reject at ${p}`);
    },
  };
  await assert.rejects(w.lane.send(call(), drill), (err: unknown) => err instanceof Rejected && err.message === "reject at before:intent");
  assert.deepEqual([rec.keys(), w.chain.broadcasts], [[], []]);
  const retry = await w.lane.send(call(), drill); // L0: the fault fired once
  assert.deepEqual([retry.status, retry.key.nonce, w.chain.pendingNonce(w.account.address)], ["success", 0, 1]);
  assertOnePerNonce(w, rec, 0, retry.key.hash);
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

test("txlane: refuses a node-held signer, another account's allocator, a client on another chain, a record() that journals elsewhere, and settling another account's key", async () => {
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
  // A journaled key another account signed (a rotated key) is never settled from this account's nonce.
  const rec = keyRecorder(w.journal);
  const raw = await signedAt(other, 0);
  const foreign: BaseTxKey = { kind: "baseTx", nonce: 0, raw, hash: keccak256(raw), deadline: 1 };
  rec.record(foreign);
  await assert.rejects(w.lane.settle(foreign, rec), /is not a journaled transaction of 0x[0-9a-fA-F]{40} on this chain/);
  assert.deepEqual([rec.open(), w.chain.broadcasts], [[foreign], []]);
});

// ---------------------------------------------------------------------------------------------------------------
// R2: gas money, a lagging receipt backend, the read-your-writes floor
// ---------------------------------------------------------------------------------------------------------------

test("an urgent send the wallet's ETH cannot pay at 10 × the base fee goes at the fee it affords (never under 2 × + tip); a normal one short of 3 ×, or an urgent one short of 2 ×, is refused naming the ETH it needs: nothing signed", async () => {
  let wei = 10n ** 18n;
  const w = world({ automine: true, balance: () => wei });
  // Gas: 50,000 estimated × 1.3; the base fee 5e6 wei, the tip 1e6: urgent wants 51e6 per gas.
  const gas = 65_000n;
  wei = gas * 21_000_000n;
  const urgent = keyRecorder(w.journal, { urgent: true });
  const out = await w.lane.send(call(), urgent);
  assert.equal(out.status, "success");
  assert.equal(fees(out.key.raw).maxFeePerGas, 21_000_000n, "4 × the base fee + the tip: all the balance affords");
  const normal = keyRecorder(w.journal, { episode: urgent.episode, step: 1 });
  wei = gas * 15_000_000n;
  await assert.rejects(w.lane.send(call("0x5678"), normal), (err: Error) => err instanceof TxRefusedError && /need 0\.\d+ more ETH; nothing was sent/.test(err.message));
  const late = keyRecorder(w.journal, { episode: urgent.episode, step: 2, urgent: true });
  wei = gas * 10_000_000n;
  await assert.rejects(w.lane.send(call("0x5678"), late), TxRefusedError);
  assert.deepEqual([...normal.keys(), ...late.keys()], [], "nothing signed or journaled");
});

test("a nonce used and our receipt not found on the first read (a backend behind the one that counted the nonce): asked again, settled applied, never none (a duplicate action)", async () => {
  const w = world({ automine: true });
  const rec = keyRecorder(w.journal);
  await assert.rejects(w.lane.send(call(), { ...rec, at: crashAt("after:send") }), Crash);
  w.restart();
  for (let i = 0; i < 5; i++) w.chain.mine();
  const r = keyRecorder(w.journal, { episode: rec.episode });
  const [key] = r.open() as [BaseTxKey];
  // The first two receipt queries reach a backend that has not seen the block (the nonce count comes from one that has).
  let hidden = 2;
  const lagging = custom({ request: async ({ method, params }) => (method === "eth_getTransactionReceipt" && (params as Hex[])[0] === key.hash && hidden-- > 0 ? null : w.chain.request(method, params as unknown[])) });
  const client = createPublicClient({ chain: base, transport: lagging, pollingInterval: 5 }) as PublicClient;
  const lane = new TxLane({ client, wallet: w.wallet, nonces: w.allocator(), now: () => w.clock.t, sleep: async (ms) => void (w.clock.t += ms) });
  assert.equal((await lane.settle(key, r)).status, "applied");
  assert.match(r.settlements().get(key.hash)!.note, /mined in block/);
  assert.ok(hidden < 0, "asked again after the receipt was not found");
});

test("a receipt TxLane finds raises the chain's read-your-writes floor, so the client's and the wallet's next reads pin at its block", async () => {
  const w = world({ automine: true });
  const floor = newReadFloor();
  const lane = new TxLane({ client: w.client, wallet: w.wallet, nonces: w.allocator(), now: () => w.clock.t, sleep: async (ms) => void (w.clock.t += ms), floor });
  const out = await lane.send(call(), keyRecorder(w.journal));
  assert.equal(out.status, "success");
  assert.equal(floor.block, out.receipt.blockNumber);
  assert.equal(floor.at, w.clock.t);
});
