/** Reads pinned at a minimum block with RPC fallback (chain/rpc.ts PinnedReader): failure matrix row 4. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ExecutionRevertedError, type PublicClient } from "viem";
import { createPinnedReader, PinnedReader, READ_PIN_MS, StaleReadError } from "../src/chain/rpc.ts";

/** An endpoint whose head the test moves; `fail` makes every call throw. */
function endpoint(name: string, head: bigint) {
  const e = {
    name,
    head,
    fail: false,
    client: {
      getBlockNumber: async ({ cacheTime }: { cacheTime?: number } = {}) => {
        assert.equal(cacheTime, 0, "a fresh head, never a cached one");
        if (e.fail) throw new Error(`fetch failed: https://${name}.example/v2/SECRETKEY`);
        return e.head;
      },
    } as unknown as PublicClient,
  };
  return e;
}

test("pinned reads: the first endpoint at or past minBlock, pinned at its head; one behind or failing gives way to the next", async () => {
  const a = endpoint("a", 100n);
  const b = endpoint("b", 105n);
  const reader = new PinnedReader([a, b]);
  const seen: string[] = [];
  const read = async (p: { client: PublicClient; blockNumber: bigint; endpoint: string }) => (seen.push(`${p.endpoint}@${p.blockNumber}`), p.client === a.client ? "from a" : "from b");
  assert.deepEqual(await reader.read(read), { value: "from a", blockNumber: 100n, endpoint: "a" });
  assert.deepEqual(await reader.read(read, { minBlock: 100 }), { value: "from a", blockNumber: 100n, endpoint: "a" });
  assert.deepEqual(await reader.read(read, { minBlock: 103n }), { value: "from b", blockNumber: 105n, endpoint: "b" });
  a.fail = true;
  assert.equal((await reader.read(read)).endpoint, "b");
  // A read that fails on a node (e.g. "header not found" from a load-balanced one behind) moves on too.
  a.fail = false;
  let calls = 0;
  const flaky = await reader.read(async (p) => {
    if (calls++ === 0) throw new Error("header not found");
    return p.endpoint;
  });
  assert.equal(flaky.value, "b");
  assert.deepEqual(seen, ["a@100", "a@100", "b@105", "b@105"]);
});

test("pinned reads: every endpoint behind waits for one to catch up, then gives up with StaleReadError (URLs redacted); a revert is an answer", async () => {
  const a = endpoint("a", 100n);
  const b = endpoint("b", 101n);
  let now = 0;
  const reader = new PinnedReader([a, b], {
    waitMs: 4_000,
    pollMs: 1_000,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      if (now === 2_000) b.head = 102n;
    },
  });
  assert.deepEqual(await reader.read(async (p) => p.blockNumber, { minBlock: 102n }), { value: 102n, blockNumber: 102n, endpoint: "b" });
  assert.equal(now, 2_000);
  a.fail = true;
  const err = await reader.read(async () => 1, { minBlock: 200n }).then(
    () => assert.fail("expected StaleReadError"),
    (e: unknown) => e,
  );
  assert.ok(err instanceof StaleReadError);
  assert.match(err.message, /no RPC endpoint answered at or after block 200 within 4 s \(a: fetch failed: https:\/\/a\.example\/…; b: head 102 is behind block 200\)/);
  assert.doesNotMatch(err.message, /SECRETKEY/);
  a.fail = false;
  await assert.rejects(
    reader.read(async () => {
      throw new ExecutionRevertedError({ message: "execution reverted: nope" });
    }),
    ExecutionRevertedError,
  );
  assert.throws(() => new PinnedReader([]), /at least one RPC endpoint/);
  assert.deepEqual(
    createPinnedReader(["https://base.example/v2/SECRETKEY", "http://127.0.0.1:8545"], 8453).endpoints.map((e) => e.name),
    ["https://base.example/…", "http://127.0.0.1:8545"],
  );
});

test("pinned reads: with the chain's read-your-writes floor, every read pins at or after its block while it is fresh (READ_PIN_MS): the bridge's burn, raised there, holds the reads after it", async () => {
  const a = endpoint("a", 100n);
  const b = endpoint("b", 105n);
  let now = 1_000_000;
  const floor = { block: 0n, at: 0 };
  const reader = new PinnedReader([a, b], { floor, waitMs: 0, now: () => now });
  const at = async () => (await reader.read(async (p) => p.endpoint)).value;
  assert.equal(await at(), "a", "no floor yet");
  // A receipt of ours at block 103 (the bridge's burn), seen on another endpoint: `a` has not seen it.
  floor.block = 103n;
  floor.at = now;
  assert.equal(await at(), "b");
  assert.equal((await reader.read(async (p) => p.endpoint, { minBlock: 101 })).value, "b", "the higher of the two");
  b.head = 102n;
  await assert.rejects(reader.read(async () => "x"), StaleReadError);
  // Past READ_PIN_MS, lagging backends have caught up: the floor no longer holds a read.
  now += READ_PIN_MS;
  assert.equal(await at(), "a");
});
