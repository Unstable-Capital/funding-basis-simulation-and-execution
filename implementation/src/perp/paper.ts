import { isAddressEqual, type Address } from "viem";
import { maintenanceMargin, MIN_ORDER_USD, removalFloor, TAKER_FEE, type Fill, type HyperliquidAccount, type PerpMarket, type PerpOrder, type PerpTrader } from "./venue.ts";

interface Position {
  /** Signed size in coins; negative for a short. */
  size: number;
  entry: number;
  /** Isolated margin without unrealized PnL. */
  margin: number;
}

/**
 * A paper Hyperliquid for fork runs and tests (Hyperliquid itself cannot be forked): one account, one perp market,
 * isolated margin only, the mark set by the caller with `setMark`. It follows Hyperliquid's isolated-margin rules
 * (docs: trading/margining, liquidations, funding; checked on testnet by test/testnet):
 *
 * - Leverage is a whole number from 1 to the max. It can be raised on an open position, and lowered only while the
 *   position's margin covers notional / new leverage.
 * - Growing a position moves size × mark / leverage of free USDC into its margin, filling only as many lots as free
 *   USDC covers. Reducing it by a share releases the same share of its margin, plus the realized PnL. The taker fee
 *   comes out of the position's margin.
 * - Margin can be removed only down to max(notional / leverage, 10% of notional).
 * - Sizes are whole lots (10^−szDecimals); prices have at most 5 significant figures and 6 − szDecimals decimals
 *   (whole numbers always pass); an order that opens or grows a position is worth at least 10 USDC. IOC orders fill
 *   at the mark when their limit allows it (there is no book).
 * - Liquidated when equity (margin + unrealized PnL) falls below mm × notional (mm = 1 / (2 × max leverage)); the
 *   position and its margin are lost, as simulated.
 * - Hourly funding of size × price × rate (longs pay shorts when positive) goes into the position's margin.
 */
export class PaperHyperliquid implements PerpTrader {
  readonly network = "paper";
  private market: PerpMarket;
  private free: number;
  private spot = 0;
  /** Hyperliquid's default for a new asset is 20x (or the max, if lower). */
  private leverage: number;
  private position: Position | null = null;

  constructor(readonly account: Address, market: Omit<PerpMarket, "mid">, usdc = 0) {
    this.market = { ...market, mid: market.mark };
    this.free = usdc;
    this.leverage = Math.min(20, market.maxLeverage);
  }

  async readMarket(coin: string): Promise<PerpMarket> {
    if (coin !== this.market.coin) throw new Error(`Hyperliquid has no perp market for ${coin}`);
    return { ...this.market };
  }

  async readAccount(user: Address): Promise<HyperliquidAccount> {
    if (!isAddressEqual(user, this.account)) return { abstraction: "default", perpEquity: 0, withdrawable: 0, spotUsdc: 0, positions: [] };
    const p = this.position;
    const positions = p
      ? [{ coin: this.market.coin, size: p.size, entryPrice: p.entry, liquidationPrice: this.liquidationPrice(p), marginUsed: this.equity(p), leverage: { type: "isolated" as const, value: this.leverage } }]
      : [];
    return { abstraction: "default", perpEquity: this.free + (p ? this.equity(p) : 0), withdrawable: this.free, spotUsdc: this.spot, positions };
  }

  async checkSigner(): Promise<{ apiWallet: boolean }> {
    return { apiWallet: false };
  }

  async order(o: PerpOrder, reduceOnly = false): Promise<Fill> {
    const { mark, szDecimals } = this.market;
    this.checkAsset(o.asset);
    const lot = 10 ** -szDecimals;
    const lots = Math.round(Number(o.size) / lot);
    if (!(lots > 0) || Math.abs(lots * lot - Number(o.size)) > lot * 1e-6) throw new Error(`Order has invalid size ${o.size}`);
    if (!validPrice(o.limitPrice, szDecimals)) throw new Error(`Order has invalid price ${o.limitPrice}`);
    if (o.side === "sell" ? Number(o.limitPrice) > mark : Number(o.limitPrice) < mark) throw new Error("Order could not immediately match against any resting orders.");

    const dir = o.side === "buy" ? 1 : -1;
    const held = this.position?.size ?? 0;
    // Lots that reduce the current position, then lots that grow one (on the other side after a flip).
    const reducing = Math.sign(held) === -dir ? Math.min(lots, Math.round(Math.abs(held) / lot)) : 0;
    if (reduceOnly && reducing === 0) throw new Error("Reduce only order would increase position.");
    let growing = reduceOnly ? 0 : lots - reducing;
    if (growing > 0 && lots * lot * mark < MIN_ORDER_USD) throw new Error(`Order must have minimum value of $${MIN_ORDER_USD}.`);
    // Sizes as the decimals Hyperliquid deals in (lots × 10^−szDecimals is not exact in binary floating point, and
    // Node 22 and 24 even round 10 ** −5 differently): a full fill moves exactly the margin its order size implies.
    if (reducing > 0) this.reduce(round(reducing * lot, szDecimals));
    if (growing > 0) {
      // Fill only what free USDC margins at the position's leverage.
      growing = Math.min(growing, Math.floor(this.free / ((lot * mark) / this.leverage) + 1e-9));
      if (growing === 0 && reducing === 0) throw new Error("Insufficient margin to place order.");
      if (growing > 0) this.grow(dir * round(growing * lot, szDecimals));
    }
    return { size: round((reducing + growing) * lot, szDecimals), avgPrice: mark };
  }

  async updateLeverage(asset: number, leverage: number): Promise<void> {
    this.checkAsset(asset);
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > this.market.maxLeverage) throw new Error(`Invalid leverage value ${leverage}`);
    const p = this.position;
    if (p && leverage < this.leverage && this.equity(p) < this.notional(p) / leverage) {
      throw new Error("Isolated position does not have sufficient margin available to decrease leverage. To decrease leverage, add margin to the position.");
    }
    this.leverage = leverage;
  }

  async updateIsolatedMargin(asset: number, usd: number): Promise<void> {
    this.checkAsset(asset);
    const p = this.position;
    if (!p) throw new Error("Cannot update margin for empty position.");
    if (usd > 0 && usd > this.free) throw new Error("Insufficient margin to add to the position.");
    if (usd < 0 && this.equity(p) + usd < removalFloor(this.notional(p), this.leverage)) throw new Error("Position does not have sufficient margin for reduction.");
    p.margin += usd;
    this.free -= usd;
  }

  async transferToPerp(usd: number): Promise<void> {
    if (!(usd > 0 && usd <= this.spot)) throw new Error(`Insufficient spot balance to transfer ${usd} USDC.`);
    this.spot -= usd;
    this.free += usd;
  }

  /** Move the mark (the mid follows it); liquidates the position if its equity falls below maintenance margin. */
  setMark(mark: number): void {
    this.market = { ...this.market, mark, mid: mark };
    const p = this.position;
    if (p && this.equity(p) < this.maintenance(p)) this.position = null;
  }

  /** One hourly funding payment at `rate` (default: the market's current rate) and the mark. */
  payFunding(rate = this.market.fundingRateHourly): void {
    if (this.position) this.position.margin -= this.position.size * this.market.mark * rate;
  }

  /** Credit USDC to the account (a deposit or a bridged transfer arriving), to perps or spot. */
  credit(usd: number, to: "perp" | "spot" = "perp"): void {
    if (to === "perp") this.free += usd;
    else this.spot += usd;
  }

  /** Take USDC out of the free perp balance (a withdrawal, e.g. a bridged transfer leaving). */
  withdraw(usd: number): void {
    if (!(usd > 0 && usd <= this.free + 1e-9)) throw new Error(`Insufficient balance to withdraw ${usd} USDC.`);
    this.free = Math.max(0, this.free - usd);
  }

  private grow(size: number) {
    const { mark, szDecimals } = this.market;
    const p = (this.position ??= { size: 0, entry: mark, margin: 0 });
    const initial = (Math.abs(size) * mark) / this.leverage;
    this.free -= initial;
    p.margin += initial - Math.abs(size) * mark * TAKER_FEE;
    p.entry = (Math.abs(p.size) * p.entry + Math.abs(size) * mark) / (Math.abs(p.size) + Math.abs(size));
    p.size = round(p.size + size, szDecimals);
  }

  private reduce(size: number) {
    const { mark, szDecimals } = this.market;
    const p = this.position!;
    const share = size / Math.abs(p.size);
    p.margin -= size * mark * TAKER_FEE;
    const released = p.margin * share;
    p.margin -= released;
    this.free += released + size * (mark - p.entry) * Math.sign(p.size);
    p.size = round(p.size - size * Math.sign(p.size), szDecimals);
    if (p.size === 0) {
      this.free += p.margin;
      this.position = null;
    }
  }

  private checkAsset(asset: number) {
    if (asset !== this.market.asset) throw new Error(`unknown asset ${asset}`);
  }

  private notional = (p: Position) => Math.abs(p.size) * this.market.mark;
  private equity = (p: Position) => p.margin + p.size * (this.market.mark - p.entry);
  private maintenance = (p: Position) => this.notional(p) * maintenanceMargin(this.market.maxLeverage);

  /** Hyperliquid's formula: price − side × margin_available / size / (1 − mm × side), margin_available = equity − maintenance. */
  private liquidationPrice(p: Position): number {
    const side = Math.sign(p.size);
    const mm = maintenanceMargin(this.market.maxLeverage);
    return Math.max(0, this.market.mark - (side * (this.equity(p) - this.maintenance(p))) / Math.abs(p.size) / (1 - mm * side));
  }
}

const round = (x: number, decimals: number) => Math.round(x * 10 ** decimals) / 10 ** decimals;

/** At most 5 significant figures and 6 − szDecimals decimals; whole numbers always pass. */
function validPrice(price: string, szDecimals: number): boolean {
  const n = Number(price);
  if (!(n > 0)) return false;
  if (Number.isInteger(n)) return true;
  const [whole = "", decimals = ""] = String(n).split(".");
  return decimals.length <= 6 - szDecimals && (whole.replace(/^0+/, "") + decimals).replace(/^0+/, "").length <= 5;
}
