// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {PayeeRegistry} from "./PayeeRegistry.sol";

/// @notice Minimal ERC-20 surface AgentPay needs (tUSD8, 6 decimals).
interface IERC20 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice EIP-3009 signed transfers (tUSD8 implements this, USDC-style).
/// @dev Mirrors the starter kit's Checkout.sol pattern exactly: the signed
///      nonce is authorizationNonce(orderId), binding the signature to one
///      order so a relayer cannot reuse it for a different order.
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
///      amount within the payer's remaining daily cap, and each orderId
///      payable exactly once. `PaymentExecuted` is the audit record.
///
///      Rejection paths: blocks are signalled by custom errors (a revert
///      rolls back any event, so a "blocked" event cannot be emitted from a
///      reverted call). The UI/demo should call `checkPayment()` first — it
///      returns the same reason strings without reverting:
///        "unknown payee" | "over daily cap" | "duplicate orderId"
///        | "zero amount" | "paused"
///      Custom errors: UnknownPayee, OverDailyCap, AlreadyPaid,
///      AuthorizationExpired, AuthorizationNotYetValid, ContractPaused, ZeroAmount.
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
///      - Order IDs must be unguessable: the UI MUST build them as
///        keccak256(abi.encode(payer, orderId, amount)) — see `intentHash()`.
///        A guessable sequential orderId would let anyone front-run/mark an
///        order paid. `intentHash` is emitted in PaymentExecuted so the UI
///        can prove the executed payment matches the approved quote.
contract AgentPay {
    IERC20 public immutable token;
    PayeeRegistry public registry;
    address public owner;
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

    error NotOwner(address caller);
    error ZeroAddress();
    error ZeroAmount();
    error AlreadyPaid(bytes32 orderId);
    error UnknownPayee(string name);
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
    constructor(IERC20 token_, PayeeRegistry registry_, uint256 dailyCap_) {
        if (address(token_) == address(0) || address(registry_) == address(0)) revert ZeroAddress();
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
        emit PaymentExecuted(orderId, msg.sender, payee, amount, intentHash(msg.sender, orderId, amount));
    }

    /// @notice Gasless path: payer signed EIP-3009 ReceiveWithAuthorization
    ///         off-chain; anyone (relayer) submits it. `to` in the signed
    ///         message must be this contract; the signed nonce must be
    ///         authorizationNonce(orderId).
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
        address payee = _checkAndRecord(orderId, auth.from, payeeName, auth.amount);
        _receiveWithAuthorization(orderId, auth);
        _safeTransfer(payee, auth.amount);
        emit PaymentExecuted(orderId, auth.from, payee, auth.amount, intentHash(auth.from, orderId, auth.amount));
    }

    /// @dev Split out of _payWithAuthorization to avoid stack-too-deep.
    function _receiveWithAuthorization(bytes32 orderId, Auth memory auth) private {
        IERC3009(address(token)).receiveWithAuthorization(
            auth.from,
            address(this),
            auth.amount,
            auth.validAfter,
            auth.validBefore,
            authorizationNonce(orderId),
            auth.v,
            auth.r,
            auth.s
        );
    }

    /// @notice Shared checks + recording. Runs BEFORE any token movement.
    /// @dev Reverts UnknownPayee / OverDailyCap / AlreadyPaid / ZeroAmount.
    function _checkAndRecord(bytes32 orderId, address payer, string calldata payeeName, uint256 amount)
        private
        returns (address payee)
    {
        if (amount == 0) revert ZeroAmount();
        if (_payments[orderId].payer != address(0)) revert AlreadyPaid(orderId);
        bool registered;
        (payee, registered) = registry.resolvePayee(payeeName);
        if (!registered) revert UnknownPayee(payeeName);
        uint256 day = _currentDay();
        if (_spentPerDay[payer][day] + amount > dailyCap) {
            revert OverDailyCap(payer, amount, dailyCap - _spentPerDay[payer][day]);
        }
        _spentPerDay[payer][day] += amount;
        _payments[orderId] = Payment({payer: payer, payee: payee, amount: amount, paidAt: uint64(block.timestamp)});
    }

    // ---- views the UI / demo uses ----

    /// @notice Dry-run a payment without reverting. Returns (true, "") when
    ///         the payment would succeed, else (false, reason). The demo's
    ///         rejection paths (unknown payee, over-cap, duplicate) are shown
    ///         from this, since a reverted tx cannot emit a block event.
    function checkPayment(address payer, string calldata payeeName, uint256 amount, bytes32 orderId)
        external
        view
        returns (bool ok, string memory reason)
    {
        if (paused) return (false, "paused");
        if (amount == 0) return (false, "zero amount");
        if (_payments[orderId].payer != address(0)) return (false, "duplicate orderId");
        (, bool registered) = registry.resolvePayee(payeeName);
        if (!registered) return (false, "unknown payee");
        if (_spentPerDay[payer][_currentDay()] + amount > dailyCap) return (false, "over daily cap");
        return (true, "");
    }

    /// @notice The EIP-3009 nonce a payer must sign to pay `orderId`.
    function authorizationNonce(bytes32 orderId) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), orderId));
    }

    /// @notice Quote fingerprint. The UI MUST build orderIds so that
    ///         intentHash(payer, orderId, amount) matches the approved quote;
    ///         any tampered amount changes the hash and the receipt will not
    ///         match. Uses abi.encode (NOT encodePacked).
    function intentHash(address payer, bytes32 orderId, uint256 amount) public pure returns (bytes32) {
        return keccak256(abi.encode(payer, orderId, amount));
    }

    function paymentOf(bytes32 orderId) external view returns (Payment memory) {
        return _payments[orderId];
    }

    function isPaid(bytes32 orderId) external view returns (bool) {
        return _payments[orderId].payer != address(0);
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
        emit DailyCapSet(dailyCap, newCap);
        dailyCap = newCap;
    }

    function setRegistry(PayeeRegistry newRegistry) external onlyOwner {
        if (address(newRegistry) == address(0)) revert ZeroAddress();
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

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    // ---- internal token helpers (tUSD8 returns bool; enforce it) ----

    function _safeTransferFrom(address from, address to, uint256 amount) private {
        if (!token.transferFrom(from, to, amount)) revert TransferFailed();
    }

    function _safeTransfer(address to, uint256 amount) private {
        if (!token.transfer(to, amount)) revert TransferFailed();
    }
}
