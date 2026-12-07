// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {PayeeRegistry} from "./PayeeRegistry.sol";

/// @notice Minimal ERC-20 surface AgentPay needs (tUSD8, 6 decimals).
interface IERC20 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}

/// @notice EIP-3009 signed transfers (tUSD8 implements this, USDC-style).
/// @dev Mirrors the starter kit's Checkout.sol pattern exactly: the signed
///      nonce is authorizationNonce(orderId, payee), binding the signature
///      to one order AND one payee, so a relayer cannot reuse it for a
///      different order or redirect it to a different registered payee.
interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @title AgentPay
/// @notice Human-in-the-loop agent payments in tUSD8 on Aevum Testnet.
/// @dev Built on the starter kit's Checkout pattern (MIT). Two ways to pay:
///      1. `pay` — payer approved this contract, then calls pay (payer pays gas).
///      2. `payWithAuthorization` — payer signs EIP-3009 off-chain, anyone
///         (relayer) submits it; the payer needs no native gas.
///      Every payment enforces, ON-CHAIN: payee registered in PayeeRegistry,
///      amount within the payer's remaining daily cap, and each (payer,
///      orderId) payable exactly once. `PaymentExecuted` is the audit record.
///
///      Rejection paths: blocks are signalled by custom errors (a revert
///      rolls back any event, so a "blocked" event cannot be emitted from a
///      reverted call). The UI/demo should call `checkPayment()` first — it
///      returns the same reason strings without reverting:
///        "unknown payee" | "invalid payee" | "over daily cap"
///        | "duplicate orderId" | "zero amount" | "paused"
///        | "insufficient allowance" | "insufficient balance"
///      (`checkAuthorization` adds "authorization expired" /
///      "authorization not yet valid" for the gasless path, and checks
///      balance but deliberately NOT allowance — the gasless path needs
///      no approval. Token-level pause/blacklist is NOT visible to either
///      view: this minimal token interface has no pause/blacklist read,
///      so a paused/blacklisted token still previews ok and reverts at
///      the token call.)
///      Custom errors: UnknownPayee, OverDailyCap, AlreadyPaid,
///      AuthorizationExpired, AuthorizationNotYetValid, ContractPaused,
///      ZeroAmount, InvalidPayee.
///
///      Security:
///      - NO owner backdoor: there is no withdraw/sweep function. The owner
///        can only set the daily cap, pause, swap the registry, and transfer
///        ownership. Funds move ONLY via the payer's own transferFrom approval
///        or the payer's own EIP-3009 signature, and only to the registered
///        payee address. The contract never holds funds across calls
///        (payWithAuthorization receives then immediately forwards in one tx).
///      - Reentrancy guard on both pay paths; payment + cap recorded BEFORE
///        any external token call (checks-effects-interactions).
///      - Payments are keyed by (payer, orderId): an orderId can only be
///        squatted by its own payer, so deterministic orderIds
///        (keccak256(payer, invoiceRef, amount)) are safe and two payers
///        reusing an invoice number never collide. No random salt is added,
///        so duplicate detection still works. `intentHash` is emitted in
///        PaymentExecuted so the UI can prove the executed payment matches
///        the approved quote.
contract AgentPay {
    IERC20 public immutable token;
    PayeeRegistry public registry;
    /// @dev Single-EOA owner (M3): 2-step transfer prevents fat-finger loss
    ///      of ownership, but the owner key alone can still redirect future
    ///      payments (setRegistry / registerPayee). A multisig or timelocked
    ///      owner is out of scope for this challenge build; do not point
    ///      this at mainnet funds with a single hot key.
    address public owner;
    /// @dev Proposed owner, set by transferOwnership; only this address
    ///      may call acceptOwnership().
    address public pendingOwner;
    uint256 public dailyCap;
    bool public paused;

    struct Payment {
        address payer;
        address payee;
        uint256 amount;
        uint64 paidAt;
    }

    mapping(bytes32 => Payment) private _payments;
    // payer => day (block.timestamp / 1 days) => tUSD8 spent that day.
    mapping(address => mapping(uint256 => uint256)) private _spentPerDay;

    uint256 private _locked = 1;

    event PaymentExecuted(
        bytes32 indexed orderId, address indexed payer, address indexed payee, uint256 amount, bytes32 intentHash
    );
    event DailyCapSet(uint256 oldCap, uint256 newCap);
    event RegistrySet(address indexed oldRegistry, address indexed newRegistry);
    event Paused(address indexed by);
    event Unpaused(address indexed by);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferProposed(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferCancelled(address indexed owner, address indexed cancelledOwner);

    error NotOwner(address caller);
    error NoPendingTransfer();
    error ZeroAddress();
    error ZeroAmount();
    error AlreadyPaid(bytes32 orderId);
    error UnknownPayee(string name);
    error InvalidPayee(address payee);
    error OverDailyCap(address payer, uint256 attempted, uint256 remaining);
    error AuthorizationExpired(uint256 validBefore, uint256 now_);
    error AuthorizationNotYetValid(uint256 validAfter, uint256 now_);
    error ContractPaused();
    error Reentrancy();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner(msg.sender);
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert ContractPaused();
        _;
    }

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    /// @param token_ tUSD8: 0x456569838f1d43009A91ebA4263147Afd7233483 (6 decimals).
    /// @param registry_ Deployed PayeeRegistry.
    /// @param dailyCap_ Per-payer daily cap in token base units (1000 tUSD8 = 1000e6).
    /// @dev N5 defence-in-depth: the token must be a deployed contract
    ///      (code check) and the cap must be non-zero — a typo'd token or
    ///      a zero cap would otherwise deploy fine and make every payment
    ///      revert. The deploy script validates the same inputs (N5) so a
    ///      bad deploy fails before broadcast, not after.
    constructor(IERC20 token_, PayeeRegistry registry_, uint256 dailyCap_) {
        if (address(token_) == address(0) || address(registry_) == address(0)) revert ZeroAddress();
        if (dailyCap_ == 0) revert ZeroAmount();
        require(address(token_).code.length > 0, "AgentPay: token has no code");
        token = token_;
        registry = registry_;
        dailyCap = dailyCap_;
        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
    }

    // ---- payments ----

    /// @notice Standard path: payer approved this contract, then pays.
    /// @param orderId Unique per payment; payable exactly once.
    /// @param payeeName Must be registered in PayeeRegistry.
    /// @param amount tUSD8 base units (6 decimals). Must fit the payer's
    ///        remaining daily cap.
    function pay(bytes32 orderId, string calldata payeeName, uint256 amount)
        external
        nonReentrant
        whenNotPaused
    {
        address payee = _checkAndRecord(orderId, msg.sender, payeeName, amount);
        _safeTransferFrom(msg.sender, payee, amount);
        emit PaymentExecuted(orderId, msg.sender, payee, amount, intentHash(msg.sender, orderId, payee, amount));
    }

    /// @notice Gasless path: payer signed EIP-3009 ReceiveWithAuthorization
    ///         off-chain; anyone (relayer) submits it. `to` in the signed
    ///         message must be this contract; the signed nonce must be
    ///         authorizationNonce(orderId, payee) for the payee the payer
    ///         actually approved.
    /// @param validAfter/validBefore 1-hour window the UI should use, e.g.
    ///        now - 60 / now + 3600. NOTE: validAfter must be STRICTLY in
    ///        the past — the deployed tUSD8 (FiatTokenV2 implementation)
    ///        reverts when validAfter == block.timestamp (verified on the
    ///        fork 2026-12-04). Signing validAfter = now will fail.
    /// @dev Flat signature mirrors the starter kit's Checkout. The body
    ///      delegates at once to _payWithAuthorization (struct params) to
    ///      stay within the Shanghai solc stack limit.
    function payWithAuthorization(
        bytes32 orderId,
        string calldata payeeName,
        address from,
        uint256 amount,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant whenNotPaused {
        _payWithAuthorization(
            orderId, payeeName, Auth(from, amount, validAfter, validBefore, v, r, s)
        );
    }

    /// @dev EIP-3009 authorization fields, packed so the internal pay path
    ///      stays within the stack limit.
    struct Auth {
        address from;
        uint256 amount;
        uint256 validAfter;
        uint256 validBefore;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    function _payWithAuthorization(bytes32 orderId, string calldata payeeName, Auth memory auth) private {
        if (auth.validBefore < block.timestamp) revert AuthorizationExpired(auth.validBefore, block.timestamp);
        // Strict <: the deployed tUSD8 reverts when validAfter ==
        // block.timestamp, so reject the boundary here with a clean error
        // instead of letting the token revert mid-call.
        if (auth.validAfter >= block.timestamp) revert AuthorizationNotYetValid(auth.validAfter, block.timestamp);
        // Resolve the payee FIRST (M2): the nonce passed to the token is
        // bound to the RESOLVED payee address, so a signature for payee A
        // cannot be submitted with payeeName B.
        address payee = _checkAndRecord(orderId, auth.from, payeeName, auth.amount);
        _receiveWithAuthorization(orderId, payee, auth);
        _safeTransfer(payee, auth.amount);
        emit PaymentExecuted(orderId, auth.from, payee, auth.amount, intentHash(auth.from, orderId, payee, auth.amount));
    }

    /// @dev Split out of _payWithAuthorization to avoid stack-too-deep.
    function _receiveWithAuthorization(bytes32 orderId, address payee, Auth memory auth) private {
        IERC3009(address(token)).receiveWithAuthorization(
            auth.from,
            address(this),
            auth.amount,
            auth.validAfter,
            auth.validBefore,
            authorizationNonce(orderId, payee),
            auth.v,
            auth.r,
            auth.s
        );
    }

    /// @notice Shared checks + recording. Runs BEFORE any token movement.
    /// @dev Reverts UnknownPayee / InvalidPayee / OverDailyCap /
    ///      AlreadyPaid / ZeroAmount.
    function _checkAndRecord(bytes32 orderId, address payer, string calldata payeeName, uint256 amount)
        private
        returns (address payee)
    {
        if (amount == 0) revert ZeroAmount();
        bytes32 key = _paymentKey(payer, orderId);
        if (_payments[key].payer != address(0)) revert AlreadyPaid(orderId);
        bool registered;
        (payee, registered) = registry.resolvePayee(payeeName);
        if (!registered) revert UnknownPayee(payeeName);
        // L3: a payee that IS this contract or the token would strand the
        // funds (no withdraw/sweep exists by design). Enforced HERE, not
        // in PayeeRegistry.registerPayee: the registry is deployed before
        // AgentPay exists, so it cannot know AgentPay's address.
        if (payee == address(this) || payee == address(token)) revert InvalidPayee(payee);
        uint256 day = _currentDay();
        uint256 spent = _spentPerDay[payer][day];
        // N4: compare against the SATURATED remaining cap, never `spent +
        // amount`. Under Solidity 0.8 checked math, `spent + amount`
        // panics 0x11 when the payer already spent today and `amount` is
        // huge (the first audit's "overflow impossible" claim was wrong:
        // it held only for spent == 0). Saturating also covers L2: if the
        // cap was lowered below an already-spent amount, remaining is 0
        // instead of underflowing on dailyCap - spent.
        uint256 remaining = dailyCap > spent ? dailyCap - spent : 0;
        if (amount > remaining) {
            revert OverDailyCap(payer, amount, remaining);
        }
        // Safe: the check above guarantees spent + amount <= dailyCap.
        _spentPerDay[payer][day] = spent + amount;
        _payments[key] = Payment({payer: payer, payee: payee, amount: amount, paidAt: uint64(block.timestamp)});
    }

    /// @dev Payer-keyed payment slot (M1): one slot per (payer, orderId),
    ///      so an attacker cannot squat another payer's orderId and two
    ///      payers reusing an invoice number never collide.
    ///      N8 — stated plainly: a DIFFERENT payer CAN pay the same
    ///      orderId / invoice (e.g. INV-104) in full, from their own funds,
    ///      and `checkPayment` will say ok for them. The global invariant
    ///      "INV-104 payable once, by anyone" does NOT exist on-chain any
    ///      more — each payer's payment is independent, keyed by
    ///      (payer, orderId). If the product ever wants one global payment
    ///      per invoice, that must be enforced off-chain (or by a new
    ///      contract); it cannot be read back from this one.
    function _paymentKey(address payer, bytes32 orderId) internal pure returns (bytes32) {
        return keccak256(abi.encode(payer, orderId));
    }

    // ---- views the UI / demo uses ----

    /// @notice Dry-run a payment without reverting. Returns (true, "") when
    ///         the payment would succeed, else (false, reason). The demo's
    ///         rejection paths (unknown payee, over-cap, duplicate) are shown
    ///         from this, since a reverted tx cannot emit a block event.
    /// @dev N1/N2: reason order mirrors `pay()`'s execution order
    ///      (_checkAndRecord, then the token transferFrom): paused -> zero
    ///      amount -> duplicate orderId -> unknown payee -> invalid payee
    ///      (N1: payee is this contract or the token) -> over daily cap
    ///      (N4: saturated remaining, never `spent + amount`) ->
    ///      insufficient allowance -> insufficient balance. A preview that
    ///      says ok must be payable: zero allowance or balance would make
    ///      `pay()` revert at transferFrom.
    function checkPayment(address payer, string calldata payeeName, uint256 amount, bytes32 orderId)
        external
        view
        returns (bool ok, string memory reason)
    {
        if (paused) return (false, "paused");
        if (amount == 0) return (false, "zero amount");
        if (_payments[_paymentKey(payer, orderId)].payer != address(0)) return (false, "duplicate orderId");
        (address payee, bool registered) = registry.resolvePayee(payeeName);
        if (!registered) return (false, "unknown payee");
        if (payee == address(this) || payee == address(token)) return (false, "invalid payee");
        uint256 spent = _spentPerDay[payer][_currentDay()];
        uint256 remaining = dailyCap > spent ? dailyCap - spent : 0;
        if (amount > remaining) return (false, "over daily cap");
        if (token.allowance(payer, address(this)) < amount) return (false, "insufficient allowance");
        if (token.balanceOf(payer) < amount) return (false, "insufficient balance");
        return (true, "");
    }

    /// @notice Dry-run the gasless path: checkPayment's checks PLUS the
    ///         auth-window checks PLUS the payer's token balance. It does
    ///         NOT verify the signature itself (that is server-side
    ///         ecrecover work, done by the relayer before broadcast).
    /// @param validAfter/validBefore The window the signed authorization
    ///        claims. Reasons: "authorization not yet valid" when
    ///        validAfter >= block.timestamp; "authorization expired" when
    ///        validBefore < block.timestamp; "insufficient balance" when
    ///        the payer's token balance is below the amount.
    /// @dev N2: reason order MIRRORS `_payWithAuthorization` exactly —
    ///      paused (whenNotPaused modifier) -> authorization expired ->
    ///      authorization not yet valid -> zero amount -> duplicate
    ///      orderId -> unknown payee -> invalid payee (N1) -> over daily
    ///      cap (N4: saturated remaining) -> insufficient balance. The
    ///      expiry checks come FIRST because `_payWithAuthorization`
    ///      checks them before `_checkAndRecord`. There is deliberately
    ///      NO allowance branch here: the gasless path needs no approval
    ///      (the token pulls via the payer's EIP-3009 signature, not an
    ///      allowance), so a payer with zero allowance still previews ok.
    function checkAuthorization(
        address payer,
        string calldata payeeName,
        uint256 amount,
        bytes32 orderId,
        uint256 validAfter,
        uint256 validBefore
    ) external view returns (bool ok, string memory reason) {
        if (paused) return (false, "paused");
        if (validBefore < block.timestamp) return (false, "authorization expired");
        if (validAfter >= block.timestamp) return (false, "authorization not yet valid");
        if (amount == 0) return (false, "zero amount");
        if (_payments[_paymentKey(payer, orderId)].payer != address(0)) return (false, "duplicate orderId");
        (address payee, bool registered) = registry.resolvePayee(payeeName);
        if (!registered) return (false, "unknown payee");
        if (payee == address(this) || payee == address(token)) return (false, "invalid payee");
        uint256 spent = _spentPerDay[payer][_currentDay()];
        uint256 remaining = dailyCap > spent ? dailyCap - spent : 0;
        if (amount > remaining) return (false, "over daily cap");
        if (token.balanceOf(payer) < amount) return (false, "insufficient balance");
        return (true, "");
    }

    /// @notice The EIP-3009 nonce a payer must sign to pay `orderId` to
    ///         `payee`. Binds the resolved payee address (M2): a signature
    ///         for one payee cannot be submitted for another.
    function authorizationNonce(bytes32 orderId, address payee) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), orderId, payee));
    }

    /// @notice Quote fingerprint. The UI MUST build orderIds so that
    ///         intentHash(payer, orderId, payee, amount) matches the approved
    ///         quote; any tampered payee or amount changes the hash and the
    ///         receipt will not match. Uses abi.encode (NOT encodePacked).
    function intentHash(address payer, bytes32 orderId, address payee, uint256 amount)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(payer, orderId, payee, amount));
    }

    function paymentOf(address payer, bytes32 orderId) external view returns (Payment memory) {
        return _payments[_paymentKey(payer, orderId)];
    }

    function isPaid(address payer, bytes32 orderId) external view returns (bool) {
        return _payments[_paymentKey(payer, orderId)].payer != address(0);
    }

    function spentToday(address payer) external view returns (uint256) {
        return _spentPerDay[payer][_currentDay()];
    }

    function remainingCap(address payer) external view returns (uint256) {
        uint256 spent = _spentPerDay[payer][_currentDay()];
        return spent >= dailyCap ? 0 : dailyCap - spent;
    }

    function currentDay() external view returns (uint256) {
        return _currentDay();
    }

    function _currentDay() internal view returns (uint256) {
        return block.timestamp / 1 days;
    }

    // ---- owner controls (no fund movement) ----

    function setDailyCap(uint256 newCap) external onlyOwner {
        if (newCap == 0) revert ZeroAmount();
        emit DailyCapSet(dailyCap, newCap);
        dailyCap = newCap;
    }

    function setRegistry(PayeeRegistry newRegistry) external onlyOwner {
        if (address(newRegistry) == address(0)) revert ZeroAddress();
        // M3: the new registry must be a real contract owned by the caller
        // — pointing at an EOA, a wrong contract, or someone else's
        // registry would brick or hijack all future payments.
        // N3 (multisig path): a registry owned by the caller is accepted,
        // and so is one whose owner has PROPOSED the caller as pending
        // owner via the registry's 2-step transfer. That is the
        // multisig-owned registry path: the multisig calls
        // registry.transferOwnership(agentPayOwner), then the AgentPay
        // owner calls setRegistry; the AgentPay owner should then call
        // registry.acceptOwnership() (they are the pending owner) to
        // actually administer the registry afterwards. A multisig-owned
        // registry with NO such proposal is still rejected.
        require(address(newRegistry).code.length > 0, "AgentPay: registry has no code");
        require(
            newRegistry.owner() == msg.sender || newRegistry.pendingOwner() == msg.sender,
            "AgentPay: registry owner mismatch"
        );
        emit RegistrySet(address(registry), address(newRegistry));
        registry = newRegistry;
    }

    function pause() external onlyOwner {
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    /// @notice Propose a new owner (step 1 of 2). Does NOT transfer
    ///         ownership yet; the proposed owner must call acceptOwnership().
    /// @dev N6: transferring AgentPay ownership WITHOUT the registry
    ///      leaves the new owner unable to register payees — the registry
    ///      is a separate contract with its own owner. The new owner must
    ///      either have the registry's ownership transferred to them too,
    ///      or deploy their own registry and point AgentPay at it with
    ///      setRegistry (which accepts a registry they own, or one whose
    ///      pendingOwner is them — see setRegistry).
    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        pendingOwner = newOwner;
        emit OwnershipTransferProposed(owner, newOwner);
    }

    /// @notice Cancel a pending ownership proposal (N6). Only the current
    ///         owner may cancel; the proposed owner cannot cancel their
    ///         own proposal, and cancelling does not move ownership.
    ///         Reverts when no proposal is pending.
    function cancelOwnershipTransfer() external onlyOwner {
        address cancelled = pendingOwner;
        if (cancelled == address(0)) revert NoPendingTransfer();
        pendingOwner = address(0);
        emit OwnershipTransferCancelled(owner, cancelled);
    }

    /// @notice Accept a proposed ownership transfer (step 2 of 2). Only
    ///         the pending owner may call this.
    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner(msg.sender);
        address previousOwner = owner;
        owner = pendingOwner;
        pendingOwner = address(0);
        emit OwnershipTransferred(previousOwner, owner);
    }

    // ---- internal token helpers (tUSD8 returns bool; enforce it) ----

    function _safeTransferFrom(address from, address to, uint256 amount) private {
        if (!token.transferFrom(from, to, amount)) revert TransferFailed();
    }

    function _safeTransfer(address to, uint256 amount) private {
        if (!token.transfer(to, amount)) revert TransferFailed();
    }
}
