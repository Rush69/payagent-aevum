// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script, console} from "forge-std/Script.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {AgentPay, IERC20} from "../src/AgentPay.sol";

/// @notice Deploy PayeeRegistry + AgentPay.
/// @dev Usage — local anvil fork (anvil default account #0, test key only):
///   anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --port 8556 --chain-id 44005
///   export PRIVATE_KEY=<anvil-account-0-key-from-the-anvil-log>
///   (verify it first: `cast wallet address --private-key <key>` must print
///   0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266; never trust it from memory)
///   forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8556 --broadcast --legacy
///  Testnet (only with Rico's FRESH test-only wallet, after the Discord
///  faucet claim ~Tue 8 Dec; never a main wallet, never a real key in code):
///   forge script script/Deploy.s.sol --rpc-url https://rpc-test.qday.info --broadcast --legacy
///  Optional env overrides:
///   TOKEN        tUSD8 address (default 0x456569838f1d43009A91ebA4263147Afd7233483)
///   REGISTRY     existing PayeeRegistry address (default: deploy a new one)
///   DAILY_CAP    per-payer daily cap in base units (default 1000e6 = 1000 tUSD8)
contract Deploy is Script {
    address constant DEFAULT_TOKEN = 0x456569838f1d43009A91ebA4263147Afd7233483;

    function run() external {
        uint256 deployerKey = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(deployerKey);
        address token = vm.envOr("TOKEN", DEFAULT_TOKEN);
        address existingRegistry = vm.envOr("REGISTRY", address(0));
        uint256 dailyCap = vm.envOr("DAILY_CAP", uint256(1000e6));

        // N5: validate TOKEN + DAILY_CAP like the registry (L4) — a typo'd
        // TOKEN would deploy fine and make every payment revert at the
        // token call, and DAILY_CAP=0 would make every payment revert
        // OverDailyCap. Fail before any broadcast, not after.
        require(token.code.length > 0, "Deploy: TOKEN has no code");
        require(dailyCap != 0, "Deploy: DAILY_CAP is zero");

        PayeeRegistry registry;
        if (existingRegistry == address(0)) {
            vm.startBroadcast(deployerKey);
            registry = new PayeeRegistry();
            console.log("PayeeRegistry deployed:", address(registry));
        } else {
            // L4: validate the reused registry BEFORE deploying AgentPay
            // against it — a typo'd address (EOA / wrong contract) would
            // make every payment revert at resolvePayee, and a registry
            // owned by another key would leave the deployer unable to
            // register payees (split ownership).
            // N3 (multisig path): a registry owned by the deployer is
            // accepted, and so is one whose owner has PROPOSED the
            // deployer as pending owner via the registry's 2-step
            // transfer — a multisig-owned registry can be reused without
            // first handing ownership to an EOA. The deployer should
            // then call registry.acceptOwnership() to administer it.
            require(existingRegistry.code.length > 0, "Deploy: REGISTRY has no code");
            registry = PayeeRegistry(existingRegistry);
            require(
                registry.owner() == deployer || registry.pendingOwner() == deployer,
                "Deploy: REGISTRY owner is not the deployer"
            );
            uint256 count = registry.registeredCount(); // probe: must succeed
            console.log("PayeeRegistry reused:", address(registry));
            console.log("Registered payees:", count);
            vm.startBroadcast(deployerKey);
        }

        AgentPay agentPay = new AgentPay(IERC20(token), registry, dailyCap);
        console.log("AgentPay deployed:", address(agentPay));
        console.log("Token (tUSD8):", token);
        console.log("Daily cap (base units):", dailyCap);
        console.log("Owner/deployer:", vm.addr(deployerKey));

        vm.stopBroadcast();
    }
}
