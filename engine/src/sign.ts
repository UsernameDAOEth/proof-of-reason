import { hashTypedData } from 'viem'
import type { Address, Hex, LocalAccount } from 'viem'
import type { Tally } from './tally.ts'

// This module never reads keys from disk or env. The caller passes a LocalAccount in.

export const DOMAIN_NAME = 'Proof of Reason'
/**
 * Version 2 is ruleset REASON-R1: the Verdict carries the validator's tally and the hash of the
 * premises the gate re-asserts. Version 1 signatures (REASON-R0) are accepted only by the v1 gate at
 * 0x8fF582f268aB8E2148B548Aa061c5273bC383120, whose source is tagged gate-v1 in this repository.
 */
export const DOMAIN_VERSION = '2'

export const intentTypes = {
  Intent: [
    { name: 'vault', type: 'address' },
    { name: 'dataHash', type: 'bytes32' },
    { name: 'claimsHash', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
    { name: 'notAfterBlock', type: 'uint64' },
  ],
} as const

export const tallyType = [
  { name: 'falseCount', type: 'uint8' },
  { name: 'unverifiableCount', type: 'uint8' },
  { name: 'missingCount', type: 'uint8' },
  { name: 'mismatchCount', type: 'uint8' },
  { name: 'violationCount', type: 'uint8' },
] as const

export const verdictTypes = {
  Verdict: [
    { name: 'intentHash', type: 'bytes32' },
    { name: 'outcome', type: 'uint8' },
    { name: 'checkedAtBlock', type: 'uint64' },
    { name: 'receiptHash', type: 'bytes32' },
    { name: 'tally', type: 'Tally' },
    { name: 'premisesHash', type: 'bytes32' },
  ],
  Tally: tallyType,
} as const

export const overrideTypes = {
  Override: [{ name: 'intentHash', type: 'bytes32' }],
} as const

export type GateDomain = {
  name: typeof DOMAIN_NAME
  version: typeof DOMAIN_VERSION
  chainId: number
  verifyingContract: Address
}

/**
 * Ruleset REASON-R0, domain version 1. Kept so the receipts the v1 gate executed (the first receipt
 * of 2026-09-25 among them) stay verifiable by anyone. Never used to sign.
 */
export const LEGACY_V1 = {
  version: '1',
  verdictTypes: {
    Verdict: [
      { name: 'intentHash', type: 'bytes32' },
      { name: 'outcome', type: 'uint8' },
      { name: 'checkedAtBlock', type: 'uint64' },
      { name: 'receiptHash', type: 'bytes32' },
    ],
  },
} as const

export type LegacyGateDomain = Omit<GateDomain, 'version'> & { version: typeof LEGACY_V1.version }

export function legacyGateDomain(chainId: number, gate: Address): LegacyGateDomain {
  return { name: DOMAIN_NAME, version: LEGACY_V1.version, chainId, verifyingContract: gate }
}

/** Digest of a v1 Verdict, for verifying receipts the v1 gate executed. */
export function legacyVerdictDigest(
  domain: LegacyGateDomain,
  verdict: Omit<VerdictMessage, 'tally' | 'premisesHash'>,
): Hex {
  return hashTypedData({ domain, types: LEGACY_V1.verdictTypes, primaryType: 'Verdict', message: verdict })
}

export type IntentMessage = {
  vault: Address
  dataHash: Hex
  claimsHash: Hex
  nonce: bigint
  notAfterBlock: bigint
}

export type VerdictMessage = {
  intentHash: Hex
  outcome: 1 | 2 | 3
  checkedAtBlock: bigint
  receiptHash: Hex
  tally: Tally
  premisesHash: Hex
}

export function gateDomain(chainId: number, gate: Address): GateDomain {
  return { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId, verifyingContract: gate }
}

/** The gate's intentHash: the full EIP-712 digest of Intent under the gate's domain. */
export function hashIntent(domain: GateDomain, intent: IntentMessage): Hex {
  return hashTypedData({ domain, types: intentTypes, primaryType: 'Intent', message: intent })
}

export function verdictDigest(domain: GateDomain, verdict: VerdictMessage): Hex {
  return hashTypedData({ domain, types: verdictTypes, primaryType: 'Verdict', message: verdict })
}

/** Digest the owner signs to override a WAIT. */
export function overrideDigest(domain: GateDomain, intentHash: Hex): Hex {
  return hashTypedData({
    domain,
    types: overrideTypes,
    primaryType: 'Override',
    message: { intentHash },
  })
}

export async function signVerdict(
  account: LocalAccount,
  domain: GateDomain,
  verdict: VerdictMessage,
): Promise<Hex> {
  return account.signTypedData({
    domain,
    types: verdictTypes,
    primaryType: 'Verdict',
    message: verdict,
  })
}
