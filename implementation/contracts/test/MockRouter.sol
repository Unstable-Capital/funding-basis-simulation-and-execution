// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20Like {
    function decimals() external view returns (uint8);
}

/// @notice Test only, for anvil forks: a swap router at a set price, standing in for an aggregator so that a fork can
/// move the collateral's market price together with the Morpho oracle (MockOracle). `swap` pulls the input from the
/// caller (the LeverageExecutor approves exactly that amount) and pays the output from this contract's own balance,
/// which the fork funds. Installed with anvil_setCode (runtime code, no constructor).
contract MockRouter {
    /// @notice Whole `quoteToken` per whole `base` token, scaled by 1e18; 0 when unset. Storage slot 0.
    mapping(address base => mapping(address quoteToken => uint256)) public priceWad;

    event Swapped(address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut, address recipient);

    error NoPrice(address tokenIn, address tokenOut);
    error InsufficientOutput(uint256 received, uint256 minimum);
    error TokenCallFailed(address token);

    function setPrice(address base, address quoteToken, uint256 price) external {
        priceWad[base][quoteToken] = price;
    }

    /// @notice What `swap` pays for `amountIn` of `tokenIn`, rounded down, both tokens' decimals respected: selling
    /// the base at its price, or buying it with the quote token.
    function quote(address tokenIn, address tokenOut, uint256 amountIn) public view returns (uint256) {
        uint256 scaleIn = 10 ** IERC20Like(tokenIn).decimals();
        uint256 scaleOut = 10 ** IERC20Like(tokenOut).decimals();
        uint256 price = priceWad[tokenIn][tokenOut];
        if (price != 0) return (amountIn * price * scaleOut) / (1e18 * scaleIn);
        price = priceWad[tokenOut][tokenIn];
        if (price != 0) return (amountIn * 1e18 * scaleOut) / (price * scaleIn);
        revert NoPrice(tokenIn, tokenOut);
    }

    /// @notice Swap `amountIn` of `tokenIn` from the caller into at least `minOut` of `tokenOut` for `recipient`.
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address recipient) external returns (uint256 out) {
        out = quote(tokenIn, tokenOut, amountIn);
        if (out < minOut) revert InsufficientOutput(out, minOut);
        _call(tokenIn, abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amountIn)); // transferFrom
        _call(tokenOut, abi.encodeWithSelector(0xa9059cbb, recipient, out)); // transfer
        emit Swapped(tokenIn, tokenOut, amountIn, out, recipient);
    }

    /// @dev ERC20 call that tolerates tokens returning nothing.
    function _call(address token, bytes memory data) private {
        if (token.code.length == 0) revert TokenCallFailed(token);
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TokenCallFailed(token);
    }
}
