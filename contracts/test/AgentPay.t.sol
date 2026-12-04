// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test, Vm, console} from "forge-std/Test.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {AgentPay, IERC20} from "../src/AgentPay.sol";
import {MockTUSD8} from "./MockTUSD8.sol";

/// @notice Unit tests for AgentPay against the local MockTUSD8 (no fork).
contract AgentPayTest is Test {
    PayeeRegistry registry;
    MockTUSD8 token;
    AgentPay agentPay;

    uint256 constant DAILY_CAP = 1000e6; // 1000 tUSD8
    uint256 payerKey = 0xA11CE;
    address payer;
    address relayer = makeAddr("relayer");
    address acme = makeAddr("acme");
    address beta = makeAddr("beta");

    bytes32 order1 = keccak256("INV-104");
    bytes32 order2 = keccak256("INV-105");
    bytes32 order3 = keccak256("INV-106");

    // Declared locally (same signature as AgentPay's) for vm.expectEmit.
    event PaymentExecuted(
        bytes32 indexed orderId, address indexed payer, address indexed payee, uint256 amount, bytes32 intentHash
    );

    function setUp() public {
        payer = vm.addr(payerKey);
        registry = new PayeeRegistry();
        token = new MockTUSD8();
        agentPay = new AgentPay(IERC20(address(token)), registry, DAILY_CAP);
        registry.registerPayee("Acme Supplies", acme);
        registry.registerPayee("Beta Corp", beta);
        token.mint(payer, 100_000e6);
        vm.prank(payer);
        token.approve(address(agentPay), type(uint256).max);
    }

    // ---- standard pay ----

    function test_paySuccess() public {
        // The token Transfer log is emitted before PaymentExecuted, so
        // expectEmit (next-log) cannot be used here; record all logs and
        // find the PaymentExecuted log from AgentPay instead.
        vm.recordLogs();
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 250e6);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 sig = keccak256("PaymentExecuted(bytes32,address,address,uint256,bytes32)");
        bool found;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == address(agentPay) && logs[i].topics[0] == sig) {
                found = true;
                assertEq(logs[i].topics[1], order1);
                assertEq(address(uint160(uint256(logs[i].topics[2]))), payer);
                assertEq(address(uint160(uint256(logs[i].topics[3]))), acme);
                (uint256 amt, bytes32 ih) = abi.decode(logs[i].data, (uint256, bytes32));
                assertEq(amt, 250e6);
                assertEq(ih, agentPay.intentHash(payer, order1, 250e6));
            }
        }
        assertTrue(found, "PaymentExecuted not emitted");
        assertEq(token.balanceOf(acme), 250e6);
        assertEq(token.balanceOf(address(agentPay)), 0); // never holds funds
        assertTrue(agentPay.isPaid(order1));
        assertEq(agentPay.spentToday(payer), 250e6);
        assertEq(agentPay.remainingCap(payer), 750e6);
        AgentPay.Payment memory p = agentPay.paymentOf(order1);
        assertEq(p.payer, payer);
        assertEq(p.payee, acme);
        assertEq(p.amount, 250e6);
    }

    function test_payUnknownPayeeReverts() public {
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.UnknownPayee.selector, "Totally Legit Ltd"));
        agentPay.pay(order1, "Totally Legit Ltd", 50e6);
        assertEq(token.balanceOf(payer), 100_000e6); // no funds moved
    }

    function test_payOverCapReverts() public {
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 600e6);
        vm.prank(payer);
        vm.expectRevert(
            abi.encodeWithSelector(AgentPay.OverDailyCap.selector, payer, 500e6, 400e6)
        );
        agentPay.pay(order2, "Acme Supplies", 500e6);
    }

    function test_payExactlyAtCapSucceeds() public {
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 1000e6);
        assertEq(agentPay.remainingCap(payer), 0);
    }

    function test_payDuplicateOrderIdReverts() public {
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 250e6);
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.AlreadyPaid.selector, order1));
        agentPay.pay(order1, "Beta Corp", 10e6);
    }

    function test_payZeroAmountReverts() public {
        vm.prank(payer);
        vm.expectRevert(AgentPay.ZeroAmount.selector);
        agentPay.pay(order1, "Acme Supplies", 0);
    }

    function test_payRevokedPayeeReverts() public {
        registry.revokePayee("Acme Supplies");
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.UnknownPayee.selector, "Acme Supplies"));
        agentPay.pay(order1, "Acme Supplies", 10e6);
    }

    function test_capResetsDaily() public {
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 1000e6);
        assertEq(agentPay.remainingCap(payer), 0);
        vm.warp(block.timestamp + 1 days);
        assertEq(agentPay.remainingCap(payer), 1000e6);
        assertEq(agentPay.spentToday(payer), 0);
        vm.prank(payer);
        agentPay.pay(order2, "Acme Supplies", 1000e6);
        assertTrue(agentPay.isPaid(order2));
    }

    function test_capResetsAtUtcMidnightBoundary() public {
        // Warp to just before midnight UTC, spend, then cross midnight.
        vm.warp(1 days - 1);
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 1000e6);
        vm.warp(1 days);
        assertEq(agentPay.remainingCap(payer), 1000e6);
    }

    // ---- checkPayment (demo rejection reasons, no revert) ----

    function test_checkPaymentReasons() public {
        (bool ok, string memory reason) = agentPay.checkPayment(payer, "Acme Supplies", 250e6, order1);
        assertTrue(ok);
        assertEq(reason, "");
        (, reason) = agentPay.checkPayment(payer, "Totally Legit Ltd", 50e6, order1);
        assertEq(reason, "unknown payee");
        (, reason) = agentPay.checkPayment(payer, "Acme Supplies", 1001e6, order1);
        assertEq(reason, "over daily cap");
        (, reason) = agentPay.checkPayment(payer, "Acme Supplies", 0, order1);
        assertEq(reason, "zero amount");
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 250e6);
        (, reason) = agentPay.checkPayment(payer, "Acme Supplies", 10e6, order1);
        assertEq(reason, "duplicate orderId");
    }

    // ---- gasless payWithAuthorization ----

    function _signAuth(bytes32 orderId, uint256 amount, uint256 validAfter, uint256 validBefore)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        bytes32 structHash = keccak256(
            abi.encode(
                token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(),
                payer,
                address(agentPay),
                amount,
                validAfter,
                validBefore,
                agentPay.authorizationNonce(orderId)
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
        return vm.sign(payerKey, digest);
    }

    function test_payWithAuthorizationSuccess() public {
        uint256 validAfter = block.timestamp - 1; // real tUSD8 is strict: validAfter < now
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, 250e6, validAfter, validBefore);
        vm.prank(relayer); // anyone may relay; payer needs no gas
        agentPay.payWithAuthorization(order1, "Acme Supplies", payer, 250e6, validAfter, validBefore, v, r, s);
        assertEq(token.balanceOf(acme), 250e6);
        assertEq(token.balanceOf(address(agentPay)), 0);
        assertTrue(agentPay.isPaid(order1));
        assertEq(agentPay.spentToday(payer), 250e6);
    }

    function test_payWithAuthorizationReplayFails() public {
        uint256 validAfter = block.timestamp - 1; // real tUSD8 is strict: validAfter < now
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, 250e6, validAfter, validBefore);
        vm.prank(relayer);
        agentPay.payWithAuthorization(order1, "Acme Supplies", payer, 250e6, validAfter, validBefore, v, r, s);
        // Same authorization submitted a second time must fail.
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.AlreadyPaid.selector, order1));
        agentPay.payWithAuthorization(order1, "Acme Supplies", payer, 250e6, validAfter, validBefore, v, r, s);
    }

    function test_payWithAuthorizationExpiredFails() public {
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

    function test_payWithAuthorizationValidAfterNowFails() public {
        // Boundary, verified against the real token on the fork: the
        // deployed FiatTokenV2 rejects validAfter == block.timestamp.
        uint256 validAfter = block.timestamp;
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, 250e6, validAfter, validBefore);
        vm.prank(relayer);
        vm.expectRevert(
            abi.encodeWithSelector(AgentPay.AuthorizationNotYetValid.selector, validAfter, block.timestamp)
        );
        agentPay.payWithAuthorization(order1, "Acme Supplies", payer, 250e6, validAfter, validBefore, v, r, s);
    }

    function test_payWithAuthorizationNotYetValidFails() public {
        uint256 validAfter = block.timestamp + 3600;
        uint256 validBefore = block.timestamp + 7200;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, 250e6, validAfter, validBefore);
        vm.prank(relayer);
        vm.expectRevert(
            abi.encodeWithSelector(AgentPay.AuthorizationNotYetValid.selector, validAfter, block.timestamp)
        );
        agentPay.payWithAuthorization(order1, "Acme Supplies", payer, 250e6, validAfter, validBefore, v, r, s);
    }

    function test_payWithAuthorizationUnknownPayeeFails() public {
        uint256 validAfter = block.timestamp - 1; // real tUSD8 is strict: validAfter < now
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, 250e6, validAfter, validBefore);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.UnknownPayee.selector, "Totally Legit Ltd"));
        agentPay.payWithAuthorization(order1, "Totally Legit Ltd", payer, 250e6, validAfter, validBefore, v, r, s);
    }

    function test_payWithAuthorizationOverCapFails() public {
        uint256 validAfter = block.timestamp - 1; // real tUSD8 is strict: validAfter < now
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, 1001e6, validAfter, validBefore);
        vm.prank(relayer);
        vm.expectRevert(
            abi.encodeWithSelector(AgentPay.OverDailyCap.selector, payer, 1001e6, 1000e6)
        );
        agentPay.payWithAuthorization(order1, "Acme Supplies", payer, 1001e6, validAfter, validBefore, v, r, s);
    }

    function test_payWithAuthorizationNonceBoundToOrderId() public {
        // A signature made for order1 cannot pay order2: the token's nonce
        // (authorizationNonce) differs, so receiveWithAuthorization reverts.
        uint256 validAfter = block.timestamp - 1; // real tUSD8 is strict: validAfter < now
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, 250e6, validAfter, validBefore);
        vm.prank(relayer);
        vm.expectRevert("MockTUSD8: bad signature");
        agentPay.payWithAuthorization(order2, "Acme Supplies", payer, 250e6, validAfter, validBefore, v, r, s);
    }

    // ---- owner controls ----

    function test_pauseBlocksPayAndUnpauseRestores() public {
        agentPay.pause();
        assertTrue(agentPay.paused());
        (bool ok, string memory reason) = agentPay.checkPayment(payer, "Acme Supplies", 10e6, order1);
        assertFalse(ok);
        assertEq(reason, "paused");
        vm.prank(payer);
        vm.expectRevert(AgentPay.ContractPaused.selector);
        agentPay.pay(order1, "Acme Supplies", 10e6);
        agentPay.unpause();
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 10e6);
        assertTrue(agentPay.isPaid(order1));
    }

    function test_setDailyCap() public {
        agentPay.setDailyCap(500e6);
        assertEq(agentPay.dailyCap(), 500e6);
        vm.prank(payer);
        vm.expectRevert(
            abi.encodeWithSelector(AgentPay.OverDailyCap.selector, payer, 600e6, 500e6)
        );
        agentPay.pay(order1, "Acme Supplies", 600e6);
    }

    function test_onlyOwnerCanSetCap() public {
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.NotOwner.selector, relayer));
        agentPay.setDailyCap(1);
    }

    function test_onlyOwnerCanPause() public {
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.NotOwner.selector, relayer));
        agentPay.pause();
    }

    function test_setRegistrySwapsPayeeSource() public {
        PayeeRegistry registry2 = new PayeeRegistry();
        registry2.registerPayee("Gamma LLC", beta);
        agentPay.setRegistry(registry2);
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.UnknownPayee.selector, "Acme Supplies"));
        agentPay.pay(order1, "Acme Supplies", 10e6);
        vm.prank(payer);
        agentPay.pay(order1, "Gamma LLC", 10e6);
        assertEq(token.balanceOf(beta), 10e6);
    }

    function test_authorizationNonceIsOrderBound() public {
        assertEq(agentPay.authorizationNonce(order1), keccak256(abi.encode(address(agentPay), order1)));
        assertTrue(agentPay.authorizationNonce(order1) != agentPay.authorizationNonce(order2));
    }

    function test_intentHashMatchesQuotedPayment() public {
        assertEq(
            agentPay.intentHash(payer, order1, 250e6), keccak256(abi.encode(payer, order1, 250e6))
        );
    }
}
