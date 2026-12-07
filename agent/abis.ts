/**
 * PayAgent — contract ABIs.
 *
 * VERIFIED against the real contracts in contracts/src/ (read 2026-12-07):
 * PayeeRegistry.sol + AgentPay.sol, forge build clean, 82/82 tests pass
 * (72 unit + 10 fork; run the suite single-threaded: `forge test -j 1`,
 * because the deploy tests share process env via vm.setEnv).
 * These are the DEPLOYED interfaces, not spec guesses. If the contracts
 * slice redeploys with changes, update this file (and the app, which imports
 * it via the @payagent/agent workspace link).
 *
 * Key facts the UI depends on:
 * - AgentPay.pay(bytes32 orderId, string payeeName, uint256 amount) — the
 *   payee is a NAME, resolved on-chain; the UI never passes an address.
 * - AgentPay.checkPayment(payer, payeeName, amount, orderId) -> (bool, reason)
 *   is the read-only preview. Call it FIRST: blocks are custom errors
 *   (UnknownPayee / OverDailyCap / AlreadyPaid / ...) and a revert rolls
 *   logs back, so there is NO PaymentBlocked event. PaymentExecuted IS real.
 * - Daily cap: dailyCap() + remainingCap(payer) (NOT capRemaining).
 * - EIP-3009: ReceiveWithAuthorization, domain version "2", `to` = AgentPay,
 *   nonce = authorizationNonce(orderId, payee) — the nonce binds the order
 *   AND the resolved payee address, so a signed auth cannot be redirected
 *   to another registered payee (M2). validAfter STRICTLY in the past
 *   (sign now-60; the real tUSD8 rejects validAfter == block.timestamp).
 * - orderId = keccak256(abi.encode(payer, invoiceRef ?? "", payeeName
 *   (lower-cased/trimmed), amount)) — the payee is always a hash input (M4).
 *   intentHash(payer, orderId, payee, amount) =
 *   keccak256(abi.encode(payer, orderId, payee, amount)) — 4 args, payee is
 *   the resolved ADDRESS.
 * - Payments are keyed by payer: paymentOf(payer, orderId) / isPaid(payer,
 *   orderId) — payer first (M1).
 * - checkAuthorization(payer, payeeName, amount, orderId, validAfter,
 *   validBefore) -> (ok, reason) dry-runs the gasless path (expiry,
 *   balance) that checkPayment does not cover (L5). It checks expiry +
 *   balance ONLY — never allowance: the gasless path needs no approval
 *   (the token pulls via the payer's EIP-3009 signature), so a payer
 *   with zero allowance still previews ok. checkPayment (standard path)
 *   DOES check allowance + balance, in execution order.
 * - 2-step ownership on both contracts: pendingOwner() /
 *   transferOwnership() (propose) / acceptOwnership() /
 *   cancelOwnershipTransfer() (owner-only, clears a pending proposal).
 *   A multisig-owned registry can be adopted via setRegistry when the
 *   multisig has proposed the AgentPay owner as pendingOwner (N3).
 */
import { parseAbi } from "viem";

export const PAYEE_REGISTRY_ABI = parseAbi([
  "function registerPayee(string name, address payee)",
  "function revokePayee(string name)",
  "function resolvePayee(string name) view returns (address payee, bool registered)",
  "function payeeOf(bytes32 hash) view returns (address payee, bool registered)",
  "function nameHash(string name) view returns (bytes32)",
  "function registeredNames() view returns (string[] names)",
  "function registeredCount() view returns (uint256)",
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function transferOwnership(address newOwner)",
  "function acceptOwnership()",
  "function cancelOwnershipTransfer()",
  "event PayeeRegistered(string name, address indexed payee)",
  "event PayeeRevoked(string name, address indexed payee)",
  "event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)",
  "event OwnershipTransferProposed(address indexed previousOwner, address indexed newOwner)",
  "event OwnershipTransferCancelled(address indexed owner, address indexed cancelledOwner)",
  "error NotOwner(address caller)",
  "error NoPendingTransfer()",
  // InvalidPayee is an AgentPay error (the registry never emits it); listed
  // here so one ABI decodes reverts from either contract.
  "error InvalidPayee(address payee)",
]);

export const AGENT_PAY_ABI = parseAbi([
  "function pay(bytes32 orderId, string payeeName, uint256 amount)",
  "function payWithAuthorization(bytes32 orderId, string payeeName, address from, uint256 amount, uint256 validAfter, uint256 validBefore, uint8 v, bytes32 r, bytes32 s)",
  "function checkPayment(address payer, string payeeName, uint256 amount, bytes32 orderId) view returns (bool ok, string reason)",
  "function checkAuthorization(address payer, string payeeName, uint256 amount, bytes32 orderId, uint256 validAfter, uint256 validBefore) view returns (bool ok, string reason)",
  "function authorizationNonce(bytes32 orderId, address payee) view returns (bytes32)",
  "function intentHash(address payer, bytes32 orderId, address payee, uint256 amount) view returns (bytes32)",
  "function paymentOf(address payer, bytes32 orderId) view returns (address payer, address payee, uint256 amount, uint64 paidAt)",
  "function isPaid(address payer, bytes32 orderId) view returns (bool)",
  "function spentToday(address payer) view returns (uint256)",
  "function remainingCap(address payer) view returns (uint256)",
  "function currentDay() view returns (uint256)",
  "function dailyCap() view returns (uint256)",
  "function paused() view returns (bool)",
  "function token() view returns (address)",
  "function registry() view returns (address)",
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function setDailyCap(uint256 newCap)",
  "function setRegistry(address newRegistry)",
  "function pause()",
  "function unpause()",
  "function transferOwnership(address newOwner)",
  "function acceptOwnership()",
  "function cancelOwnershipTransfer()",
  "event PaymentExecuted(bytes32 indexed orderId, address indexed payer, address indexed payee, uint256 amount, bytes32 intentHash)",
  "event DailyCapSet(uint256 oldCap, uint256 newCap)",
  "event RegistrySet(address indexed oldRegistry, address indexed newRegistry)",
  "event Paused(address indexed by)",
  "event Unpaused(address indexed by)",
  "event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)",
  "event OwnershipTransferProposed(address indexed previousOwner, address indexed newOwner)",
  "event OwnershipTransferCancelled(address indexed owner, address indexed cancelledOwner)",
  "error NotOwner(address caller)",
  "error NoPendingTransfer()",
  "error ZeroAddress()",
  "error ZeroAmount()",
  "error AlreadyPaid(bytes32 orderId)",
  "error UnknownPayee(string name)",
  "error InvalidPayee(address payee)",
  "error OverDailyCap(address payer, uint256 attempted, uint256 remaining)",
  "error AuthorizationExpired(uint256 validBefore, uint256 now_)",
  "error AuthorizationNotYetValid(uint256 validAfter, uint256 now_)",
  "error ContractPaused()",
  "error Reentrancy()",
  "error TransferFailed()",
]);

export const ERC20_ABI = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transferFrom(address from, address to, uint256 amount) returns (bool)",
  "function nonces(address owner) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
]);
