// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title MockSettlementToken
/// @notice TECHNICAL MOCK for the NaFT Market research sandbox, run on an in-process EVM in tests only.
///         It has no value, is not a stablecoin, cannot be redeemed and is no claim on anyone.
///         No script in this repository deploys it to any network.
/// @dev Amounts are integers in minor units (no fractional arithmetic). There is no permit and no signature
///      path, so there is nothing to replay.
contract MockSettlementToken is ERC20, AccessControl {
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");
    string public constant BOUNDARY =
        "Technical mock on an in-process research EVM. No value, no redemption, no claim, not a stablecoin.";

    uint8 private immutable _decimals;

    constructor(string memory name_, string memory symbol_, uint8 decimals_, address admin) ERC20(name_, symbol_) {
        _decimals = decimals_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(MINTER_ROLE, admin);
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    /// @notice Credits mock units for a test scenario. Only MINTER_ROLE.
    function mint(address to, uint256 amount) external onlyRole(MINTER_ROLE) {
        _mint(to, amount);
    }
}
