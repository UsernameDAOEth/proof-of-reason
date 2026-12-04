// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";

import {ReasonGate} from "../src/ReasonGate.sol";
import {VerdictRule} from "../src/VerdictRule.sol";
import {MockMorpho, MockVault} from "./ReasonGate.t.sol";

/// @notice The demo's three takes against a v2 gate, as the calldata scripts/demo-check.ts sends.
/// @dev test/fixtures/demo-execute-v2.json is rendered by scripts/test/demo-vector.ts: the Worker,
/// in process, signs a PASS, a FAIL and a WAIT under domain version 2, and the demo script's own v2
/// ABI, which is written by hand, encodes `execute` for each. Here that calldata is sent, byte for
/// byte, to the compiled gate at the address the verdicts were signed for. If the script's ABI, the
/// Worker's signature or the gate drift apart, one of these fails. scripts/test/demo-check.test.ts
/// fails if the file is not what the renderer gives today.
contract DemoVectorTest is Test {
    uint8 internal constant PASS = 1;
    uint8 internal constant WAIT = 2;
    uint8 internal constant KIND_WITHDRAWABLE = 2;

    string internal json;
    address internal gate;
    address internal vault;
    address internal morpho;
    address internal agent;

    function setUp() public {
        json = vm.readFile("test/fixtures/demo-execute-v2.json");
        assertEq(vm.parseJsonString(json, ".ruleset"), "REASON-R1");
        assertEq(vm.parseJsonString(json, ".domainVersion"), "2");

        vm.chainId(vm.parseJsonUint(json, ".chainId"));
        gate = vm.parseJsonAddress(json, ".gate");
        vault = vm.parseJsonAddress(json, ".vault");
        morpho = vm.parseJsonAddress(json, ".morpho");
        agent = vm.parseJsonAddress(json, ".agent");

        deployCodeTo("ReasonGate.t.sol:MockVault", vault);
        deployCodeTo("ReasonGate.t.sol:MockMorpho", morpho);
        _setMarket(".markets[0]");
        _setMarket(".markets[1]");

        // The one selector the live gate allowlists: MetaMorpho V1.1 reallocate.
        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = bytes4(keccak256("reallocate(((address,address,address,address,uint256),uint256)[])"));
        deployCodeTo(
            "ReasonGate.sol:ReasonGate",
            abi.encode(
                vm.parseJsonAddress(json, ".owner"),
                vault,
                morpho,
                vm.parseJsonAddress(json, ".validator"),
                agent,
                selectors
            ),
            gate
        );

        // The validator read at head - 2. The agent executes at the head, inside the 60 block bound.
        vm.roll(vm.parseJsonUint(json, ".head"));
    }

    function _setMarket(string memory path) internal {
        MockMorpho(morpho).set(
            vm.parseJsonBytes32(json, string.concat(path, ".id")),
            uint128(vm.parseJsonUint(json, string.concat(path, ".totalSupplyAssets"))),
            uint128(vm.parseJsonUint(json, string.concat(path, ".totalBorrowAssets")))
        );
    }

    function _send(string memory path) internal returns (bool ok, bytes memory ret) {
        bytes memory data = vm.parseJsonBytes(json, path);
        vm.prank(agent);
        (ok, ret) = gate.call(data);
    }

    function _selector(bytes memory data) internal pure returns (bytes4 selector) {
        // The first four bytes, read as the high bytes of the first word of the payload.
        assembly {
            selector := mload(add(data, 0x20))
        }
    }

    function _premise(string memory take) internal view returns (VerdictRule.Premise memory p) {
        p.subject = vm.parseJsonBytes32(json, string.concat(take, ".premises[0].subject"));
        p.kind = uint8(vm.parseJsonUint(json, string.concat(take, ".premises[0].kind")));
        p.lo = vm.parseJsonUint(json, string.concat(take, ".premises[0].lo"));
        p.hi = vm.parseJsonUint(json, string.concat(take, ".premises[0].hi"));
    }

    /// @dev What the gate reads for market B, the destination of the PASS and of the FAIL.
    function _withdrawableB() internal view returns (uint256) {
        return vm.parseJsonUint(json, ".markets[1].totalSupplyAssets")
            - vm.parseJsonUint(json, ".markets[1].totalBorrowAssets");
    }

    function test_theDemoSpeaksTheGatesOwnExecute() public view {
        assertEq(_selector(vm.parseJsonBytes(json, ".pass.calldata")), ReasonGate.execute.selector);
        assertEq(_selector(vm.parseJsonBytes(json, ".fail.calldata")), ReasonGate.execute.selector);
        assertEq(_selector(vm.parseJsonBytes(json, ".wait.calldata")), ReasonGate.execute.selector);
        assertEq(
            _selector(vm.parseJsonBytes(json, ".wait.calldataWithOwnerOverride")), ReasonGate.execute.selector
        );
    }

    function test_pass_executes_andTheChainReadsThePremiseItself() public {
        bytes32 intentHash = vm.parseJsonBytes32(json, ".pass.intentHash");
        VerdictRule.Premise memory p = _premise(".pass");
        assertEq(p.kind, KIND_WITHDRAWABLE);
        assertEq(p.subject, vm.parseJsonBytes32(json, ".markets[1].id"));

        vm.expectEmit(true, true, false, true, gate);
        emit ReasonGate.PremiseHeld(intentHash, p.subject, KIND_WITHDRAWABLE, _withdrawableB());
        vm.expectEmit(true, false, false, true, gate);
        emit ReasonGate.Executed(intentHash, PASS, vm.parseJsonBytes32(json, ".pass.receiptHash"), false);
        (bool ok,) = _send(".pass.calldata");
        assertTrue(ok);

        assertEq(MockVault(vault).calls(), 1);
        assertEq(MockVault(vault).lastCaller(), gate);
        assertEq(MockVault(vault).lastData(), vm.parseJsonBytes(json, ".pass.data"));

        // The verdict is spent: the same calldata cannot run twice.
        (bool again, bytes memory ret) = _send(".pass.calldata");
        assertFalse(again);
        assertEq(_selector(ret), ReasonGate.NonceUsed.selector);
    }

    function test_pass_previewPremises_isWhatExecuteThenReads() public view {
        VerdictRule.Premise[] memory premises = new VerdictRule.Premise[](1);
        premises[0] = _premise(".pass");
        (bool heldAll, uint256[] memory observed) = ReasonGate(gate).previewPremises(premises);
        assertTrue(heldAll);
        assertEq(observed.length, 1);
        assertEq(observed[0], _withdrawableB());
    }

    function test_pass_isRefusedOnceTheChainRefutesThePremise() public {
        // Market B is drained to below the signed floor between the check and the execution.
        VerdictRule.Premise memory p = _premise(".pass");
        uint128 supply = uint128(vm.parseJsonUint(json, ".markets[1].totalSupplyAssets"));
        MockMorpho(morpho).set(p.subject, supply, supply);

        VerdictRule.Premise[] memory premises = new VerdictRule.Premise[](1);
        premises[0] = p;
        (bool heldAll, uint256[] memory observed) = ReasonGate(gate).previewPremises(premises);
        assertFalse(heldAll);
        assertEq(observed[0], 0);

        (bool ok, bytes memory ret) = _send(".pass.calldata");
        assertFalse(ok);
        assertEq(
            ret, abi.encodeWithSelector(VerdictRule.PremiseRefuted.selector, p.subject, p.kind, uint256(0), p.lo, p.hi)
        );
        assertEq(MockVault(vault).calls(), 0);
    }

    function test_fail_isRefuted() public {
        (bool ok, bytes memory ret) = _send(".fail.calldata");
        assertFalse(ok);
        assertEq(
            ret,
            abi.encodeWithSelector(
                ReasonGate.Refuted.selector,
                vm.parseJsonBytes32(json, ".fail.intentHash"),
                vm.parseJsonBytes32(json, ".fail.receiptHash")
            )
        );
        assertEq(MockVault(vault).calls(), 0);
    }

    function test_wait_needsTheOwner_andExecutesWithTheOverrideTheDemoSigns() public {
        bytes32 intentHash = vm.parseJsonBytes32(json, ".wait.intentHash");

        (bool ok, bytes memory ret) = _send(".wait.calldata");
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(ReasonGate.OverrideNotAuthorized.selector, intentHash));
        assertEq(MockVault(vault).calls(), 0);

        vm.expectEmit(true, false, false, true, gate);
        emit ReasonGate.Executed(intentHash, WAIT, vm.parseJsonBytes32(json, ".wait.receiptHash"), true);
        (ok,) = _send(".wait.calldataWithOwnerOverride");
        assertTrue(ok);
        assertEq(MockVault(vault).calls(), 1);
        assertEq(MockVault(vault).lastData(), vm.parseJsonBytes(json, ".wait.data"));
    }
}
