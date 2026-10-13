/**
 * Moving USDC between the venues, and resizing both legs. Placeholders: rebalancing is decided and alerted
 * on but not executed yet; the options for executing it are weighed in REBALANCING.md.
 */
const notYet = (what: string) => Promise.reject(new Error(`${what} is not implemented yet (rebalancing is alert-only)`));

export const transferToLending = (_usd: number) => notYet("moving USDC from Hyperliquid to Ethereum");
export const transferToPerp = (_usd: number) => notYet("moving USDC from Ethereum to Hyperliquid");
export const resizeBoth = (_fraction: number) => notYet("resizing both legs");
