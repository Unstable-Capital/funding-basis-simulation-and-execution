import { generatePrivateKey as generateDisposableKey, privateKeyToAccount as disposableAccountFromKey } from "viem/accounts";
import { createWalletClient, fallback, http, type Account, type Address, type Chain, type PublicClient, type Transport, type WalletClient } from "viem";
import { mainnet } from "viem/chains";
import { startRehearsal } from "../chain/rehearsal.ts";
import { deployExecutor, verifyExecutor } from "../executor/executor.ts";
import { createLendingMarket } from "../markets/index.ts";
import type { LendingMarket } from "../markets/types.ts";
import { loadStrategyWallet } from "../wallet/accounts.ts";
import type { openContext } from "./context.ts";

type Context = Awaited<ReturnType<typeof openContext>>;

/** A fresh local rehearsal account is available when --fund is used without a configured wallet. */
const disposableForkAccount = disposableAccountFromKey(generateDisposableKey());

export interface Venue {
  live: boolean;
  client: PublicClient;
  wallet: WalletClient<Transport, Chain, Account>;
  lending: LendingMarket;
  user: Address;
  executor: Address;
}

/**
 * Run `body` first on a local mainnet fork with the strategy wallet impersonated (always), then, with
 * `execute`, for real. The real run needs mode "live" and STRATEGY_PRIVATE_KEY. The executor contract
 * recorded in state is reused when present; otherwise one is deployed (and, for real, recorded).
 */
export async function rehearseThenExecute(
  ctx: Context,
  opts: { execute: boolean; fundUsdc?: bigint },
  body: (v: Venue) => Promise<void>,
): Promise<void> {
  const wallet = loadStrategyWallet(ctx.env);
  const user = wallet?.address ?? (opts.fundUsdc !== undefined ? disposableForkAccount.address : undefined);
  if (!user) throw new Error("set STRATEGY_ADDRESS (or pass --fund to rehearse with a test account)");
  if (opts.execute) {
    if (ctx.config.mode !== "live") throw new Error('--execute needs mode "live" in config/local.json');
    if (!wallet?.signer) throw new Error("--execute needs STRATEGY_PRIVATE_KEY");
    if (opts.fundUsdc !== undefined) throw new Error("--fund is for rehearsals only");
  }
  // The recorded executor belongs to the strategy wallet; a rehearsal as the test account deploys its own.
  const recorded = wallet ? (ctx.store.load().executor as Address | undefined) : undefined;

  const getExecutor = async (client: PublicClient, w: Venue["wallet"]) => {
    if (recorded && (await client.getCode({ address: recorded }))) {
      await verifyExecutor(client, recorded, user);
      return recorded;
    }
    return deployExecutor(client, w);
  };

  console.log("— Rehearsal on a local mainnet fork —");
  const r = await startRehearsal(ctx.chain.healthy[0]!.url, user);
  try {
    if (opts.fundUsdc !== undefined) await r.fund(ctx.config.strategy.depositAsset.address, opts.fundUsdc);
    const executor = await getExecutor(r.client, r.wallet);
    await body({ live: false, client: r.client, wallet: r.wallet, lending: createLendingMarket(ctx.key, ctx.market, r.client), user, executor });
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
  await body({ live: true, client: ctx.chain.client, wallet: live, lending: ctx.lending, user, executor });
}
