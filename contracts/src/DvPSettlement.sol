// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC1155} from "@openzeppelin/contracts/token/ERC1155/IERC1155.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SettlementEscrow} from "./SettlementEscrow.sol";

/// @title DvPSettlement
/// @notice TECHNICAL MOCK of delivery versus payment for the NaFT Market research sandbox (method D, in-process EVM).
///         The operator opens a settlement with the terms and the hash of the market's verification context. The
///         buyer funds the payment leg, the seller funds the delivery leg, both go to the escrow, and `settle` moves
///         both legs in one transaction. Before the deadline nothing can be taken back; after it, `refund` returns
///         whatever was funded. A settlement id is used once, ever.
/// @dev Checks-effects-interactions and a reentrancy guard on every function that moves value. A pause stops new
///      settlements, funding and settling, but never refunds, so a halt cannot trap funded legs.
contract DvPSettlement is AccessControl, Pausable, ReentrancyGuard {
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    string public constant BOUNDARY =
        "Technical mock on an in-process research EVM. No value moves, no registry right is transferred, nothing is certified.";

    enum Status {
        None,
        Open,
        Settled,
        Refunded
    }

    struct Settlement {
        address buyer;
        address seller;
        uint256 assetId;
        uint256 quantity;
        uint256 amount;
        uint64 deadline;
        bytes32 contextHash;
        Status status;
        bool paymentFunded;
        bool unitsFunded;
    }

    IERC20 public immutable token;
    IERC1155 public immutable asset;
    SettlementEscrow public immutable escrow;

    mapping(bytes32 id => Settlement) private _settlements;

    event SettlementOpened(
        bytes32 indexed id, address indexed buyer, address indexed seller, uint256 assetId, uint256 quantity, uint256 amount, uint64 deadline, bytes32 contextHash
    );
    event PaymentFunded(bytes32 indexed id, uint256 amount);
    event UnitsFunded(bytes32 indexed id, uint256 quantity);
    event Settled(bytes32 indexed id, address buyer, address seller, uint256 assetId, uint256 quantity, uint256 amount);
    event Refunded(bytes32 indexed id, uint256 amountReturned, uint256 quantityReturned);

    error InvalidTerms();
    error IdAlreadyUsed(bytes32 id);
    error NotOpen(bytes32 id);
    error NotParty(bytes32 id);
    error AlreadyFunded(bytes32 id);
    error NotFullyFunded(bytes32 id);
    error DeadlinePassed(bytes32 id);
    error DeadlineNotPassed(bytes32 id);

    constructor(IERC20 token_, IERC1155 asset_, address admin) {
        token = token_;
        asset = asset_;
        escrow = new SettlementEscrow(address(this), token_, asset_);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(OPERATOR_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
    }

    function open(
        bytes32 id,
        address buyer,
        address seller,
        uint256 assetId,
        uint256 quantity,
        uint256 amount,
        uint64 deadline,
        bytes32 contextHash
    ) external onlyRole(OPERATOR_ROLE) whenNotPaused {
        if (
            id == bytes32(0) || buyer == address(0) || seller == address(0) || buyer == seller || quantity == 0 || amount == 0
                || contextHash == bytes32(0) || deadline <= block.timestamp
        ) revert InvalidTerms();
        if (_settlements[id].status != Status.None) revert IdAlreadyUsed(id);
        _settlements[id] = Settlement(buyer, seller, assetId, quantity, amount, deadline, contextHash, Status.Open, false, false);
        emit SettlementOpened(id, buyer, seller, assetId, quantity, amount, deadline, contextHash);
    }

    /// @notice The buyer funds exactly the agreed amount. Nobody else can spend the buyer's allowance through this contract.
    function fundPayment(bytes32 id) external nonReentrant whenNotPaused {
        Settlement storage s = _openBeforeDeadline(id);
        if (msg.sender != s.buyer) revert NotParty(id);
        if (s.paymentFunded) revert AlreadyFunded(id);
        s.paymentFunded = true;
        emit PaymentFunded(id, s.amount);
        escrow.pullFunds(id, msg.sender, s.amount);
    }

    /// @notice The seller funds exactly the agreed quantity.
    function fundUnits(bytes32 id) external nonReentrant whenNotPaused {
        Settlement storage s = _openBeforeDeadline(id);
        if (msg.sender != s.seller) revert NotParty(id);
        if (s.unitsFunded) revert AlreadyFunded(id);
        s.unitsFunded = true;
        emit UnitsFunded(id, s.quantity);
        escrow.pullUnits(id, msg.sender, s.assetId, s.quantity);
    }

    /// @notice Moves both legs in one transaction. Callable by anyone once both legs are funded: the outcome is fixed.
    function settle(bytes32 id) external nonReentrant whenNotPaused {
        Settlement storage s = _openBeforeDeadline(id);
        if (!s.paymentFunded || !s.unitsFunded) revert NotFullyFunded(id);
        s.status = Status.Settled;
        emit Settled(id, s.buyer, s.seller, s.assetId, s.quantity, s.amount);
        escrow.releaseFunds(id, s.seller, s.amount);
        escrow.releaseUnits(id, s.buyer, s.assetId, s.quantity);
    }

    /// @notice After the deadline, returns whatever was funded to the side that funded it. Works while paused.
    function refund(bytes32 id) external nonReentrant {
        Settlement storage s = _settlements[id];
        if (s.status != Status.Open) revert NotOpen(id);
        if (block.timestamp <= s.deadline) revert DeadlineNotPassed(id);
        s.status = Status.Refunded;
        uint256 amountBack = s.paymentFunded ? s.amount : 0;
        uint256 quantityBack = s.unitsFunded ? s.quantity : 0;
        emit Refunded(id, amountBack, quantityBack);
        if (amountBack != 0) escrow.releaseFunds(id, s.buyer, amountBack);
        if (quantityBack != 0) escrow.releaseUnits(id, s.seller, s.assetId, quantityBack);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    function settlementOf(bytes32 id) external view returns (Settlement memory) {
        return _settlements[id];
    }

    function _openBeforeDeadline(bytes32 id) private view returns (Settlement storage s) {
        s = _settlements[id];
        if (s.status != Status.Open) revert NotOpen(id);
        if (block.timestamp > s.deadline) revert DeadlinePassed(id);
    }
}
