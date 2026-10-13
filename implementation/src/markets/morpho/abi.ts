import { parseAbi } from "viem";

export const MARKET_PARAMS = "(address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)";
const MARKET = "(uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)";

export const morphoBlueAbi = parseAbi([
  `function idToMarketParams(bytes32 id) view returns ${MARKET_PARAMS}`,
  `function market(bytes32 id) view returns ${MARKET}`,
  "function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)",
  `function supplyCollateral(${MARKET_PARAMS} marketParams, uint256 assets, address onBehalf, bytes data)`,
  `function withdrawCollateral(${MARKET_PARAMS} marketParams, uint256 assets, address onBehalf, address receiver)`,
  `function borrow(${MARKET_PARAMS} marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256, uint256)`,
  `function repay(${MARKET_PARAMS} marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256, uint256)`,
  "function isAuthorized(address authorizer, address authorized) view returns (bool)",
  "function setAuthorization(address authorized, bool newIsAuthorized)",
]);

export const irmAbi = parseAbi([`function borrowRateView(${MARKET_PARAMS} marketParams, ${MARKET} market) view returns (uint256)`]);

export const oracleAbi = parseAbi(["function price() view returns (uint256)"]);
