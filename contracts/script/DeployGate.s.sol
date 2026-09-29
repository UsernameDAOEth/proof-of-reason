// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console} from "forge-std/console.sol";
import {IMetaMorphoV1_1} from "metamorpho-v1.1/interfaces/IMetaMorphoV1_1.sol";

import {ReasonGate} from "../src/ReasonGate.sol";
import {DeployBase} from "./DeployBase.s.sol";

/// @notice Deploys ReasonGate for VAULT through the CREATE2 deployer. On a fresh vault the address
/// is the one DeployVault.s.sol predicted and made allocator. On the existing demo vault (gate v2
/// over the v1 vault) the deployer is the vault owner, so this script grants the new gate the
/// allocator role itself and, when PREVIOUS_GATE is set, revokes the old gate's.
/// Environment: VAULT, optional PREVIOUS_GATE, plus the DeployBase variables.
contract DeployGate is DeployBase {
    error GateAddressMismatch(address deployed, address predicted);
    error Create2Failed();

    function run() external returns (address gate) {
        _checkChain();
        address vault = vm.envAddress("VAULT");
        address deployer = _startBroadcast();
        Config memory c = _config(deployer);

        address predicted = _predictGate(vault, c);
        (bool ok, bytes memory ret) =
            CREATE2_FACTORY.call{gas: GAS_DEPLOY_GATE}(abi.encodePacked(GATE_SALT, _gateInitCode(vault, c)));
        if (!ok || ret.length != 20) revert Create2Failed();
        gate = address(bytes20(ret));
        if (gate != predicted) revert GateAddressMismatch(gate, predicted);

        ReasonGate g = ReasonGate(gate);
        require(g.vault() == vault && g.validator() == c.validator && g.agent() == c.agent, "gate config");
        require(g.morpho() == MORPHO, "gate morpho");
        require(g.owner() == c.gateOwner, "gate owner");
        if (vault.code.length > 0) {
            IMetaMorphoV1_1 v = IMetaMorphoV1_1(vault);
            if (!v.isAllocator(gate)) {
                // Gate v2 over the existing demo vault: the deployer owns the vault, so grant here.
                require(v.owner() == deployer, "gate is not the vault allocator and deployer is not the vault owner");
                v.setIsAllocator{gas: GAS_SET_IS_ALLOCATOR}(gate, true);
            }
            address previous = vm.envOr("PREVIOUS_GATE", address(0));
            if (previous != address(0) && v.isAllocator(previous)) {
                v.setIsAllocator{gas: GAS_SET_IS_ALLOCATOR}(previous, false);
                console.log("PREVIOUS_GATE allocator role revoked", previous);
            }
            vm.stopBroadcast();
            require(v.isAllocator(gate), "gate is not the vault allocator");
        } else {
            vm.stopBroadcast();
            console.log("WARNING: VAULT has no code on this chain; allocator check skipped");
        }

        console.log("GATE", gate);
        console.log("GATE_OWNER", c.gateOwner);
        console.log("VALIDATOR", c.validator);
        console.log("AGENT", c.agent);
    }
}
