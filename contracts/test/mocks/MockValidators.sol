// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

// Contract validators for the gate tests. A gate asks a validator that has code one question,
// ERC-1271's isValidSignature(digest, validatorSig), and these are the answers it can get. They are
// test doubles, not deployable validators: none has access control worth the name.

/// @dev A contract validator that wraps one key: valid when that key signed the digest. The key can
/// be rotated without touching the gate, because the gate knows only this contract's address.
contract MockKeyedValidator is IERC1271 {
    address public signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function setSigner(address signer_) external {
        signer = signer_;
    }

    function isValidSignature(bytes32 hash, bytes memory signature) external view returns (bytes4) {
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, signature);
        if (err == ECDSA.RecoverError.NoError && recovered == signer) {
            return IERC1271.isValidSignature.selector;
        }
        return 0xffffffff;
    }
}

/// @dev A contract validator with no signature scheme at all. Each member approves a digest in a
/// transaction of its own, and the gate's question is answered from that record once `threshold`
/// members have. The signature argument is ignored, so the agent passes an empty `validatorSig`.
contract MockQuorumValidator is IERC1271 {
    uint256 public immutable threshold;
    mapping(address member => bool) public isMember;
    mapping(bytes32 digest => mapping(address member => bool)) public approvedBy;
    mapping(bytes32 digest => uint256) public approvals;

    error NotMember(address caller);

    constructor(address[] memory members, uint256 threshold_) {
        for (uint256 i; i < members.length; ++i) {
            isMember[members[i]] = true;
        }
        threshold = threshold_;
    }

    function approve(bytes32 digest) external {
        if (!isMember[msg.sender]) revert NotMember(msg.sender);
        if (approvedBy[digest][msg.sender]) return;
        approvedBy[digest][msg.sender] = true;
        approvals[digest] += 1;
    }

    function isValidSignature(bytes32 hash, bytes memory) external view returns (bytes4) {
        return approvals[hash] >= threshold ? IERC1271.isValidSignature.selector : bytes4(0xffffffff);
    }
}

/// @dev Has code and answers ERC-1271, with the value that means no.
contract MockRefusingValidator {
    function isValidSignature(bytes32, bytes memory) external pure returns (bytes4) {
        return 0xffffffff;
    }
}

/// @dev Has code and reverts when asked.
contract MockRevertingValidator {
    error Asked();

    function isValidSignature(bytes32, bytes memory) external pure returns (bytes4) {
        revert Asked();
    }
}
