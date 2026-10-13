/**
 * Moving USDC between the venues, and resizing both legs. Placeholders: rebalancing is decided and alerted
 * on but not executed yet. Planned implementation:
 *  - toLending: Hyperliquid withdraw3 → USDC on Arbitrum → CCTP to Ethereum (or direct when supported), then repay.
 *  - toPerp: borrow on Morpho → CCTP to Hyperliquid's bridge → margin on the short.
 *  - resize: LeverageExecutor close(fraction) / open(extra) plus the matching short change, then move USDC so
 *    each leg is back at its own leverage (strategy.targetLeverage, strategy.perpLeverage).
 * Standing USDC reserves on both sides cover the bridge delay.
 */
const notYet = (what: string) => Promise.reject(new Error(`${what} is not implemented yet (rebalancing is alert-only)`));

export const transferToLending = (_usd: number) => notYet("moving USDC from Hyperliquid to Ethereum");
export const transferToPerp = (_usd: number) => notYet("moving USDC from Ethereum to Hyperliquid");
export const resizeBoth = (_fraction: number) => notYet("resizing both legs");
