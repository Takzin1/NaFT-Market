// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice TESTNET ONLY: synthetic lot balances and mock JPY, no rights or redemption.
/// @dev Deliberately not ERC-20/ERC-1155. The issuer is a trusted human-operated test account.
contract NaFTTestnetMarket {
    uint256 public immutable deploymentChain;
    address public immutable issuer;
    bool public paused;
    struct Lot {
        bytes32 packageHash;
        bytes32 evidenceHash;
        bytes32 policyHash;
        uint128 issued;
        uint128 retired;
        bool revoked;
    }
    struct Order {
        address seller;
        bytes32 lot;
        uint128 quantity;
        uint128 price;
        uint64 expiry;
        bool open;
    }
    mapping(bytes32 => Lot) public lots;
    mapping(bytes32 => bool) public evidenceUsed;
    mapping(bytes32 => mapping(address => uint256)) public rawBalance;
    mapping(bytes32 => mapping(address => uint256)) public convertedBalance;
    mapping(bytes32 => uint256) public escrow;
    mapping(address => uint256) public mockJPY;
    mapping(bytes32 => Order) public orders;
    mapping(address => mapping(bytes32 => bool)) public requests;
    error WrongChain();
    error Denied();
    error Invalid();
    error Duplicate();
    error Inactive();
    error Insufficient();
    event LotIssued(bytes32 indexed lot, bytes32 indexed packageHash, bytes32 indexed evidenceHash, bytes32 policyHash, address recipient, uint128 quantity);
    event Converted(bytes32 indexed lot, address indexed account, bytes32 indexed request, uint128 quantity, bool reverse);
    event MockFunded(address indexed account, bytes32 indexed request, uint128 amount);
    event Listed(bytes32 indexed order, bytes32 indexed lot, address indexed seller, uint128 quantity, uint128 price, uint64 expiry);
    event Settled(bytes32 indexed order, address indexed buyer, address indexed seller, uint128 quantity, uint128 price);
    event Cancelled(bytes32 indexed order);
    event Retired(bytes32 indexed lot, address indexed account, bytes32 indexed request, uint128 quantity, bytes32 purposeHash);
    event Revoked(bytes32 indexed lot, bytes32 reasonHash);
    event PauseChanged(bool paused);
    constructor() {
        if (block.chainid != 31337 && block.chainid != 11155111) revert WrongChain();
        deploymentChain = block.chainid;
        issuer = msg.sender;
    }
    modifier chainOnly() {
        if (block.chainid != deploymentChain) revert WrongChain();
        _;
    }
    modifier admin() {
        if (msg.sender != issuer) revert Denied();
        _;
    }
    modifier running() {
        if (paused) revert Inactive();
        _;
    }
    function _consume(bytes32 request) private {
        if (request == bytes32(0)) revert Invalid();
        if (requests[msg.sender][request]) revert Duplicate();
        requests[msg.sender][request] = true;
    }
    function _active(bytes32 lot) private view {
        if (lots[lot].issued == 0 || lots[lot].revoked) revert Inactive();
    }
    function setPaused(bool value) external chainOnly admin {
        paused = value;
        emit PauseChanged(value);
    }
    /// @dev Only the issuer may attest a synthetic preview. Hashes alone are not verification.
    function issue(bytes32 lot, bytes32 packageHash, bytes32 evidenceHash, bytes32 policyHash, address recipient, uint128 quantity)
        external chainOnly admin running {
        if (lot == bytes32(0) || packageHash == bytes32(0) || evidenceHash == bytes32(0) ||
            policyHash == bytes32(0) || recipient == address(0) || quantity == 0) revert Invalid();
        if (lots[lot].issued != 0 || evidenceUsed[evidenceHash]) revert Duplicate();
        evidenceUsed[evidenceHash] = true;
        lots[lot] = Lot(packageHash, evidenceHash, policyHash, quantity, 0, false);
        rawBalance[lot][recipient] = quantity;
        emit LotIssued(lot, packageHash, evidenceHash, policyHash, recipient, quantity);
    }
    /// @notice One-to-one micro-unit conversion; preserves lot identity and supply.
    function convert(bytes32 lot, uint128 quantity, bool reverse, bytes32 request) external chainOnly running {
        _active(lot);
        if (quantity == 0) revert Invalid();
        _consume(request);
        if (reverse) {
            if (convertedBalance[lot][msg.sender] < quantity) revert Insufficient();
            convertedBalance[lot][msg.sender] -= quantity;
            rawBalance[lot][msg.sender] += quantity;
        } else {
            if (rawBalance[lot][msg.sender] < quantity) revert Insufficient();
            rawBalance[lot][msg.sender] -= quantity;
            convertedBalance[lot][msg.sender] += quantity;
        }
        emit Converted(lot, msg.sender, request, quantity, reverse);
    }
    /// @notice Test credits only. No deposit, withdrawal, peg, or real-currency redemption.
    function fundMockJPY(address account, uint128 amount, bytes32 request) external chainOnly admin running {
        if (account == address(0) || amount == 0) revert Invalid();
        _consume(request);
        mockJPY[account] += amount;
        emit MockFunded(account, request, amount);
    }
    /// @param price Total mock JPY for the entire lot quantity (integer yen).
    function list(bytes32 lot, uint128 quantity, uint128 price, uint64 expiry, bytes32 request)
        external chainOnly running returns (bytes32 id) {
        _active(lot);
        if (quantity == 0 || price == 0 || expiry <= block.timestamp) revert Invalid();
        _consume(request);
        if (convertedBalance[lot][msg.sender] < quantity) revert Insufficient();
        id = keccak256(abi.encode(address(this), deploymentChain, msg.sender, request));
        if (orders[id].seller != address(0)) revert Duplicate();
        convertedBalance[lot][msg.sender] -= quantity;
        escrow[lot] += quantity;
        orders[id] = Order(msg.sender, lot, quantity, price, expiry, true);
        emit Listed(id, lot, msg.sender, quantity, price, expiry);
    }
    /// @notice Atomic delivery versus payment, full order fills only.
    function buy(bytes32 id, uint128 expectedPrice, uint128 expectedQuantity) external chainOnly running {
        Order storage o = orders[id];
        if (!o.open || block.timestamp >= o.expiry) revert Inactive();
        _active(o.lot);
        if (msg.sender == o.seller || o.price != expectedPrice || o.quantity != expectedQuantity) revert Invalid();
        if (mockJPY[msg.sender] < o.price) revert Insufficient();
        o.open = false;
        mockJPY[msg.sender] -= o.price;
        mockJPY[o.seller] += o.price;
        escrow[o.lot] -= o.quantity;
        convertedBalance[o.lot][msg.sender] += o.quantity;
        emit Settled(id, msg.sender, o.seller, o.quantity, o.price);
    }
    /// @notice Seller can recover escrow even while paused or revoked.
    function cancel(bytes32 id) external chainOnly {
        Order storage o = orders[id];
        if (!o.open) revert Inactive();
        if (msg.sender != o.seller) revert Denied();
        o.open = false;
        escrow[o.lot] -= o.quantity;
        convertedBalance[o.lot][o.seller] += o.quantity;
        emit Cancelled(id);
    }
    function retire(bytes32 lot, uint128 quantity, bytes32 purposeHash, bytes32 request) external chainOnly running {
        _active(lot);
        if (quantity == 0 || purposeHash == bytes32(0)) revert Invalid();
        _consume(request);
        if (convertedBalance[lot][msg.sender] < quantity) revert Insufficient();
        convertedBalance[lot][msg.sender] -= quantity;
        lots[lot].retired += quantity;
        emit Retired(lot, msg.sender, request, quantity, purposeHash);
    }
    /// @notice Fail closed on evidence invalidation. Existing history is not rewritten.
    function revoke(bytes32 lot, bytes32 reasonHash) external chainOnly admin {
        _active(lot);
        if (reasonHash == bytes32(0)) revert Invalid();
        lots[lot].revoked = true;
        emit Revoked(lot, reasonHash);
    }
}
