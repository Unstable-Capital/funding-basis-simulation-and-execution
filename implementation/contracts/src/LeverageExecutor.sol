// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

struct MarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
}

interface IMorpho {
    function flashLoan(address token, uint256 assets, bytes calldata data) external;
    function supplyCollateral(MarketParams memory marketParams, uint256 assets, address onBehalf, bytes memory data) external;
    function withdrawCollateral(MarketParams memory marketParams, uint256 assets, address onBehalf, address receiver) external;
    function borrow(MarketParams memory marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver)
        external
        returns (uint256, uint256);
    function repay(MarketParams memory marketParams, uint256 assets, uint256 shares, address onBehalf, bytes memory data)
        external
        returns (uint256, uint256);
}

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
}

/// @notice Opens and closes a leveraged Morpho Blue position for its owner in one transaction, using a
/// Morpho flash loan and DEX-aggregator swaps, and swaps the owner's tokens through the same allow-listed
/// routers. The position belongs to the owner, who must authorize this contract on Morpho
/// (`setAuthorization`). The contract keeps no funds between calls: everything left after a call is sent back
/// to the owner.
contract LeverageExecutor {
    /// @notice One swap: approve `router` for exactly `amountIn` of `tokenIn`, then call it with `data`.
    struct Swap {
        address router;
        address tokenIn;
        uint256 amountIn;
        bytes data;
    }

    enum Action {
        Open,
        Close
    }

    IMorpho public immutable morpho;
    address public immutable owner;
    mapping(address => bool) public allowedRouter;

    bool private inFlashLoan;

    event RouterSet(address indexed router, bool allowed);

    error NotOwner();
    error NotMorpho();
    error RouterNotAllowed(address router);
    error InsufficientOutput(uint256 received, uint256 minimum);
    error TokenCallFailed(address token);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IMorpho morpho_, address owner_, address[] memory routers) {
        morpho = morpho_;
        owner = owner_;
        for (uint256 i; i < routers.length; ++i) _setRouter(routers[i], true);
    }

    function setRouter(address router, bool allowed) external onlyOwner {
        _setRouter(router, allowed);
    }

    /// @notice Pull `equity` of `equityToken` from the owner, flash-borrow `debt` loan tokens, swap both into
    /// collateral (at least `minCollateral`), supply all of it for the owner, then borrow `debt` against it to
    /// repay the flash loan.
    function open(
        MarketParams calldata params,
        address equityToken,
        uint256 equity,
        uint256 debt,
        Swap[] calldata swaps,
        uint256 minCollateral
    ) external onlyOwner {
        if (equity > 0) _call(equityToken, abi.encodeWithSelector(0x23b872dd, owner, address(this), equity)); // transferFrom
        _flashLoan(params.loanToken, debt, abi.encode(Action.Open, abi.encode(params, swaps, minCollateral)));
        _sweep(params.loanToken);
        _sweep(params.collateralToken);
        if (equityToken != params.loanToken && equityToken != params.collateralToken) _sweep(equityToken);
    }

    /// @notice Flash-borrow `flash` loan tokens, repay the owner's debt (all of it, by shares, when `repayShares`
    /// > 0, else `repayAssets`), withdraw `collateral`, swap it back into at least `minLoanOut` loan tokens and
    /// repay the flash loan. Leftover loan tokens and collateral go to the owner.
    function close(
        MarketParams calldata params,
        uint256 flash,
        uint256 repayAssets,
        uint256 repayShares,
        uint256 collateral,
        Swap[] calldata swaps,
        uint256 minLoanOut
    ) external onlyOwner {
        _flashLoan(
            params.loanToken, flash, abi.encode(Action.Close, abi.encode(params, swaps, collateral, repayAssets, repayShares, minLoanOut))
        );
        _sweep(params.loanToken);
        _sweep(params.collateralToken);
    }

    /// @notice Pull each swap's `amountIn` of its `tokenIn` from the owner, run the swaps, require at least `minOut`
    /// of `tokenOut` from them, and send it all to the owner with any input the routers left.
    function swap(Swap[] calldata swaps, address tokenOut, uint256 minOut) external onlyOwner returns (uint256 out) {
        for (uint256 i; i < swaps.length; ++i) {
            _call(swaps[i].tokenIn, abi.encodeWithSelector(0x23b872dd, owner, address(this), swaps[i].amountIn)); // transferFrom
        }
        out = _swap(swaps, tokenOut);
        if (out < minOut) revert InsufficientOutput(out, minOut);
        _sweep(tokenOut);
        for (uint256 i; i < swaps.length; ++i) _sweep(swaps[i].tokenIn);
    }

    /// @notice Send any balance of `token` held here to the owner.
    function sweep(address token) external onlyOwner {
        _sweep(token);
    }

    /// @dev Morpho calls back only the account that took the flash loan, so `msg.sender == morpho` already means
    /// this contract started it; `inFlashLoan` also rules out any other path.
    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        if (msg.sender != address(morpho) || !inFlashLoan) revert NotMorpho();
        (Action action, bytes memory args) = abi.decode(data, (Action, bytes));
        address loanToken = action == Action.Open ? _onOpen(assets, args) : _onClose(assets, args);
        // Morpho pulls the flash loan back after this returns.
        _approve(loanToken, address(morpho), assets);
    }

    function _onOpen(uint256 assets, bytes memory args) private returns (address) {
        (MarketParams memory params, Swap[] memory swaps, uint256 minCollateral) = abi.decode(args, (MarketParams, Swap[], uint256));
        uint256 out = _swap(swaps, params.collateralToken);
        if (out < minCollateral) revert InsufficientOutput(out, minCollateral);
        uint256 supply = IERC20(params.collateralToken).balanceOf(address(this));
        _approve(params.collateralToken, address(morpho), supply);
        morpho.supplyCollateral(params, supply, owner, "");
        morpho.borrow(params, assets, 0, owner, address(this));
        return params.loanToken;
    }

    function _onClose(uint256 assets, bytes memory args) private returns (address) {
        (MarketParams memory params, Swap[] memory swaps, uint256 collateral, uint256 repayAssets, uint256 repayShares, uint256 minLoanOut) =
            abi.decode(args, (MarketParams, Swap[], uint256, uint256, uint256, uint256));
        _approve(params.loanToken, address(morpho), assets);
        morpho.repay(params, repayShares > 0 ? 0 : repayAssets, repayShares, owner, "");
        morpho.withdrawCollateral(params, collateral, owner, address(this));
        uint256 out = _swap(swaps, params.loanToken);
        if (out < minLoanOut) revert InsufficientOutput(out, minLoanOut);
        return params.loanToken;
    }

    function _flashLoan(address token, uint256 assets, bytes memory data) private {
        inFlashLoan = true;
        morpho.flashLoan(token, assets, data);
        inFlashLoan = false;
    }

    /// @dev Run the swaps and return how much `tokenOut` they added. Each router gets an allowance for exactly
    /// its input, cleared afterwards. The router decides where inputs go, so only this output is trusted.
    function _swap(Swap[] memory swaps, address tokenOut) private returns (uint256) {
        uint256 before = IERC20(tokenOut).balanceOf(address(this));
        for (uint256 i; i < swaps.length; ++i) {
            Swap memory s = swaps[i];
            // The contract is authorized on the owner's Morpho position, so Morpho must never be a swap target.
            if (!allowedRouter[s.router] || s.router == address(morpho)) revert RouterNotAllowed(s.router);
            _approve(s.tokenIn, s.router, s.amountIn);
            (bool ok, bytes memory ret) = s.router.call(s.data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
            _approve(s.tokenIn, s.router, 0);
        }
        return IERC20(tokenOut).balanceOf(address(this)) - before;
    }

    function _setRouter(address router, bool allowed) private {
        if (router == address(morpho)) revert RouterNotAllowed(router);
        allowedRouter[router] = allowed;
        emit RouterSet(router, allowed);
    }

    function _sweep(address token) private {
        uint256 balance = IERC20(token).balanceOf(address(this));
        if (balance > 0) _call(token, abi.encodeWithSelector(0xa9059cbb, owner, balance)); // transfer
    }

    /// @dev Reset to zero first: USDT reverts when changing one non-zero allowance to another.
    function _approve(address token, address spender, uint256 amount) private {
        _call(token, abi.encodeWithSelector(0x095ea7b3, spender, 0)); // approve
        if (amount > 0) _call(token, abi.encodeWithSelector(0x095ea7b3, spender, amount));
    }

    /// @dev ERC20 call that tolerates tokens returning nothing (USDT).
    function _call(address token, bytes memory data) private {
        // A call to an address without code "succeeds" with no return data.
        if (token.code.length == 0) revert TokenCallFailed(token);
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TokenCallFailed(token);
    }
}
