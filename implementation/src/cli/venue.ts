import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
import { createWalletClient, fallback, http, parseEther, parseUnits, type Account, type Address, type Chain, type PublicClient, type TransactionReceipt, type Transport, type WalletClient } from "viem";
import { freePerpUsdc } from "../capital/deposits.ts";
import { requiredDeposits } from "../capital/plan.ts";
import { startRehearsal } from "../chain/rehearsal.ts";
import { viemChain } from "../chain/rpc.ts";
import { sendCalls } from "../chain/send.ts";
import { deployExecutor, prepareRouters, verifyExecutor } from "../executor/executor.ts";
import { usd } from "../format.ts";
import { createLendingMarket, type Call, type LendingMarket } from "../markets/index.ts";
import { HyperliquidTrader } from "../perp/hyperliquid.ts";
import { PaperHyperliquid } from "../perp/paper.ts";
import type { PerpTrader } from "../perp/venue.ts";
import { deriveTargets } from "../strategy/targets.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import type { Context } from "./context.ts";

/** A fresh local rehearsal account is available when --fund is used without a configured wallet. */
const disposableForkAccount = disposableAccountFromKey(generateDisposableKey());
/** A fork-funded paper account gets this much more than the deposit plan asks for, for fees and price differences. */
const PAPER_HEADROOM = 1.1;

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
}

const once = <T>(f: () => Promise<T>) => {
  let p: Promise<T> | undefined;
  return () => (p ??= f());
};

/**
 * Run `body` first on a local fork of the market's chain with the strategy wallet impersonated (always), then, with
 * `execute`, for real. The real run needs mode "live" and STRATEGY_PRIVATE_KEY. `fundUsd` gives the wallet that
 * much of the deposit asset on the fork, and a paper short the margin it pairs with (rehearsals only). The executor
 * contract recorded in state is reused when present; otherwise one is deployed (and, for real, recorded).
 */
export async function rehearseThenExecute(
  ctx: Context,
  opts: { execute: boolean; fundUsd?: number },
  body: (v: Venue) => Promise<void>,
): Promise<void> {
  const wallet = loadStrategyWallet(ctx.env);
  const user = wallet?.address ?? (opts.fundUsd !== undefined ? disposableForkAccount.address : undefined);
  if (!user) throw new Error("set STRATEGY_ADDRESS (or pass --fund to rehearse with a test account)");
  if (opts.execute) {
    if (ctx.config.mode !== "live") throw new Error('--execute needs mode "live" in config/local.json');
    if (!wallet?.signer) throw new Error("--execute needs STRATEGY_PRIVATE_KEY");
    if (opts.fundUsd !== undefined) throw new Error("--fund is for rehearsals only");
  }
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
  const venue = (live: boolean, client: PublicClient, signer: Wallet, lending: LendingMarket, executor: Address, perp: () => Promise<PerpTrader>): Venue => ({
    live,
    client,
    lending,
    user,
    executor,
    send: send(client, signer),
    perp: once(perp),
  });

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
    await body(venue(false, r.client, r.wallet, createLendingMarket(ctx.key, ctx.market, r.client), executor, () => rehearsalPerp(ctx, user, opts.fundUsd)));
  } finally {
    r.stop();
  }
  if (!opts.execute) return;

  console.log("\n— Live —");
  const live = createWalletClient({
    account: wallet!.signer!,
    chain: viemChain(ctx.chainCfg.chainId),
    transport: fallback(ctx.chain.healthy.map((e) => http(e.url))),
  });
  const executor = await getExecutor(ctx.chain.client, live);
  if (executor !== recorded) {
    ctx.store.save({ ...ctx.store.load(), executor });
    console.log(`Deployed executor ${executor}`);
  }
  await body(venue(true, ctx.chain.client, live, ctx.lending, executor, async () => liveTrader(ctx)));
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
 * the margin that `fundUsd` of lending equity pairs with, or else the real account's free USDC (so a rehearsal of
 * a live run checks the real balance).
 */
export async function rehearsalPerp(ctx: Context, user: Address, fundUsd?: number): Promise<PerpTrader> {
  const { HL_ACCOUNT_ADDRESS: account, HL_SIGNER_PRIVATE_KEY: key } = ctx.env;
  if (ctx.config.mode === "testnet") {
    if (!account || !key) throw new Error('mode "testnet" needs HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY of an account holding test USDC');
    return HyperliquidTrader.fromKey("testnet", account, key);
  }
  const market = await ctx.perp.readMarket(ctx.market.hedge.coin);
  let usdc = 0;
  if (fundUsd !== undefined) {
    // What the deposit plan puts on Hyperliquid next to `fundUsd` of lending equity (its notional at oracle = market price).
    const t = deriveTargets(ctx.config.rebalance, ctx.market.lltv, market.maxLeverage);
    usdc = requiredDeposits(fundUsd / (1 - t.targetLtv), t).perpUsdc * PAPER_HEADROOM;
  } else if (account) {
    usdc = freePerpUsdc(await ctx.perp.readAccount(account));
  }
  console.log(`(paper Hyperliquid: ${market.coin} at ${market.mark}, ${usd(usdc)} free${fundUsd !== undefined ? " (funded)" : ""})`);
  return new PaperHyperliquid(account ?? user, market, usdc);
}
