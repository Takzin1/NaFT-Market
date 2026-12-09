// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC1155} from "@openzeppelin/contracts/token/ERC1155/IERC1155.sol";
import {ERC1155Holder} from "@openzeppelin/contracts/token/ERC1155/utils/ERC1155Holder.sol";

/// @title SettlementEscrow
/// @notice TECHNICAL MOCK. Holds both legs of each DvP settlement separately. It has no logic of its own: only the
///         DvPSettlement contract that created it can move anything, and only per settlement id. It has no owner,
///         no admin and no recovery function, so no operator can take what it holds.
contract SettlementEscrow is ERC1155Holder {
    using SafeERC20 for IERC20;

    address public immutable settlement;
    IERC20 public immutable token;
    IERC1155 public immutable asset;

    mapping(bytes32 id => uint256) public fundsHeld;
    mapping(bytes32 id => uint256) public unitsHeld;

    error OnlySettlement();
    error ZeroAddress();
    error InsufficientHeld(bytes32 id);

    modifier onlySettlement() {
        if (msg.sender != settlement) revert OnlySettlement();
        _;
    }

    constructor(address settlement_, IERC20 token_, IERC1155 asset_) {
        if (settlement_ == address(0) || address(token_) == address(0) || address(asset_) == address(0)) revert ZeroAddress();
        settlement = settlement_;
        token = token_;
        asset = asset_;
    }

    function pullFunds(bytes32 id, address from, uint256 amount) external onlySettlement {
        fundsHeld[id] += amount;
        token.safeTransferFrom(from, address(this), amount);
    }

    function pullUnits(bytes32 id, address from, uint256 assetId, uint256 quantity) external onlySettlement {
        unitsHeld[id] += quantity;
        asset.safeTransferFrom(from, address(this), assetId, quantity, "");
    }

    function releaseFunds(bytes32 id, address to, uint256 amount) external onlySettlement {
        if (fundsHeld[id] < amount) revert InsufficientHeld(id);
        fundsHeld[id] -= amount;
        token.safeTransfer(to, amount);
    }

    function releaseUnits(bytes32 id, address to, uint256 assetId, uint256 quantity) external onlySettlement {
        if (unitsHeld[id] < quantity) revert InsufficientHeld(id);
        unitsHeld[id] -= quantity;
        asset.safeTransferFrom(address(this), to, assetId, quantity, "");
    }
}
