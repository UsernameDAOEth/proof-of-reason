// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IVaultV2} from "vault-v2/interfaces/IVaultV2.sol";
import {IERC20 as IVaultV2ERC20} from "vault-v2/interfaces/IERC20.sol";
import {IERC4626 as IVaultV2ERC4626} from "vault-v2/interfaces/IERC4626.sol";
import {IMetaMorphoV1_1Base, MarketAllocation} from "metamorpho-v1.1/interfaces/IMetaMorphoV1_1.sol";
import {Id, Market, MarketParams} from "../lib/metamorpho-v1.1/lib/morpho-blue/src/interfaces/IMorpho.sol";

import {ReasonGate} from "../src/ReasonGate.sol";
import {
    MockKeyedValidator,
    MockQuorumValidator,
    MockRefusingValidator,
    MockRevertingValidator
} from "./mocks/MockValidators.sol";
import {VerdictRule} from "../src/VerdictRule.sol";

/// @dev Morpho Blue stand-in: `market(id)` returns whatever state the test set. Only the two fields
/// the gate reads matter.
contract MockMorpho {
    mapping(bytes32 => Market) internal markets;
    uint256 public reads;

    function set(bytes32 id, uint128 totalSupplyAssets, uint128 totalBorrowAssets) external {
        Market storage m = markets[id];
        m.totalSupplyAssets = totalSupplyAssets;
        m.totalBorrowAssets = totalBorrowAssets;
        m.lastUpdate = uint128(block.timestamp);
    }

    function market(Id id) external view returns (Market memory) {
        return markets[Id.unwrap(id)];
    }
}

/// @dev Records every call. Function signatures mirror the real vault ABIs; the test checks the
/// selectors against the Vault V2 and MetaMorpho V1.1 interfaces.
contract MockVault {
    error MockVaultFailure(uint256 code);

    uint256 public calls;
    bytes public lastData;
    address public lastCaller;
    bool public shouldRevert;
    address public reentryTarget;
    bytes public reentryData;

    function setShouldRevert(bool value) external {
        shouldRevert = value;
    }

    function setReentry(address target, bytes calldata data) external {
        reentryTarget = target;
        reentryData = data;
    }

    function reallocate(MarketAllocation[] calldata) external {
        _record();
    }

    function allocate(address, bytes memory, uint256) external {
        _record();
    }

    function deallocate(address, bytes memory, uint256) external {
        _record();
    }

    function withdraw(uint256, address, address) external returns (uint256) {
        _record();
        return 0;
    }

    function _record() internal {
        if (shouldRevert) revert MockVaultFailure(42);
        if (reentryTarget != address(0)) {
            (bool ok, bytes memory ret) = reentryTarget.call(reentryData);
            if (!ok) {
                assembly ("memory-safe") {
                    revert(add(ret, 0x20), mload(ret))
                }
            }
        }
        calls += 1;
        lastData = msg.data;
        lastCaller = msg.sender;
    }
}

/// @dev ERC-1271 owner, standing in for a Safe: valid when its inner key signed the hash.
contract Mock1271Owner is IERC1271 {
    address public immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function isValidSignature(bytes32 hash, bytes memory signature) external view returns (bytes4) {
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, signature);
        if (err == ECDSA.RecoverError.NoError && recovered == signer) {
            return IERC1271.isValidSignature.selector;
        }
        return 0xffffffff;
    }

    function acceptOwnership(ReasonGate gate) external {
        gate.acceptOwnership();
    }
}

contract ReasonGateTest is Test {
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant INTENT_TYPEHASH =
        keccak256("Intent(address vault,bytes32 dataHash,bytes32 claimsHash,uint256 nonce,uint64 notAfterBlock)");
    bytes32 internal constant TALLY_TYPEHASH = keccak256(
        "Tally(uint8 falseCount,uint8 unverifiableCount,uint8 missingCount,uint8 mismatchCount,uint8 violationCount)"
    );
    bytes32 internal constant VERDICT_TYPEHASH = keccak256(
        "Verdict(bytes32 intentHash,uint8 outcome,uint64 checkedAtBlock,bytes32 receiptHash,Tally tally,bytes32 premisesHash)"
        "Tally(uint8 falseCount,uint8 unverifiableCount,uint8 missingCount,uint8 mismatchCount,uint8 violationCount)"
    );
    bytes32 internal constant OVERRIDE_TYPEHASH = keccak256("Override(bytes32 intentHash)");
    /// keccak256(abi.encode(new Premise[](0))): the hash of no premises.
    bytes32 internal constant EMPTY_PREMISES_HASH = 0x569e75fc77c1a856f6daaf9e69d8a9566ca34aa47f9133711ce065a571af0cfd;
    uint256 internal constant SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    /// Freshness bound default: 60 blocks, about 18 s on Monad.
    uint64 internal constant DEFAULT_MAX_AGE = 60;

    uint8 internal constant PASS = 1;
    uint8 internal constant WAIT = 2;
    uint8 internal constant FAIL = 3;

    struct Call {
        bytes data;
        bytes32 claimsHash;
        uint256 nonce;
        uint64 notAfterBlock;
        uint8 outcome;
        uint64 checkedAtBlock;
        bytes32 receiptHash;
        VerdictRule.Tally tally;
        VerdictRule.Premise[] premises;
    }

    ReasonGate internal gate;
    MockVault internal vault;
    MockMorpho internal morpho;

    /// The fixture market of engine/test/fixtures.ts: supply 1,000,000e6, borrow 800,000e6.
    bytes32 internal constant MARKET = 0xaf8957dd4928705e8b62a61bd6eff57dd7225ea25e90c485c91342a07b90daec;
    uint128 internal constant SUPPLY = 1_000_000e6;
    uint128 internal constant BORROW = 800_000e6;

    uint256 internal ownerKey = 0xA11CE;
    uint256 internal validatorKey = 0xB0B;
    uint256 internal safeSignerKey = 0x5AFE;
    address internal owner;
    address internal validator;
    address internal agent = makeAddr("agent");
    address internal adapter = makeAddr("adapter");

    function setUp() public {
        vm.roll(1_000);
        owner = vm.addr(ownerKey);
        validator = vm.addr(validatorKey);
        vault = new MockVault();
        morpho = new MockMorpho();
        morpho.set(MARKET, SUPPLY, BORROW);
        gate = _deployGate(owner);
    }

    // ---------------------------------------------------------------- helpers

    function _selectors() internal pure returns (bytes4[] memory selectors) {
        selectors = new bytes4[](3);
        selectors[0] = IMetaMorphoV1_1Base.reallocate.selector;
        selectors[1] = IVaultV2.allocate.selector;
        selectors[2] = IVaultV2.deallocate.selector;
    }

    function _deployGate(address gateOwner) internal returns (ReasonGate) {
        return new ReasonGate(gateOwner, address(vault), address(morpho), validator, agent, _selectors());
    }

    /// A tally that derives `outcome`: PASS counts nothing, WAIT one UNVERIFIABLE, FAIL one FALSE.
    /// Anything else (0, 4) gets the PASS tally so the outcome check, not the tally check, fires.
    function _tallyFor(uint8 outcome) internal pure returns (VerdictRule.Tally memory t) {
        if (outcome == WAIT) t.unverifiableCount = 1;
        if (outcome == FAIL) t.falseCount = 1;
    }

    function _noPremises() internal pure returns (VerdictRule.Premise[] memory) {
        return new VerdictRule.Premise[](0);
    }

    /// Utilization 80 percent plus or minus 1 pp in WAD, and a 100,000e6 withdrawable floor.
    function _fixturePremises() internal pure returns (VerdictRule.Premise[] memory p) {
        p = new VerdictRule.Premise[](2);
        p[0] = VerdictRule.Premise({subject: MARKET, kind: 1, lo: 0.79e18, hi: 0.81e18});
        p[1] = VerdictRule.Premise({subject: MARKET, kind: 2, lo: 100_000e6, hi: type(uint256).max});
    }

    function _verdictOf(Call memory c) internal pure returns (VerdictRule.Verdict memory) {
        return VerdictRule.Verdict({
            outcome: c.outcome, checkedAtBlock: c.checkedAtBlock, receiptHash: c.receiptHash, tally: c.tally
        });
    }

    function _tallyHash(VerdictRule.Tally memory t) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(TALLY_TYPEHASH, t.falseCount, t.unverifiableCount, t.missingCount, t.mismatchCount, t.violationCount)
        );
    }

    function _premisesHash(VerdictRule.Premise[] memory p) internal pure returns (bytes32) {
        return keccak256(abi.encode(p));
    }

    function _marketParams() internal pure returns (MarketParams memory) {
        return MarketParams({
            loanToken: address(0x1000),
            collateralToken: address(0x2000),
            oracle: address(0x3000),
            irm: address(0x4000),
            lltv: 0.86e18
        });
    }

    function _allocateData(uint256 assets) internal view returns (bytes memory) {
        return abi.encodeCall(IVaultV2.allocate, (adapter, abi.encode(_marketParams()), assets));
    }

    function _call(uint8 outcome) internal view returns (Call memory c) {
        c = Call({
            data: _allocateData(1_000e6),
            claimsHash: keccak256("claims"),
            nonce: 7,
            notAfterBlock: uint64(block.number + 10),
            outcome: outcome,
            checkedAtBlock: uint64(block.number - 1),
            receiptHash: keccak256("receipt"),
            tally: _tallyFor(outcome),
            premises: _noPremises()
        });
    }

    function _domainSeparator(uint256 chainId, address verifyingContract) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("Proof of Reason"), keccak256("2"), chainId, verifyingContract)
        );
    }

    function _typed(bytes32 domainSeparator, bytes32 structHash) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }

    function _intentHashFor(Call memory c, uint256 chainId, address gateAddr) internal view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(INTENT_TYPEHASH, address(vault), keccak256(c.data), c.claimsHash, c.nonce, c.notAfterBlock)
        );
        return _typed(_domainSeparator(chainId, gateAddr), structHash);
    }

    function _intentHash(Call memory c) internal view returns (bytes32) {
        return _intentHashFor(c, block.chainid, address(gate));
    }

    function _verdictDigestFor(Call memory c, uint256 chainId, address gateAddr) internal view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                VERDICT_TYPEHASH,
                _intentHashFor(c, chainId, gateAddr),
                c.outcome,
                c.checkedAtBlock,
                c.receiptHash,
                _tallyHash(c.tally),
                _premisesHash(c.premises)
            )
        );
        return _typed(_domainSeparator(chainId, gateAddr), structHash);
    }

    function _overrideDigest(Call memory c) internal view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(OVERRIDE_TYPEHASH, _intentHash(c)));
        return _typed(_domainSeparator(block.chainid, address(gate)), structHash);
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _signVerdictFor(uint256 key, Call memory c, uint256 chainId, address gateAddr)
        internal
        view
        returns (bytes memory)
    {
        return _sign(key, _verdictDigestFor(c, chainId, gateAddr));
    }

    function _signVerdict(Call memory c) internal view returns (bytes memory) {
        return _signVerdictFor(validatorKey, c, block.chainid, address(gate));
    }

    function _exec(ReasonGate target, Call memory c, bytes memory validatorSig, bytes memory ownerSig) internal {
        vm.prank(agent);
        target.execute(
            c.data, c.claimsHash, c.nonce, c.notAfterBlock, _verdictOf(c), c.premises, validatorSig, ownerSig
        );
    }

    function _exec(Call memory c, bytes memory validatorSig, bytes memory ownerSig) internal {
        _exec(gate, c, validatorSig, ownerSig);
    }

    // ---------------------------------------------------------------- deployment

    function test_selectorsComeFromVaultAbis() public view {
        assertEq(MockVault.allocate.selector, IVaultV2.allocate.selector);
        assertEq(MockVault.deallocate.selector, IVaultV2.deallocate.selector);
        assertEq(MockVault.reallocate.selector, IMetaMorphoV1_1Base.reallocate.selector);
        assertEq(MockVault.withdraw.selector, IVaultV2ERC4626.withdraw.selector);
        assertTrue(gate.allowedSelector(IVaultV2.allocate.selector));
        assertTrue(gate.allowedSelector(IVaultV2.deallocate.selector));
        assertTrue(gate.allowedSelector(IMetaMorphoV1_1Base.reallocate.selector));
        assertFalse(gate.allowedSelector(IVaultV2ERC4626.withdraw.selector));
        assertFalse(gate.allowedSelector(IVaultV2ERC4626.redeem.selector));
        assertFalse(gate.allowedSelector(IVaultV2ERC20.transfer.selector));
        assertFalse(gate.allowedSelector(IVaultV2.forceDeallocate.selector));
    }

    function test_typehashesMatchBrief() public view {
        assertEq(gate.INTENT_TYPEHASH(), INTENT_TYPEHASH);
        assertEq(gate.VERDICT_TYPEHASH(), VERDICT_TYPEHASH);
        assertEq(gate.TALLY_TYPEHASH(), TALLY_TYPEHASH);
        assertEq(gate.OVERRIDE_TYPEHASH(), OVERRIDE_TYPEHASH);
        assertEq(_premisesHash(_noPremises()), EMPTY_PREMISES_HASH);
    }

    function test_initialState() public view {
        assertEq(gate.owner(), owner);
        assertEq(gate.vault(), address(vault));
        assertEq(gate.morpho(), address(morpho));
        assertEq(gate.validator(), validator);
        assertEq(gate.agent(), agent);
        assertEq(gate.DEFAULT_MAX_AGE_BLOCKS(), DEFAULT_MAX_AGE);
        assertEq(gate.maxAgeBlocks(), DEFAULT_MAX_AGE);
        (, string memory name, string memory version, uint256 chainId, address verifyingContract,,) =
            gate.eip712Domain();
        assertEq(name, "Proof of Reason");
        assertEq(version, "2");
        assertEq(chainId, block.chainid);
        assertEq(verifyingContract, address(gate));
    }

    function test_constructor_rejectsZeroVault() public {
        vm.expectRevert(ReasonGate.ZeroVault.selector);
        new ReasonGate(owner, address(0), address(morpho), validator, agent, _selectors());
    }

    function test_constructor_rejectsZeroMorpho() public {
        vm.expectRevert(ReasonGate.ZeroMorpho.selector);
        new ReasonGate(owner, address(vault), address(0), validator, agent, _selectors());
    }

    // ---------------------------------------------------------------- required cases

    function test_pass_executesAndEmits() public {
        Call memory c = _call(PASS);
        bytes32 intentHash = _intentHash(c);

        bytes memory sig = _signVerdict(c);
        vm.expectEmit(true, false, false, true, address(gate));
        emit ReasonGate.Executed(intentHash, PASS, c.receiptHash, false);
        _exec(c, sig, "");

        assertEq(vault.calls(), 1);
        assertEq(vault.lastData(), c.data);
        assertEq(vault.lastCaller(), address(gate));
        assertTrue(gate.usedNonce(c.nonce));
    }

    function test_pass_reallocateExecutes() public {
        MarketAllocation[] memory allocations = new MarketAllocation[](2);
        allocations[0] = MarketAllocation({marketParams: _marketParams(), assets: 0});
        allocations[1] = MarketAllocation({marketParams: _marketParams(), assets: type(uint256).max});
        Call memory c = _call(PASS);
        c.data = abi.encodeCall(IMetaMorphoV1_1Base.reallocate, (allocations));

        _exec(c, _signVerdict(c), "");
        assertEq(vault.lastData(), c.data);
    }

    function test_fail_revertsRefuted() public {
        Call memory c = _call(FAIL);
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.Refuted.selector, _intentHash(c), c.receiptHash));
        _exec(c, sig, "");
        assertEq(vault.calls(), 0);
    }

    function test_fail_ownerSignatureDoesNotHelp() public {
        Call memory c = _call(FAIL);
        bytes memory ownerSig = _sign(ownerKey, _overrideDigest(c));
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.Refuted.selector, _intentHash(c), c.receiptHash));
        _exec(c, sig, ownerSig);
    }

    function test_wait_withoutOwnerSig_reverts() public {
        Call memory c = _call(WAIT);
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.OverrideNotAuthorized.selector, _intentHash(c)));
        _exec(c, sig, "");
        assertEq(vault.calls(), 0);
    }

    function test_wait_withNonOwnerSig_reverts() public {
        Call memory c = _call(WAIT);
        bytes memory wrongSig = _sign(validatorKey, _overrideDigest(c));
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.OverrideNotAuthorized.selector, _intentHash(c)));
        _exec(c, sig, wrongSig);
    }

    function test_wait_withEoaOwnerSig_executes() public {
        Call memory c = _call(WAIT);
        bytes memory ownerSig = _sign(ownerKey, _overrideDigest(c));

        bytes memory sig = _signVerdict(c);
        vm.expectEmit(true, false, false, true, address(gate));
        emit ReasonGate.Executed(_intentHash(c), WAIT, c.receiptHash, true);
        _exec(c, sig, ownerSig);

        assertEq(vault.calls(), 1);
        assertEq(vault.lastData(), c.data);
    }

    function test_wait_withErc1271OwnerSig_executes() public {
        Mock1271Owner safe = new Mock1271Owner(vm.addr(safeSignerKey));
        vm.prank(owner);
        gate.transferOwnership(address(safe));
        safe.acceptOwnership(gate);
        assertEq(gate.owner(), address(safe));

        Call memory c = _call(WAIT);
        bytes memory safeSig = _sign(safeSignerKey, _overrideDigest(c));

        bytes memory sig = _signVerdict(c);
        vm.expectEmit(true, false, false, true, address(gate));
        emit ReasonGate.Executed(_intentHash(c), WAIT, c.receiptHash, true);
        _exec(c, sig, safeSig);
        assertEq(vault.calls(), 1);
    }

    function test_wait_withErc1271Owner_rejectsFormerEoaOwnerSig() public {
        Mock1271Owner safe = new Mock1271Owner(vm.addr(safeSignerKey));
        vm.prank(owner);
        gate.transferOwnership(address(safe));
        safe.acceptOwnership(gate);

        Call memory c = _call(WAIT);
        bytes memory staleSig = _sign(ownerKey, _overrideDigest(c));
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.OverrideNotAuthorized.selector, _intentHash(c)));
        _exec(c, sig, staleSig);
    }

    function test_verdictOlderThanMaxAge_reverts() public {
        Call memory c = _call(PASS);
        c.checkedAtBlock = uint64(block.number - DEFAULT_MAX_AGE - 1);
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(
            abi.encodeWithSelector(ReasonGate.VerdictTooOld.selector, c.checkedAtBlock, block.number, DEFAULT_MAX_AGE)
        );
        _exec(c, sig, "");
    }

    function test_verdictExactlyMaxAge_executes() public {
        Call memory c = _call(PASS);
        c.checkedAtBlock = uint64(block.number - DEFAULT_MAX_AGE);
        _exec(c, _signVerdict(c), "");
        assertEq(vault.calls(), 1);
    }

    function test_verdictAtCurrentBlock_executes() public {
        Call memory c = _call(PASS);
        c.checkedAtBlock = uint64(block.number);
        _exec(c, _signVerdict(c), "");
        assertEq(vault.calls(), 1);
    }

    function test_maxAgeBlocks_ownerSetBoundApplies() public {
        vm.prank(owner);
        gate.setMaxAgeBlocks(5);

        Call memory c = _call(PASS);
        c.checkedAtBlock = uint64(block.number - 6);
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(
            abi.encodeWithSelector(ReasonGate.VerdictTooOld.selector, c.checkedAtBlock, block.number, uint64(5))
        );
        _exec(c, sig, "");

        c.checkedAtBlock = uint64(block.number - 5);
        _exec(c, _signVerdict(c), "");
        assertEq(vault.calls(), 1);
    }

    function test_checkedAtBlockInFuture_reverts() public {
        Call memory c = _call(PASS);
        c.checkedAtBlock = uint64(block.number + 1);
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.VerdictFromFuture.selector, c.checkedAtBlock, block.number));
        _exec(c, sig, "");
    }

    function test_notAfterBlockPassed_reverts() public {
        Call memory c = _call(PASS);
        c.notAfterBlock = uint64(block.number - 1);
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.IntentExpired.selector, c.notAfterBlock, block.number));
        _exec(c, sig, "");
    }

    function test_notAfterBlockEqualsCurrent_executes() public {
        Call memory c = _call(PASS);
        c.notAfterBlock = uint64(block.number);
        _exec(c, _signVerdict(c), "");
        assertEq(vault.calls(), 1);
    }

    function test_notAfterBlockPassedAfterSigning_reverts() public {
        Call memory c = _call(PASS);
        bytes memory sig = _signVerdict(c);
        vm.roll(c.notAfterBlock + 1);
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.IntentExpired.selector, c.notAfterBlock, block.number));
        _exec(c, sig, "");
    }

    function test_replayedNonce_reverts() public {
        Call memory c = _call(PASS);
        bytes memory sig = _signVerdict(c);
        _exec(c, sig, "");
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.NonceUsed.selector, c.nonce));
        _exec(c, sig, "");
        assertEq(vault.calls(), 1);
    }

    function test_replayedNonceWithFreshVerdict_reverts() public {
        Call memory c = _call(PASS);
        _exec(c, _signVerdict(c), "");
        c.data = _allocateData(5e6);
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.NonceUsed.selector, c.nonce));
        _exec(c, sig, "");
    }

    function test_disallowedSelector_reverts() public {
        Call memory c = _call(PASS);
        c.data = abi.encodeCall(IVaultV2ERC4626.withdraw, (1_000e6, agent, address(gate)));
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(
            abi.encodeWithSelector(ReasonGate.SelectorNotAllowed.selector, IVaultV2ERC4626.withdraw.selector)
        );
        _exec(c, sig, "");
        assertEq(vault.calls(), 0);
    }

    function test_removedSelector_reverts() public {
        vm.prank(owner);
        gate.setAllowedSelector(IVaultV2.allocate.selector, false);
        Call memory c = _call(PASS);
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.SelectorNotAllowed.selector, IVaultV2.allocate.selector));
        _exec(c, sig, "");
    }

    function test_calldataShorterThanSelector_reverts() public {
        Call memory c = _call(PASS);
        c.data = hex"aabbcc";
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.CalldataTooShort.selector, uint256(3)));
        _exec(c, sig, "");
    }

    function test_calldataChangedAfterSigning_reverts() public {
        Call memory c = _call(PASS);
        bytes memory sig = _signVerdict(c);
        c.data = _allocateData(1_000_000e6);
        vm.expectPartialRevert(ReasonGate.InvalidValidatorSignature.selector);
        _exec(c, sig, "");
        assertEq(vault.calls(), 0);
    }

    function test_claimsHashChangedAfterSigning_reverts() public {
        Call memory c = _call(PASS);
        bytes memory sig = _signVerdict(c);
        c.claimsHash = keccak256("other claims");
        vm.expectPartialRevert(ReasonGate.InvalidValidatorSignature.selector);
        _exec(c, sig, "");
    }

    function test_outcomeFlippedByAgent_reverts() public {
        Call memory c = _call(WAIT);
        bytes memory sig = _signVerdict(c);
        c.outcome = PASS;
        vm.expectPartialRevert(ReasonGate.InvalidValidatorSignature.selector);
        _exec(c, sig, "");
    }

    function test_receiptHashChangedAfterSigning_reverts() public {
        Call memory c = _call(PASS);
        bytes memory sig = _signVerdict(c);
        c.receiptHash = keccak256("other receipt");
        vm.expectPartialRevert(ReasonGate.InvalidValidatorSignature.selector);
        _exec(c, sig, "");
    }

    function test_verdictForAnotherChainId_reverts() public {
        Call memory c = _call(PASS);
        bytes memory sig = _signVerdictFor(validatorKey, c, block.chainid + 1, address(gate));
        vm.expectPartialRevert(ReasonGate.InvalidValidatorSignature.selector);
        _exec(c, sig, "");
    }

    function test_verdictAfterChainIdChange_reverts() public {
        Call memory c = _call(PASS);
        bytes memory sig = _signVerdict(c);
        vm.chainId(block.chainid + 1);
        vm.expectPartialRevert(ReasonGate.InvalidValidatorSignature.selector);
        _exec(c, sig, "");
    }

    function test_verdictForAnotherGate_reverts() public {
        ReasonGate other = _deployGate(owner);
        Call memory c = _call(PASS);
        bytes memory sig = _signVerdictFor(validatorKey, c, block.chainid, address(other));

        vm.expectPartialRevert(ReasonGate.InvalidValidatorSignature.selector);
        _exec(gate, c, sig, "");

        // The same signature is valid on the gate it was signed for.
        _exec(other, c, sig, "");
        assertEq(vault.calls(), 1);
        assertEq(vault.lastCaller(), address(other));
    }

    function test_nonAgentCaller_reverts() public {
        Call memory c = _call(PASS);
        bytes memory sig = _signVerdict(c);
        address stranger = makeAddr("stranger");
        address[3] memory callers = [stranger, owner, validator];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(ReasonGate.NotAgent.selector, callers[i]));
            gate.execute(c.data, c.claimsHash, c.nonce, c.notAfterBlock, _verdictOf(c), c.premises, sig, "");
        }
        assertEq(vault.calls(), 0);
    }

    function test_oldValidatorRejectedAfterRotation() public {
        uint256 newValidatorKey = 0xC0FFEE;
        address newValidator = vm.addr(newValidatorKey);
        vm.prank(owner);
        gate.setValidator(newValidator);

        Call memory c = _call(PASS);
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.InvalidValidatorSignature.selector, validator));
        _exec(c, sig, "");

        _exec(c, _signVerdictFor(newValidatorKey, c, block.chainid, address(gate)), "");
        assertEq(vault.calls(), 1);
    }

    function test_highSSignature_rejected() public {
        Call memory c = _call(PASS);
        bytes32 digest = _verdictDigestFor(c, block.chainid, address(gate));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(validatorKey, digest);

        bytes32 highS = bytes32(SECP256K1_N - uint256(s));
        uint8 flippedV = v == 27 ? 28 : 27;
        // The malleated signature still recovers the validator through the raw precompile.
        assertEq(ecrecover(digest, flippedV, r, highS), validator);

        vm.expectRevert(abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureS.selector, highS));
        _exec(c, abi.encodePacked(r, highS, flippedV), "");
        assertEq(vault.calls(), 0);
    }

    // ---------------------------------------------------------------- additional cases

    function test_invalidOutcome_reverts() public {
        uint8[2] memory bad = [uint8(0), uint8(4)];
        for (uint256 i; i < bad.length; ++i) {
            Call memory c = _call(bad[i]);
            bytes memory sig = _signVerdict(c);
            vm.expectRevert(abi.encodeWithSelector(ReasonGate.InvalidOutcome.selector, bad[i]));
            _exec(c, sig, "");
        }
    }

    function test_malformedValidatorSig_reverts() public {
        Call memory c = _call(PASS);
        vm.expectRevert(abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureLength.selector, uint256(0)));
        _exec(c, "", "");
    }

    function test_vaultRevert_bubblesAndKeepsNonce() public {
        vault.setShouldRevert(true);
        Call memory c = _call(PASS);
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(MockVault.MockVaultFailure.selector, uint256(42)));
        _exec(c, sig, "");
        assertFalse(gate.usedNonce(c.nonce));

        vault.setShouldRevert(false);
        _exec(c, sig, "");
        assertEq(vault.calls(), 1);
    }

    function test_reentrancy_reverts() public {
        Call memory c = _call(PASS);
        bytes memory sig = _signVerdict(c);
        Call memory inner = _call(PASS);
        inner.nonce = 8;
        vault.setReentry(
            address(gate),
            abi.encodeCall(
                ReasonGate.execute,
                (
                    inner.data,
                    inner.claimsHash,
                    inner.nonce,
                    inner.notAfterBlock,
                    _verdictOf(inner),
                    inner.premises,
                    _signVerdict(inner),
                    ""
                )
            )
        );
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        _exec(c, sig, "");
    }

    function test_rejectsEther() public {
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(gate).call{value: 1 ether}("");
        assertFalse(ok);
        assertEq(address(gate).balance, 0);
    }

    function test_ownerSetters_emitAndUpdate() public {
        address newValidator = makeAddr("newValidator");
        address newAgent = makeAddr("newAgent");
        bytes4 selector = IVaultV2.allocate.selector;

        vm.startPrank(owner);
        vm.expectEmit(true, true, false, false, address(gate));
        emit ReasonGate.ValidatorSet(validator, newValidator);
        gate.setValidator(newValidator);

        vm.expectEmit(true, true, false, false, address(gate));
        emit ReasonGate.AgentSet(agent, newAgent);
        gate.setAgent(newAgent);

        vm.expectEmit(false, false, false, true, address(gate));
        emit ReasonGate.MaxAgeBlocksSet(DEFAULT_MAX_AGE, 5);
        gate.setMaxAgeBlocks(5);

        vm.expectEmit(true, false, false, true, address(gate));
        emit ReasonGate.SelectorSet(selector, false);
        gate.setAllowedSelector(selector, false);
        vm.stopPrank();

        assertEq(gate.validator(), newValidator);
        assertEq(gate.agent(), newAgent);
        assertEq(gate.maxAgeBlocks(), 5);
        assertFalse(gate.allowedSelector(selector));
    }

    function test_ownerSetters_onlyOwner() public {
        address stranger = makeAddr("stranger");
        bytes memory err = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger);
        vm.startPrank(stranger);
        vm.expectRevert(err);
        gate.setValidator(stranger);
        vm.expectRevert(err);
        gate.setAgent(stranger);
        vm.expectRevert(err);
        gate.setMaxAgeBlocks(1);
        vm.expectRevert(err);
        gate.setAllowedSelector(IVaultV2ERC4626.withdraw.selector, true);
        vm.stopPrank();
    }

    function test_constructor_emitsInitialConfig() public {
        vm.recordLogs();
        ReasonGate fresh = _deployGate(owner);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 selectorEvents;
        bool sawValidator;
        bool sawAgent;
        bool sawMaxAge;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(fresh)) continue;
            bytes32 topic = logs[i].topics[0];
            if (topic == ReasonGate.SelectorSet.selector) selectorEvents++;
            if (topic == ReasonGate.ValidatorSet.selector) sawValidator = true;
            if (topic == ReasonGate.AgentSet.selector) sawAgent = true;
            if (topic == ReasonGate.MaxAgeBlocksSet.selector) sawMaxAge = true;
        }
        assertEq(selectorEvents, 3);
        assertTrue(sawValidator && sawAgent && sawMaxAge);
    }

    // ---------------------------------------------------------------- blocklist

    function _blocked() internal pure returns (bytes4[4] memory) {
        return [
            IVaultV2ERC4626.withdraw.selector,
            IVaultV2ERC4626.redeem.selector,
            IVaultV2ERC20.transfer.selector,
            IVaultV2.forceDeallocate.selector
        ];
    }

    function test_blocklist_computedFromInterfaces() public view {
        assertEq(gate.BLOCKED_WITHDRAW(), bytes4(keccak256("withdraw(uint256,address,address)")));
        assertEq(gate.BLOCKED_REDEEM(), bytes4(keccak256("redeem(uint256,address,address)")));
        assertEq(gate.BLOCKED_TRANSFER(), bytes4(keccak256("transfer(address,uint256)")));
        assertEq(gate.BLOCKED_FORCE_DEALLOCATE(), bytes4(keccak256("forceDeallocate(address,bytes,uint256,address)")));
        // Same selectors as the Vault V2 interfaces pinned in lib/.
        bytes4[4] memory blocked = _blocked();
        assertEq(gate.BLOCKED_WITHDRAW(), blocked[0]);
        assertEq(gate.BLOCKED_REDEEM(), blocked[1]);
        assertEq(gate.BLOCKED_TRANSFER(), blocked[2]);
        assertEq(gate.BLOCKED_FORCE_DEALLOCATE(), blocked[3]);
    }

    function test_blocklist_isBlockedSelector() public view {
        bytes4[4] memory blocked = _blocked();
        for (uint256 i; i < blocked.length; ++i) {
            assertTrue(gate.isBlockedSelector(blocked[i]));
        }
        assertFalse(gate.isBlockedSelector(IVaultV2.allocate.selector));
        assertFalse(gate.isBlockedSelector(IVaultV2.deallocate.selector));
        assertFalse(gate.isBlockedSelector(IMetaMorphoV1_1Base.reallocate.selector));
    }

    function test_blocklist_setterRejects() public {
        bytes4[4] memory blocked = _blocked();
        vm.startPrank(owner);
        for (uint256 i; i < blocked.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(ReasonGate.SelectorBlocked.selector, blocked[i]));
            gate.setAllowedSelector(blocked[i], true);
            assertFalse(gate.allowedSelector(blocked[i]));
            // Disallowing a blocked selector is a harmless no-op.
            gate.setAllowedSelector(blocked[i], false);
        }
        vm.stopPrank();
    }

    function test_blocklist_constructorRejects() public {
        bytes4[4] memory blocked = _blocked();
        for (uint256 i; i < blocked.length; ++i) {
            bytes4[] memory selectors = new bytes4[](2);
            selectors[0] = IVaultV2.allocate.selector;
            selectors[1] = blocked[i];
            vm.expectRevert(abi.encodeWithSelector(ReasonGate.SelectorBlocked.selector, blocked[i]));
            new ReasonGate(owner, address(vault), address(morpho), validator, agent, selectors);
        }
    }

    // ---------------------------------------------------------------- engine parity

    function test_canonicalSignatures() public pure {
        assertEq(IVaultV2.allocate.selector, bytes4(keccak256("allocate(address,bytes,uint256)")));
        assertEq(IVaultV2.deallocate.selector, bytes4(keccak256("deallocate(address,bytes,uint256)")));
        assertEq(
            IMetaMorphoV1_1Base.reallocate.selector,
            bytes4(keccak256("reallocate(((address,address,address,address,uint256),uint256)[])"))
        );
    }

    /// @dev Same vector as engine/test/sign.test.ts. The signature below was produced by the
    /// engine's signVerdict with the validator test key (engine/scripts/gen-vector.ts prints the
    /// whole vector); here the gate accepts it, re-asserts both premises, and forwards the call.
    function test_goldenVector_matchesEngine() public {
        address vectorGate = 0x1111111111111111111111111111111111111111;
        address vectorVault = 0x2222222222222222222222222222222222222222;
        address vectorAdapter = 0x3333333333333333333333333333333333333333;
        address vectorMorpho = 0x4444444444444444444444444444444444444444;
        assertEq(block.chainid, 31337);

        bytes memory data = abi.encodeCall(IVaultV2.allocate, (vectorAdapter, abi.encode(_marketParams()), 1_000e6));
        assertEq(
            keccak256(abi.encode(_marketParams())), 0xaf8957dd4928705e8b62a61bd6eff57dd7225ea25e90c485c91342a07b90daec
        );
        assertEq(keccak256(data), 0x6bfe543c311e01a4e0ae47c86eb1296148673e5cffc81fcc561470328455401d);

        bytes32 domainSeparator = _domainSeparator(31337, vectorGate);
        bytes32 intentHash = _typed(
            domainSeparator,
            keccak256(
                abi.encode(INTENT_TYPEHASH, vectorVault, keccak256(data), keccak256("claims"), uint256(7), uint64(1010))
            )
        );
        assertEq(intentHash, 0x156609e498cb1fb514f6218cb25fe4c1306058113d4448a91ce8f98f5d004d69);

        VerdictRule.Premise[] memory premises = _fixturePremises();
        assertEq(_premisesHash(premises), 0x79c847ee8ad764cf3bfc4c6ae37389c7f334f85171db7964f3ced2d4d4bef49c);
        VerdictRule.Tally memory tally;
        bytes32 verdictDigest = _typed(
            domainSeparator,
            keccak256(
                abi.encode(
                    VERDICT_TYPEHASH,
                    intentHash,
                    PASS,
                    uint64(999),
                    keccak256("receipt"),
                    _tallyHash(tally),
                    _premisesHash(premises)
                )
            )
        );
        assertEq(verdictDigest, 0x2e82beb6f7c4907f771f7d49c81376d316ee25a008cc891551eea1c5bd757ee3);
        assertEq(
            _typed(domainSeparator, keccak256(abi.encode(OVERRIDE_TYPEHASH, intentHash))),
            0x5018264b9538b172a2e68bef80c600657431a73e9026ce7055e0246ddc3518a6
        );

        bytes memory engineSig =
            hex"f00685b861e6378af5ebab0cb766a35695ea5e65b1c067512ac7ca9af2124c1c4f972a02392c0bdcd7278495e851441c2dfd93dd244888b60a3eba7ba1e645371b";
        assertEq(engineSig, _sign(validatorKey, verdictDigest));

        deployCodeTo("ReasonGate.t.sol:MockVault", vectorVault);
        deployCodeTo("ReasonGate.t.sol:MockMorpho", vectorMorpho);
        MockMorpho(vectorMorpho).set(MARKET, SUPPLY, BORROW);
        deployCodeTo(
            "ReasonGate.sol:ReasonGate",
            abi.encode(owner, vectorVault, vectorMorpho, validator, agent, _selectors()),
            vectorGate
        );
        VerdictRule.Verdict memory verdict =
            VerdictRule.Verdict({outcome: PASS, checkedAtBlock: 999, receiptHash: keccak256("receipt"), tally: tally});
        vm.prank(agent);
        ReasonGate(vectorGate).execute(data, keccak256("claims"), 7, 1010, verdict, premises, engineSig, "");
        assertEq(MockVault(vectorVault).lastData(), data);
        assertEq(MockVault(vectorVault).lastCaller(), vectorGate);
    }

    // ---------------------------------------------------------------- REASON-R1: tally and premises

    function test_tally_signedOutcomeMustMatchDerived() public {
        // PASS signed over a tally with one FALSE: the validator's own count says FAIL.
        Call memory c = _call(PASS);
        c.tally.falseCount = 1;
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(VerdictRule.OutcomeInconsistent.selector, PASS, FAIL));
        _exec(c, sig, "");

        // WAIT signed over an all-clear tally, with a valid owner override: the tally says PASS, so
        // the override is not the gate's to grant.
        Call memory w = _call(WAIT);
        w.tally.unverifiableCount = 0;
        bytes memory wsig = _signVerdict(w);
        bytes memory ownerSig = _sign(ownerKey, _overrideDigest(w));
        vm.expectRevert(abi.encodeWithSelector(VerdictRule.OutcomeInconsistent.selector, WAIT, PASS));
        _exec(w, wsig, ownerSig);

        // PASS signed over a tally with a missing kind: derived WAIT.
        Call memory m = _call(PASS);
        m.tally.missingCount = 2;
        bytes memory msig = _signVerdict(m);
        vm.expectRevert(abi.encodeWithSelector(VerdictRule.OutcomeInconsistent.selector, PASS, WAIT));
        _exec(m, msig, "");
        assertEq(vault.calls(), 0);
    }

    function test_tally_everyConsistentPairExecutesOrRefutesAsBefore() public {
        // A consistent WAIT with an owner signature executes; a consistent FAIL still refutes.
        Call memory w = _call(WAIT);
        w.tally.missingCount = 1;
        w.tally.unverifiableCount = 0;
        _exec(w, _signVerdict(w), _sign(ownerKey, _overrideDigest(w)));
        assertEq(vault.calls(), 1);

        Call memory f = _call(FAIL);
        f.nonce = 8;
        f.tally.violationCount = 1;
        f.tally.falseCount = 0;
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.Refuted.selector, _intentHash(f), f.receiptHash));
        _exec(f, _signVerdict(f), "");
    }

    function test_premises_heldOnChain_executesAndEmits() public {
        Call memory c = _call(PASS);
        c.premises = _fixturePremises();
        bytes32 intentHash = _intentHash(c);
        bytes memory sig = _signVerdict(c);

        vm.expectEmit(true, true, false, true, address(gate));
        emit ReasonGate.PremiseHeld(intentHash, MARKET, 1, 0.8e18);
        vm.expectEmit(true, true, false, true, address(gate));
        emit ReasonGate.PremiseHeld(intentHash, MARKET, 2, 200_000e6);
        vm.expectEmit(true, false, false, true, address(gate));
        emit ReasonGate.Executed(intentHash, PASS, c.receiptHash, false);
        _exec(c, sig, "");
        assertEq(vault.calls(), 1);
    }

    function test_premises_utilizationDriftedOutOfBounds_reverts() public {
        Call memory c = _call(PASS);
        c.premises = _fixturePremises();
        bytes memory sig = _signVerdict(c);
        // Between the check and the execution, borrow moved to 82 percent of supply.
        morpho.set(MARKET, SUPPLY, 820_000e6);
        vm.expectRevert(
            abi.encodeWithSelector(VerdictRule.PremiseRefuted.selector, MARKET, uint8(1), 0.82e18, 0.79e18, 0.81e18)
        );
        _exec(c, sig, "");
        assertFalse(gate.usedNonce(c.nonce));
        assertEq(vault.calls(), 0);
    }

    function test_premises_withdrawableBelowFloor_reverts() public {
        Call memory c = _call(PASS);
        c.premises = _fixturePremises();
        c.premises[0].lo = 0;
        c.premises[0].hi = type(uint256).max;
        bytes memory sig = _signVerdict(c);
        // Utilization is unconstrained now; liquidity fell to 50,000e6 against a 100,000e6 floor.
        morpho.set(MARKET, SUPPLY, 950_000e6);
        vm.expectRevert(
            abi.encodeWithSelector(
                VerdictRule.PremiseRefuted.selector, MARKET, uint8(2), uint256(50_000e6), uint256(100_000e6), type(uint256).max
            )
        );
        _exec(c, sig, "");
    }

    function test_premises_waitOverrideStillReasserts() public {
        // The owner may override a WAIT verdict. The owner cannot override the chain.
        Call memory c = _call(WAIT);
        c.premises = _fixturePremises();
        bytes memory sig = _signVerdict(c);
        bytes memory ownerSig = _sign(ownerKey, _overrideDigest(c));
        morpho.set(MARKET, SUPPLY, 820_000e6);
        vm.expectPartialRevert(VerdictRule.PremiseRefuted.selector);
        _exec(c, sig, ownerSig);
    }

    function test_premises_edgeArithmeticMatchesEngine() public {
        // supply 0 gives utilization 0 and withdrawable 0; borrow above supply floors withdrawable at 0.
        Call memory c = _call(PASS);
        c.premises = new VerdictRule.Premise[](2);
        c.premises[0] = VerdictRule.Premise({subject: MARKET, kind: 1, lo: 0, hi: 0});
        c.premises[1] = VerdictRule.Premise({subject: MARKET, kind: 2, lo: 0, hi: 0});
        bytes memory sig = _signVerdict(c);
        morpho.set(MARKET, 0, 0);
        _exec(c, sig, "");
        assertEq(vault.calls(), 1);

        Call memory d = _call(PASS);
        d.nonce = 8;
        d.premises = new VerdictRule.Premise[](1);
        d.premises[0] = VerdictRule.Premise({subject: MARKET, kind: 2, lo: 0, hi: 0});
        morpho.set(MARKET, 100, 150);
        _exec(d, _signVerdict(d), "");
        assertEq(vault.calls(), 2);

        // Exactly at a bound holds: 0.8e18 against [0.8e18, 0.8e18].
        Call memory e = _call(PASS);
        e.nonce = 9;
        e.premises = new VerdictRule.Premise[](1);
        e.premises[0] = VerdictRule.Premise({subject: MARKET, kind: 1, lo: 0.8e18, hi: 0.8e18});
        morpho.set(MARKET, SUPPLY, BORROW);
        _exec(e, _signVerdict(e), "");
        assertEq(vault.calls(), 3);
    }

    function test_premises_unsupportedKind_reverts() public {
        // A Kuru book kind on a Morpho gate: refused, never skipped.
        Call memory c = _call(PASS);
        c.premises = new VerdictRule.Premise[](1);
        c.premises[0] = VerdictRule.Premise({subject: MARKET, kind: 3, lo: 0, hi: type(uint256).max});
        bytes memory sig = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(VerdictRule.PremiseKindUnsupported.selector, uint8(3)));
        _exec(c, sig, "");

        Call memory z = _call(PASS);
        z.premises = new VerdictRule.Premise[](1);
        z.premises[0] = VerdictRule.Premise({subject: MARKET, kind: 0, lo: 0, hi: type(uint256).max});
        vm.expectRevert(abi.encodeWithSelector(VerdictRule.PremiseKindUnsupported.selector, uint8(0)));
        _exec(z, _signVerdict(z), "");
    }

    function test_premises_tamperedAfterSigning_reverts() public {
        Call memory c = _call(PASS);
        c.premises = _fixturePremises();
        bytes memory sig = _signVerdict(c);

        // Widen a bound: the signature no longer covers the premises.
        c.premises[0].hi = type(uint256).max;
        vm.expectPartialRevert(ReasonGate.InvalidValidatorSignature.selector);
        _exec(c, sig, "");

        // Drop the premises altogether: same.
        c.premises = _noPremises();
        vm.expectPartialRevert(ReasonGate.InvalidValidatorSignature.selector);
        _exec(c, sig, "");

        // Change a count: same.
        Call memory t = _call(PASS);
        bytes memory tsig = _signVerdict(t);
        t.tally.missingCount = 1;
        vm.expectPartialRevert(ReasonGate.InvalidValidatorSignature.selector);
        _exec(t, tsig, "");
    }

    function test_previewPremises_isFreeAndHonest() public {
        VerdictRule.Premise[] memory premises = _fixturePremises();
        (bool heldAll, uint256[] memory observed) = gate.previewPremises(premises);
        assertTrue(heldAll);
        assertEq(observed.length, 2);
        assertEq(observed[0], 0.8e18);
        assertEq(observed[1], 200_000e6);

        morpho.set(MARKET, SUPPLY, 820_000e6);
        (heldAll, observed) = gate.previewPremises(premises);
        assertFalse(heldAll);
        assertEq(observed[0], 0.82e18);
        assertEq(observed[1], 180_000e6);

        // The preview reverts on a kind the gate cannot read, exactly as execute would.
        premises[0].kind = 3;
        vm.expectRevert(abi.encodeWithSelector(VerdictRule.PremiseKindUnsupported.selector, uint8(3)));
        gate.previewPremises(premises);
        assertEq(vault.calls(), 0);
    }

    // ---------------------------------------------------------------- contract validator (ERC-1271)

    function _setValidator(address newValidator) internal {
        vm.prank(owner);
        gate.setValidator(newValidator);
    }

    function _oneMemberQuorum(address member) internal returns (MockQuorumValidator) {
        address[] memory members = new address[](1);
        members[0] = member;
        return new MockQuorumValidator(members, 1);
    }

    function test_contractValidator_signedByItsKey_executes() public {
        MockKeyedValidator keyed = new MockKeyedValidator(vm.addr(safeSignerKey));
        _setValidator(address(keyed));

        Call memory c = _call(PASS);
        bytes memory sig = _signVerdictFor(safeSignerKey, c, block.chainid, address(gate));
        vm.expectEmit(true, false, false, true, address(gate));
        emit ReasonGate.Executed(_intentHash(c), PASS, c.receiptHash, false);
        _exec(c, sig, "");
        assertEq(vault.calls(), 1);
    }

    function test_contractValidator_formerValidatorKeyNoLongerCounts() public {
        MockKeyedValidator keyed = new MockKeyedValidator(vm.addr(safeSignerKey));
        _setValidator(address(keyed));

        // Signed by the key that was the validator until the owner replaced it.
        Call memory c = _call(PASS);
        bytes memory stale = _signVerdict(c);
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.InvalidValidatorSignature.selector, address(0)));
        _exec(c, stale, "");
        assertEq(vault.calls(), 0);
    }

    function test_contractValidator_rotatesItsKeyWithoutTouchingTheGate() public {
        uint256 nextKey = 0xC0FFEE;
        MockKeyedValidator keyed = new MockKeyedValidator(vm.addr(safeSignerKey));
        _setValidator(address(keyed));
        keyed.setSigner(vm.addr(nextKey));
        assertEq(gate.validator(), address(keyed));

        Call memory c = _call(PASS);
        bytes memory retired = _signVerdictFor(safeSignerKey, c, block.chainid, address(gate));
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.InvalidValidatorSignature.selector, address(0)));
        _exec(c, retired, "");

        _exec(c, _signVerdictFor(nextKey, c, block.chainid, address(gate)), "");
        assertEq(vault.calls(), 1);
    }

    function test_validatorWithCode_isNeverCheckedWithEcdsa() public {
        // A good signature by the validator's own key.
        Call memory c = _call(PASS);
        bytes memory sig = _signVerdict(c);

        // The validator's address gains code that does not answer ERC-1271, as an EOA that delegates
        // its code would. The key the address was derived from no longer counts.
        vm.etch(validator, hex"00");
        vm.expectRevert(abi.encodeWithSelector(ReasonGate.InvalidValidatorSignature.selector, address(0)));
        _exec(c, sig, "");
        assertEq(vault.calls(), 0);

        // Without code it is a plain key again, and the same signature is accepted.
        vm.etch(validator, "");
        _exec(c, sig, "");
        assertEq(vault.calls(), 1);
    }

    function test_contractValidator_quorumOfTransactions_needsNoSignature() public {
        address[] memory members = new address[](3);
        members[0] = makeAddr("validator one");
        members[1] = makeAddr("validator two");
        members[2] = makeAddr("validator three");
        address stranger = makeAddr("stranger");
        MockQuorumValidator quorum = new MockQuorumValidator(members, 2);
        _setValidator(address(quorum));

        Call memory c = _call(PASS);
        c.premises = _fixturePremises();
        bytes32 intentHash = _intentHash(c);
        bytes32 digest = _verdictDigestFor(c, block.chainid, address(gate));
        bytes memory refused = abi.encodeWithSelector(ReasonGate.InvalidValidatorSignature.selector, address(0));

        // Nobody has approved.
        vm.expectRevert(refused);
        _exec(c, "", "");

        // One of three is not a quorum, and a stranger cannot add to it.
        vm.prank(members[0]);
        quorum.approve(digest);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(MockQuorumValidator.NotMember.selector, stranger));
        quorum.approve(digest);
        vm.expectRevert(refused);
        _exec(c, "", "");
        assertEq(vault.calls(), 0);

        // Two of three: the gate forwards, with no signature anywhere, and still reads the premises itself.
        vm.prank(members[2]);
        quorum.approve(digest);
        vm.expectEmit(true, true, false, true, address(gate));
        emit ReasonGate.PremiseHeld(intentHash, MARKET, 1, 0.8e18);
        vm.expectEmit(true, true, false, true, address(gate));
        emit ReasonGate.PremiseHeld(intentHash, MARKET, 2, 200_000e6);
        vm.expectEmit(true, false, false, true, address(gate));
        emit ReasonGate.Executed(intentHash, PASS, c.receiptHash, false);
        _exec(c, "", "");
        assertEq(vault.calls(), 1);
    }

    function test_contractValidator_approvalBindsTheWholeVerdict() public {
        address member = makeAddr("validator one");
        MockQuorumValidator quorum = _oneMemberQuorum(member);
        _setValidator(address(quorum));
        ReasonGate other = _deployGate(owner);
        vm.prank(owner);
        other.setValidator(address(quorum));

        Call memory c = _call(PASS);
        c.premises = _fixturePremises();
        vm.prank(member);
        quorum.approve(_verdictDigestFor(c, block.chainid, address(gate)));
        bytes memory refused = abi.encodeWithSelector(ReasonGate.InvalidValidatorSignature.selector, address(0));

        // Other calldata.
        Call memory changed = _call(PASS);
        changed.premises = _fixturePremises();
        changed.data = _allocateData(1_000_000e6);
        vm.expectRevert(refused);
        _exec(changed, "", "");

        // A widened premise.
        changed = _call(PASS);
        changed.premises = _fixturePremises();
        changed.premises[0].hi = type(uint256).max;
        vm.expectRevert(refused);
        _exec(changed, "", "");

        // Another count.
        changed = _call(PASS);
        changed.premises = _fixturePremises();
        changed.tally.missingCount = 1;
        vm.expectRevert(refused);
        _exec(changed, "", "");

        // Another gate with the same validator: the digest names the gate it was made for.
        vm.expectRevert(refused);
        _exec(other, c, "", "");

        // The verdict that was approved, on the gate it was approved for.
        _exec(c, "", "");
        assertEq(vault.calls(), 1);
        assertEq(vault.lastCaller(), address(gate));
    }

    function test_contractValidator_cannotApproveWhatTheGateRefuses() public {
        address member = makeAddr("validator one");
        MockQuorumValidator quorum = _oneMemberQuorum(member);
        _setValidator(address(quorum));

        // A FAIL stays refuted.
        Call memory failed = _call(FAIL);
        vm.prank(member);
        quorum.approve(_verdictDigestFor(failed, block.chainid, address(gate)));
        vm.expectRevert(
            abi.encodeWithSelector(ReasonGate.Refuted.selector, _intentHash(failed), failed.receiptHash)
        );
        _exec(failed, "", "");

        // An outcome the tally does not derive stays inconsistent.
        Call memory inconsistent = _call(PASS);
        inconsistent.tally.unverifiableCount = 1;
        vm.prank(member);
        quorum.approve(_verdictDigestFor(inconsistent, block.chainid, address(gate)));
        vm.expectRevert(abi.encodeWithSelector(VerdictRule.OutcomeInconsistent.selector, PASS, WAIT));
        _exec(inconsistent, "", "");

        // A premise the chain refutes stays refuted.
        Call memory drifted = _call(PASS);
        drifted.premises = _fixturePremises();
        vm.prank(member);
        quorum.approve(_verdictDigestFor(drifted, block.chainid, address(gate)));
        morpho.set(MARKET, SUPPLY, 820_000e6);
        vm.expectRevert(
            abi.encodeWithSelector(VerdictRule.PremiseRefuted.selector, MARKET, uint8(1), 0.82e18, 0.79e18, 0.81e18)
        );
        _exec(drifted, "", "");

        // A stale verdict stays stale.
        Call memory stale = _call(PASS);
        stale.checkedAtBlock = uint64(block.number - DEFAULT_MAX_AGE - 1);
        vm.prank(member);
        quorum.approve(_verdictDigestFor(stale, block.chainid, address(gate)));
        vm.expectRevert(
            abi.encodeWithSelector(
                ReasonGate.VerdictTooOld.selector, stale.checkedAtBlock, block.number, DEFAULT_MAX_AGE
            )
        );
        _exec(stale, "", "");
        assertEq(vault.calls(), 0);
    }

    function test_contractValidator_thatRefusesRevertsOrCannotAnswer_isRefused() public {
        Call memory c = _call(PASS);
        // A well-formed signature by the old validator key changes nothing: a contract is asked, not recovered.
        bytes memory sig = _signVerdict(c);
        bytes memory refused = abi.encodeWithSelector(ReasonGate.InvalidValidatorSignature.selector, address(0));

        address[3] memory validators =
            [address(new MockRefusingValidator()), address(new MockRevertingValidator()), address(morpho)];
        for (uint256 i; i < validators.length; ++i) {
            _setValidator(validators[i]);
            vm.expectRevert(refused);
            _exec(c, sig, "");
            vm.expectRevert(refused);
            _exec(c, "", "");
        }
        assertEq(vault.calls(), 0);
    }
}
