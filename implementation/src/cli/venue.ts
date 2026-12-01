import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
import { withFundedLogging } from "../log/logger.ts";
import { engineVenue, type EngineVenue } from "./engine-venue.ts";
import { assertFinitePlanReservationsOwnership, type FinitePlanReservationOptions, type FinitePlanReservations } from "../soak/finite-stage-groups.ts";
import { assertFiniteEvmRegistrarOwnership, type FiniteEvmRegistrar } from "../soak/finite-evm-registrar.ts";
import { assertFiniteHlRegistrarOwnership, FiniteHlRegistrar } from "../soak/finite-hl-registrar.ts";
import { finiteEngineEvmAdmission } from "../soak/engine-evm-admission.ts";
import { assertFiniteSession } from "../soak/finite-storage.ts";
import { byteHash, readExactFile, equal, fileFloor } from "../soak/finite-storage-io.ts";
import { LifecycleController } from "../soak/lifecycle.ts";
import { parseUtc } from "../soak/primitives.ts";
import { chainScope, journaledBlock, type BaseReadCapture, type BaseReading, type HlReading } from "../exec/snapshot.ts";
import { NO_STAGED } from "../engine/episode.ts";
import type { EngineSnapshot, ReadFresh } from "../engine/types.ts";
import type { HlAccountObservation } from "../soak/hl-account-source.ts";
import { preparedBasePolicySchema, type PreparedBasePolicy } from "../soak/prepared-base-checks.ts";
import { checkedBaseFundingPolicy } from "../soak/base-funding-state.ts";
import { configHash, NO_FAULTS, episodeEntrySchema } from "../engine/types.ts";
import { createAlerter, type Alerter } from "../monitor/alerts.ts";
import { selectMarket } from "../config/load.ts";
import type { HlPreparation } from "../perp/preparation.ts";
import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { createWalletClient, fallback, formatUnits, http, isAddressEqual, parseEther, parseUnits, zeroAddress, type Account, type Address, type Chain, type PublicClient, type TransactionReceipt, type Transport, type WalletClient } from "viem";
import { privateKeyToAccount, toAccount, type LocalAccount, type PrivateKeyAccount } from "viem/accounts";
import { CCTP_CHAINS, type BridgeNetwork, type EvmChain } from "../bridge/addresses.ts";
import { HyperCoreBridge } from "../bridge/bridge.ts";
import { FakeBridge, forkUsdc } from "../bridge/fake.ts";
import { HL_WITHDRAW_FEE_USD } from "../bridge/hypercore.ts";
import { BRIDGE_COMMAND_KIND } from "../bridge/command.ts";
import { hyperliquidFloat, TestnetFloatBridge } from "../bridge/testnet-float.ts";
import { bridgeRouteFor, type Bridge, type StandIn } from "../bridge/types.ts";
import { freePerpUsdc } from "../capital/deposits.ts";
import { requiredDeposits } from "../capital/plan.ts";
import type { NonceAllocator } from "../chain/nonce.ts";
import { startRehearsal } from "../chain/rehearsal.ts";
import { archiveRpc, createPinnedReader, PinnedReader, readYourWrites, redactUrl, redactUrls, viemChain, type ReadFloor } from "../chain/rpc.ts";
import { sendCalls, type TxFees } from "../chain/send.ts";
import { admittedRawSender, type RawSender } from "../chain/admitted-send.ts";
import { SubmissionDeniedError, type AdmissionClock, type SubmissionAdmission } from "../exec/admission.ts";
import { AdmittedHyperliquidTransport, type AdmittedHyperliquidOptions } from "../perp/admitted-transport.ts";
import { bindWallet } from "../config/data-dir.ts";
import type { Config } from "../config/schema.ts";
import { deployExecutor, prepareRouters, verifyExecutor } from "../executor/executor.ts";
import { installPriceKit, type PriceKit } from "../fork/price.ts";
import { usd } from "../format.ts";
import { createLendingMarket, type Call, type LendingMarket } from "../markets/index.ts";
import { HyperliquidTrader, retryHlInfo } from "../perp/hyperliquid.ts";
import type { KeyedHyperliquid } from "../perp/keyed.ts";
import { hlNonceManager } from "../perp/nonce.ts";
import { PaperHyperliquid } from "../perp/paper.ts";
import { EPISODE_KIND } from "../engine/types.ts";
import { STARTUP_KIND } from "../startup/plan.ts";
import { Journal } from "../state/journal.ts";
import { deriveTargets } from "../strategy/targets.ts";
import { swapSettings, type ScriptedQuoter, type SwapSettings } from "../swap/aggregator.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import type { Context } from "./context.ts";

/** A fresh local rehearsal account is available when --fund is used without a configured wallet. */
const disposableForkAccount = disposableAccountFromKey(generateDisposableKey());
/**
 * How far above the wallet's live nonce a rehearsal signing with the strategy key starts: its transactions (valid
 * signatures for the live chain id) then sit at nonces the live wallet will never reach, so the bytes its throwaway
 * journal holds can never be mined on the live chain, even when the rehearsal is killed before it removes them.
 */
export const REHEARSAL_NONCE_OFFSET = 1_000_000_000;
/** A fork-funded paper account gets this much more than the deposit plan asks for, for fees and price differences. */
const PAPER_HEADROOM = 1.1;
/**
 * What a rehearsal's fake bridge charges on each transfer, in USDC base units: about a real one either way (CCTP fast
 * into Hyperliquid ~0.25 USDC + 1.3 bps, Circle's 0.20 back to Base; Hyperliquid's withdrawal fee comes on top).
 */
const REHEARSAL_BRIDGE_FEE = 250_000n;
/**
 * A rehearsal's fake bridge times its transfers as live CCTP fast does (2026-10-19, stage L5: Hyperliquid showed the
 * credit ~7–10 s after the burn, Iris reported the mint ~10 s after that): the destination is credited
 * REHEARSAL_CREDIT_MS after the send, at the next venue read once due, mid-group (FakeBridge `creditMs`), and the
 * journal says `arrived` only once polled REHEARSAL_ARRIVAL_MS after the send. The group after a send is shorter on a
 * fork (the paper Hyperliquid answers at once), so the credit comes sooner than live to land inside it. A test's own
 * FakeSettings keep the old timing unless they set it: credited on arrival, after their delay (1 s by default).
 */
export const REHEARSAL_CREDIT_MS = 2_000;
export const REHEARSAL_ARRIVAL_MS = 12_000;

type Wallet = WalletClient<Transport, Chain, Account>;
/** A wallet that signs locally, as TxLane requires (it journals the signed bytes before broadcasting them). */
export type LocalWallet = WalletClient<Transport, Chain, LocalAccount>;

/**
 * How a venue quotes its swaps: the aggregators (swapSettings), or in mode "fork" only `scripted` (the fork price kit's
 * quoter, src/fork/scripted.ts). Modes testnet and live (its rehearsal and the real run) refuse a scripted quoter:
 * their prices must be real.
 */
export function venueSwap(config: Config, scripted?: ScriptedQuoter): SwapSettings {
  if (scripted && config.mode !== "fork") throw new Error(`the scripted quoter prices swaps in mode "fork" only; mode "${config.mode}" quotes the aggregators`);
  return { ...swapSettings(config), ...(scripted && { scripted }) };
}

/**
 * What the engine (cli/engine-venue.ts) needs of a venue's chain beyond `client`: a local signer for TxLane, the pinned
 * reads, the chain's read-your-writes floor and the fee tip, and which bridge's transfers in the journal are this
 * venue's.
 */
export interface VenueChain {
  /**
   * Signs as `user` locally. Live: the strategy key, its reads and nonces through the read-your-writes floor. On a
   * rehearsal: the strategy key when STRATEGY_PRIVATE_KEY is set (its transactions reach only the fork; the rehearsal's
   * journal is thrown away), the disposable fork account's key for the test account, else a signer that refuses (a rehearsal that
   * sends nothing still runs, e.g. a close with nothing open).
   */
  wallet: LocalWallet;
  /** Explicit per-dispatch admission, shared with the live bridge. Absent for legacy/rehearsal venues. */
  sendRaw?: RawSender;
  /**
   * Pinned reads (chain/rpc.ts PinnedReader) over the chain's RPCs, each endpoint its own client: live every healthy
   * one in priority order, on a rehearsal the fork. waitMs is its default 10 s (P6b constraint): the engine and the
   * actions pin every Base read at our last receipt, and a shorter wait reads one block of lag as Base down. Live it
   * also pins at `floor` while that is fresh: the bridge's own receipts (its approval, its burn) raise only the floor.
   */
  reader: PinnedReader;
  /** Live: the chain's read-your-writes floor, shared with `client` and `wallet`, raised by every receipt of ours. */
  floor?: ReadFloor;
  /** The priority fee transactions pay; a rehearsal pays the live chain's (forkFees). Default the client's estimate. */
  tip?: () => Promise<bigint>;
  /** Which of the journal's transfers belong to this venue's bridge (bridge/types.ts transferOf). */
  route: { chain: EvmChain; network: BridgeNetwork | StandIn };
}

/** Where one run's transactions and orders go: the rehearsal (a local fork, a paper or testnet short), or live. */
export interface Venue {
  live: boolean;
  client: PublicClient;
  lending: LendingMarket;
  user: Address;
  /** The strategy wallet's LeverageExecutor; zeroAddress for a command run without one (rehearseThenExecute's `executor: false`). */
  executor: Address;
  /** A block at or before the executor's deployment, when known: where its history starts (check/read.ts A6). */
  executorBlock?: bigint;
  /** How it quotes swaps (see {@link venueSwap}): the aggregators, or with `scripted` on a fork the price kit's router. */
  swap: SwapSettings;
  /**
   * The fork price kit (mode "fork" with `scripted` only): moves the Morpho oracle, the router behind `swap` and the
   * paper short's mark together.
   */
  prices?: PriceKit;
  /** Send calls in order as `user` (see sendCalls), printing each one. */
  send(calls: Call[]): Promise<TransactionReceipt[]>;
  /**
   * Where the short trades, created on first use (one instance per run): see {@link rehearsalPerp} and
   * {@link liveTrader}. Both traders (PaperHyperliquid, HyperliquidTrader) implement the keyed API the engine's actions use.
   */
  perp(): Promise<KeyedHyperliquid>;
  /**
   * What moves USDC between `user` and the perp account, journaled in `journal` (the process's one writer): on a
   * rehearsal a fake bridge (`fake` sets its delay, clock or fee), in mode "testnet" the testnet float
   * ({@link TestnetFloatBridge}: burn or mint on the fork, Hyperliquid testnet's own USDC between spot and perps),
   * live the real one ({@link liveBridge}), its Base transactions taking their nonces from `nonces` when given (the
   * engine's TxLane allocator; one per journal and account either way).
   */
  bridge(journal: Journal, fake?: FakeSettings, nonces?: NonceAllocator): Promise<Bridge>;
  /** What the engine signs and reads with: see {@link VenueChain}. */
  chain: VenueChain;
}

/**
 * A rehearsal bridge's delivery delay, when it credits the destination (FakeBridgeOptions.creditMs; unset: on arrival)
 * and its clock (its fees are the rehearsal's, REHEARSAL_BRIDGE_FEE and Hyperliquid's $1). Without any, a rehearsal's
 * timing: REHEARSAL_CREDIT_MS and REHEARSAL_ARRIVAL_MS.
 */
export type FakeSettings = { delayMs?: number; creditMs?: number; now?: () => number };

const once = <T>(f: () => Promise<T>) => {
  let p: Promise<T> | undefined;
  return () => (p ??= f());
};

/**
 * What a run with --execute checks before its first live write (a transaction, the journal or state), and returns the
 * strategy wallet: mode "live", STRATEGY_PRIVATE_KEY, no --fund; that this data directory knows the executor of an
 * open position (one that does not would deploy and record a second executor); and that it is the strategy wallet's
 * data directory (bindWallet in config/data-dir.ts), which the wallet's first live run claims and `rebind` moves.
 */
export async function claimLive(ctx: Context, opts: { fundUsd?: number; rebind?: boolean } = {}): Promise<{ address: Address; signer: PrivateKeyAccount }> {
  const wallet = loadStrategyWallet(ctx.env);
  if (ctx.config.mode !== "live") throw new Error('--execute needs mode "live" in config/local.json');
  if (!wallet?.signer) throw new Error("--execute needs STRATEGY_PRIVATE_KEY");
  if (opts.fundUsd !== undefined) throw new Error("--fund is for rehearsals only");
  if (!ctx.store.load().executor) {
    const p = await ctx.lending.readPosition(wallet.address);
    if (p.collateral > 0n || p.debt > 0n) throw new Error(`this data directory (${ctx.dataDir}) has no record of the executor that opened the position; use the data directory that opened it`);
  }
  const { file, changed, previous } = bindWallet(wallet.address, ctx.dataDir, { rebind: opts.rebind });
  if (changed) console.log(`Strategy wallet ${wallet.address} is bound to this data directory${previous ? `, no longer to ${previous}` : ""} (${file})`);
  return { address: wallet.address, signer: wallet.signer };
}

/**
 * Fees for a fork rehearsal's transactions at the live chain's levels: the live chain's priority fee over the fork's
 * own base fee (forked from the live one). anvil suggests a 1 gwei tip, ~140× Base's, so a rehearsal under --execute,
 * which spends the wallet's real ETH on the fork, would need far more than the live run.
 */
export const forkFees = (fork: PublicClient, live: PublicClient) => async (): Promise<TxFees> => {
  const [block, tip] = await Promise.all([fork.getBlock({ blockTag: "latest" }), live.estimateMaxPriorityFeePerGas()]);
  return { maxFeePerGas: 2n * (block.baseFeePerGas ?? 0n) + tip, maxPriorityFeePerGas: tip };
};

/**
 * Take the live journal's writer lock for a command that acts on the venues outside the engine (deploy with
 * --execute): refused while another process holds it (an engine command, bridge, the daemon), and while P6's
 * start-up, an engine episode or a bridge command is open in it (their next step relies on the wallet as they left it,
 * and shares its nonces). Held until `close()` or the process exits. The engine's own commands (start, open, close,
 * flatten) open the journal themselves (engine-command.ts engineJournal): the engine resumes its episodes.
 */
export function lockJournal(ctx: Pick<Context, "path" | "config">): Journal {
  const journal = new Journal(ctx.path(ctx.config.paths.journal));
  const open = [...journal.open(STARTUP_KIND), ...journal.open(EPISODE_KIND), ...journal.open(BRIDGE_COMMAND_KIND)];
  if (open.length > 0) {
    journal.close();
    throw new Error(
      `${open.map((a) => `${a.kind} ${a.id}`).join(", ")} is open in the journal: finish it first (\`npm run close -- --execute\` or \`npm run start -- --execute\` resumes an engine episode, \`lfa resolve\` settles its open keys, \`npm run bridge\` resumes a transfer command, \`npm run close -- --execute\` ends P6's start-up once both legs are flat), then run this again.`,
    );
  }
  return journal;
}

/**
 * Run `body` first on a local fork of the market's chain with the strategy wallet impersonated (always), then, with
 * `execute`, for real, after {@link claimLive}'s checks (`rebind` goes with `execute`) and holding the live journal's
 * writer lock ({@link lockJournal}; `lock: false` for a command that holds it itself, start and bridge). `fundUsd` gives the wallet
 * that much of the deposit asset on the fork, and a paper short the margin it pairs with, or `fundPerpUsd` when given
 * (rehearsals only). The executor contract recorded in state is reused when present (verified, any missing router
 * allowed); otherwise one is deployed (and, for real, recorded with the block before its deployment). `executor:
 * false` (a command that moves no position, `bridge`) does neither, on the fork or live: Venue.executor is then
 * zeroAddress. `scripted` (mode "fork" only) installs the fork price kit on the rehearsal: the venue's swaps then fill
 * at the kit's price (Venue.prices), pinned at first to the fork's oracle price.
 */
export async function rehearseThenExecute(
  ctx: Context,
  opts: { execute: boolean; rebind?: boolean; fundUsd?: number; fundPerpUsd?: number; scripted?: boolean; executor?: boolean; lock?: boolean; archiveRequired?: boolean },
  body: (v: Venue) => Promise<void>,
): Promise<void> {
  const wallet = loadStrategyWallet(ctx.env);
  const user = wallet?.address ?? (ctx.config.mode === "fork" && opts.fundUsd !== undefined ? disposableForkAccount.address : undefined);
  // Before anything runs: venueSwap would refuse it only once the kit is installed.
  if (opts.scripted && ctx.config.mode !== "fork") throw new Error(`the scripted price kit is for mode "fork" only, not mode "${ctx.config.mode}"`);
  if (!user) throw new Error("set STRATEGY_ADDRESS (or pass --fund to rehearse with a test account)");
  if (opts.rebind && !opts.execute) throw new Error("--rebind goes with --execute");
  if (opts.scripted && opts.executor === false) throw new Error("the fork price kit allows its router on the executor: it needs one");
  const signer = opts.execute ? (await claimLive(ctx, opts)).signer : undefined;
  // Held from before the rehearsal to the end of the live run: nothing else writes from this wallet meanwhile.
  const held = opts.execute && opts.lock !== false ? lockJournal(ctx) : undefined;
  try {
    const fork = forkSigner(user, wallet?.signer);
    await rehearseThenExecuteAs(ctx, { ...opts, user, signer, forkSigner: fork, signsLive: fork === wallet?.signer, strategyWallet: wallet !== undefined }, body);
  } finally {
    held?.close();
  }
}

/**
 * The RPC a rehearsal (or the demo, or a fork test) forks: chain/rpc.ts archiveRpc over the endpoints that passed the
 * context's health check (`ctx.chain.healthy`, in configured order: the right chain, a fresh head), refusing one whose
 * head has gone stale since or is behind our last receipt (the chain's read floor): the first that serves state
 * ARCHIVE_PROBE_BLOCKS back. Never simply the first healthy endpoint: one that serves only recent state refuses the
 * fork's reads at its fork block minutes in, and a long rehearsal stalls. `archiveRequired: false` (close and flatten,
 * whose rehearsal is over in a minute or two, well inside a pruned node's window of recent state) takes the first
 * healthy endpoint, with a warning, when none does: an archive outage never blocks a manual exit.
 */
export async function rehearsalForkUrl(ctx: Pick<Context, "chainCfg" | "chain">, o: { archiveRequired?: boolean } = {}): Promise<string> {
  const healthy = ctx.chain.healthy.map((e) => e.url);
  try {
    return await archiveRpc(healthy, ctx.chainCfg.chainId, { maxHeadAgeSeconds: ctx.chainCfg.maxHeadAgeSeconds, ...(ctx.chain.floor && { minBlock: ctx.chain.floor.block }) });
  } catch (err) {
    if (o.archiveRequired !== false || healthy.length === 0) throw err;
    console.warn(`${redactUrls((err as Error).message)}\nThe rehearsal forks from ${redactUrl(healthy[0]!)} (the first healthy RPC) instead: a close or flatten is over long before its window of recent state.`);
    return healthy[0]!;
  }
}

/** rehearseThenExecute once its checks passed: as `user` (the strategy wallet, or the test account), `signer` live. */
async function rehearseThenExecuteAs(
  ctx: Context,
  opts: {
    fundUsd?: number;
    fundPerpUsd?: number;
    scripted?: boolean;
    executor?: boolean;
    archiveRequired?: boolean;
    user: Address;
    signer?: PrivateKeyAccount;
    forkSigner: LocalAccount;
    /** forkSigner is the strategy key: what it signs on the fork would be valid live (REHEARSAL_NONCE_OFFSET). */
    signsLive: boolean;
    strategyWallet: boolean;
  },
  body: (v: Venue) => Promise<void>,
): Promise<void> {
  const { user, signer } = opts;
  // The recorded executor belongs to the strategy wallet; a rehearsal as the test account deploys its own.
  const state = opts.strategyWallet ? ctx.store.load() : undefined;
  const recorded = state?.executor as Address | undefined;

  // Live, the wallet's own fee estimate; on the fork, the live chain's levels (forkFees).
  const send = (client: PublicClient, signer: Wallet, fees?: () => Promise<TxFees>) => (calls: Call[]) =>
    sendCalls(client, signer, calls, {
      gasMultiplier: ctx.config.execution.gasMultiplier,
      onSent: (c, r) => console.log(`  ✓ ${c.description} (gas ${r.gasUsed})`),
      ...(fees && { fees }),
    });
  const getExecutor = async (client: PublicClient, signer: Wallet, fees?: () => Promise<TxFees>, onSetup?: (kind: string) => void): Promise<{ executor: Address; executorBlock?: bigint }> => {
    if (opts.executor === false) return { executor: zeroAddress };
    if (recorded && (await client.getCode({ address: recorded }))) {
      await verifyExecutor(client, recorded, user);
      // An executor deployed before an aggregator router was added allows it first.
      const calls = await prepareRouters(client, recorded);
      if (calls.length) onSetup?.("register-routers");
      await send(client, signer, fees)(calls);
      return { executor: recorded, ...(state?.executorBlock !== undefined && { executorBlock: BigInt(state.executorBlock) }) };
    }
    // Its history starts after this block (A6 reads its RouterSet events from there).
    onSetup?.("deploy");
    const executorBlock = await client.getBlockNumber();
    return { executor: await deployExecutor(client, signer, fees), executorBlock };
  };
  const venue = (
    v: { live: boolean; client: PublicClient; signer: Wallet; fees?: () => Promise<TxFees>; lending: LendingMarket; executor: Address; executorBlock?: bigint; swap: SwapSettings; prices?: PriceKit; chain: VenueChain },
    trader: () => Promise<KeyedHyperliquid>,
    bridge: (perp: KeyedHyperliquid, journal: Journal, fake?: FakeSettings, nonces?: NonceAllocator) => Bridge,
  ): Venue => ({
    live: v.live,
    client: v.client,
    lending: v.lending,
    user,
    executor: v.executor,
    ...(v.executorBlock !== undefined && { executorBlock: v.executorBlock }),
    swap: v.swap,
    ...(v.prices && { prices: v.prices }),
    send: send(v.client, v.signer, v.fees),
    perp: trader,
    bridge: async (journal, fake, nonces) => bridge(await trader(), journal, fake, nonces),
    chain: v.chain,
  });

  console.log(`— Rehearsal on a local fork of ${ctx.market.chain} —`);
  const forkUrl = await rehearsalForkUrl(ctx, { archiveRequired: opts.archiveRequired ?? true });
  console.log(`(forked from ${redactUrl(forkUrl)})`);
  const r = await startRehearsal(forkUrl, user, viemChain(ctx.chainCfg.chainId));
  try {
    // The engine signs the rehearsal's transactions with the strategy key itself: at nonces far above the live ones.
    if (opts.signsLive) {
      const nonce = (await r.client.getTransactionCount({ address: user, blockTag: "pending" })) + REHEARSAL_NONCE_OFFSET;
      await r.test.setNonce({ address: user, nonce });
    }
    const deposit = ctx.market.depositAsset;
    if (opts.fundUsd !== undefined) await r.fund(deposit.address, parseUnits(opts.fundUsd.toFixed(deposit.decimals), deposit.decimals));
    // Gas on the fork only, so a wallet without ETH can still rehearse. Not before --execute: there the
    // rehearsal runs on the real balance, so a wallet that cannot pay for every live send fails here, before
    // e.g. `close` buys back the short and then cannot afford to close the long.
    if (!signer && (await r.client.getBalance({ address: user })) < parseEther("0.05")) {
      await r.test.setBalance({ address: user, value: parseEther("1") });
      console.log("(fork: gave the wallet 1 ETH for rehearsal gas)");
    }
    const fees = forkFees(r.client, ctx.chain.client);
    const { executor, executorBlock } = await getExecutor(r.client, r.wallet, fees);
    // The fake bridge burns or mints the deposit asset (USDC) in the fork wallet and debits (with Hyperliquid's
    // withdrawal fee) or credits a paper Hyperliquid. In mode testnet the testnet float does the same against
    // Hyperliquid testnet: its spot USDC stands in for USDC outside Hyperliquid.
    const usdc = forkUsdc(r.test, r.client, deposit.address);
    const whole = (x: bigint) => Number(formatUnits(x, 6));
    const fakeBridge = (perp: KeyedHyperliquid, journal: Journal, fake?: FakeSettings) => {
      if (bridgeRouteFor(ctx.config.mode) === "testnet-float") return testnetFloat(ctx, journal, user, usdc, fake);
      const paper = perp instanceof PaperHyperliquid ? perp : undefined;
      return new FakeBridge({
        journal,
        chain: bridgeChain(ctx),
        ...(fake ? { delayMs: 1_000 } : { delayMs: REHEARSAL_ARRIVAL_MS, creditMs: REHEARSAL_CREDIT_MS }),
        fee: { toHyperCore: { fixed: REHEARSAL_BRIDGE_FEE }, fromHyperCore: { fixed: REHEARSAL_BRIDGE_FEE, sourceDebit: BigInt(HL_WITHDRAW_FEE_USD * 1e6) } },
        ...fake,
        recipients: { toHyperCore: perp.account, fromHyperCore: user },
        // A withdrawal debits Hyperliquid's fee on top of the amount (`total`).
        debit: async (t, total) => (t.direction === "toHyperCore" ? usdc.burn(user, t.amount) : paper?.withdraw(whole(total))),
        credit: async (t, amount) => (t.direction === "toHyperCore" ? paper?.credit(whole(amount)) : usdc.mint(user, amount)),
      });
    };
    const lending = createLendingMarket(ctx.key, ctx.market, r.client);
    const trader = once(() => rehearsalPerp(ctx, user, opts.fundUsd, opts.fundPerpUsd));
    const prices = opts.scripted
      ? await installPriceKit({
          client: r.client, test: r.test, market: ctx.market, executor, owner: user,
          paper: async () => {
            const perp = await trader();
            return perp instanceof PaperHyperliquid ? perp : undefined;
          },
        })
      : undefined;
    if (prices) console.log(`(fork price kit: ${ctx.market.hedge.coin} at ${prices.price()} on the Morpho oracle, the swap router and the paper mark)`);
    const swap = venueSwap(ctx.config, prices?.quoter);
    const chain = viemChain(ctx.chainCfg.chainId);
    const forkChain: VenueChain = {
      wallet: createWalletClient({ account: opts.forkSigner, chain, transport: http(r.url, { timeout: 180_000 }) }),
      reader: new PinnedReader([{ name: "fork", client: r.client }]),
      // The live chain's priority fee over the fork's base fee, as forkFees prices the rehearsal's other sends.
      tip: () => ctx.chain.client.estimateMaxPriorityFeePerGas(),
      route: { chain: bridgeChain(ctx), network: bridgeRouteFor(ctx.config.mode) === "testnet-float" ? "testnet-float" : "fake" },
    };
    await body(venue({ live: false, client: r.client, signer: r.wallet, fees, lending, executor, executorBlock, swap, prices, chain: forkChain }, trader, fakeBridge));
  } finally {
    r.stop();
  }
  if (!signer) return;

  console.log("\n— Live —");
  const live = liveWallet(ctx, signer);
  const { executor, executorBlock } = await withFundedLogging(true, () => getExecutor(ctx.chain.client, live, undefined,
    kind => ctx.log.info("funded.executor_setup", { kind })));
  if (opts.executor !== false && executor !== recorded) {
    ctx.store.save({ ...ctx.store.load(), executor, executorBlock: String(executorBlock) });
    console.log(`Deployed executor ${executor} (after block ${executorBlock})`);
  }
  await body(liveVenue(ctx, signer, { executor, ...(executorBlock !== undefined && { executorBlock }) }));
}

/**
 * The live venue (mode "live", --execute): the market's chain through the CLI's read-your-writes client and `signer`'s
 * wallet, Hyperliquid mainnet's keyed trader (liveTrader) and the real bridge (liveBridge). rehearseThenExecute builds
 * it after the rehearsal; the daemon (P7b) builds it directly, with the executor state records.
 */
export function liveVenue(ctx: Context, signer: PrivateKeyAccount, o: { executor: Address; executorBlock?: bigint }): Venue {
  return buildLiveVenue(ctx, signer, o);
}

export interface FiniteEngineOptions {
  registration: FinitePlanReservationOptions; groups: FinitePlanReservations; base: FiniteEvmRegistrar; hl: FiniteHlRegistrar;
  signer: PrivateKeyAccount; executor: Address; executorBlock?: bigint; alerter?: Alerter;
}
type FiniteReaderOwners = Pick<FiniteEngineOptions, "registration" | "groups" | "base" | "hl">;
/** Finite callers get operations and diagnostics, never the mutable transport/source dependency graph. */
export type FiniteEngineVenue = Pick<EngineVenue, "engine" | "mode" | "config" | "configHash" | "market" | "targets" | "journal" | "readRaw" | "readFresh" | "hooks">;
export interface FiniteSafetyReadReceipt {
  kind: "finite-engine-safety-read.v1";
  /** Past acquired observations only: never enrollment, accounting, flat-proof or dispatch authority. */
  snapshot: EngineSnapshot; base: BaseReadCapture; hl: Readonly<HlAccountObservation>;
  startedAtUtcMs: number; completedAtUtcMs: number; notAfterUtcMs: number;
  startedAtMonotonicNs: string; completedAtMonotonicNs: string; notAfterMonotonicNs: string;
  bootId: string; freshTwoVenueReadAt: string;
}
export interface FiniteSafetyReader {
  read(input: { notAfterUtcMs: number; signal?: AbortSignal }): Promise<Readonly<FiniteSafetyReadReceipt>>;
  assertCurrent(receipt: Readonly<FiniteSafetyReadReceipt>): void;
}
const finiteReaders = new WeakMap<FiniteEngineVenue, { owners: FiniteReaderOwners; assertOwned(): void; reader: FiniteSafetyReader }>();
const safetyReaders = new WeakMap<FiniteSafetyReader, () => void>();
/** Only the actual finite builder can mint this source; structural venue/reader objects are not accepted. */
export function captureFiniteSafetyReader(engine: FiniteEngineVenue, owners: FiniteReaderOwners): FiniteSafetyReader {
  const entry = finiteReaders.get(engine);
  if (!entry || entry.owners.registration !== owners.registration || entry.owners.groups !== owners.groups ||
    entry.owners.base !== owners.base || entry.owners.hl !== owners.hl) throw new SubmissionDeniedError("verification-failed");
  entry.assertOwned(); return entry.reader;
}
export function assertFiniteSafetyReader(reader: FiniteSafetyReader): void {
  const owned = safetyReaders.get(reader); if (!owned) throw new SubmissionDeniedError("verification-failed"); owned();
}

/** Explicit first-profile composition: one finite owner for both legs, no bridge or convenience-send path.
 * Enrollment, supervision, source reports and completion are the caller's separate required lifecycle. */
export async function buildFiniteEngine(ctx: Context, input: FiniteEngineOptions): Promise<FiniteEngineVenue> {
  const check = (ok: unknown): void => { if (!ok) throw new SubmissionDeniedError("verification-failed"); };
  const original = input.registration, registration = { ...original, rpc: { ...original.rpc }, nativePolicy: structuredClone(original.nativePolicy) };
  const { session, lifecycle } = registration, { groups, base, hl, signer, executor, executorBlock, alerter } = input;
  let occupied = false;
  const enterOperation = () => { check(!occupied); occupied = true; let released = false;
    return () => { check(!released); released = true; occupied = false; }; };
  let capture: { bases: Map<BaseReading, BaseReadCapture>; snapshot?: EngineSnapshot; base?: BaseReading; hl?: HlReading } | undefined;
  const observeBase = (value: BaseReadCapture) => { capture?.bases.set(value.reading, freeze(structuredClone(value))); };
  const observeSnapshot = (snapshot: EngineSnapshot, base: BaseReading, hl: HlReading) => {
    if (capture) { check(!capture.snapshot); Object.assign(capture, { snapshot, base, hl }); }
  };
  assertFiniteSession(session);
  const config = structuredClone(ctx.config), selected = selectMarket(config), env = { ...ctx.env }, endpoints = ctx.chain.healthy.map(e => e.url);
  const owned = () => {
    session.assertOwnership(); assertFinitePlanReservationsOwnership(groups, original, registration);
    assertFiniteEvmRegistrarOwnership(base, session, lifecycle); assertFiniteHlRegistrarOwnership(hl, session, lifecycle, groups, base);
  };
  owned(); const stage = session.ledger.verifiedProjection().projection.stages.find(s => s.stageId === session.binding().stageId)!;
  check(stage && !stage.closed); const manifest = stage.origin.manifest, identity = manifest.identity;
  const account = env.HL_ACCOUNT_ADDRESS, key = env.HL_SIGNER_PRIVATE_KEY;
  check(config.mode === "live" && identity.network === "mainnet" && identity.chainId === 8453 && selected.chain.chainId === 8453 &&
    selected.market.chain === "base" && selected.market.hedge.coin === identity.hedgeCoin && selected.market.marketId?.toLowerCase() === identity.marketId.toLowerCase() &&
    configHash(config) === manifest.build.configSha256 && configHash(ctx.market) === configHash(selected.market) && configHash(ctx.chainCfg) === configHash(selected.chain) && ctx.key === selected.key &&
    ctx.chain.client.chain?.id === 8453 && endpoints.length > 0 && signer.address.toLowerCase() === identity.evmAccount.toLowerCase() &&
    account?.toLowerCase() === identity.hlAccount.toLowerCase() && identity.hlAccount.toLowerCase() === identity.hlSigner.toLowerCase() && key);
  try { check(privateKeyToAccount(key!).address.toLowerCase() === identity.hlSigner.toLowerCase()); }
  catch { throw new SubmissionDeniedError("verification-failed"); }
  const freeze = <T>(value: T): T => { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
  freeze(config);
  const policyRef = groups.policy.preparedEvmPolicyArtifact; check(policyRef);
  const policyBytes = readExactFile(policyRef!.path, 64 << 10); check(byteHash(policyBytes) === policyRef!.sha256);
  const decoded = preparedBasePolicySchema.parse(JSON.parse(policyBytes.toString("utf8")));
  const policy: PreparedBasePolicy = { ...decoded, funding: checkedBaseFundingPolicy(decoded.funding as PreparedBasePolicy["funding"]) };
  check(executor.toLowerCase() === policy.funding.executor.toLowerCase() && policy.funding.owner.toLowerCase() === signer.address.toLowerCase());
  // Never report an empty bridge inventory by ignoring existing transfer history.
  const noBridge = () => {
    owned(); for (const kind of ["bridge", "bridge-command", "startup", "open", "close", "start", "rebalance"]) check(session.journal.actions(kind).length === 0);
    for (const a of session.journal.actions("episode")) for (const row of a.steps) {
      const e = episodeEntrySchema.parse(row);
      if (e.phase === "planned" || e.phase === "replanned") check(e.data.plan.steps.every(s => s.kind !== "bridge") && e.data.staged.chainUsd === 0 && e.data.staged.hlUsd === 0);
      if (e.phase === "intent") check(e.data.key.kind !== "bridge" && e.data.staged.chainUsd === 0 && e.data.staged.hlUsd === 0);
    }
  };
  noBridge(); const refuse = async (): Promise<never> => { throw new SubmissionDeniedError("verification-failed"); };
  const bridge: Bridge = Object.freeze({ quote: refuse, send: refuse, status: refuse, resume: async () => { noBridge(); return []; }, inFlight: () => { noBridge(); return []; } });
  const captured = { ...ctx, config, env, key: selected.key, market: selected.market, chainCfg: selected.chain,
    chain: { ...ctx.chain, healthy: ctx.chain.healthy.map(e => ({ ...e })) } };
  const admission = finiteEngineEvmAdmission({ session, lifecycle, sample: registration.sample.bind(original), registrar: base });
  const sendRaw = admittedRawSender({ chainId: 8453, endpoints, admit: admission.admit, clock: admission.clock });
  const trader = HyperliquidTrader.fromKey("mainnet", account!, key!, { transport: hl.transport, prepare: hl.prepareHl, readForPreparation: hl.readForPreparation });
  const venue: Venue = { live: true, client: captured.chain.client, lending: captured.lending, user: signer.address, executor,
    ...(executorBlock !== undefined && { executorBlock }), swap: venueSwap(config), send: refuse, perp: async () => trader,
    bridge: async journal => { check(journal === session.journal); noBridge(); return bridge; },
    chain: { wallet: liveWallet(captured, signer), sendRaw, reader: createPinnedReader(endpoints, 8453, { floor: captured.chain.floor }),
      floor: captured.chain.floor, route: { chain: "base", network: "mainnet" } } };
  const result = await engineVenue(captured, venue, { journal: session.journal, config, groupAdmission: groups.groupAdmission, prepareEvm: base.prepareEvm,
    faults: NO_FAULTS, alerter: alerter ?? createAlerter(ctx.log), enterOperation, observeBase, observeSnapshot });
  owned(); assertFiniteHlRegistrarOwnership(hl, session, lifecycle, groups, base, result.targets); noBridge();
  check(configHash(result.config) === manifest.build.configSha256 && byteHash(readExactFile(policyRef!.path, 64 << 10)) === policyRef!.sha256);
  const actualEngine = result.engine;
  result.engine = Object.freeze({ tick: actualEngine.tick.bind(actualEngine), reconcile: actualEngine.reconcile.bind(actualEngine),
    prepareFlat: actualEngine.prepareFlat.bind(actualEngine) });
  const originalRaw = result.readRaw, originalFresh = result.readFresh, originalEngine = result.engine;
  const engineMethods = { tick: originalEngine.tick, reconcile: originalEngine.reconcile, prepareFlat: originalEngine.prepareFlat };
  const baseReadMethod = result.reads.read, hlReadMethod = result.hl.readForPreparation;
  const guarded = (fn: ReadFresh): ReadFresh => async options => { const release = enterOperation(); try { return await fn(options); } finally { release(); } };
  result.readRaw = guarded(originalRaw); result.readFresh = guarded(originalFresh);
  const raw = result.readRaw, fresh = result.readFresh;
  Object.freeze(result);
  const facade: FiniteEngineVenue = Object.freeze({ engine: result.engine, mode: result.mode, configHash: result.configHash,
    config: freeze(structuredClone(result.config)), market: freeze(structuredClone(result.market)), targets: freeze(structuredClone(result.targets)),
    journal: result.journal, readRaw: raw, readFresh: fresh, hooks: result.hooks });
  const evidenceClock = LifecycleController.prototype.evidenceClock.bind(lifecycle);
  const resolveHl = FiniteHlRegistrar.prototype.resolveAccountReading.bind(hl);
  const hlReadPolicy = FiniteHlRegistrar.prototype.accountReadPolicy.call(hl);
  const revoke = groups.revoke.bind(groups);
  const sealDependencies = () => {
    owned(); check(result.engine === originalEngine && result.readRaw === raw && result.readFresh === fresh &&
      result.reads.read === baseReadMethod && result.hl.readForPreparation === hlReadMethod &&
      originalEngine.tick === engineMethods.tick && originalEngine.reconcile === engineMethods.reconcile && originalEngine.prepareFlat === engineMethods.prepareFlat &&
      configHash(result.config) === manifest.build.configSha256 && byteHash(readExactFile(policyRef!.path, 64 << 10)) === policyRef!.sha256);
  };
  const assertOwned = () => { owned(); noBridge(); sealDependencies(); };
  const heads = () => ({ journal: session.journal.finiteSnapshot(session), ledger: session.ledger.verifiedProjection().head,
    lifecycle: lifecycle.snapshot(), store: session.store.finiteSnapshot(session) });
  type Seal = { heads: ReturnType<typeof heads>; hl: HlReading; bootUntil: bigint; lastUtc: number; lastBoot: bigint };
  const receipts = new WeakMap<object, Seal>();
  const current = (receipt: Readonly<FiniteSafetyReadReceipt>) => {
    const seal = receipts.get(receipt); check(seal); if (!seal) return;
    assertOwned(); resolveHl(seal.hl);
    const timeCurrent = () => {
      const clock = evidenceClock(), utc = Date.now(), hr = process.hrtime.bigint(), boot = BigInt(clock.monotonicNs);
      check(Number.isSafeInteger(utc) && utc >= seal.lastUtc && utc < receipt.notAfterUtcMs && clock.bootId === receipt.bootId &&
        parseUtc(clock.utc) >= receipt.completedAtUtcMs && parseUtc(clock.utc) < receipt.notAfterUtcMs && boot >= seal.lastBoot && boot < seal.bootUntil &&
        hr >= BigInt(receipt.completedAtMonotonicNs) && hr < BigInt(receipt.notAfterMonotonicNs));
      seal.lastUtc = utc; seal.lastBoot = boot;
    };
    timeCurrent();
    const now = heads();
    check(now.ledger.eventSeq >= seal.heads.ledger.eventSeq && now.lifecycle.state.stageId === manifest.stageId);
    fileFloor(session.paths().journal, 64 << 20, seal.heads.journal.floor);
    fileFloor(`${session.paths().lifecycle}/events.ndjson`, 2 * 1024 ** 3, seal.heads.store.floor);
    const prior = session.ledger.verifiedProjection().projection.events[seal.heads.ledger.eventSeq - 1];
    check(seal.heads.ledger.eventSeq === 0 || prior?.eventSha256 === seal.heads.ledger.eventSha256);
    resolveHl(seal.hl); timeCurrent(); sealDependencies();
    session.ledger.assertCurrentHead(session, now.ledger); session.store.assertCurrent(session, now.lifecycle);
    check(equal(now.journal, session.journal.finiteSnapshot(session)) && process.hrtime.bigint() < BigInt(receipt.notAfterMonotonicNs));
  };
  const reader: FiniteSafetyReader = Object.freeze({
    assertCurrent: current,
    async read(input: { notAfterUtcMs: number; signal?: AbortSignal }): Promise<Readonly<FiniteSafetyReadReceipt>> {
      const requested = input.notAfterUtcMs, signal = input.signal;
      assertOwned(); const release = enterOperation();
      let failed = false, timer: ReturnType<typeof setTimeout> | undefined, rejectAbort!: (error: Error) => void;
      const abort = () => { failed = true; revoke(); rejectAbort?.(new SubmissionDeniedError("verification-failed")); };
      const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; }); void aborted.catch(() => {});
      const token = { bases: new Map<BaseReading, BaseReadCapture>() } as NonNullable<typeof capture>; capture = token;
      const work = (async () => {
        const start = Date.now(), hr = process.hrtime.bigint(), clock = evidenceClock(), before = heads();
        const until = Math.min(requested, start + Math.min(manifest.maxAccountingAgeSeconds * 1000,
          registration.nativePolicy.maxAcquisitionMs, registration.nativePolicy.validityMs, groups.groupAdmission.maxSnapshotAgeMs,
          hlReadPolicy.maxAcquisitionMs, hlReadPolicy.maxObservationAgeMs));
        check(Number.isSafeInteger(requested) && Number.isSafeInteger(start) && Number.isSafeInteger(until) && until > start &&
          (!signal || signal instanceof AbortSignal) && !signal?.aborted && parseUtc(clock.utc) >= start && parseUtc(clock.utc) <= Date.now());
        const clockNow = evidenceClock(), remaining = Math.min(until - Date.now(),
          Number(hr + BigInt(until - start) * 1000000n - process.hrtime.bigint()) / 1000000,
          Number(BigInt(clock.monotonicNs) + BigInt(until - parseUtc(clock.utc)) * 1000000n - BigInt(clockNow.monotonicNs)) / 1000000);
        check(clockNow.bootId === clock.bootId && parseUtc(clockNow.utc) >= parseUtc(clock.utc) && remaining >= 1);
        timer = setTimeout(abort, Math.floor(remaining)); signal?.addEventListener("abort", abort, { once: true });
        const floor = Math.max(journaledBlock(session.journal, chainScope(config)) ?? 0, Number(captured.chain.floor.block));
        check(Number.isSafeInteger(floor) && floor >= 0);
        const snapshot = await originalRaw({ staged: { ...NO_STAGED }, ...(floor > 0 && { minBlock: floor }) });
        check(!failed && token.snapshot === snapshot && token.base && token.hl && Object.keys(snapshot.down).length === 0 &&
          snapshot.inFlight.length === 0 && !snapshot.policy.inFlight && snapshot.staged.chainUsd === 0 && snapshot.staged.hlUsd === 0);
        const baseRead = token.bases.get(token.base!); check(baseRead && configHash(baseRead.reading) === configHash(token.base) && baseRead.reading.block >= floor &&
          baseRead.header.number === BigInt(baseRead.reading.block) && /^0x[0-9a-fA-F]{64}$/.test(baseRead.header.hash ?? ""));
        const account = resolveHl(token.hl!), end = Date.now(), endHr = process.hrtime.bigint(), endClock = evidenceClock();
        const sourceStart = Math.min(baseRead!.startedAtUtcMs, account.startedAtUtcMs), finalUntil = Math.min(until, account.notAfterUtcMs,
          Number(baseRead!.header.timestamp) * 1000 + Math.min(selected.chain.maxHeadAgeSeconds * 1000, registration.nativePolicy.maxHeadAgeMs));
        const finalHr = [hr + BigInt(finalUntil - start) * 1000000n, BigInt(account.notAfterMonotonicNs)].reduce((a, b) => a < b ? a : b);
        check(!failed && sourceStart >= start && baseRead!.completedAtUtcMs >= baseRead!.startedAtUtcMs && baseRead!.completedAtUtcMs <= end &&
          BigInt(baseRead!.startedAtMonotonicNs) >= hr && BigInt(baseRead!.completedAtMonotonicNs) >= BigInt(baseRead!.startedAtMonotonicNs) &&
          BigInt(baseRead!.completedAtMonotonicNs) <= endHr && account.completedAtUtcMs <= end && end >= start && end < finalUntil &&
          endHr >= hr && endHr < finalHr && endClock.bootId === clock.bootId && BigInt(endClock.monotonicNs) >= BigInt(clock.monotonicNs) &&
          parseUtc(endClock.utc) >= parseUtc(clock.utc) && parseUtc(endClock.utc) < finalUntil && Number(baseRead!.header.timestamp) * 1000 <= end);
        assertOwned(); check(equal(before, heads()));
        const receipt = freeze(structuredClone({ kind: "finite-engine-safety-read.v1" as const, snapshot, base: baseRead!, hl: account,
          startedAtUtcMs: start, completedAtUtcMs: end, notAfterUtcMs: finalUntil, startedAtMonotonicNs: String(hr),
          completedAtMonotonicNs: String(endHr), notAfterMonotonicNs: String(finalHr), bootId: clock.bootId,
          freshTwoVenueReadAt: new Date(sourceStart).toISOString() }));
        const bootUntil = [BigInt(clock.monotonicNs) + BigInt(finalUntil - parseUtc(clock.utc)) * 1000000n,
          BigInt(clock.monotonicNs) + finalHr - hr].reduce((a, b) => a < b ? a : b);
        receipts.set(receipt, { heads: before, hl: token.hl!, bootUntil,
          lastUtc: end, lastBoot: BigInt(endClock.monotonicNs) }); current(receipt); return receipt;
      })().finally(() => { if (capture === token) capture = undefined; release(); });
      void work.catch(() => {});
      try {
        const receipt = await Promise.race([work, aborted]); check(!failed); current(receipt);
        const before = receipts.get(receipt)!.heads;
        // The first publication permits no extension, including across the completed Promise boundary.
        session.ledger.assertCurrentHead(session, before.ledger); session.store.assertCurrent(session, before.lifecycle);
        check(equal(before.journal, session.journal.finiteSnapshot(session)) && process.hrtime.bigint() < BigInt(receipt.notAfterMonotonicNs));
        return receipt;
      } catch { failed = true; revoke(); throw new SubmissionDeniedError("verification-failed"); }
      finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
    },
  });
  const owners = Object.freeze({ registration: original, groups, base, hl });
  finiteReaders.set(facade, { owners, assertOwned, reader }); safetyReaders.set(reader, assertOwned);
  return facade;
}

/** One admission callback for every physical write in a live engine venue, including bridge continuation. */
export interface LiveSubmissionOptions {
  prepareHyperliquid?: HlPreparation;
  admit: SubmissionAdmission;
  clock?: AdmissionClock;
  evmTimeoutMs?: number;
  hyperliquidTimeoutMs?: number;
  /** Explicit dispatcher/URL substitution is for local qualification; the CLI does not expose these. */
  dispatch?: typeof fetch;
  hyperliquidApiUrl?: string;
}
interface LiveSubmissionBoundary { prepareHyperliquid?: HlPreparation; sendRaw: RawSender; hyperliquid: Omit<AdmittedHyperliquidOptions, "network"> }

/**
 * Mandatory guarded construction: an absent/invalid callback refuses rather than falling back to liveVenue.
 * This connects transports, not budget/lifecycle semantics. The supplied callback must implement those gates.
 */
export function admittedLiveVenue(ctx: Context, signer: PrivateKeyAccount, o: { executor: Address; executorBlock?: bigint }, submission: LiveSubmissionOptions): Venue {
  if (ctx.config.mode !== "live" || !submission || typeof submission.admit !== "function") throw new SubmissionDeniedError("invalid-request");
  const admit = submission.admit;
  const clock = submission.clock && { utc: submission.clock.utc.bind(submission.clock), monotonic: submission.clock.monotonic.bind(submission.clock) };
  const hyperliquid = Object.freeze({ admit, ...(clock && { clock }), ...(submission.dispatch && { dispatch: submission.dispatch }),
    ...(submission.hyperliquidTimeoutMs !== undefined && { timeoutMs: submission.hyperliquidTimeoutMs }), ...(submission.hyperliquidApiUrl !== undefined && { apiUrl: submission.hyperliquidApiUrl }) });
  // Validate even the lazy trader/bridge's boundary before returning an apparently guarded venue.
  new AdmittedHyperliquidTransport({ ...hyperliquid, network: "mainnet" });
  const sendRaw = admittedRawSender({ chainId: ctx.chainCfg.chainId, endpoints: ctx.chain.healthy.map(e => e.url), admit,
    ...(clock && { clock }), ...(submission.dispatch && { dispatch: submission.dispatch }), ...(submission.evmTimeoutMs !== undefined && { timeoutMs: submission.evmTimeoutMs }) });
  return buildLiveVenue(ctx, signer, o, { sendRaw, hyperliquid, ...(submission.prepareHyperliquid && { prepareHyperliquid: submission.prepareHyperliquid }) });
}

function buildLiveVenue(ctx: Context, signer: PrivateKeyAccount, o: { executor: Address; executorBlock?: bigint }, submission?: LiveSubmissionBoundary): Venue {
  if (ctx.config.mode !== "live") throw new Error('the live venue needs mode "live"');
  const wallet = liveWallet(ctx, signer);
  const trader = once(async (): Promise<KeyedHyperliquid> => makeLiveTrader(ctx, submission?.hyperliquid, submission?.prepareHyperliquid));
  return {
    live: true,
    client: ctx.chain.client,
    lending: ctx.lending,
    user: signer.address,
    executor: o.executor,
    ...(o.executorBlock !== undefined && { executorBlock: o.executorBlock }),
    swap: venueSwap(ctx.config),
    send: (calls) => {
      // This convenience path has no durable engine intent. A guarded venue requires the engine's TxLane.
      if (submission) return Promise.reject(new SubmissionDeniedError("verification-failed"));
      return sendCalls(ctx.chain.client, wallet, calls, { gasMultiplier: ctx.config.execution.gasMultiplier, onSent: (c, r) => console.log(`  ✓ ${c.description} (gas ${r.gasUsed})`) });
    },
    perp: trader,
    bridge: async (journal, _fake, nonces) => makeLiveBridge(ctx, journal, nonces, submission),
    chain: {
      wallet,
      ...(submission && { sendRaw: submission.sendRaw }),
      reader: createPinnedReader(
        ctx.chain.healthy.map((e) => e.url),
        ctx.chainCfg.chainId,
        { floor: ctx.chain.floor },
      ),
      floor: ctx.chain.floor,
      route: { chain: bridgeChain(ctx), network: "mainnet" },
    },
  };
}

/**
 * The local signer of a rehearsal's engine (VenueChain.wallet) for `user`: the strategy key when configured, anvil's
 * the disposable fork account's key for the test account, else one that refuses to sign (naming STRATEGY_PRIVATE_KEY).
 */
export function forkSigner(user: Address, strategy?: PrivateKeyAccount): LocalAccount {
  if (strategy && isAddressEqual(strategy.address, user)) return strategy;
  if (isAddressEqual(user, disposableForkAccount.address)) return disposableForkAccount;
  const refuse = async (): Promise<never> => {
    throw new Error(`the rehearsal cannot sign for ${user}: the engine signs each transaction locally (set STRATEGY_PRIVATE_KEY, or rehearse as the test account: STRATEGY_ADDRESS= with --fund)`);
  };
  return toAccount({ address: user, signMessage: refuse, signTransaction: refuse, signTypedData: refuse });
}

/**
 * The bridge of a mode "testnet" rehearsal: the fork wallet's USDC against Hyperliquid testnet's own, spot as the float
 * (see TestnetFloatBridge), at the rehearsal's fees. Needs the account's own key: class transfers move its USDC.
 */
export function testnetFloat(ctx: Context, journal: Journal, user: Address, usdc: ReturnType<typeof forkUsdc>, fake?: FakeSettings): TestnetFloatBridge {
  const { HL_ACCOUNT_ADDRESS: account, HL_SIGNER_PRIVATE_KEY: key } = ctx.env;
  if (ctx.config.mode !== "testnet") throw new Error('the testnet float bridges mode "testnet" only');
  if (!account || !key) throw new Error('the testnet float needs HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY (the account\'s own key)');
  return new TestnetFloatBridge({
    journal,
    chain: bridgeChain(ctx),
    user,
    fork: usdc,
    hl: hyperliquidFloat(account, key),
    fee: REHEARSAL_BRIDGE_FEE,
    withdrawFee: BigInt(HL_WITHDRAW_FEE_USD * 1e6),
    // Never a fake clock: the clock signs Hyperliquid nonces, which must be near real time.
    delayMs: fake?.delayMs ?? 1_000,
  });
}

/** Signs for the strategy wallet on the market's chain, over its healthy RPCs. */
const liveWallet = (ctx: Context, signer: PrivateKeyAccount): LocalWallet =>
  createWalletClient({ account: signer, chain: viemChain(ctx.chainCfg.chainId), transport: readYourWrites(fallback(ctx.chain.healthy.map((e) => http(e.url))), ctx.chain.floor) });

/** The bridge's EVM side for the market: its chain, whose USDC must be the deposit asset (another needs a swap, P4). */
function bridgeChain(ctx: Context): EvmChain {
  const { chain, depositAsset } = ctx.market;
  const usdc = CCTP_CHAINS.mainnet[chain as EvmChain]?.usdc;
  if (!usdc) throw new Error(`the bridge does not serve ${chain}`);
  if (!isAddressEqual(usdc, depositAsset.address)) throw new Error(`the bridge moves USDC, not the deposit asset ${depositAsset.symbol}: that requires the swap step (P4)`);
  return chain as EvmChain;
}

/**
 * The real bridge between the strategy wallet on the market's chain and the Hyperliquid account, in config.bridge's
 * mode (mode "live" only). Withdrawals from Hyperliquid need HL_SIGNER_PRIVATE_KEY to be the account's own key (the
 * bridge refuses an API wallet); deposits to it need no Hyperliquid signature.
 */
export function liveBridge(ctx: Context, journal: Journal, nonces?: NonceAllocator): HyperCoreBridge {
  return makeLiveBridge(ctx, journal, nonces);
}
function makeLiveBridge(ctx: Context, journal: Journal, nonces?: NonceAllocator, submission?: LiveSubmissionBoundary): HyperCoreBridge {
  const wallet = loadStrategyWallet(ctx.env);
  const { HL_ACCOUNT_ADDRESS: account, HL_SIGNER_PRIVATE_KEY: key } = ctx.env;
  if (ctx.config.mode !== "live") throw new Error('the real bridge needs mode "live"');
  if (!wallet?.signer || !account || !key) throw new Error("the real bridge needs STRATEGY_PRIVATE_KEY, HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY");
  const transport = submission ? new AdmittedHyperliquidTransport({ ...submission.hyperliquid, network: "mainnet" }) : new HttpTransport();
  return new HyperCoreBridge({
    network: "mainnet",
    chain: bridgeChain(ctx),
    config: ctx.config.bridge,
    journal,
    evm: {
      client: ctx.chain.client,
      account: wallet.address,
      wallet: liveWallet(ctx, wallet.signer),
      gasMultiplier: ctx.config.execution.gasMultiplier,
      ...(submission && { sendRaw: submission.sendRaw }),
      // A transaction's nonce and receipt read on one endpoint, not through the fallback client; a receipt found there
      // pins the client's and the wallet's reads at its block (read-your-writes).
      reader: createPinnedReader(ctx.chain.healthy.map((e) => e.url), ctx.chainCfg.chainId, { waitMs: 0 }),
      floor: ctx.chain.floor,
      ...(nonces && { nonces }),
    },
    hyperliquid: { info: new InfoClient({ transport }), account, exchange: new ExchangeClient({ transport, wallet: privateKeyToAccount(key), nonceManager: hlNonceManager }) },
    env: ctx.env,
    log: ctx.log,
  });
}

/** Hyperliquid mainnet, for live runs only (mode "live" and both Hyperliquid variables set). */
export function liveTrader(ctx: Context): HyperliquidTrader {
  return makeLiveTrader(ctx);
}
function makeLiveTrader(ctx: Context, admission?: Omit<AdmittedHyperliquidOptions, "network">, prepare?: HlPreparation): HyperliquidTrader {
  const { HL_ACCOUNT_ADDRESS: account, HL_SIGNER_PRIVATE_KEY: key } = ctx.env;
  if (ctx.config.mode !== "live") throw new Error('trading on Hyperliquid mainnet needs mode "live"');
  if (!account || !key) throw new Error("live trading needs HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY");
  return HyperliquidTrader.fromKey("mainnet", account, key, { ...(admission && { admission }), ...(prepare && { prepare }) });
}

/**
 * Where a rehearsal's short goes (Hyperliquid itself cannot be forked; a rehearsal never trades mainnet). Mode
 * "testnet": Hyperliquid testnet, as HL_ACCOUNT_ADDRESS. Otherwise a paper Hyperliquid priced on mainnet, holding
 * `fundPerpUsd`, or the margin that `fundUsd` of lending equity pairs with, or else the real account's free USDC (so
 * a rehearsal of a live run checks the real balance; a standard account's spot USDC stays in spot, to be moved to
 * perps as it would be live).
 */
export async function rehearsalPerp(ctx: Context, user: Address, fundUsd?: number, fundPerpUsd?: number, retry: Parameters<typeof retryHlInfo>[2] = {}): Promise<KeyedHyperliquid> {
  const { HL_ACCOUNT_ADDRESS: account, HL_SIGNER_PRIVATE_KEY: key } = ctx.env;
  if (ctx.config.mode === "testnet") {
    if (!account || !key) throw new Error('mode "testnet" needs HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY of an account holding test USDC');
    return HyperliquidTrader.fromKey("testnet", account, key);
  }
  // Mainnet's info reads (the market, the account), each retried on a timeout (retryHlInfo): they only read.
  const market = await retryHlInfo("market read", () => ctx.perp.readMarket(ctx.market.hedge.coin), retry);
  let usdc = 0;
  let spot = 0;
  if (fundPerpUsd !== undefined) usdc = fundPerpUsd;
  else if (fundUsd !== undefined) {
    // What the deposit plan puts on Hyperliquid next to `fundUsd` of lending equity (its notional at oracle = market price).
    const t = deriveTargets(ctx.config.rebalance, ctx.market.lltv, market.maxLeverage);
    usdc = requiredDeposits(fundUsd / (1 - t.targetLtv), t).perpUsdc * PAPER_HEADROOM;
  } else if (account) {
    // A unified account margins from its one balance, as the paper account's perps do.
    const a = await retryHlInfo("account read", () => ctx.perp.readAccount(account), retry);
    [usdc, spot] = a.abstraction === "unifiedAccount" ? [freePerpUsdc(a), 0] : [a.withdrawable, a.spotUsdc];
  }
  const funded = fundUsd !== undefined || fundPerpUsd !== undefined;
  console.log(`(paper Hyperliquid: ${market.coin} at ${market.mark}, ${usd(usdc + spot)} free${spot > 0 ? ` (${usd(spot)} of it in spot)` : ""}${funded ? " (funded)" : ""})`);
  const paper = new PaperHyperliquid(account ?? user, market, usdc);
  paper.credit(spot, "spot");
  return paper;
}
