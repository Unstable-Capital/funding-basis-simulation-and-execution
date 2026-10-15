// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Test only, for anvil forks: a Morpho Blue IOracle whose price is set by hand. It is installed over a
/// market's real oracle with anvil_setCode (runtime code, no constructor), so Morpho reads it for every health check,
/// borrow, withdrawal and liquidation; the installer writes the price slot right after, so storage the replaced
/// contract left behind is never read as a price.
contract MockOracle {
    /// @notice The price of 1 collateral base unit in loan base units, scaled by 1e36 (Morpho's IOracle convention:
    /// a whole-token price p is p * 10^(36 + loanDecimals - collateralDecimals)). Storage slot 0.
    uint256 public storedPrice;

    error PriceNotSet();

    function price() external view returns (uint256) {
        // An unset price would make every position liquidatable: refuse instead.
        if (storedPrice == 0) revert PriceNotSet();
        return storedPrice;
    }

    function setPrice(uint256 newPrice) external {
        storedPrice = newPrice;
    }
}
