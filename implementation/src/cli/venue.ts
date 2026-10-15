import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { createWalletClient, fallback, formatUnits, http, isAddressEqual, parseEther, parseUnits, type Account, type Address, type Chain, type PublicClient, type TransactionReceipt, type Transport, type WalletClient } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { CCTP_CHAINS, type EvmChain } from "../bridge/addresses.ts";
import { HyperCoreBridge } from "../bridge/bridge.ts";
import { FakeBridge, forkUsdc, type FakeBridgeOptions } from "../bridge/fake.ts";
import { HL_WITHDRAW_FEE_USD } from "../bridge/hypercore.ts";
import type { Bridge } from "../bridge/types.ts";
import { freePerpUsdc } from "../capital/deposits.ts";
import { requiredDeposits } from "../capital/plan.ts";
import { startRehearsal } from "../chain/rehearsal.ts";
import { viemChain } from "../chain/rpc.ts";
import { sendCalls } from "../chain/send.ts";
import { bindWallet } from "../config/data-dir.ts";
import { deployExecutor, prepareRouters, verifyExecutor } from "../executor/executor.ts";
import { usd } from "../format.ts";
import { createLendingMarket, type Call, type LendingMarket } from "../markets/index.ts";
import { HyperliquidTrader } from "../perp/hyperliquid.ts";
import { PaperHyperliquid } from "../perp/paper.ts";
import type { PerpTrader } from "../perp/venue.ts";
import type { Journal } from "../state/journal.ts";
import { deriveTargets } from "../strategy/targets.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import type { Context } from "./context.ts";

/** A fresh local rehearsal account is available when --fund is used without a configured wallet. */
const disposableForkAccount = disposableAccountFromKey(generateDisposableKey());
/** A fork-funded paper account gets this much more than the deposit plan asks for, for fees and price differences. */
const PAPER_HEADROOM = 1.1;
/**
 * What a rehearsal's fake bridge charges on each transfer, in USDC base units: about a real one either way (CCTP fast
 * into Hyperliquid ~0.25 USDC + 1.3 bps, Circle's 0.20 back to Base; Hyperliquid's withdrawal fee comes on top).
 */
const REHEARSAL_BRIDGE_FEE = 250_000n;

type Wallet = WalletClient<Transport, Chain, Account>;

/** Where one run's transactions and orders go: the rehearsal (a local fork, a paper or testnet short), or live. */
export interface Venue {
  live: boolean;
  client: PublicClient;
  lending: LendingMarket;
  user: Address;
  executor: Address;
  /** Send calls in order as `user` (see sendCalls), printing each one. */
  send(calls: Call[]): Promise<TransactionReceipt[]>;
  /** Where the short trades, created on first use (one instance per run): see {@link rehearsalPerp} and {@link liveTrader}. */
  perp(): Promise<PerpTrader>;
  /**
   * What moves USDC between `user` and the perp account, journaled in `journal` (the process's one writer): on a
   * rehearsal a fake bridge (`fake` sets its delay, clock or fee), live the real one ({@link liveBridge}).
   */
  bridge(journal: Journal, fake?: FakeSettings): Promise<Bridge>;
}

type FakeSettings = Partial<Pick<FakeBridgeOptions, "delayMs" | "now" | "fee">>;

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
 * Run `body` first on a local fork of the market's chain with the strategy wallet impersonated (always), then, with
 * `execute`, for real, after {@link claimLive}'s checks (`rebind` goes with `execute`). `fundUsd` gives the wallet
 * that much of the deposit asset on the fork, and a paper short the margin it pairs with, or `fundPerpUsd` when given
 * (rehearsals only). The executor contract recorded in state is reused when present; otherwise one is deployed (and,
 * for real, recorded).
 */
export async function rehearseThenExecute(
  ctx: Context,
  opts: { execute: boolean; rebind?: boolean; fundUsd?: number; fundPerpUsd?: number },
  body: (v: Venue) => Promise<void>,
): Promise<void> {
  const wallet = loadStrategyWallet(ctx.env);
  const user = wallet?.address ?? (opts.fundUsd !== undefined ? disposableForkAccount.address : undefined);
  if (!user) throw new Error("set STRATEGY_ADDRESS (or pass --fund to rehearse with a test account)");
  if (opts.rebind && !opts.execute) throw new Error("--rebind goes with --execute");
  const signer = opts.execute ? (await claimLive(ctx, opts)).signer : undefined;
  // The recorded executor belongs to the strategy wallet; a rehearsal as the test account deploys its own.
  const recorded = wallet ? (ctx.store.load().executor as Address | undefined) : undefined;

  const send = (client: PublicClient, signer: Wallet) => (calls: Call[]) =>
    sendCalls(client, signer, calls, {
      gasMultiplier: ctx.config.execution.gasMultiplier,
      onSent: (c, r) => console.log(`  ✓ ${c.description} (gas ${r.gasUsed})`),
    });
  const getExecutor = async (client: PublicClient, signer: Wallet) => {
    if (recorded && (await client.getCode({ address: recorded }))) {
      await verifyExecutor(client, recorded, user);
      // An executor deployed before an aggregator router was added allows it first.
      await send(client, signer)(await prepareRouters(client, recorded));
      return recorded;
    }
    return deployExecutor(client, signer);
  };
  const venue = (
    live: boolean,
    client: PublicClient,
    signer: Wallet,
    lending: LendingMarket,
    executor: Address,
    perp: () => Promise<PerpTrader>,
    bridge: (perp: PerpTrader, journal: Journal, fake?: FakeSettings) => Bridge,
  ): Venue => {
    const trader = once(perp);
    return {
      live,
      client,
      lending,
      user,
      executor,
      send: send(client, signer),
      perp: trader,
      bridge: async (journal, fake) => bridge(await trader(), journal, fake),
    };
  };

  console.log(`— Rehearsal on a local fork of ${ctx.market.chain} —`);
  const r = await startRehearsal(ctx.chain.healthy[0]!.url, user, viemChain(ctx.chainCfg.chainId));
  try {
    const deposit = ctx.market.depositAsset;
    if (opts.fundUsd !== undefined) await r.fund(deposit.address, parseUnits(opts.fundUsd.toFixed(deposit.decimals), deposit.decimals));
    // Gas on the fork only, so a wallet without ETH can still rehearse. Not before --execute: there the
    // rehearsal runs on the real balance, so a wallet that cannot pay for every live send fails here, before
    // e.g. `close` buys back the short and then cannot afford to close the long.
    if (!opts.execute && (await r.client.getBalance({ address: user })) < parseEther("0.05")) {
      await r.test.setBalance({ address: user, value: parseEther("1") });
      console.log("(fork: gave the wallet 1 ETH for rehearsal gas)");
    }
    const executor = await getExecutor(r.client, r.wallet);
    // The fake bridge burns or mints the deposit asset (USDC) in the fork wallet and debits (with Hyperliquid's
    // withdrawal fee) or credits a paper Hyperliquid; on testnet only the fork side moves (the testnet account's own
    // test USDC stands in for the rest).
    const usdc = forkUsdc(r.test, r.client, deposit.address);
    const whole = (x: bigint) => Number(formatUnits(x, 6));
    const fakeBridge = (perp: PerpTrader, journal: Journal, fake?: FakeSettings) => {
      const paper = perp instanceof PaperHyperliquid ? perp : undefined;
      return new FakeBridge({
        journal,
        chain: bridgeChain(ctx),
        delayMs: 1_000,
        fee: REHEARSAL_BRIDGE_FEE,
        ...fake,
        recipients: { toHyperCore: perp.account, fromHyperCore: user },
        debit: async (t) => (t.direction === "toHyperCore" ? usdc.burn(user, t.amount) : paper?.withdraw(whole(t.amount) + HL_WITHDRAW_FEE_USD)),
        credit: async (t, amount) => (t.direction === "toHyperCore" ? paper?.credit(whole(amount)) : usdc.mint(user, amount)),
      });
    };
    const lending = createLendingMarket(ctx.key, ctx.market, r.client);
    await body(venue(false, r.client, r.wallet, lending, executor, () => rehearsalPerp(ctx, user, opts.fundUsd, opts.fundPerpUsd), fakeBridge));
  } finally {
    r.stop();
  }
  if (!signer) return;

  console.log("\n— Live —");
  const live = liveWallet(ctx, signer);
  const executor = await getExecutor(ctx.chain.client, live);
  if (executor !== recorded) {
    ctx.store.save({ ...ctx.store.load(), executor });
    console.log(`Deployed executor ${executor}`);
  }
  await body(venue(true, ctx.chain.client, live, ctx.lending, executor, async () => liveTrader(ctx), (_, journal) => liveBridge(ctx, journal)));
}

/** Signs for the strategy wallet on the market's chain, over its healthy RPCs. */
const liveWallet = (ctx: Context, signer: PrivateKeyAccount): Wallet =>
  createWalletClient({ account: signer, chain: viemChain(ctx.chainCfg.chainId), transport: fallback(ctx.chain.healthy.map((e) => http(e.url))) });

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
export function liveBridge(ctx: Context, journal: Journal): HyperCoreBridge {
  const wallet = loadStrategyWallet(ctx.env);
  const { HL_ACCOUNT_ADDRESS: account, HL_SIGNER_PRIVATE_KEY: key } = ctx.env;
  if (ctx.config.mode !== "live") throw new Error('the real bridge needs mode "live"');
  if (!wallet?.signer || !account || !key) throw new Error("the real bridge needs STRATEGY_PRIVATE_KEY, HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY");
  const transport = new HttpTransport();
  return new HyperCoreBridge({
    network: "mainnet",
    chain: bridgeChain(ctx),
    config: ctx.config.bridge,
    journal,
    evm: { client: ctx.chain.client, account: wallet.address, wallet: liveWallet(ctx, wallet.signer), gasMultiplier: ctx.config.execution.gasMultiplier },
    hyperliquid: { info: new InfoClient({ transport }), account, exchange: new ExchangeClient({ transport, wallet: privateKeyToAccount(key) }) },
    env: ctx.env,
    log: ctx.log,
  });
}

/** Hyperliquid mainnet, for live runs only (mode "live" and both Hyperliquid variables set). */
export function liveTrader(ctx: Context): PerpTrader {
  const { HL_ACCOUNT_ADDRESS: account, HL_SIGNER_PRIVATE_KEY: key } = ctx.env;
  if (ctx.config.mode !== "live") throw new Error('trading on Hyperliquid mainnet needs mode "live"');
  if (!account || !key) throw new Error("live trading needs HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY");
  return HyperliquidTrader.fromKey("mainnet", account, key);
}

/**
 * Where a rehearsal's short goes (Hyperliquid itself cannot be forked; a rehearsal never trades mainnet). Mode
 * "testnet": Hyperliquid testnet, as HL_ACCOUNT_ADDRESS. Otherwise a paper Hyperliquid priced on mainnet, holding
 * `fundPerpUsd`, or the margin that `fundUsd` of lending equity pairs with, or else the real account's free USDC (so
 * a rehearsal of a live run checks the real balance; a standard account's spot USDC stays in spot, to be moved to
 * perps as it would be live).
 */
export async function rehearsalPerp(ctx: Context, user: Address, fundUsd?: number, fundPerpUsd?: number): Promise<PerpTrader> {
  const { HL_ACCOUNT_ADDRESS: account, HL_SIGNER_PRIVATE_KEY: key } = ctx.env;
  if (ctx.config.mode === "testnet") {
    if (!account || !key) throw new Error('mode "testnet" needs HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY of an account holding test USDC');
    return HyperliquidTrader.fromKey("testnet", account, key);
  }
  const market = await ctx.perp.readMarket(ctx.market.hedge.coin);
  let usdc = 0;
  let spot = 0;
  if (fundPerpUsd !== undefined) usdc = fundPerpUsd;
  else if (fundUsd !== undefined) {
    // What the deposit plan puts on Hyperliquid next to `fundUsd` of lending equity (its notional at oracle = market price).
    const t = deriveTargets(ctx.config.rebalance, ctx.market.lltv, market.maxLeverage);
    usdc = requiredDeposits(fundUsd / (1 - t.targetLtv), t).perpUsdc * PAPER_HEADROOM;
  } else if (account) {
    // A unified account margins from its one balance, as the paper account's perps do.
    const a = await ctx.perp.readAccount(account);
    [usdc, spot] = a.abstraction === "unifiedAccount" ? [freePerpUsdc(a), 0] : [a.withdrawable, a.spotUsdc];
  }
  const funded = fundUsd !== undefined || fundPerpUsd !== undefined;
  console.log(`(paper Hyperliquid: ${market.coin} at ${market.mark}, ${usd(usdc + spot)} free${spot > 0 ? ` (${usd(spot)} of it in spot)` : ""}${funded ? " (funded)" : ""})`);
  const paper = new PaperHyperliquid(account ?? user, market, usdc);
  paper.credit(spot, "spot");
  return paper;
}
