// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {IVaultV2} from "vault-v2/interfaces/IVaultV2.sol";
import {Id, IMorpho, Market} from "../lib/metamorpho-v1.1/lib/morpho-blue/src/interfaces/IMorpho.sol";

import {VerdictRule} from "./VerdictRule.sol";

/// @title ReasonGate
/// @notice Proof of Reason veto-only executor for ONE vault. The gate holds an allocator-type
/// role on the vault. The agent calls the gate; the gate forwards the exact bound calldata to
/// the vault only when the validator has signed a verdict over it, the outcome follows from what
/// the validator counted, and every premise the validator attested still holds on chain.
/// @dev Hold the veto, never the keys. The gate cannot start a call on its own, holds no funds,
/// accepts no ether, grants no token approvals, and only forwards allowlisted selectors.
/// Setting `agent` or `validator` to address(0) halts execution.
///
/// Ruleset REASON-R1 (domain version 2). Two things the chain now checks that a signature alone
/// could not: the outcome is recomputed from the signed tally (VerdictRule.decide), and every signed
/// premise is read back from Morpho at execution (VerdictRule.Premise). Both can only refuse. A gate
/// under this ruleset never forwards a call that the validator's own attestation contradicts, and
/// never forwards a call whose utilization or liquidity premise has stopped being true.
contract ReasonGate is Ownable2Step, EIP712, ReentrancyGuard {
    uint8 public constant PASS = VerdictRule.PASS;
    uint8 public constant WAIT = VerdictRule.WAIT;
    uint8 public constant FAIL = VerdictRule.FAIL;

    /// @dev Freshness bound: a verdict is accepted while block.number - checkedAtBlock <= maxAgeBlocks.
    /// 60 blocks is about 18 s on Monad (about 0.30 s per block). Owner-settable via setMaxAgeBlocks.
    uint64 public constant DEFAULT_MAX_AGE_BLOCKS = 60;

    bytes32 public constant INTENT_TYPEHASH =
        keccak256("Intent(address vault,bytes32 dataHash,bytes32 claimsHash,uint256 nonce,uint64 notAfterBlock)");
    bytes32 public constant VERDICT_TYPEHASH = VerdictRule.VERDICT_TYPEHASH;
    bytes32 public constant TALLY_TYPEHASH = VerdictRule.TALLY_TYPEHASH;
    bytes32 public constant OVERRIDE_TYPEHASH = keccak256("Override(bytes32 intentHash)");

    /// @dev Compile-time blocklist: selectors that move assets or shares out of the vault can
    /// never be allowlisted. Computed from the interfaces, never hardcoded.
    bytes4 public constant BLOCKED_WITHDRAW = IERC4626.withdraw.selector;
    bytes4 public constant BLOCKED_REDEEM = IERC4626.redeem.selector;
    bytes4 public constant BLOCKED_TRANSFER = IERC20.transfer.selector;
    bytes4 public constant BLOCKED_FORCE_DEALLOCATE = IVaultV2.forceDeallocate.selector;

    address public immutable vault;
    /// @notice Morpho Blue on this chain: the only contract the gate reads when it re-asserts a premise.
    address public immutable morpho;
    address public validator;
    address public agent;
    uint64 public maxAgeBlocks;
    mapping(bytes4 selector => bool allowed) public allowedSelector;
    mapping(uint256 nonce => bool used) public usedNonce;

    event Executed(bytes32 indexed intentHash, uint8 outcome, bytes32 receiptHash, bool ownerOverride);
    /// @notice The chain's own reading of a premise at execution, inside the signed bounds.
    event PremiseHeld(bytes32 indexed intentHash, bytes32 indexed subject, uint8 kind, uint256 observed);
    event ValidatorSet(address indexed previousValidator, address indexed newValidator);
    event AgentSet(address indexed previousAgent, address indexed newAgent);
    event MaxAgeBlocksSet(uint64 previousMaxAgeBlocks, uint64 newMaxAgeBlocks);
    event SelectorSet(bytes4 indexed selector, bool allowed);

    error ZeroVault();
    error ZeroMorpho();
    error NotAgent(address caller);
    error CalldataTooShort(uint256 length);
    error SelectorNotAllowed(bytes4 selector);
    error NonceUsed(uint256 nonce);
    error IntentExpired(uint64 notAfterBlock, uint256 blockNumber);
    /// @dev `recovered` is the key the signature recovers to. It is address(0) when the validator is a
    /// contract and that contract did not accept the verdict.
    error InvalidValidatorSignature(address recovered);
    error VerdictFromFuture(uint64 checkedAtBlock, uint256 blockNumber);
    error VerdictTooOld(uint64 checkedAtBlock, uint256 blockNumber, uint64 maxAgeBlocks);
    error Refuted(bytes32 intentHash, bytes32 receiptHash);
    error OverrideNotAuthorized(bytes32 intentHash);
    error InvalidOutcome(uint8 outcome);
    error SelectorBlocked(bytes4 selector);

    constructor(
        address initialOwner,
        address vault_,
        address morpho_,
        address validator_,
        address agent_,
        bytes4[] memory selectors
    ) Ownable(initialOwner) EIP712("Proof of Reason", "2") {
        if (vault_ == address(0)) revert ZeroVault();
        if (morpho_ == address(0)) revert ZeroMorpho();
        vault = vault_;
        morpho = morpho_;
        _setValidator(validator_);
        _setAgent(agent_);
        _setMaxAgeBlocks(DEFAULT_MAX_AGE_BLOCKS);
        for (uint256 i; i < selectors.length; ++i) {
            _setSelector(selectors[i], true);
        }
    }

    /// @notice Forward `data` to the vault if the validator's verdict allows it and the chain agrees.
    /// @dev Checks run in the order fixed by the Proof of Reason build brief, steps 1 to 10, with
    /// the two REASON-R1 steps inserted as 7a and 7b.
    function execute(
        bytes calldata data,
        bytes32 claimsHash,
        uint256 nonce,
        uint64 notAfterBlock,
        VerdictRule.Verdict calldata verdict,
        VerdictRule.Premise[] calldata premises,
        bytes calldata validatorSig,
        bytes calldata ownerSig
    ) external nonReentrant {
        // 1 to 4. Agent only, allowlisted selector, fresh nonce, live intent; bind data and claims.
        bytes32 intentHash = _checkIntent(data, claimsHash, nonce, notAfterBlock);

        // 5. The verdict, its tally, and the premises must be attested by the current validator:
        // signed by its key, or accepted by its contract.
        _checkValidator(intentHash, verdict, premises, validatorSig);

        // 6. The verdict must be fresh.
        _checkAge(verdict.checkedAtBlock);

        // 7. FAIL refutes, WAIT needs the owner, PASS continues.
        bool ownerOverride = _checkOutcome(intentHash, verdict, ownerSig);

        // 7a. The signed outcome must be the one the signed tally derives.
        VerdictRule.requireConsistent(verdict);

        // 7b. Every signed premise must still hold on chain, read from Morpho now.
        _reassert(intentHash, premises);

        // 8. Consume the nonce before the external call.
        usedNonce[nonce] = true;

        // 9. Forward the exact bound calldata; bubble any revert.
        _forward(data);

        // 10.
        emit Executed(intentHash, verdict.outcome, verdict.receiptHash, ownerOverride);
    }

    /// @notice What the chain would say about these premises right now. Free to call. An agent
    /// simulates this before it spends a gas limit, because Monad charges the limit, not the use.
    /// @return heldAll true when every premise holds; `observed` carries the live readings in order.
    function previewPremises(VerdictRule.Premise[] calldata premises)
        external
        view
        returns (bool heldAll, uint256[] memory observed)
    {
        observed = new uint256[](premises.length);
        heldAll = true;
        for (uint256 i; i < premises.length; ++i) {
            observed[i] = _observe(premises[i]);
            if (!VerdictRule.held(premises[i], observed[i])) heldAll = false;
        }
    }

    function setValidator(address newValidator) external onlyOwner {
        _setValidator(newValidator);
    }

    function setAgent(address newAgent) external onlyOwner {
        _setAgent(newAgent);
    }

    function setMaxAgeBlocks(uint64 newMaxAgeBlocks) external onlyOwner {
        _setMaxAgeBlocks(newMaxAgeBlocks);
    }

    /// @dev Never allowlist a selector that can move assets out of the vault. The blocklist
    /// enforces this for withdraw, redeem, transfer, and forceDeallocate.
    function setAllowedSelector(bytes4 selector, bool allowed) external onlyOwner {
        _setSelector(selector, allowed);
    }

    function isBlockedSelector(bytes4 selector) public pure returns (bool) {
        return selector == BLOCKED_WITHDRAW || selector == BLOCKED_REDEEM || selector == BLOCKED_TRANSFER
            || selector == BLOCKED_FORCE_DEALLOCATE;
    }

    function _checkIntent(bytes calldata data, bytes32 claimsHash, uint256 nonce, uint64 notAfterBlock)
        internal
        view
        returns (bytes32)
    {
        // 1.
        if (msg.sender != agent) revert NotAgent(msg.sender);

        // 2.
        if (data.length < 4) revert CalldataTooShort(data.length);
        bytes4 selector = bytes4(data[:4]);
        if (!allowedSelector[selector]) revert SelectorNotAllowed(selector);

        // 3.
        if (usedNonce[nonce]) revert NonceUsed(nonce);
        if (block.number > notAfterBlock) revert IntentExpired(notAfterBlock, block.number);

        // 4.
        return _hashTypedDataV4(
            keccak256(abi.encode(INTENT_TYPEHASH, vault, keccak256(data), claimsHash, nonce, notAfterBlock))
        );
    }

    /// @dev The validator is a plain key or a contract, told apart the way OpenZeppelin's
    /// SignatureChecker tells them apart. An address with no code is checked with ECDSA, exactly as
    /// before. An address with code is asked through ERC-1271 and ECDSA is never run against it, so
    /// the key an address was derived from stops counting once that address has code. That includes
    /// an EOA that delegates its code (EIP-7702): the gate asks the delegate.
    /// For a contract validator the gate names no signature scheme. That contract decides what its
    /// attestation is: one key it can rotate, several signers, another curve, or approvals its
    /// members record on chain, in which case `validatorSig` is empty. It can change that without a
    /// new gate. Whatever it accepts, the digest binds the intent, the outcome, the block, the
    /// receipt hash, the tally and the premises, and every later step still runs.
    function _checkValidator(
        bytes32 intentHash,
        VerdictRule.Verdict calldata verdict,
        VerdictRule.Premise[] calldata premises,
        bytes calldata validatorSig
    ) internal view {
        bytes32 digest =
            _hashTypedDataV4(VerdictRule.hashVerdict(intentHash, verdict, VerdictRule.hashPremises(premises)));
        address currentValidator = validator;
        if (currentValidator.code.length == 0) {
            address recovered = ECDSA.recover(digest, validatorSig);
            if (recovered != currentValidator) revert InvalidValidatorSignature(recovered);
        } else if (!SignatureChecker.isValidERC1271SignatureNowCalldata(currentValidator, digest, validatorSig)) {
            revert InvalidValidatorSignature(address(0));
        }
    }

    function _checkAge(uint64 checkedAtBlock) internal view {
        if (checkedAtBlock > block.number) revert VerdictFromFuture(checkedAtBlock, block.number);
        if (block.number - checkedAtBlock > maxAgeBlocks) {
            revert VerdictTooOld(checkedAtBlock, block.number, maxAgeBlocks);
        }
    }

    function _checkOutcome(bytes32 intentHash, VerdictRule.Verdict calldata verdict, bytes calldata ownerSig)
        internal
        view
        returns (bool ownerOverride)
    {
        uint8 outcome = verdict.outcome;
        if (outcome == FAIL) revert Refuted(intentHash, verdict.receiptHash);
        if (outcome == WAIT) {
            bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(OVERRIDE_TYPEHASH, intentHash)));
            if (!SignatureChecker.isValidSignatureNow(owner(), digest, ownerSig)) {
                revert OverrideNotAuthorized(intentHash);
            }
            return true;
        }
        if (outcome != PASS) revert InvalidOutcome(outcome);
        return false;
    }

    /// @dev One Morpho read per premise, at this block. A premise outside its bounds reverts, so a
    /// re-assertion can only refuse, never approve. Any kind this gate cannot read reverts too.
    function _reassert(bytes32 intentHash, VerdictRule.Premise[] calldata premises) internal {
        for (uint256 i; i < premises.length; ++i) {
            VerdictRule.Premise calldata p = premises[i];
            uint256 observed = _observe(p);
            if (!VerdictRule.held(p, observed)) {
                revert VerdictRule.PremiseRefuted(p.subject, p.kind, observed, p.lo, p.hi);
            }
            emit PremiseHeld(intentHash, p.subject, p.kind, observed);
        }
    }

    function _observe(VerdictRule.Premise calldata p) internal view returns (uint256) {
        if (p.kind == VerdictRule.KIND_UTILIZATION_WAD) {
            Market memory m = IMorpho(morpho).market(Id.wrap(p.subject));
            return VerdictRule.utilizationWad(m.totalSupplyAssets, m.totalBorrowAssets);
        }
        if (p.kind == VerdictRule.KIND_WITHDRAWABLE) {
            Market memory m = IMorpho(morpho).market(Id.wrap(p.subject));
            return VerdictRule.withdrawable(m.totalSupplyAssets, m.totalBorrowAssets);
        }
        revert VerdictRule.PremiseKindUnsupported(p.kind);
    }

    function _forward(bytes calldata data) internal {
        (bool ok, bytes memory ret) = vault.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }

    function _setValidator(address newValidator) internal {
        emit ValidatorSet(validator, newValidator);
        validator = newValidator;
    }

    function _setAgent(address newAgent) internal {
        emit AgentSet(agent, newAgent);
        agent = newAgent;
    }

    function _setMaxAgeBlocks(uint64 newMaxAgeBlocks) internal {
        emit MaxAgeBlocksSet(maxAgeBlocks, newMaxAgeBlocks);
        maxAgeBlocks = newMaxAgeBlocks;
    }

    function _setSelector(bytes4 selector, bool allowed) internal {
        if (allowed && isBlockedSelector(selector)) revert SelectorBlocked(selector);
        allowedSelector[selector] = allowed;
        emit SelectorSet(selector, allowed);
    }
}
