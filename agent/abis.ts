/**
 * PayAgent — contract ABIs.
 *
 * VERIFIED against the real contracts in contracts/src/ (read 2026-12-04):
 * PayeeRegistry.sol + AgentPay.sol, forge build clean, 45/45 tests pass.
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
 *   nonce = authorizationNonce(orderId), validAfter STRICTLY in the past
 *   (sign now-60; the real tUSD8 rejects validAfter == block.timestamp).
 * - orderId must be unguessable: keccak256(abi.encode(payer, invoiceRef, amount)).
 *   intentHash(payer, orderId, amount) = keccak256(abi.encode(payer, orderId, amount)).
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
  "function transferOwnership(address newOwner)",
  "event PayeeRegistered(string name, address indexed payee)",
  "event PayeeRevoked(string name, address indexed payee)",
  "event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)",
]);

export const AGENT_PAY_ABI = parseAbi([
  "function pay(bytes32 orderId, string payeeName, uint256 amount)",
  "function payWithAuthorization(bytes32 orderId, string payeeName, address from, uint256 amount, uint256 validAfter, uint256 validBefore, uint8 v, bytes32 r, bytes32 s)",
  "function checkPayment(address payer, string payeeName, uint256 amount, bytes32 orderId) view returns (bool ok, string reason)",
  "function authorizationNonce(bytes32 orderId) view returns (bytes32)",
  "function intentHash(address payer, bytes32 orderId, uint256 amount) view returns (bytes32)",
  "function paymentOf(bytes32 orderId) view returns (address payer, address payee, uint256 amount, uint64 paidAt)",
  "function isPaid(bytes32 orderId) view returns (bool)",
  "function spentToday(address payer) view returns (uint256)",
  "function remainingCap(address payer) view returns (uint256)",
  "function currentDay() view returns (uint256)",
  "function dailyCap() view returns (uint256)",
  "function paused() view returns (bool)",
  "function token() view returns (address)",
  "function registry() view returns (address)",
  "function owner() view returns (address)",
  "function setDailyCap(uint256 newCap)",
  "function setRegistry(address newRegistry)",
  "function pause()",
  "function unpause()",
  "function transferOwnership(address newOwner)",
  "event PaymentExecuted(bytes32 indexed orderId, address indexed payer, address indexed payee, uint256 amount, bytes32 intentHash)",
  "event DailyCapSet(uint256 oldCap, uint256 newCap)",
  "event RegistrySet(address indexed oldRegistry, address indexed newRegistry)",
  "event Paused(address indexed by)",
  "event Unpaused(address indexed by)",
  "event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)",
  "error NotOwner(address caller)",
  "error ZeroAddress()",
  "error ZeroAmount()",
  "error AlreadyPaid(bytes32 orderId)",
  "error UnknownPayee(string name)",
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
