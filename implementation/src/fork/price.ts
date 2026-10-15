/**
 * The fork price kit (fork only): moves the collateral's price on an anvil fork the way a real move would reach both
 * legs. It installs a MockOracle over the Morpho market's oracle (anvil_setCode), so Morpho's health checks, borrows,
 * withdrawals and liquidations read the scripted price; a MockRouter, funded by impersonating Morpho Blue and
 * allow-listed on the fork's executor, so swaps fill at the same price (the scripted quoter, src/fork/scripted.ts);
 * and it moves a paper Hyperliquid's mark with them. Prices are written with anvil_setStorageAt, so moving one sends no
 * transaction and spends no nonce of the strategy wallet.
 */
import {
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  parseUnits,
  slice,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
  type TestClient,
} from "viem";
import type { MarketConfig } from "../config/schema.ts";
import { leverageExecutorAbi } from "../executor/artifact.ts";
import { oracleAbi } from "../markets/morpho/abi.ts";
import { MORPHO_BLUE, readMarketParams } from "../markets/morpho/adapter.ts";
import type { PaperHyperliquid } from "../perp/paper.ts";
import { hedgeRatio } from "../strategy/hedge.ts";
import type { ScriptedQuoter } from "../swap/aggregator.ts";
import { mockOracleRuntime, mockRouterRuntime } from "./mocks.ts";
import { scriptedQuoter } from "./scripted.ts";

/** Where the MockRouter is installed: an address no real contract has (derived from a label). */
export const MOCK_ROUTER: Address = getAddress(slice(keccak256(toHex("lfa.fork.mock-router")), 12));
/** What the router is funded with by default, per side, in USD. */
const DEFAULT_FUND_USD = 1_000_000;

export interface PriceKit {
  /** The market's oracle address, now running MockOracle. */
  readonly oracle: Address;
  readonly router: Address;
  /** Quotes every swap through the router at the kit's price; see SwapSettings.scripted. */
  readonly quoter: ScriptedQuoter;
  /** Hedge-coin units per collateral unit, read once at install (the collateral's price is the coin's × this). */
  readonly ratio: number;
  /** The hedge coin's price the kit is at (USD per coin; 1 loan token = 1 USD). */
  price(): number;
  /** Move the Morpho oracle, the router and the paper mark together to hedge-coin price `p`. */
  setPrice(p: number): Promise<void>;
  /** setPrice(price() × (1 + fraction)), e.g. −0.05 for a 5% drop. */
  move(fraction: number): Promise<void>;
}

export interface PriceKitOptions {
  client: PublicClient;
  /** The fork's anvil actions. */
  test: TestClient;
  market: MarketConfig;
  /** The fork's executor and its owner (impersonated): the kit allow-lists the router there with setRouter. */
  executor: Address;
  owner: Address;
  /** The paper Hyperliquid whose mark follows the price, if any (created lazily by the venue, hence a getter). */
  paper?: () => Promise<PaperHyperliquid | undefined>;
  /** USD of each token to fund the router with (default 1,000,000), taken from Morpho Blue's balance. */
  fundUsd?: number;
  /** The initial hedge-coin price; default the oracle's price on the fork (pinned to the fork price). */
  price?: number;
}

/** Storage slot of MockRouter.priceWad[base][quote] (a mapping of mappings at slot 0). */
export function routerPriceSlot(base: Address, quote: Address): Hex {
  const inner = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [base, 0n]));
  return keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [quote, inner]));
}

/** Install the kit on the fork (see the module comment). Throws if Morpho Blue cannot fund the router. */
export async function installPriceKit(o: PriceKitOptions): Promise<PriceKit> {
  const { client, test, market } = o;
  const params = await readMarketParams(client, market.marketId as Hex);
  const [loan, collateral] = [params.loanToken, params.collateralToken];
  const ratio = await hedgeRatio(client, market);
  // Morpho's oracle price of 1 collateral base unit in loan base units × 1e36 is the whole-token price × 10^exp.
  const exp = 18 + market.loan.decimals - market.collateral.decimals;
  const toOracle = (wad: bigint) => (exp >= 0 ? wad * 10n ** BigInt(exp) : wad / 10n ** BigInt(-exp));
  const fromOracle = (p36: bigint) => (exp >= 0 ? p36 / 10n ** BigInt(exp) : p36 * 10n ** BigInt(-exp));
  const toWad = (p: number) => {
    if (!(p > 0 && Number.isFinite(p))) throw new Error(`price kit: price must be positive, got ${p}`);
    // 15 significant digits, what a double holds: price() of a set price sets it back exactly.
    const digits = (p * ratio).toPrecision(15);
    return parseUnits(digits.includes("e") ? (p * ratio).toFixed(18) : digits, 18);
  };

  const forkWad = fromOracle(await client.readContract({ address: params.oracle, abi: oracleAbi, functionName: "price" }));
  let wad = o.price === undefined ? forkWad : toWad(o.price);
  const write = async (w: bigint) => {
    await test.setStorageAt({ address: params.oracle, index: toHex(0n, { size: 32 }), value: toHex(toOracle(w), { size: 32 }) });
    await test.setStorageAt({ address: MOCK_ROUTER, index: routerPriceSlot(collateral, loan), value: toHex(w, { size: 32 }) });
    const paper = await o.paper?.();
    paper?.setMark(Number(w) / 1e18 / ratio);
    wad = w;
  };
  await test.setCode({ address: params.oracle, bytecode: mockOracleRuntime });
  await test.setCode({ address: MOCK_ROUTER, bytecode: mockRouterRuntime });
  await write(wad);

  const fundUsd = o.fundUsd ?? DEFAULT_FUND_USD;
  const collateralUnits = parseUnits((fundUsd / (Number(wad) / 1e18)).toFixed(market.collateral.decimals), market.collateral.decimals);
  await fundFromMorpho(client, test, [
    [loan, parseUnits(fundUsd.toFixed(market.loan.decimals), market.loan.decimals)],
    [collateral, collateralUnits],
  ]);
  const allowed = await client.readContract({ address: o.executor, abi: leverageExecutorAbi, functionName: "allowedRouter", args: [MOCK_ROUTER] });
  if (!allowed) {
    await sendAs(client, test, o.owner, o.executor, encodeFunctionData({ abi: leverageExecutorAbi, functionName: "setRouter", args: [MOCK_ROUTER, true] }), "allow the MockRouter on the executor");
  }

  const kit: PriceKit = {
    oracle: params.oracle,
    router: MOCK_ROUTER,
    quoter: scriptedQuoter(client, MOCK_ROUTER),
    ratio,
    price: () => Number(wad) / 1e18 / ratio,
    setPrice: (p) => write(toWad(p)),
    move: (fraction) => kit.setPrice(kit.price() * (1 + fraction)),
  };
  return kit;
}

/** Send `data` to `to` as `from` without its key (anvil's unsigned send), requiring success. */
async function sendAs(client: PublicClient, test: TestClient, from: Address, to: Address, data: Hex, what: string): Promise<void> {
  const hash = await test.sendUnsignedTransaction({ from, to, data });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`price kit: ${what} reverted (${hash})`);
}

/**
 * Move tokens from Morpho Blue's balance to the router (Morpho holds both legs' tokens in quantity; the few it gives
 * up leave its markets' liquidity far above anything a fork test borrows). Morpho gets ETH for the gas, then its
 * balance back.
 */
async function fundFromMorpho(client: PublicClient, test: TestClient, amounts: [Address, bigint][]): Promise<void> {
  const eth = await client.getBalance({ address: MORPHO_BLUE });
  await test.setBalance({ address: MORPHO_BLUE, value: 10n ** 18n });
  try {
    for (const [token, amount] of amounts) {
      const held = await client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [MORPHO_BLUE] });
      if (held < amount * 10n) throw new Error(`price kit: Morpho Blue holds ${held} of ${token}, too little to fund the router with ${amount}`);
      await sendAs(client, test, MORPHO_BLUE, token, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [MOCK_ROUTER, amount] }), `fund the router with ${token}`);
    }
  } finally {
    await test.setBalance({ address: MORPHO_BLUE, value: eth });
  }
}
