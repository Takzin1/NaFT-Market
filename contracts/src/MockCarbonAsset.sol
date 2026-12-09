// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {ERC1155Supply} from "@openzeppelin/contracts/token/ERC1155/extensions/ERC1155Supply.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title MockCarbonAsset
/// @notice TECHNICAL MOCK of an internal representation of a synthetic environmental asset (ERC-1155, one id per
///         synthetic asset). Holding a token is NOT a right on any registry, NOT a certified credit and NOT an
///         offset claim. `registryReference` is the hash of a synthetic registry record, not a registry entry.
///         `retire` burns mock units and emits an event; it is NOT a registry retirement.
/// @dev Every transfer requires both sides to be marked eligible by ELIGIBILITY_ROLE (a mirror of the market's
///      internal participant eligibility, which is itself not a legal determination). Mint and burn check the
///      side that exists.
contract MockCarbonAsset is ERC1155Supply, AccessControl {
    bytes32 public constant ISSUER_ROLE = keccak256("ISSUER_ROLE");
    bytes32 public constant ELIGIBILITY_ROLE = keccak256("ELIGIBILITY_ROLE");
    string public constant BOUNDARY =
        "Technical mock on an in-process research EVM. A token is not a registry right, not a certified credit and not an offset claim.";

    mapping(address account => bool) public eligible;
    mapping(uint256 id => bytes32) public registryReference;
    mapping(uint256 id => uint256) public retired;

    event EligibilitySet(address indexed account, bool eligible);
    event AssetDefined(uint256 indexed id, bytes32 registryReference);
    event MockRetired(address indexed holder, uint256 indexed id, uint256 amount, bytes32 reason);

    error NotEligible(address account);
    error UnknownAsset(uint256 id);
    error AssetAlreadyDefined(uint256 id);
    error EmptyReference();

    constructor(address admin) ERC1155("") {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ISSUER_ROLE, admin);
        _grantRole(ELIGIBILITY_ROLE, admin);
    }

    function setEligible(address account, bool isEligible) external onlyRole(ELIGIBILITY_ROLE) {
        eligible[account] = isEligible;
        emit EligibilitySet(account, isEligible);
    }

    /// @notice Binds an id to the hash of a synthetic registry record. Once only.
    function defineAsset(uint256 id, bytes32 reference_) external onlyRole(ISSUER_ROLE) {
        if (reference_ == bytes32(0)) revert EmptyReference();
        if (registryReference[id] != bytes32(0)) revert AssetAlreadyDefined(id);
        registryReference[id] = reference_;
        emit AssetDefined(id, reference_);
    }

    function mint(address to, uint256 id, uint256 amount) external onlyRole(ISSUER_ROLE) {
        if (registryReference[id] == bytes32(0)) revert UnknownAsset(id);
        _mint(to, id, amount, "");
    }

    /// @notice Burns the caller's mock units. Not a registry retirement.
    function retire(uint256 id, uint256 amount, bytes32 reason) external {
        _burn(msg.sender, id, amount);
        retired[id] += amount;
        emit MockRetired(msg.sender, id, amount, reason);
    }

    function _update(address from, address to, uint256[] memory ids, uint256[] memory values) internal override {
        if (from != address(0) && !eligible[from]) revert NotEligible(from);
        if (to != address(0) && !eligible[to]) revert NotEligible(to);
        super._update(from, to, ids, values);
    }

    function supportsInterface(bytes4 interfaceId) public view override(ERC1155, AccessControl) returns (bool) {
        return super.supportsInterface(interfaceId);
    }
}
