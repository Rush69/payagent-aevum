// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {AgentPay, IERC20} from "../src/AgentPay.sol";

/// @notice Real-token surface of tUSD8 used by the fork tests.
interface IRealTUSD8 {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function decimals() external view returns (uint8);
    function name() external view returns (string memory);
}

/// @notice Fork tests against the REAL tUSD8 on a local anvil fork of
///         Aevum Testnet (chain 44005). Requires the fork running first:
///           anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --port 8556 --chain-id 44005
///         then: forge test --match-contract AgentPayForkTest
///         (rpc endpoint "aevum_fork" in foundry.toml points at :8556).
///         If the fork is down these tests fail — that is intentional: they
///         must never silently fall back to a mock. No mock is used here.
/// @dev Funding uses forge's `deal` cheatcode, which writes the payer's
///      tUSD8 balance directly in fork storage (no faucet, no real funds).
contract AgentPayForkTest is Test {
    address constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;

    PayeeRegistry registry;
    AgentPay agentPay;

    uint256 constant DAILY_CAP = 1000e6;
    // Anvil default account #1 (test key only, never a real wallet).
    // Key as printed in THIS anvil's log — verify with
    // `cast wallet address --private-key <key>` before trusting it.
    uint256 payerKey = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d;
    address payer = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;
    address relayer = makeAddr("relayer");
    address acme = makeAddr("acme");
    address beta = makeAddr("beta");

    bytes32 order1 = keccak256("INV-104");
    bytes32 order2 = keccak256("INV-105");

    bytes32 constant RECEIVE_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

    function setUp() public {
        vm.createSelectFork("aevum_fork");
        assertEq(vm.addr(payerKey), payer, "anvil acct #1 key mismatch");
        registry = new PayeeRegistry();
        agentPay = new AgentPay(IERC20(TUSD8), registry, DAILY_CAP);
        registry.registerPayee("Acme Supplies", acme);
        // Fund the payer with real tUSD8 in fork storage.
        deal(TUSD8, payer, 100_000e6);
        assertEq(IRealTUSD8(TUSD8).balanceOf(payer), 100_000e6);
        vm.prank(payer);
        // approve() via the real token: call through IERC20-like ABI.
        (bool ok,) = TUSD8.call(
            abi.encodeWithSignature("approve(address,uint256)", address(agentPay), type(uint256).max)
        );
        require(ok, "approve failed");
    }

    function test_forkTokenIsRealTUSD8() public view {
        assertEq(IRealTUSD8(TUSD8).name(), "tUSD8");
        assertEq(IRealTUSD8(TUSD8).decimals(), 6);
        // DOMAIN_SEPARATOR verified live 2026-12-04 against
        // EIP712Domain("tUSD8","2",44005,token).
        assertEq(
            IRealTUSD8(TUSD8).DOMAIN_SEPARATOR(),
            0x7838e6c46f8f9874236c9747d9896552a03d22c7c3e701b198879de2cb658022
        );
    }

    function test_forkPaySuccess() public {
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 250e6);
        assertEq(IRealTUSD8(TUSD8).balanceOf(acme), 250e6);
        assertEq(IRealTUSD8(TUSD8).balanceOf(address(agentPay)), 0);
        assertTrue(agentPay.isPaid(payer, order1));
        assertEq(agentPay.spentToday(payer), 250e6);
    }

    function test_forkPayUnknownPayeeReverts() public {
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.UnknownPayee.selector, "Totally Legit Ltd"));
        agentPay.pay(order1, "Totally Legit Ltd", 50e6);
    }

    function test_forkPayOverCapReverts() public {
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 600e6);
        vm.prank(payer);
        vm.expectRevert(
            abi.encodeWithSelector(AgentPay.OverDailyCap.selector, payer, 500e6, 400e6)
        );
        agentPay.pay(order2, "Acme Supplies", 500e6);
    }

    function test_forkPayDuplicateReverts() public {
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 250e6);
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.AlreadyPaid.selector, order1));
        agentPay.pay(order1, "Acme Supplies", 250e6);
    }

    function _signAuth(bytes32 orderId, uint256 amount, uint256 validAfter, uint256 validBefore)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        bytes32 structHash = keccak256(
            abi.encode(
                RECEIVE_WITH_AUTHORIZATION_TYPEHASH,
                payer,
                address(agentPay),
                amount,
                validAfter,
                validBefore,
                agentPay.authorizationNonce(orderId, acme)
            )
        );
        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", IRealTUSD8(TUSD8).DOMAIN_SEPARATOR(), structHash)
        );
        return vm.sign(payerKey, digest);
    }

    function test_forkPayWithAuthorizationSuccess() public {
        // NOTE: the deployed FiatTokenV2 implementation rejects
        // validAfter == block.timestamp (strict <), so the window must
        // start in the past. See README "EIP-3009 window quirk".
        uint256 validAfter = block.timestamp - 1;
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, 250e6, validAfter, validBefore);
        assertFalse(IRealTUSD8(TUSD8).authorizationState(payer, agentPay.authorizationNonce(order1, acme)));
        vm.prank(relayer);
        agentPay.payWithAuthorization(order1, "Acme Supplies", payer, 250e6, validAfter, validBefore, v, r, s);
        assertEq(IRealTUSD8(TUSD8).balanceOf(acme), 250e6);
        assertTrue(IRealTUSD8(TUSD8).authorizationState(payer, agentPay.authorizationNonce(order1, acme)));
        assertTrue(agentPay.isPaid(payer, order1));
    }

    function test_forkPayWithAuthorizationPayeeRedirectFails() public {
        // M2 against the REAL token: a signature for Acme Supplies,
        // submitted with payeeName "Beta Corp", must revert at the token
        // (nonce binds the resolved payee) and move no funds.
        registry.registerPayee("Beta Corp", beta);
        uint256 validAfter = block.timestamp - 1;
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, 250e6, validAfter, validBefore);
        vm.prank(relayer);
        vm.expectRevert();
        agentPay.payWithAuthorization(order1, "Beta Corp", payer, 250e6, validAfter, validBefore, v, r, s);
        assertEq(IRealTUSD8(TUSD8).balanceOf(beta), 0);
        assertEq(IRealTUSD8(TUSD8).balanceOf(acme), 0);
        assertFalse(agentPay.isPaid(payer, order1));
    }

    function test_forkPayWithAuthorizationReplayFails() public {
        uint256 validAfter = block.timestamp - 1;
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, 250e6, validAfter, validBefore);
        vm.prank(relayer);
        agentPay.payWithAuthorization(order1, "Acme Supplies", payer, 250e6, validAfter, validBefore, v, r, s);
        // Same authorization twice: the order is already paid, and the
        // token nonce is consumed — either way the second submit reverts.
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.AlreadyPaid.selector, order1));
        agentPay.payWithAuthorization(order1, "Acme Supplies", payer, 250e6, validAfter, validBefore, v, r, s);
    }

    function test_forkPayWithAuthorizationExpiredFails() public {
        uint256 validAfter = block.timestamp;
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, 250e6, validAfter, validBefore);
        vm.warp(validBefore + 1);
        vm.prank(relayer);
        vm.expectRevert(
            abi.encodeWithSelector(AgentPay.AuthorizationExpired.selector, validBefore, block.timestamp)
        );
        agentPay.payWithAuthorization(order1, "Acme Supplies", payer, 250e6, validAfter, validBefore, v, r, s);
    }

    function test_forkCapResetsDaily() public {
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 1000e6);
        vm.warp(block.timestamp + 1 days);
        vm.prank(payer);
        agentPay.pay(order2, "Acme Supplies", 1000e6);
        assertTrue(agentPay.isPaid(payer, order2));
    }
}
