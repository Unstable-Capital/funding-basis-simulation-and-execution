import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
import type { ExchangeClient, InfoClient } from "@nktkas/hyperliquid";
import { createWalletClient, fallback, http, parseEther, parseUnits, type Account, type Address, type Chain, type PublicClient, type TransactionReceipt, type Transport, type WalletClient } from "viem";
import { mainnet } from "viem/chains";
import { startRehearsal } from "../chain/rehearsal.ts";
import { sendCalls } from "../chain/send.ts";
import { deployExecutor, verifyExecutor } from "../executor/executor.ts";
import { createLendingMarket, type Call, type LendingMarket } from "../markets/index.ts";
import { createExchangeClient, type HyperliquidNetwork } from "../perp/hyperliquid.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import type { Context } from "./context.ts";

/** A fresh local rehearsal account is available when --fund is used without a configured wallet. */
const disposableForkAccount = disposableAccountFromKey(generateDisposableKey());

type Wallet = WalletClient<Transport, Chain, Account>;

/** Where the long's transactions go in one run: the rehearsal fork, or (live) Ethereum. */
export interface Venue {
  live: boolean;
  client: PublicClient;
  lending: LendingMarket;
  user: Address;
  executor: Address;
  /** Send calls in order as `user` (see sendCalls), printing each one. */
  send(calls: Call[]): Promise<TransactionReceipt[]>;
}

/**
 * Run `body` first on a local mainnet fork with the strategy wallet impersonated (always), then, with
 * `execute`, for real. The real run needs mode "live" and STRATEGY_PRIVATE_KEY. `fundUsd` gives the wallet that
 * much of the deposit asset on the fork (rehearsals only). The executor contract recorded in state is reused
 * when present; otherwise one is deployed (and, for real, recorded).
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

  const getExecutor = async (client: PublicClient, signer: Wallet) => {
    if (recorded && (await client.getCode({ address: recorded }))) {
      await verifyExecutor(client, recorded, user);
      return recorded;
    }
    return deployExecutor(client, signer);
  };
  const venue = (live: boolean, client: PublicClient, signer: Wallet, lending: LendingMarket, executor: Address): Venue => ({
    live,
    client,
    lending,
    user,
    executor,
    send: (calls) =>
      sendCalls(client, signer, calls, {
        gasMultiplier: ctx.config.execution.gasMultiplier,
        onSent: (c, r) => console.log(`  ✓ ${c.description} (gas ${r.gasUsed})`),
      }),
  });

  console.log("— Rehearsal on a local mainnet fork —");
  const r = await startRehearsal(ctx.chain.healthy[0]!.url, user);
  try {
    const deposit = ctx.config.strategy.depositAsset;
    if (opts.fundUsd !== undefined) await r.fund(deposit.address, parseUnits(opts.fundUsd.toFixed(deposit.decimals), deposit.decimals));
    // Gas on the fork only, so a wallet without ETH can still rehearse. Not before --execute: there the
    // rehearsal runs on the real balance, so a wallet that cannot pay for every live send fails here, before
    // e.g. `close` buys back the short and then cannot afford to close the long.
    if (!opts.execute && (await r.client.getBalance({ address: user })) < parseEther("0.05")) {
      await r.test.setBalance({ address: user, value: parseEther("1") });
      console.log("(fork: gave the wallet 1 ETH for rehearsal gas)");
    }
    const executor = await getExecutor(r.client, r.wallet);
    await body(venue(false, r.client, r.wallet, createLendingMarket(ctx.key, ctx.market, r.client), executor));
  } finally {
    r.stop();
  }
  if (!opts.execute) return;

  console.log("\n— Live —");
  const live = createWalletClient({
    account: wallet!.signer!,
    chain: mainnet,
    transport: fallback(ctx.chain.healthy.map((e) => http(e.url))),
  });
  const executor = await getExecutor(ctx.chain.client, live);
  if (executor !== recorded) {
    ctx.store.save({ ...ctx.store.load(), executor });
    console.log(`Deployed executor ${executor}`);
  }
  await body(venue(true, ctx.chain.client, live, ctx.lending, executor));
}

/** Where the short goes in one run. With `exchange` null, orders are only planned and printed (`account`, when set, is still read). */
export type HedgeVenue = { network: HyperliquidNetwork; info: InfoClient } & (
  | { exchange: ExchangeClient; account: Address }
  | { exchange: null; account?: Address }
);

/**
 * Live runs trade on mainnet. Rehearsals (the long on a mainnet fork) trade on Hyperliquid testnet when the
 * config selects testnet and a signer key is set; otherwise the short is only planned, since Hyperliquid
 * itself cannot be forked. A rehearsal never trades mainnet.
 */
export function hedgeVenue(ctx: Context, live: boolean): HedgeVenue {
  const { network } = ctx.config.hyperliquid;
  const { HL_ACCOUNT_ADDRESS: account, HL_SIGNER_PRIVATE_KEY: key } = ctx.env;
  if (live) {
    if (!account || !key) throw new Error("live trading needs HL_ACCOUNT_ADDRESS and HL_SIGNER_PRIVATE_KEY");
    // A testnet config may carry a testnet key; never let it trade mainnet.
    if (network !== "mainnet") throw new Error('live trading needs hyperliquid.network "mainnet"');
  }
  // ctx.info reads config.hyperliquid.network, the network orders go to.
  if (account && key && (live || network === "testnet")) return { network, info: ctx.info, exchange: createExchangeClient(network, key), account };
  return { network, info: ctx.info, exchange: null, account };
}
