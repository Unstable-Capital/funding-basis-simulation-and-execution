import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
const observerActor = disposableAccountFromKey(generateDisposableKey()).address;
const traderActor = disposableAccountFromKey(generateDisposableKey()).address;
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, createWalletClient, custom, numberToHex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { newReadFloor, readYourWrites } from "../src/chain/rpc.ts";

/**
 * A load-balanced RPC: requests alternate between a backend at block 101 (which has our transaction, and its state:
 * x = 1, our nonce 5) and one still at block 100 (x = 0, nonce 4, our transaction neither mined nor in its pool),
 * which errors for a block it has not seen. eth_fillTransaction fills from the answering backend's pending nonce.
 */
function lagging() {
  const heads = [101n, 100n];
  const seen: unknown[][] = [];
  let next = 0;
  const backend = (head: bigint) => ({
    request: async ({ method, params }: { method: string; params?: unknown[] }) => {
      seen.push([method, ...(params ?? [])]);
      const at = (tag: unknown) => {
        const n = tag === undefined || tag === "latest" || tag === "pending" ? head : BigInt(tag as string);
        // As PublicNode and Base's public RPC answer (an RPC error code: viem's transport does not retry it itself).
        if (n > head) throw Object.assign(new Error(`block not found: ${numberToHex(n)}`), { code: -32001 });
        return n;
      };
      const nonce = (tag: unknown) => (at(tag) >= 101n ? 5 : 4);
      switch (method) {
        case "eth_chainId":
          return numberToHex(base.id);
        case "eth_blockNumber":
          return numberToHex(head);
        case "eth_call":
          return numberToHex(at(params![1]) >= 101n ? 1 : 0, { size: 32 });
        case "eth_getTransactionCount":
          return numberToHex(nonce(params![1]));
        case "eth_fillTransaction":
          return { raw: "0x", tx: { ...(params![0] as object), nonce: numberToHex(nonce("pending")), type: "0x2", chainId: numberToHex(base.id), gas: "0x5208", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1" } };
        case "eth_getBlockByNumber": {
          const n = params![0] === "latest" ? head : BigInt(params![0] as string);
          return n > head ? null : { number: numberToHex(n), hash: `0x${n.toString(16).padStart(64, "0")}` };
        }
        case "eth_getTransactionReceipt":
          return head >= 101n ? { blockNumber: numberToHex(101n), status: "0x1", transactionHash: params![0] } : null;
        default:
          throw new Error(`unexpected ${method}`);
      }
    },
  });
  const backends = heads.map(backend);
  const inner = custom({ request: (args) => backends[next++ % backends.length]!.request(args as never) });
  return { inner, seen };
}

const x = (client: PublicClient) => client.request({ method: "eth_call", params: [{ to: traderActor, data: "0x" }, "latest"] });
const ME = observerActor;

test("read-your-writes: after one of our receipts, reads never show the state before it, though half the backends lag", async () => {
  const { inner } = lagging();
  let t = 0;
  const floor = newReadFloor();
  const client = createPublicClient({ transport: readYourWrites(inner, floor, { delayMs: 1, now: () => t }) }) as PublicClient;
  // Before any write: reads pass through, so the lagging backend answers stale (what happened to the deploy check).
  const before = await Promise.all([x(client), x(client)]);
  assert.deepEqual(new Set(before.map(BigInt)), new Set([0n, 1n]));

  // Our transaction lands in block 101 (the receipt may come from either backend; poll until found).
  let receipt = null;
  while (!receipt) receipt = await client.request({ method: "eth_getTransactionReceipt", params: ["0xabc"] });
  assert.equal(floor.block, 101n);
  for (let i = 0; i < 20; i++) assert.equal(BigInt(await x(client)), 1n, `read ${i}`);
  for (let i = 0; i < 6; i++) assert.ok(BigInt(await client.request({ method: "eth_blockNumber" })) >= 101n);
  // The pending nonce is never below the nonce at the pinned block: the lagging backend's 4 would be our last one's.
  for (let i = 0; i < 6; i++) assert.equal(await client.request({ method: "eth_getTransactionCount", params: [ME, "pending"] }), "0x5", `pending ${i}`);

  // Past the window, reads run at "latest" again (a backend lagging by minutes would fail the health check anyway).
  t += 121_000;
  const after = await Promise.all([x(client), x(client)]);
  assert.deepEqual(new Set(after.map(BigInt)), new Set([0n, 1n]));
});

test("read-your-writes: an explicit block or tag is left alone; only reads at latest are pinned", async () => {
  const { inner, seen } = lagging();
  const floor = { block: 101n, at: 0 };
  const client = createPublicClient({ transport: readYourWrites(inner, floor, { delayMs: 1, now: () => 0 }) }) as PublicClient;
  await client.request({ method: "eth_call", params: [{ to: traderActor, data: "0x" }, "0x64"] });
  await client.request({ method: "eth_call", params: [{ to: traderActor, data: "0x" }, "latest"] });
  const calls = seen.filter((c) => c[0] === "eth_call").map((c) => c[2]);
  assert.equal(calls[0], "0x64");
  assert.ok(BigInt(calls[1] as string) >= 101n, `pinned at ${calls[1]}`);
});

test("read-your-writes: the wallet never takes its nonce from eth_fillTransaction; right after our receipt it signs at the next nonce", async () => {
  const { inner, seen } = lagging();
  const floor = { block: 101n, at: 0 };
  const account = privateKeyToAccount(generateDisposableKey());
  const wallet = createWalletClient({ account, chain: base, transport: readYourWrites(inner, floor, { delayMs: 1, now: () => 0 }) });
  for (let i = 0; i < 4; i++) {
    const tx = await wallet.prepareTransactionRequest({ to: ME, gas: 21_000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n });
    assert.equal(tx.nonce, 5, `prepare ${i}`);
  }
  assert.ok(!seen.some((c) => c[0] === "eth_fillTransaction"), "eth_fillTransaction reached the RPC");
});

test("read-your-writes: only an unseen block is retried; any other error is thrown at once", async () => {
  let calls = 0;
  const inner = custom({
    request: async ({ method }) => {
      if (method === "eth_blockNumber") return numberToHex(101n);
      calls++;
      throw new Error("execution reverted");
    },
  }, { retryCount: 0 });
  const client = createPublicClient({ transport: readYourWrites(inner, { block: 101n, at: 0 }, { delayMs: 1, now: () => 0 }) }) as PublicClient;
  await assert.rejects(x(client), /reverted/);
  assert.equal(calls, 1);
});

test("read-your-writes: \"the latest block\" is never one before our receipt (the Morpho adapter reads state at it by number)", async () => {
  const { inner } = lagging();
  const floor = { block: 101n, at: 0 };
  const client = createPublicClient({ transport: readYourWrites(inner, floor, { delayMs: 1, now: () => 0 }) }) as PublicClient;
  for (let i = 0; i < 10; i++) assert.equal((await client.getBlock({ blockTag: "latest" })).number, 101n, `read ${i}`);
  // Unpinned (past the window), the lagging backend's latest block comes back: what left the canary reading no collateral.
  const unpinned = createPublicClient({ transport: readYourWrites(lagging().inner, { block: 101n, at: 0 }, { delayMs: 1, now: () => 1e9 }) }) as PublicClient;
  const blocks = await Promise.all([unpinned.getBlock({ blockTag: "latest" }), unpinned.getBlock({ blockTag: "latest" })]);
  assert.deepEqual(new Set(blocks.map((b) => b.number)), new Set([100n, 101n]));
});

test("read-your-writes: a read at a block number (the Morpho adapter's, from the latest block) waits for a backend that has the block", async () => {
  const { inner } = lagging();
  const floor = { block: 101n, at: 0 };
  const client = createPublicClient({ transport: readYourWrites(inner, floor, { delayMs: 1, now: () => 0 }) }) as PublicClient;
  for (let i = 0; i < 10; i++) {
    const { number } = await client.getBlock({ blockTag: "latest" });
    const at = await client.request({ method: "eth_call", params: [{ to: traderActor, data: "0x" }, numberToHex(number!)] });
    assert.equal(BigInt(at), 1n, `read ${i}`);
  }
});
