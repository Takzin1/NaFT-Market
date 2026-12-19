// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {ERC1155Supply} from "@openzeppelin/contracts/token/ERC1155/extensions/ERC1155Supply.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title MockCreditToken
/// @notice TECHNICAL MOCK of a token mirror of one synthetic credit record of the NaFT Market rights engine (ERC-1155,
///         one id per record). The market record, and the registry it names, stay the reference. A token is not a
///         registry right, not a certified credit, not a J-Credit and not an offset claim, and holding one conveys
///         nothing. The terms are hashes and references copied from the market record so that a reader can compare
///         the two. `confirmRetirement` burns mock units after the market has recorded a registry retirement; it is
///         not a registry retirement.
/// @dev In-process EVM only. A transfer needs both sides eligible, the credit Verified and not locked, and free units
///      (units waiting for a retirement confirmation cannot move). Minting stops at the registry-confirmed quantity.
///      A credit reference, registry reference, issuance reference or evidence root binds to one id only, so the same
///      record or the same evidence cannot be minted under two ids. Checks and effects come before the ERC-1155
///      receiver call in `mint`, and `mint` and `confirmRetirement` are nonReentrant.
contract MockCreditToken is ERC1155Supply, AccessControl, ReentrancyGuard {
    bytes32 public constant ISSUER_ROLE = keccak256("ISSUER_ROLE");
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    bytes32 public constant REGISTRY_MIRROR_ROLE = keccak256("REGISTRY_MIRROR_ROLE");
    bytes32 public constant ELIGIBILITY_ROLE = keccak256("ELIGIBILITY_ROLE");
    string public constant BOUNDARY =
        "Technical mock on an in-process research EVM. A token is not a registry right, not a certified credit, not a J-Credit and not an offset claim.";

    bytes32 private constant KIND_CREDIT = keccak256("CREDIT_REFERENCE");
    bytes32 private constant KIND_EVIDENCE = keccak256("EVIDENCE_ROOT");
    bytes32 private constant KIND_REGISTRY = keccak256("REGISTRY_REFERENCE");
    bytes32 private constant KIND_ISSUANCE = keccak256("ISSUANCE_REFERENCE");

    enum VerificationStatus {
        None,
        Verified,
        Disputed,
        Invalidated
    }

    enum RetirementStatus {
        None,
        Pending,
        PartiallyRetired,
        FullyRetired
    }

    enum RequestStatus {
        None,
        Pending,
        Confirmed,
        Cancelled
    }

    /// @notice Copied from the market record when the credit is defined; never changed afterwards.
    struct CreditTerms {
        bytes32 creditReferenceId;
        bytes32 evidenceRootHash;
        bytes32 methodologyVersion;
        bytes32 registryReference;
        bytes32 issuanceReference;
        uint256 quantity;
    }

    struct Credit {
        CreditTerms terms;
        VerificationStatus verificationStatus;
        bool locked;
        uint256 minted;
        uint256 retired;
        uint256 pendingRetirement;
    }

    struct Retirement {
        uint256 id;
        address holder;
        uint256 amount;
        bytes32 beneficiaryHash;
        RequestStatus status;
    }

    mapping(uint256 id => Credit) private _credits;
    mapping(bytes32 binding => uint256 id) private _boundTo;
    mapping(address holder => mapping(uint256 id => uint256)) private _pending;
    mapping(uint256 requestNo => Retirement) public retirements;
    mapping(address account => bool) public eligible;
    uint256 public retirementCount;

    event EligibilitySet(address indexed account, bool eligible);
    event CreditDefined(
        uint256 indexed id,
        bytes32 indexed creditReferenceId,
        bytes32 evidenceRootHash,
        bytes32 methodologyVersion,
        bytes32 registryReference,
        bytes32 issuanceReference,
        uint256 quantity
    );
    event VerificationStatusChanged(uint256 indexed id, VerificationStatus from, VerificationStatus to, bytes32 reasonHash);
    event CreditLocked(uint256 indexed id, bytes32 reasonHash);
    event CreditUnlocked(uint256 indexed id, bytes32 reasonHash);
    event RetirementRequested(uint256 indexed requestNo, uint256 indexed id, address indexed holder, uint256 amount, bytes32 beneficiaryHash);
    event RetirementConfirmed(uint256 indexed requestNo, uint256 indexed id, address indexed holder, uint256 amount, bytes32 registryEventHash);
    event RetirementCancelled(uint256 indexed requestNo, uint256 indexed id, address indexed holder, uint256 amount, bytes32 reasonHash);

    error InvalidId();
    error EmptyReference();
    error ZeroAmount();
    error UnknownCredit(uint256 id);
    error CreditAlreadyDefined(uint256 id);
    error ReferenceAlreadyBound(bytes32 kind, bytes32 value, uint256 boundId);
    error ExceedsRegistryQuantity(uint256 id, uint256 minted, uint256 amount, uint256 quantity);
    error CreditNotVerified(uint256 id, VerificationStatus status);
    error Locked(uint256 id);
    error AlreadyLocked(uint256 id);
    error NotLocked(uint256 id);
    error StatusChangeNotAllowed(uint256 id, VerificationStatus from, VerificationStatus to);
    error NotEligible(address account);
    error InsufficientFreeUnits(address holder, uint256 id, uint256 free, uint256 amount);
    error RequestNotPending(uint256 requestNo);
    error NotRequestHolder(uint256 requestNo, address caller);

    constructor(address admin) ERC1155("") {
        if (admin == address(0)) revert NotEligible(admin);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ISSUER_ROLE, admin);
        _grantRole(OPERATOR_ROLE, admin);
        _grantRole(REGISTRY_MIRROR_ROLE, admin);
        _grantRole(ELIGIBILITY_ROLE, admin);
    }

    function setEligible(address account, bool isEligible) external onlyRole(ELIGIBILITY_ROLE) {
        eligible[account] = isEligible;
        emit EligibilitySet(account, isEligible);
    }

    /// @notice Records the terms of a credit the market shows as issued by a registry. Once per id; every reference
    ///         and the evidence root bind to this id only.
    function defineCredit(uint256 id, CreditTerms calldata terms) external onlyRole(ISSUER_ROLE) {
        if (id == 0) revert InvalidId();
        if (_credits[id].verificationStatus != VerificationStatus.None) revert CreditAlreadyDefined(id);
        if (terms.quantity == 0) revert ZeroAmount();
        _bind(KIND_CREDIT, terms.creditReferenceId, id);
        _bind(KIND_EVIDENCE, terms.evidenceRootHash, id);
        _bind(KIND_REGISTRY, terms.registryReference, id);
        _bind(KIND_ISSUANCE, terms.issuanceReference, id);
        if (terms.methodologyVersion == bytes32(0)) revert EmptyReference();
        Credit storage c = _credits[id];
        c.terms = terms;
        c.verificationStatus = VerificationStatus.Verified;
        emit CreditDefined(id, terms.creditReferenceId, terms.evidenceRootHash, terms.methodologyVersion, terms.registryReference,
            terms.issuanceReference, terms.quantity);
    }

    /// @notice Mints mock units of a Verified, unlocked credit, never beyond the registry-confirmed quantity.
    function mint(address to, uint256 id, uint256 amount) external onlyRole(ISSUER_ROLE) nonReentrant {
        Credit storage c = _requireActive(id);
        if (amount == 0) revert ZeroAmount();
        if (c.minted + amount > c.terms.quantity) revert ExceedsRegistryQuantity(id, c.minted, amount, c.terms.quantity);
        c.minted += amount;
        _mint(to, id, amount, "");
    }

    /// @notice Mirrors the market's verification state. Invalidated is final.
    function setVerificationStatus(uint256 id, VerificationStatus to, bytes32 reasonHash) external onlyRole(OPERATOR_ROLE) {
        Credit storage c = _requireDefined(id);
        if (reasonHash == bytes32(0)) revert EmptyReference();
        VerificationStatus from = c.verificationStatus;
        if (from == VerificationStatus.Invalidated || to == VerificationStatus.None || to == from) revert StatusChangeNotAllowed(id, from, to);
        c.verificationStatus = to;
        emit VerificationStatusChanged(id, from, to, reasonHash);
    }

    /// @notice A trading hold on every unit of the id (a mirror of the market's hold, not a cancellation of anything).
    function lock(uint256 id, bytes32 reasonHash) external onlyRole(OPERATOR_ROLE) {
        Credit storage c = _requireDefined(id);
        if (reasonHash == bytes32(0)) revert EmptyReference();
        if (c.locked) revert AlreadyLocked(id);
        c.locked = true;
        emit CreditLocked(id, reasonHash);
    }

    function unlock(uint256 id, bytes32 reasonHash) external onlyRole(OPERATOR_ROLE) {
        Credit storage c = _requireDefined(id);
        if (reasonHash == bytes32(0)) revert EmptyReference();
        if (!c.locked) revert NotLocked(id);
        c.locked = false;
        emit CreditUnlocked(id, reasonHash);
    }

    /// @notice The holder sets units aside for a simulated retirement. They stay with the holder but cannot move.
    function requestRetirement(uint256 id, uint256 amount, bytes32 beneficiaryHash) external returns (uint256 requestNo) {
        Credit storage c = _requireActive(id);
        if (amount == 0) revert ZeroAmount();
        if (beneficiaryHash == bytes32(0)) revert EmptyReference();
        uint256 free = freeBalanceOf(msg.sender, id);
        if (free < amount) revert InsufficientFreeUnits(msg.sender, id, free, amount);
        requestNo = ++retirementCount;
        retirements[requestNo] = Retirement({id: id, holder: msg.sender, amount: amount, beneficiaryHash: beneficiaryHash, status: RequestStatus.Pending});
        _pending[msg.sender][id] += amount;
        c.pendingRetirement += amount;
        emit RetirementRequested(requestNo, id, msg.sender, amount, beneficiaryHash);
    }

    /// @notice The holder or the registry mirror withdraws a pending request; the units become free again.
    function cancelRetirement(uint256 requestNo, bytes32 reasonHash) external {
        Retirement storage r = retirements[requestNo];
        if (r.status != RequestStatus.Pending) revert RequestNotPending(requestNo);
        if (msg.sender != r.holder && !hasRole(REGISTRY_MIRROR_ROLE, msg.sender)) revert NotRequestHolder(requestNo, msg.sender);
        if (reasonHash == bytes32(0)) revert EmptyReference();
        r.status = RequestStatus.Cancelled;
        _pending[r.holder][r.id] -= r.amount;
        _credits[r.id].pendingRetirement -= r.amount;
        emit RetirementCancelled(requestNo, r.id, r.holder, r.amount, reasonHash);
    }

    /// @notice Burns the units of a pending request once the market shows the registry retirement. `registryEventHash`
    ///         is the hash of the registry event the market applied.
    function confirmRetirement(uint256 requestNo, bytes32 registryEventHash) external onlyRole(REGISTRY_MIRROR_ROLE) nonReentrant {
        Retirement storage r = retirements[requestNo];
        if (r.status != RequestStatus.Pending) revert RequestNotPending(requestNo);
        if (registryEventHash == bytes32(0)) revert EmptyReference();
        Credit storage c = _credits[r.id];
        if (c.verificationStatus != VerificationStatus.Verified) revert CreditNotVerified(r.id, c.verificationStatus);
        r.status = RequestStatus.Confirmed;
        _pending[r.holder][r.id] -= r.amount;
        c.pendingRetirement -= r.amount;
        c.retired += r.amount;
        _burn(r.holder, r.id, r.amount);
        emit RetirementConfirmed(requestNo, r.id, r.holder, r.amount, registryEventHash);
    }

    function creditOf(uint256 id) external view returns (CreditTerms memory terms, VerificationStatus status, bool isLocked, uint256 minted,
        uint256 retired, uint256 pendingRetirement) {
        Credit storage c = _credits[id];
        return (c.terms, c.verificationStatus, c.locked, c.minted, c.retired, c.pendingRetirement);
    }

    function retirementStatus(uint256 id) external view returns (RetirementStatus) {
        Credit storage c = _credits[id];
        if (c.pendingRetirement > 0) return RetirementStatus.Pending;
        if (c.retired > 0 && c.retired == c.terms.quantity) return RetirementStatus.FullyRetired;
        if (c.retired > 0) return RetirementStatus.PartiallyRetired;
        return RetirementStatus.None;
    }

    /// @notice The id a reference of the given kind is bound to (0: none). Kinds: keccak256 of CREDIT_REFERENCE,
    ///         EVIDENCE_ROOT, REGISTRY_REFERENCE or ISSUANCE_REFERENCE.
    function boundTo(bytes32 kind, bytes32 value) external view returns (uint256) {
        return _boundTo[keccak256(abi.encode(kind, value))];
    }

    function freeBalanceOf(address holder, uint256 id) public view returns (uint256) {
        return balanceOf(holder, id) - _pending[holder][id];
    }

    function pendingRetirementOf(address holder, uint256 id) external view returns (uint256) {
        return _pending[holder][id];
    }

    function supportsInterface(bytes4 interfaceId) public view override(ERC1155, AccessControl) returns (bool) {
        return super.supportsInterface(interfaceId);
    }

    function _bind(bytes32 kind, bytes32 value, uint256 id) private {
        if (value == bytes32(0)) revert EmptyReference();
        bytes32 key = keccak256(abi.encode(kind, value));
        uint256 bound = _boundTo[key];
        if (bound != 0) revert ReferenceAlreadyBound(kind, value, bound);
        _boundTo[key] = id;
    }

    function _requireDefined(uint256 id) private view returns (Credit storage c) {
        c = _credits[id];
        if (c.verificationStatus == VerificationStatus.None) revert UnknownCredit(id);
    }

    function _requireActive(uint256 id) private view returns (Credit storage c) {
        c = _requireDefined(id);
        if (c.verificationStatus != VerificationStatus.Verified) revert CreditNotVerified(id, c.verificationStatus);
        if (c.locked) revert Locked(id);
    }

    /// @dev Transfers (not mints or burns) need both sides eligible, a Verified unlocked credit and free units. A mint
    ///      needs an eligible receiver. Burns happen only in confirmRetirement, after the pending units were released.
    function _update(address from, address to, uint256[] memory ids, uint256[] memory values) internal override {
        if (to != address(0) && !eligible[to]) revert NotEligible(to);
        if (from != address(0) && to != address(0)) {
            if (!eligible[from]) revert NotEligible(from);
            for (uint256 i = 0; i < ids.length; ++i) {
                Credit storage c = _credits[ids[i]];
                if (c.verificationStatus != VerificationStatus.Verified) revert CreditNotVerified(ids[i], c.verificationStatus);
                if (c.locked) revert Locked(ids[i]);
                uint256 free = freeBalanceOf(from, ids[i]);
                if (free < values[i]) revert InsufficientFreeUnits(from, ids[i], free, values[i]);
            }
        }
        super._update(from, to, ids, values);
    }
}
