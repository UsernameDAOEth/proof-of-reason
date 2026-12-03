// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title VerdictRule
/// @notice Ruleset REASON-R1: the part of the Proof of Reason verdict that the chain computes itself.
/// @dev The validator no longer signs a bare conclusion. It signs what it counted (the Tally) and what
/// it is willing to have re-checked at execution (the Premises). The gate derives the outcome from
/// the tally with `decide`, refuses a signed outcome that disagrees with it, and re-asserts every
/// premise against live chain state before it forwards a call. The rule below is byte for byte the
/// engine's `decide` in engine/src/verdict.ts; contracts/test/fixtures/verdict-rule.json holds every
/// input over 0..2 per count and both implementations are held against it.
library VerdictRule {
    uint8 internal constant PASS = 1;
    uint8 internal constant WAIT = 2;
    uint8 internal constant FAIL = 3;

    /// @dev Premise kinds. A gate re-asserts the kinds it can read and reverts on any other kind, so a
    /// premise the chain cannot check can never ride along unchecked.
    /// 1 utilization: totalBorrowAssets * 1e18 / totalSupplyAssets on a Morpho market, 0 when supply is 0.
    /// 2 withdrawable: totalSupplyAssets - totalBorrowAssets on a Morpho market, 0 when borrow >= supply.
    /// 3 best bid, 4 best ask: the Kuru OrderBook's bestBidAsk(), quote per base scaled by 1e18.
    uint8 internal constant KIND_UTILIZATION_WAD = 1;
    uint8 internal constant KIND_WITHDRAWABLE = 2;
    uint8 internal constant KIND_BEST_BID_WAD = 3;
    uint8 internal constant KIND_BEST_ASK_WAD = 4;

    uint256 internal constant WAD = 1e18;

    /// @notice What the validator counted. Every field is the length of a list in the receipt.
    struct Tally {
        uint8 falseCount;
        uint8 unverifiableCount;
        uint8 missingCount;
        uint8 mismatchCount;
        uint8 violationCount;
    }

    /// @notice The signed verdict. `outcome` must equal `decide(tally)`.
    struct Verdict {
        uint8 outcome;
        uint64 checkedAtBlock;
        bytes32 receiptHash;
        Tally tally;
    }

    /// @notice A bound the chain re-asserts at execution: lo <= observed <= hi.
    /// @dev `subject` is a Morpho market id, or a venue address left-padded to 32 bytes.
    struct Premise {
        bytes32 subject;
        uint8 kind;
        uint256 lo;
        uint256 hi;
    }

    bytes32 internal constant TALLY_TYPEHASH = keccak256(
        "Tally(uint8 falseCount,uint8 unverifiableCount,uint8 missingCount,uint8 mismatchCount,uint8 violationCount)"
    );
    bytes32 internal constant VERDICT_TYPEHASH = keccak256(
        "Verdict(bytes32 intentHash,uint8 outcome,uint64 checkedAtBlock,bytes32 receiptHash,Tally tally,bytes32 premisesHash)"
        "Tally(uint8 falseCount,uint8 unverifiableCount,uint8 missingCount,uint8 mismatchCount,uint8 violationCount)"
    );

    error OutcomeInconsistent(uint8 signed, uint8 derived);
    error PremiseRefuted(bytes32 subject, uint8 kind, uint256 observed, uint256 lo, uint256 hi);
    error PremiseKindUnsupported(uint8 kind);
    error PremiseSubjectUnsupported(bytes32 subject);

    /// @notice Any FALSE, action mismatch, or mandate violation gives FAIL. Otherwise any UNVERIFIABLE
    /// or any missing required kind gives WAIT. Otherwise PASS.
    function decide(Tally memory t) internal pure returns (uint8) {
        if (t.falseCount > 0 || t.mismatchCount > 0 || t.violationCount > 0) return FAIL;
        if (t.unverifiableCount > 0 || t.missingCount > 0) return WAIT;
        return PASS;
    }

    /// @notice Reverts unless the signed outcome is the one the tally derives.
    function requireConsistent(Verdict calldata v) internal pure {
        uint8 derived = decide(v.tally);
        if (v.outcome != derived) revert OutcomeInconsistent(v.outcome, derived);
    }

    function hashTally(Tally calldata t) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(TALLY_TYPEHASH, t.falseCount, t.unverifiableCount, t.missingCount, t.mismatchCount, t.violationCount)
        );
    }

    /// @notice EIP-712 struct hash of the verdict. The caller wraps it in its own domain.
    function hashVerdict(bytes32 intentHash, Verdict calldata v, bytes32 premisesHash) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                VERDICT_TYPEHASH, intentHash, v.outcome, v.checkedAtBlock, v.receiptHash, hashTally(v.tally), premisesHash
            )
        );
    }

    /// @notice keccak256(abi.encode(premises)): the engine computes the same over the same tuples.
    function hashPremises(Premise[] calldata premises) internal pure returns (bytes32) {
        return keccak256(abi.encode(premises));
    }

    function held(Premise calldata p, uint256 observed) internal pure returns (bool) {
        return observed >= p.lo && observed <= p.hi;
    }

    /// @dev totalBorrowAssets * 1e18 / totalSupplyAssets, floored; 0 when supply is 0. Same as the
    /// engine's utilizationWad.
    function utilizationWad(uint256 totalSupplyAssets, uint256 totalBorrowAssets) internal pure returns (uint256) {
        if (totalSupplyAssets == 0) return 0;
        return (totalBorrowAssets * WAD) / totalSupplyAssets;
    }

    /// @dev totalSupplyAssets - totalBorrowAssets, floored at 0.
    function withdrawable(uint256 totalSupplyAssets, uint256 totalBorrowAssets) internal pure returns (uint256) {
        if (totalBorrowAssets >= totalSupplyAssets) return 0;
        return totalSupplyAssets - totalBorrowAssets;
    }
}
