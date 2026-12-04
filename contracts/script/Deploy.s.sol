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
        address token = vm.envOr("TOKEN", DEFAULT_TOKEN);
        address existingRegistry = vm.envOr("REGISTRY", address(0));
        uint256 dailyCap = vm.envOr("DAILY_CAP", uint256(1000e6));

        vm.startBroadcast(deployerKey);

        PayeeRegistry registry;
        if (existingRegistry == address(0)) {
            registry = new PayeeRegistry();
            console.log("PayeeRegistry deployed:", address(registry));
        } else {
            registry = PayeeRegistry(existingRegistry);
            console.log("PayeeRegistry reused:", address(registry));
        }

        AgentPay agentPay = new AgentPay(IERC20(token), registry, dailyCap);
        console.log("AgentPay deployed:", address(agentPay));
        console.log("Token (tUSD8):", token);
        console.log("Daily cap (base units):", dailyCap);
        console.log("Owner/deployer:", vm.addr(deployerKey));

        vm.stopBroadcast();
    }
}
