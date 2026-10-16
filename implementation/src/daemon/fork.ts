/**
 * The demo's venues on an anvil fork (`lfa demo`, mode fork only), built as a Venue (cli/venue.ts) so that the engine
 * is wired on them by the one wiring module, engineVenue, as every command's is:
 * - the chain: an anvil fork of the market's chain, the demo's own (started and stopped with it), or an existing one
 *   (`--fork-url`), which outlives the demo's process: a resumed demo continues on it;
 * - the long: Morpho and the LeverageExecutor on the fork, swaps through the fork price kit's router (fork/price.ts),
 *   signed by the demo's throwaway key (DEMO_KEY), at the live chain's priority fee as a rehearsal pays it;
 * - the short: a paper Hyperliquid, in memory, or kept in the data directory with --fork-url (paper-file.ts);
 * - the bridge: the fake one at the real routes' fees (FAKE_BRIDGE_FEES), on the demo's journal, its debits and credits
 *   exactly once across kills (demoBridge, reconcileBridge, the paper file's ledger).
 */
import { createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, erc20Abi, formatUnits, http, keccak256, toHex, type Address, type Chain, type PublicClient, type TestClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { EvmChain } from "../bridge/addresses.ts";
import { FAKE_BRIDGE_FEES, FakeBridge } from "../bridge/fake.ts";
import { startRehearsal } from "../chain/rehearsal.ts";
import { PinnedReader, viemChain } from "../chain/rpc.ts";
import { sendCalls } from "../chain/send.ts";
import type { Context } from "../cli/context.ts";
import { forkFees, venueSwap, type Venue } from "../cli/venue.ts";
import type { PriceKit } from "../fork/price.ts";
import { createLendingMarket } from "../markets/index.ts";
import type { PaperHyperliquid } from "../perp/paper.ts";
import type { Journal } from "../state/journal.ts";
import type { PaperFile } from "./paper-file.ts";

/**
 * The demo's strategy key: derived from a label, so a resumed demo signs as the same wallet; it signs only on the
 * demo's fork and is no real wallet's (an address with no history on the live chain, unlike anvil's well-known
 * accounts, which carry mainnet state and delegations).
 */
export const DEMO_KEY = keccak256(toHex("lfa.demo.strategy-wallet"));
export const demoSigner = () => privateKeyToAccount(DEMO_KEY);

/** USDC (FiatToken) keeps balances in mapping slot 9, on Ethereum and on Base (chain/rehearsal.ts). */
const USDC_BALANCE_SLOT = 9n;

export interface DemoFork {
  url: string;
  client: PublicClient;
  test: TestClient;
  /** Started by this process (stopped with it), or an existing one (`--fork-url`). */
  owned: boolean;
  stop(): void;
}

/** A new anvil fork of the market's chain (stopped with stop()), as a rehearsal starts one. */
export async function ownFork(ctx: Pick<Context, "chain" | "chainCfg">, user: Address): Promise<DemoFork> {
  const r = await startRehearsal(ctx.chain.healthy[0]!.url, user, viemChain(ctx.chainCfg.chainId));
  return { url: r.url, client: r.client, test: r.test, owned: true, stop: r.stop };
}

/** An existing anvil fork at `url` (`--fork-url`): checked to be the market's chain, set up as startRehearsal sets its own. */
export async function attachFork(url: string, user: Address, chain: Chain): Promise<DemoFork> {
  const transport = http(url, { timeout: 180_000 });
  const client = createPublicClient({ chain, transport }) as PublicClient;
  const test = createTestClient({ chain, mode: "anvil", transport });
  const id = await client.getChainId();
  if (id !== chain.id) throw new Error(`the fork at ${url} is chain ${id}, not the market's ${chain.id}`);
  // As startRehearsal: blocks one block time apart from the fork head, and the wallet impersonated (the price kit sends
  // its setRouter as the executor's owner without a key).
  await test.setBlockTimestampInterval({ interval: Math.round((chain.blockTime ?? 12_000) / 1000) });
  await test.impersonateAccount({ address: user });
  return { url, client, test, owned: false, stop: () => {} };
}

/** USDC balances on the fork, read and written absolutely (the fake bridge's fork side, the demo's funding). */
export function forkUsdcBalance(fork: Pick<DemoFork, "client" | "test">, token: Address) {
  const slot = (owner: Address) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [owner, USDC_BALANCE_SLOT]));
  return {
    read: (owner: Address) => fork.client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] }),
    write: async (owner: Address, value: bigint) => {
      await fork.test.setStorageAt({ address: token, index: slot(owner), value: toHex(value, { size: 32 }) });
    },
  };
}

const whole = (x: bigint) => Number(formatUnits(x, 6));

/** The wallet's USDC balance on the fork, read and written absolutely (base units): the fake bridge's fork side. */
export interface ForkBalance {
  read(): Promise<bigint>;
  write(value: bigint): Promise<void>;
}

/** The wallet's USDC on the fork as a ForkBalance. */
export function walletBalance(fork: Pick<DemoFork, "client" | "test">, token: Address, owner: Address): ForkBalance {
  const usdc = forkUsdcBalance(fork, token);
  return { read: () => usdc.read(owner), write: (x) => usdc.write(owner, x) };
}

/**
 * The demo's fake bridge (see the module comment): FakeBridge on `journal`, at FAKE_BRIDGE_FEES and `delayMs`, its fork
 * side the wallet's USDC on the fork (`balance`) and its Hyperliquid side the paper venue, each move once per transfer
 * through the paper file's ledger.
 */
export function demoBridge(o: { journal: Journal; chain: EvmChain; file: PaperFile; balance: ForkBalance; user: Address; delayMs: number; now?: () => number }): FakeBridge {
  const { file, balance } = o;
  return new FakeBridge({
    journal: o.journal,
    chain: o.chain,
    delayMs: o.delayMs,
    fee: FAKE_BRIDGE_FEES,
    recipients: { toHyperCore: file.paper.account, fromHyperCore: o.user },
    debit: async (t, total) => {
      if (t.direction === "toHyperCore") await file.forkOnce(`debit:${t.id}`, -total, balance.read, balance.write);
      else file.once(`debit:${t.id}`, total, (p: PaperHyperliquid) => p.withdraw(whole(total)));
    },
    credit: async (t, amount) => {
      if (t.direction === "toHyperCore") file.once(`credit:${t.id}`, amount, (p: PaperHyperliquid) => p.credit(whole(amount)));
      else await file.forkOnce(`credit:${t.id}`, amount, balance.read, balance.write);
    },
    ...(o.now && { now: o.now }),
  });
}

/**
 * Before the engine runs on a resumed demo: finish what a killed process left between the ledger and its effect. A
 * fork-side move left pending completes (an arrival) or reverts (a send whose transfer never got `sent`: FakeBridge
 * calls it failed, nothing moved); a debit done for a transfer that never got `sent` is refunded once. Returns what it
 * did, for the console.
 */
export async function reconcileBridge(o: { journal: Journal; file: PaperFile; balance: ForkBalance }): Promise<string[]> {
  const { file, balance } = o;
  const did: string[] = [];
  const split = (id: string) => [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)] as const;
  const left = (transfer: string) => (o.journal.action(transfer)?.steps ?? []).some((s) => s.step === "sent");
  for (const [id, e] of Object.entries(file.ledger)) {
    const [op, transfer] = split(id);
    if (e.side !== "fork" || e.state !== "pending") continue;
    if (op === "debit" && !left(transfer)) {
      await file.revert(id, balance.write);
      did.push(`${id}: the send stopped before its transfer left: the wallet's USDC put back`);
    } else {
      await file.forkOnce(id, 0n, balance.read, balance.write);
      did.push(`${id}: completed (the process stopped between the ledger and the balance)`);
    }
  }
  for (const [id, e] of Object.entries(file.ledger)) {
    const [op, transfer] = split(id);
    if (op !== "debit" || e.state !== "done" || left(transfer)) continue;
    const amount = BigInt(e.amount);
    const refunded = e.side === "fork" ? await file.forkOnce(`refund:${transfer}`, amount, balance.read, balance.write) : file.once(`refund:${transfer}`, amount, (p) => p.credit(whole(amount)));
    if (refunded) did.push(`${id}: the send stopped after its debit, before its transfer left: ${whole(amount)} USDC refunded`);
  }
  return did;
}

/** The demo's Venue (see the module comment) for engineVenue. */
export function demoVenue(o: { ctx: Pick<Context, "key" | "market" | "config" | "chain" | "chainCfg">; fork: DemoFork; executor: Address; kit: PriceKit; paper: PaperHyperliquid; bridge: (journal: Journal) => FakeBridge }): Venue {
  const { ctx, fork } = o;
  const signer = demoSigner();
  const chain = viemChain(ctx.chainCfg.chainId);
  const wallet = createWalletClient({ account: signer, chain, transport: http(fork.url, { timeout: 180_000 }) });
  const fees = forkFees(fork.client, ctx.chain.client);
  return {
    live: false,
    client: fork.client,
    lending: createLendingMarket(ctx.key, ctx.market, fork.client),
    user: signer.address,
    executor: o.executor,
    swap: venueSwap(ctx.config, o.kit.quoter),
    prices: o.kit,
    send: (calls) => sendCalls(fork.client, wallet, calls, { gasMultiplier: ctx.config.execution.gasMultiplier, fees, onSent: (c, r) => console.log(`  ✓ ${c.description} (gas ${r.gasUsed})`) }),
    perp: async () => o.paper,
    bridge: async (journal) => o.bridge(journal),
    chain: {
      wallet,
      reader: new PinnedReader([{ name: "fork", client: fork.client }]),
      // The live chain's priority fee over the fork's base fee, as a rehearsal pays (anvil suggests 1 gwei, ~1000× Base's).
      tip: () => ctx.chain.client.estimateMaxPriorityFeePerGas(),
      route: { chain: ctx.market.chain as EvmChain, network: "fake" },
    },
  };
}
