// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test, Vm, console} from "forge-std/Test.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {AgentPay, IERC20} from "../src/AgentPay.sol";
import {MockTUSD8} from "./MockTUSD8.sol";
import {Deploy} from "../script/Deploy.s.sol";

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
    address other = makeAddr("other");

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
                assertEq(ih, agentPay.intentHash(payer, order1, acme, 250e6));
            }
        }
        assertTrue(found, "PaymentExecuted not emitted");
        assertEq(token.balanceOf(acme), 250e6);
        assertEq(token.balanceOf(address(agentPay)), 0); // never holds funds
        assertTrue(agentPay.isPaid(payer, order1));
        assertEq(agentPay.spentToday(payer), 250e6);
        assertEq(agentPay.remainingCap(payer), 750e6);
        AgentPay.Payment memory p = agentPay.paymentOf(payer, order1);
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
        assertTrue(agentPay.isPaid(payer, order2));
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

    function _signAuth(bytes32 orderId, address payee, uint256 amount, uint256 validAfter, uint256 validBefore)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        return _signAuthWithNonce(agentPay.authorizationNonce(orderId, payee), amount, validAfter, validBefore);
    }

    function _signAuthWithNonce(bytes32 nonce, uint256 amount, uint256 validAfter, uint256 validBefore)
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
                nonce
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
        return vm.sign(payerKey, digest);
    }

    function test_payWithAuthorizationSuccess() public {
        uint256 validAfter = block.timestamp - 1; // real tUSD8 is strict: validAfter < now
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, acme, 250e6, validAfter, validBefore);
        vm.prank(relayer); // anyone may relay; payer needs no gas
        agentPay.payWithAuthorization(order1, "Acme Supplies", payer, 250e6, validAfter, validBefore, v, r, s);
        assertEq(token.balanceOf(acme), 250e6);
        assertEq(token.balanceOf(address(agentPay)), 0);
        assertTrue(agentPay.isPaid(payer, order1));
        assertEq(agentPay.spentToday(payer), 250e6);
    }

    function test_payWithAuthorizationReplayFails() public {
        uint256 validAfter = block.timestamp - 1; // real tUSD8 is strict: validAfter < now
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, acme, 250e6, validAfter, validBefore);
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
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, acme, 250e6, validAfter, validBefore);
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
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, acme, 250e6, validAfter, validBefore);
        vm.prank(relayer);
        vm.expectRevert(
            abi.encodeWithSelector(AgentPay.AuthorizationNotYetValid.selector, validAfter, block.timestamp)
        );
        agentPay.payWithAuthorization(order1, "Acme Supplies", payer, 250e6, validAfter, validBefore, v, r, s);
    }

    function test_payWithAuthorizationNotYetValidFails() public {
        uint256 validAfter = block.timestamp + 3600;
        uint256 validBefore = block.timestamp + 7200;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, acme, 250e6, validAfter, validBefore);
        vm.prank(relayer);
        vm.expectRevert(
            abi.encodeWithSelector(AgentPay.AuthorizationNotYetValid.selector, validAfter, block.timestamp)
        );
        agentPay.payWithAuthorization(order1, "Acme Supplies", payer, 250e6, validAfter, validBefore, v, r, s);
    }

    function test_payWithAuthorizationUnknownPayeeFails() public {
        uint256 validAfter = block.timestamp - 1; // real tUSD8 is strict: validAfter < now
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, acme, 250e6, validAfter, validBefore);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.UnknownPayee.selector, "Totally Legit Ltd"));
        agentPay.payWithAuthorization(order1, "Totally Legit Ltd", payer, 250e6, validAfter, validBefore, v, r, s);
    }

    function test_payWithAuthorizationOverCapFails() public {
        uint256 validAfter = block.timestamp - 1; // real tUSD8 is strict: validAfter < now
        uint256 validBefore = block.timestamp + 3600;
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, acme, 1001e6, validAfter, validBefore);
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
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, acme, 250e6, validAfter, validBefore);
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
        assertTrue(agentPay.isPaid(payer, order1));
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
        assertEq(
            agentPay.authorizationNonce(order1, acme), keccak256(abi.encode(address(agentPay), order1, acme))
        );
        assertTrue(agentPay.authorizationNonce(order1, acme) != agentPay.authorizationNonce(order2, acme));
        // M2: the nonce also binds the payee — same order, different payee.
        assertTrue(agentPay.authorizationNonce(order1, acme) != agentPay.authorizationNonce(order1, beta));
    }

    function test_intentHashMatchesQuotedPayment() public {
        assertEq(
            agentPay.intentHash(payer, order1, acme, 250e6),
            keccak256(abi.encode(payer, order1, acme, 250e6))
        );
    }

    // M4: the intent hash binds the payee — same payer/order/amount, a
    // different payee gives a different hash.
    function test_intentHashBindsPayee() public {
        assertTrue(
            agentPay.intentHash(payer, order1, acme, 250e6) != agentPay.intentHash(payer, order1, beta, 250e6)
        );
    }

    // ---- M1: payments keyed by payer (orderId squat closed) ----

    function test_orderIdSquatByOtherPayerDoesNotBlockVictim() public {
        address attacker = makeAddr("attacker");
        token.mint(attacker, 10e6);
        vm.prank(attacker);
        token.approve(address(agentPay), type(uint256).max);
        // Attacker squats the victim's orderId with a dust payment (1 base
        // unit) from their OWN address.
        vm.prank(attacker);
        agentPay.pay(order1, "Acme Supplies", 1);
        assertTrue(agentPay.isPaid(attacker, order1));
        assertFalse(agentPay.isPaid(payer, order1));
        // The victim's own checkPayment still says ok for that orderId...
        (bool ok,) = agentPay.checkPayment(payer, "Acme Supplies", 250e6, order1);
        assertTrue(ok);
        // ...and the victim's payment with the same orderId succeeds.
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 250e6);
        assertTrue(agentPay.isPaid(payer, order1));
        assertEq(token.balanceOf(acme), 250e6 + 1);
    }

    function test_sameOrderIdDifferentPayersDoNotCollide() public {
        token.mint(other, 10_000e6);
        vm.prank(other);
        token.approve(address(agentPay), type(uint256).max);
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 250e6);
        vm.prank(other);
        agentPay.pay(order1, "Beta Corp", 100e6);
        assertEq(token.balanceOf(acme), 250e6);
        assertEq(token.balanceOf(beta), 100e6);
        assertTrue(agentPay.isPaid(payer, order1));
        assertTrue(agentPay.isPaid(other, order1));
        AgentPay.Payment memory p = agentPay.paymentOf(other, order1);
        assertEq(p.payer, other);
        assertEq(p.payee, beta);
        assertEq(p.amount, 100e6);
        // Same payer + same orderId still reverts (duplicate, not collision).
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.AlreadyPaid.selector, order1));
        agentPay.pay(order1, "Acme Supplies", 1);
    }

    // ---- M2: nonce binds the payee ----

    function test_payWithAuthorizationPayeeRedirectReverts() public {
        uint256 validAfter = block.timestamp - 1;
        uint256 validBefore = block.timestamp + 3600;
        // Signature authorizes payment to Acme Supplies ONLY.
        (uint8 v, bytes32 r, bytes32 s) = _signAuth(order1, acme, 250e6, validAfter, validBefore);
        // Relayer swaps the payee name to Beta Corp: the nonce no longer
        // matches the signature, so the token call reverts.
        vm.prank(relayer);
        vm.expectRevert("MockTUSD8: bad signature");
        agentPay.payWithAuthorization(order1, "Beta Corp", payer, 250e6, validAfter, validBefore, v, r, s);
        assertFalse(agentPay.isPaid(payer, order1));
        assertEq(token.balanceOf(beta), 0);
        assertEq(token.balanceOf(acme), 0);
    }

    // ---- M3 (code half): 2-step ownership, guarded setters ----

    function test_transferOwnershipTwoStep() public {
        address newOwner = makeAddr("newOwner");
        agentPay.transferOwnership(newOwner);
        // Proposing does NOT transfer: old owner still owns and can act.
        assertEq(agentPay.owner(), address(this));
        assertEq(agentPay.pendingOwner(), newOwner);
        agentPay.setDailyCap(900e6);
        assertEq(agentPay.dailyCap(), 900e6);
        // Anyone other than the pending owner cannot accept.
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.NotOwner.selector, relayer));
        agentPay.acceptOwnership();
        // Pending owner accepts; ownership moves and pending clears.
        vm.prank(newOwner);
        agentPay.acceptOwnership();
        assertEq(agentPay.owner(), newOwner);
        assertEq(agentPay.pendingOwner(), address(0));
        // Old owner can no longer act.
        vm.expectRevert(abi.encodeWithSelector(AgentPay.NotOwner.selector, address(this)));
        agentPay.setDailyCap(800e6);
    }

    function test_transferOwnershipZeroAddressReverts() public {
        vm.expectRevert(AgentPay.ZeroAddress.selector);
        agentPay.transferOwnership(address(0));
    }

    function test_onlyOwnerCanProposeTransfer() public {
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.NotOwner.selector, relayer));
        agentPay.transferOwnership(other);
    }

    function test_setDailyCapZeroReverts() public {
        vm.expectRevert(AgentPay.ZeroAmount.selector);
        agentPay.setDailyCap(0);
    }

    function test_setRegistryRequiresCode() public {
        address eoa = makeAddr("eoa");
        vm.expectRevert("AgentPay: registry has no code");
        agentPay.setRegistry(PayeeRegistry(eoa));
    }

    function test_setRegistryRequiresCallerOwnedRegistry() public {
        // Registry owned by `other`, not by this contract (AgentPay owner).
        vm.prank(other);
        PayeeRegistry foreign = new PayeeRegistry();
        vm.expectRevert("AgentPay: registry owner mismatch");
        agentPay.setRegistry(foreign);
    }

    // ---- L2: OverDailyCap saturates when cap < spent ----

    function test_overDailyCapAfterCapLoweredBelowSpent() public {
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 900e6);
        agentPay.setDailyCap(500e6); // now below the 900 already spent
        vm.prank(payer);
        // Old code: dailyCap - spent underflows -> panic 0x11. Fixed code:
        // remaining saturates to 0 in OverDailyCap.
        vm.expectRevert(
            abi.encodeWithSelector(AgentPay.OverDailyCap.selector, payer, 10e6, 0)
        );
        agentPay.pay(order2, "Acme Supplies", 10e6);
    }

    // ---- L3: payee must not be AgentPay or the token itself ----

    function test_payToAgentPayItselfReverts() public {
        registry.registerPayee("AgentPay Itself", address(agentPay));
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.InvalidPayee.selector, address(agentPay)));
        agentPay.pay(order1, "AgentPay Itself", 10e6);
        assertEq(token.balanceOf(payer), 100_000e6); // no funds moved
    }

    function test_payToTokenItselfReverts() public {
        registry.registerPayee("Token Itself", address(token));
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.InvalidPayee.selector, address(token)));
        agentPay.pay(order1, "Token Itself", 10e6);
    }

    // ---- L5: checkAuthorization dry-runs the gasless path ----

    function test_checkAuthorizationOk() public {
        (bool ok, string memory reason) =
            agentPay.checkAuthorization(payer, "Acme Supplies", 250e6, order1, block.timestamp - 1, block.timestamp + 3600);
        assertTrue(ok);
        assertEq(reason, "");
    }

    function test_checkAuthorizationReasons() public {
        // Warp off timestamp 1 so block.timestamp - 2 does not underflow.
        vm.warp(1_000_000);
        // Not yet valid: validAfter == now (strict < required).
        (, string memory reason) = agentPay.checkAuthorization(
            payer, "Acme Supplies", 250e6, order1, block.timestamp, block.timestamp + 3600
        );
        assertEq(reason, "authorization not yet valid");
        // Expired: validBefore already past.
        (, reason) = agentPay.checkAuthorization(
            payer, "Acme Supplies", 250e6, order1, block.timestamp - 2, block.timestamp - 1
        );
        assertEq(reason, "authorization expired");
        // Insufficient balance: an unfunded payer.
        address poor = makeAddr("poor");
        (, reason) = agentPay.checkAuthorization(
            poor, "Acme Supplies", 250e6, order1, block.timestamp - 1, block.timestamp + 3600
        );
        assertEq(reason, "insufficient balance");
        // Mirrors checkPayment: unknown payee / over cap / duplicate.
        (, reason) = agentPay.checkAuthorization(
            payer, "Totally Legit Ltd", 50e6, order1, block.timestamp - 1, block.timestamp + 3600
        );
        assertEq(reason, "unknown payee");
        (, reason) = agentPay.checkAuthorization(
            payer, "Acme Supplies", 1001e6, order1, block.timestamp - 1, block.timestamp + 3600
        );
        assertEq(reason, "over daily cap");
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 250e6);
        (, reason) = agentPay.checkAuthorization(
            payer, "Acme Supplies", 10e6, order1, block.timestamp - 1, block.timestamp + 3600
        );
        assertEq(reason, "duplicate orderId");
    }

    function test_checkAuthorizationPaused() public {
        agentPay.pause();
        (bool ok, string memory reason) = agentPay.checkAuthorization(
            payer, "Acme Supplies", 250e6, order1, block.timestamp - 1, block.timestamp + 3600
        );
        assertFalse(ok);
        assertEq(reason, "paused");
    }

    // ---- L4: Deploy script REGISTRY reuse validation ----
    // @dev These run the Deploy script contract in-test (vm.setEnv +
    //      startBroadcast on the local test EVM — no fork, no live net).
    //      The deployer key below is the well-known PUBLIC anvil default
    //      account #0 test key (printed by anvil on every start, same as
    //      the fork test's anvil #1 key); never a real key.
    // @dev PARALLEL-SAFETY: vm.setEnv writes to the SHARED process
    //      environment, and forge runs test functions on several threads
    //      by default — so two deploy tests racing can read each other's
    //      TOKEN/REGISTRY/DAILY_CAP and fail with the WRONG revert
    //      (seen: "REGISTRY has no code" inside a test expecting a
    //      DAILY_CAP revert). This is a test-harness race, not a contract
    //      bug; the suite is deterministic single-threaded. Run the full
    //      suite as `forge test -j 1` (verified 82/82, 5/5 runs).

    uint256 constant ANVIL_DEPLOYER_KEY = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f3ff80;

    function _setDeployEnv(address registry_) internal {
        vm.setEnv("PRIVATE_KEY", vm.toString(bytes32(ANVIL_DEPLOYER_KEY)));
        vm.setEnv("REGISTRY", vm.toString(registry_));
        // N5: the constructor + script now require TOKEN to have code and
        // DAILY_CAP != 0. The default tUSD8 address has no code on this
        // local EVM, so point the script at a mock token instead.
        MockTUSD8 mockToken = new MockTUSD8();
        vm.setEnv("TOKEN", vm.toString(address(mockToken)));
        vm.setEnv("DAILY_CAP", vm.toString(uint256(1000e6)));
    }

    function test_deployReuseRejectsAddressWithoutCode() public {
        _setDeployEnv(makeAddr("eoa"));
        Deploy deploy = new Deploy();
        vm.expectRevert("Deploy: REGISTRY has no code");
        deploy.run();
    }

    function test_deployReuseRejectsForeignOwnedRegistry() public {
        vm.prank(other);
        PayeeRegistry foreign = new PayeeRegistry();
        _setDeployEnv(address(foreign));
        Deploy deploy = new Deploy();
        vm.expectRevert("Deploy: REGISTRY owner is not the deployer");
        deploy.run();
    }

    function test_deployReuseAcceptsDeployerOwnedRegistry() public {
        address deployer = vm.addr(ANVIL_DEPLOYER_KEY);
        vm.prank(deployer);
        PayeeRegistry own = new PayeeRegistry();
        _setDeployEnv(address(own));
        vm.deal(deployer, 100 ether);
        Deploy deploy = new Deploy();
        deploy.run(); // must not revert
    }

    function test_deployFreshRegistrySucceeds() public {
        _setDeployEnv(address(0));
        vm.deal(vm.addr(ANVIL_DEPLOYER_KEY), 100 ether);
        Deploy deploy = new Deploy();
        deploy.run(); // must not revert; deploys a fresh registry + AgentPay
    }

    // ---- Round 2 (re-audit 2026-12-07): contracts N1–N6 ----

    // N1: both views must say "invalid payee" for a payee that IS
    // AgentPay or the token — pay() itself reverts InvalidPayee.
    function test_checkPaymentInvalidPayee() public {
        registry.registerPayee("Self", address(agentPay));
        registry.registerPayee("Token Itself", address(token));
        (bool ok, string memory reason) = agentPay.checkPayment(payer, "Self", 10e6, order1);
        assertFalse(ok);
        assertEq(reason, "invalid payee");
        (ok, reason) = agentPay.checkPayment(payer, "Token Itself", 10e6, order1);
        assertFalse(ok);
        assertEq(reason, "invalid payee");
        (ok, reason) = agentPay.checkAuthorization(
            payer, "Self", 10e6, order1, block.timestamp - 1, block.timestamp + 3600
        );
        assertFalse(ok);
        assertEq(reason, "invalid payee");
        (ok, reason) = agentPay.checkAuthorization(
            payer, "Token Itself", 10e6, order1, block.timestamp - 1, block.timestamp + 3600
        );
        assertFalse(ok);
        assertEq(reason, "invalid payee");
    }

    // N2: checkPayment (standard path) must catch missing approval and
    // missing balance — pay() would revert at transferFrom without them.
    function test_checkPaymentAllowanceAndBalance() public {
        address noApproval = makeAddr("noApproval");
        token.mint(noApproval, 500e6); // funded, but never approved
        (, string memory reason) = agentPay.checkPayment(noApproval, "Acme Supplies", 250e6, order1);
        assertEq(reason, "insufficient allowance");
        address noBalance = makeAddr("noBalance");
        vm.prank(noBalance);
        token.approve(address(agentPay), type(uint256).max); // approved, unfunded
        (, reason) = agentPay.checkPayment(noBalance, "Acme Supplies", 250e6, order1);
        assertEq(reason, "insufficient balance");
    }

    // N2: checkAuthorization must mirror _payWithAuthorization's order —
    // expiry BEFORE duplicate (execution reverts AuthorizationExpired
    // before ever reaching _checkAndRecord).
    function test_checkAuthorizationExpiryBeatsDuplicate() public {
        // Warp off timestamp 1 so block.timestamp - 2 does not underflow.
        vm.warp(1_000_000);
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 250e6);
        (, string memory reason) = agentPay.checkAuthorization(
            payer, "Acme Supplies", 10e6, order1, block.timestamp - 2, block.timestamp - 1
        );
        assertEq(reason, "authorization expired");
        (, reason) = agentPay.checkAuthorization(
            payer, "Acme Supplies", 10e6, order1, block.timestamp, block.timestamp + 3600
        );
        assertEq(reason, "authorization not yet valid");
        // With a valid window the duplicate is still reported.
        (, reason) = agentPay.checkAuthorization(
            payer, "Acme Supplies", 10e6, order1, block.timestamp - 1, block.timestamp + 3600
        );
        assertEq(reason, "duplicate orderId");
    }

    // N2: the gasless path needs NO allowance — a funded payer who never
    // approved must still preview ok via checkAuthorization.
    function test_checkAuthorizationNeedsNoAllowance() public {
        address noApproval = makeAddr("noApproval");
        token.mint(noApproval, 500e6); // funded, never approved
        (bool ok, string memory reason) = agentPay.checkAuthorization(
            noApproval, "Acme Supplies", 250e6, order1, block.timestamp - 1, block.timestamp + 3600
        );
        assertTrue(ok);
        assertEq(reason, "");
        // ...while the same payer fails the standard-path preview.
        (, reason) = agentPay.checkPayment(noApproval, "Acme Supplies", 250e6, order1);
        assertEq(reason, "insufficient allowance");
    }

    // N4: spent + amount must NOT panic 0x11. After spending 250, a
    // type(uint256).max amount must give the clean over-cap path in all
    // three sites (pay, checkPayment, checkAuthorization) — including
    // after the cap is lowered below what was already spent.
    function test_hugeAmountAfterSpendingDoesNotPanic() public {
        vm.prank(payer);
        agentPay.pay(order1, "Acme Supplies", 250e6);
        (, string memory reason) = agentPay.checkPayment(payer, "Acme Supplies", type(uint256).max, order2);
        assertEq(reason, "over daily cap");
        (, reason) = agentPay.checkAuthorization(
            payer, "Acme Supplies", type(uint256).max, order2, block.timestamp - 1, block.timestamp + 3600
        );
        assertEq(reason, "over daily cap");
        vm.prank(payer);
        vm.expectRevert(
            abi.encodeWithSelector(
                AgentPay.OverDailyCap.selector, payer, type(uint256).max, 750e6
            )
        );
        agentPay.pay(order2, "Acme Supplies", type(uint256).max);
        // Cap lowered below spent: remaining saturates to 0, still no panic.
        agentPay.setDailyCap(100e6);
        (, reason) = agentPay.checkPayment(payer, "Acme Supplies", type(uint256).max, order2);
        assertEq(reason, "over daily cap");
        (, reason) = agentPay.checkAuthorization(
            payer, "Acme Supplies", type(uint256).max, order2, block.timestamp - 1, block.timestamp + 3600
        );
        assertEq(reason, "over daily cap");
    }

    // N3: setRegistry accepts a registry whose owner proposed the caller
    // as pending owner (the multisig-owned registry path).
    function test_setRegistryAcceptsPendingOwnerProposal() public {
        vm.prank(other);
        PayeeRegistry msOwned = new PayeeRegistry();
        vm.prank(other);
        msOwned.transferOwnership(address(this)); // multisig proposes us
        agentPay.setRegistry(msOwned); // must not revert
        assertEq(address(agentPay.registry()), address(msOwned));
        // The pending owner can then accept and administer the registry.
        msOwned.acceptOwnership();
        assertEq(msOwned.owner(), address(this));
    }

    // N6: cancelOwnershipTransfer clears the proposal; owner keeps power.
    function test_cancelOwnershipTransfer() public {
        address newOwner = makeAddr("newOwner");
        agentPay.transferOwnership(newOwner);
        assertEq(agentPay.pendingOwner(), newOwner);
        agentPay.cancelOwnershipTransfer();
        assertEq(agentPay.pendingOwner(), address(0));
        assertEq(agentPay.owner(), address(this));
        agentPay.setDailyCap(900e6); // owner still fully empowered
        // Nothing pending: cancelling again reverts.
        vm.expectRevert(AgentPay.NoPendingTransfer.selector);
        agentPay.cancelOwnershipTransfer();
        // Non-owner cannot cancel.
        agentPay.transferOwnership(newOwner);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(AgentPay.NotOwner.selector, relayer));
        agentPay.cancelOwnershipTransfer();
    }

    // N5: constructor defence-in-depth — token must have code, cap != 0.
    function test_constructorRejectsTokenWithoutCode() public {
        vm.expectRevert("AgentPay: token has no code");
        new AgentPay(IERC20(makeAddr("eoa")), registry, DAILY_CAP);
    }

    function test_constructorRejectsZeroDailyCap() public {
        vm.expectRevert(AgentPay.ZeroAmount.selector);
        new AgentPay(IERC20(address(token)), registry, 0);
    }

    // N5: deploy script validates TOKEN + DAILY_CAP before broadcast.
    function test_deployRejectsTokenWithoutCode() public {
        _setDeployEnv(address(0));
        vm.setEnv("TOKEN", vm.toString(makeAddr("eoa")));
        Deploy deploy = new Deploy();
        vm.expectRevert("Deploy: TOKEN has no code");
        deploy.run();
    }

    function test_deployRejectsZeroDailyCap() public {
        _setDeployEnv(address(0));
        vm.setEnv("DAILY_CAP", "0");
        Deploy deploy = new Deploy();
        vm.expectRevert("Deploy: DAILY_CAP is zero");
        deploy.run();
    }

    // N3: deploy script reuses a registry whose owner proposed the
    // deployer as pending owner (multisig-owned registry path).
    function test_deployReuseAcceptsPendingOwnerRegistry() public {
        address deployer = vm.addr(ANVIL_DEPLOYER_KEY);
        vm.prank(other);
        PayeeRegistry msOwned = new PayeeRegistry();
        vm.prank(other);
        msOwned.transferOwnership(deployer); // multisig proposes deployer
        _setDeployEnv(address(msOwned));
        vm.deal(deployer, 100 ether);
        Deploy deploy = new Deploy();
        deploy.run(); // must not revert
    }
}
