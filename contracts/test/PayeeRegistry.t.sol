// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";

contract PayeeRegistryTest is Test {
    PayeeRegistry registry;
    address owner = address(this);
    address acme = makeAddr("acme");
    address other = makeAddr("other");

    function setUp() public {
        registry = new PayeeRegistry();
    }

    function test_registerAndResolve() public {
        registry.registerPayee("Acme Supplies", acme);
        (address got, bool registered) = registry.resolvePayee("Acme Supplies");
        assertEq(got, acme);
        assertTrue(registered);
        assertEq(registry.registeredCount(), 1);
    }

    function test_resolveUnknownReturnsFalse() public {
        (address got, bool registered) = registry.resolvePayee("Totally Legit Ltd");
        assertEq(got, address(0));
        assertFalse(registered);
    }

    function test_reRegisterUpdatesAddress() public {
        registry.registerPayee("Acme Supplies", acme);
        registry.registerPayee("Acme Supplies", other);
        (address got,) = registry.resolvePayee("Acme Supplies");
        assertEq(got, other);
        assertEq(registry.registeredCount(), 1); // no duplicate list entry
    }

    function test_revokeRemovesPayee() public {
        registry.registerPayee("Acme Supplies", acme);
        registry.registerPayee("Beta Corp", other);
        registry.revokePayee("Acme Supplies");
        (, bool registered) = registry.resolvePayee("Acme Supplies");
        assertFalse(registered);
        (address beta,) = registry.resolvePayee("Beta Corp");
        assertEq(beta, other);
        assertEq(registry.registeredCount(), 1);
        string[] memory names = registry.registeredNames();
        assertEq(names.length, 1);
        assertEq(names[0], "Beta Corp");
    }

    function test_revokeUnknownReverts() public {
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.NotRegistered.selector, "Ghost Ltd"));
        registry.revokePayee("Ghost Ltd");
    }

    function test_registerZeroAddressReverts() public {
        vm.expectRevert(PayeeRegistry.ZeroAddress.selector);
        registry.registerPayee("Acme Supplies", address(0));
    }

    function test_registerEmptyNameReverts() public {
        vm.expectRevert(PayeeRegistry.EmptyName.selector);
        registry.registerPayee("", acme);
    }

    function test_onlyOwnerCanRegister() public {
        vm.prank(other);
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.NotOwner.selector, other));
        registry.registerPayee("Acme Supplies", acme);
    }

    function test_onlyOwnerCanRevoke() public {
        registry.registerPayee("Acme Supplies", acme);
        vm.prank(other);
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.NotOwner.selector, other));
        registry.revokePayee("Acme Supplies");
    }

    function test_registeredNamesListsAll() public {
        registry.registerPayee("Acme Supplies", acme);
        registry.registerPayee("Beta Corp", other);
        string[] memory names = registry.registeredNames();
        assertEq(names.length, 2);
        assertEq(names[0], "Acme Supplies");
        assertEq(names[1], "Beta Corp");
    }

    function test_nameHashMatchesKeccak() public {
        assertEq(registry.nameHash("Acme Supplies"), keccak256(bytes("Acme Supplies")));
    }
}
