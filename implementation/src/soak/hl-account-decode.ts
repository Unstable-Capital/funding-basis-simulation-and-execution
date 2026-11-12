/** Bounded selected-field decoders. Preserve exact decimals; response type declarations are not validation. */
import { z } from "zod";
const uint = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), name = z.string().min(1).max(64);
export const decimal = z.string().max(80).regex(/^-?(0|[1-9][0-9]{0,29})(\.[0-9]{1,30})?$/);
export const unsigned = decimal.refine(x => exact(x) >= 0n);
export const positiveDecimal = decimal.refine(x => exact(x) > 0n);
/** Fixed 30-decimal comparison; never compare source balances through floating point. */
export function exact(value: string): bigint { const [integer, fraction = ""] = value.replace(/^-/, "").split("."); return (value.startsWith("-") ? -1n : 1n) * BigInt(integer! + fraction.padEnd(30, "0")); }
const setting = z.discriminatedUnion("type", [z.object({ type: z.literal("isolated"), value: uint.min(1).max(1000), rawUsd: decimal }),
  z.object({ type: z.literal("cross"), value: uint.min(1).max(1000) })]);
const summary = z.object({ accountValue: decimal, totalNtlPos: unsigned, totalRawUsd: decimal, totalMarginUsed: unsigned });
const position = z.object({ coin: name, szi: decimal, leverage: setting, entryPx: unsigned, positionValue: unsigned, unrealizedPnl: decimal,
  liquidationPx: unsigned.nullable(), marginUsed: unsigned, maxLeverage: uint.min(1).max(1000),
  cumFunding: z.object({ allTime: decimal, sinceOpen: decimal, sinceChange: decimal }) });
export const clearinghouse = z.object({ marginSummary: summary, crossMarginSummary: summary, crossMaintenanceMarginUsed: unsigned,
  withdrawable: unsigned, assetPositions: z.array(z.object({ type: z.literal("oneWay"), position })).max(256), time: uint });
export const activeAsset = z.object({ user: z.string().regex(/^0x[0-9a-fA-F]{40}$/), coin: name, leverage: setting, markPx: positiveDecimal,
  maxTradeSzs: z.tuple([unsigned, unsigned]), availableToTrade: z.tuple([unsigned, unsigned]) });
export const spotState = z.object({ portfolioMarginEnabled: z.boolean().optional(), balances: z.array(z.object({ coin: name, token: uint,
  total: decimal, hold: decimal, entryNtl: decimal, borrowed: unsigned.optional(), supplied: unsigned.optional() })).max(1000),
  evmEscrows: z.array(z.object({ coin: name, token: uint, total: unsigned })).max(1000).optional() });
const universe = z.object({ name, szDecimals: uint.max(8), maxLeverage: uint.min(1).max(1000), marginTableId: uint,
  onlyIsolated: z.boolean().optional(), isDelisted: z.boolean().optional(), marginMode: name.optional(), growthMode: name.optional() });
const table = z.object({ marginTiers: z.array(z.object({ lowerBound: unsigned, maxLeverage: uint.min(1).max(1000) })).min(1).max(32) });
const ctx = z.object({ markPx: positiveDecimal, midPx: positiveDecimal.nullable(), oraclePx: positiveDecimal, funding: decimal });
export const metaContext = z.tuple([z.object({ universe: z.array(universe).min(1).max(1000), marginTables: z.array(z.tuple([uint, table])).min(1).max(1000), collateralToken: uint }), z.array(z.unknown()).min(1).max(1000)]);
export const fees = z.object({ userCrossRate: unsigned, userAddRate: decimal, feeSchedule: z.object({ cross: unsigned, add: unsigned }),
  activeReferralDiscount: unsigned, trial: z.unknown().refine(x => x === null), feeTrialEscrow: unsigned.optional(), feeTrialReward: unsigned.optional(),
  stakingLink: z.unknown().refine(x => x === null) });
export type HlAccountFacts = { role: "user"; abstraction: "default" | "disabled"; initial: z.infer<typeof clearinghouse>; closing: z.infer<typeof clearinghouse>;
  active: z.infer<typeof activeAsset>; spot: z.infer<typeof spotState>; asset: z.infer<typeof universe>; context: z.infer<typeof ctx>; marginTable: z.infer<typeof table>;
  fees: z.infer<typeof fees>; standingOrders: 0 };

const check = (x: unknown): void => { if (!x) throw Error("hl-source:unsupported-state"); };
const unique = <T>(rows: T[], key: (r: T) => unknown) => new Set(rows.map(key)).size === rows.length;
export function decodeHlFacts(raw: Record<string, unknown>, p: { account: string; coin: string; asset: number; szDecimals: number }): HlAccountFacts {
  const role = z.object({ role: z.literal("user") }).parse(raw.userRole).role;
  const abstraction = z.enum(["default", "disabled"]).parse(raw.userAbstraction);
  const initial = clearinghouse.parse(raw.clearinghouseState), closing = clearinghouse.parse(raw.closingClearinghouseState);
  const active = activeAsset.parse(raw.activeAssetData), spot = spotState.parse(raw.spotClearinghouseState), fee = fees.parse(raw.userFees);
  check(active.user.toLowerCase() === p.account.toLowerCase() && active.coin === p.coin);
  check(Array.isArray(raw.frontendOpenOrders) && raw.frontendOpenOrders.length === 0);
  const [meta, contexts] = metaContext.parse(raw.metaAndAssetCtxs);
  check(unique(meta.universe, x => x.name) && unique(meta.marginTables, x => x[0]) && meta.collateralToken === 0 && meta.universe.length === contexts.length);
  const asset = meta.universe[p.asset], context = ctx.parse(contexts[p.asset]);
  check(asset && context && asset.name === p.coin && asset.szDecimals === p.szDecimals && !asset.isDelisted && !asset.growthMode && !asset.marginMode && !asset.onlyIsolated);
  const marginTable = meta.marginTables.find(([id]) => id === asset!.marginTableId)?.[1]; check(marginTable);
  return validateHlFacts({ role, abstraction, initial, closing, active, spot, asset, context, marginTable, fees: fee, standingOrders: 0 }, p);
}

/** Validate retained selected fields directly; no missing HTTP responses are reconstructed. */
export function validateHlFacts(value: unknown, p: { account: string; coin: string; asset: number; szDecimals: number }): HlAccountFacts {
  const facts = z.strictObject({ role: z.literal("user"), abstraction: z.enum(["default", "disabled"]), initial: clearinghouse,
    closing: clearinghouse, active: activeAsset, spot: spotState, asset: universe, context: ctx, marginTable: table, fees,
    standingOrders: z.literal(0) }).parse(value);
  const { initial, closing, active, spot, asset, marginTable, fees: fee } = facts;
  check(active.user.toLowerCase() === p.account.toLowerCase() && active.coin === p.coin);
  check(asset.name === p.coin && asset.szDecimals === p.szDecimals && !asset.isDelisted && !asset.growthMode && !asset.marginMode && !asset.onlyIsolated);
  const tiers = marginTable.marginTiers; check(exact(tiers[0]!.lowerBound) === 0n && tiers[0]!.maxLeverage === asset.maxLeverage);
  for (let i = 1; i < tiers.length; i++) check(exact(tiers[i]!.lowerBound) > exact(tiers[i - 1]!.lowerBound) && tiers[i]!.maxLeverage <= tiers[i - 1]!.maxLeverage);
  for (const state of [initial, closing]) {
    check(unique(state.assetPositions, x => x.position.coin) && state.assetPositions.every(x => x.position.coin === p.coin));
    for (const { position: x } of state.assetPositions) check(exact(x.szi) < 0n && exact(x.szi) % (10n ** BigInt(30 - p.szDecimals)) === 0n &&
      x.leverage.type === "isolated" && x.leverage.value <= asset.maxLeverage && x.maxLeverage === asset.maxLeverage && exact(x.entryPx) > 0n);
    check(exact(state.crossMaintenanceMarginUsed) === 0n && exact(state.crossMarginSummary.totalNtlPos) === 0n && exact(state.crossMarginSummary.totalMarginUsed) === 0n);
  }
  const structural = (x: z.infer<typeof clearinghouse>) => ({ raw: exact(x.crossMarginSummary.totalRawUsd).toString(),
    positions: x.assetPositions.map(({ position: a }) => ({ coin: a.coin, size: exact(a.szi).toString(), entry: exact(a.entryPx).toString(), leverage: a.leverage.type === "isolated" ?
      { type: a.leverage.type, value: a.leverage.value, raw: exact(a.leverage.rawUsd).toString() } : a.leverage })) });
  check(JSON.stringify(structural(initial)) === JSON.stringify(structural(closing)) && closing.time >= initial.time);
  const pos = initial.assetPositions[0]?.position;
  check(active.leverage.value <= asset.maxLeverage);
  if (pos) check(active.leverage.type === "isolated" && pos.leverage.type === "isolated" && active.leverage.value === pos.leverage.value && exact(active.leverage.rawUsd) === exact(pos.leverage.rawUsd));
  check(!spot.portfolioMarginEnabled && unique(spot.balances, x => x.coin) && unique(spot.balances, x => x.token));
  for (const x of spot.balances) check((x.coin === "USDC") === (x.token === 0) && exact(x.total) >= 0n && exact(x.hold) >= 0n && exact(x.hold) <= exact(x.total) &&
    (x.borrowed === undefined || exact(x.borrowed) === 0n) && (x.supplied === undefined || exact(x.supplied) === 0n));
  check(!spot.evmEscrows?.some(x => exact(x.total) !== 0n));
  check(fee.feeTrialEscrow !== undefined || fee.feeTrialReward !== undefined);
  check((fee.feeTrialEscrow === undefined || exact(fee.feeTrialEscrow) === 0n) && (fee.feeTrialReward === undefined || exact(fee.feeTrialReward) === 0n) &&
    fee.stakingLink === null && exact(fee.userCrossRate) <= exact("0.01") && exact(fee.feeSchedule.cross) <= exact("0.01") && exact(fee.activeReferralDiscount) <= exact("1"));
  return facts;
}
