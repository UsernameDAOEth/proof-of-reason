import { keccak256, stringToBytes } from 'viem'
import type { Address, Hex } from 'viem'
import { parseAction, parseAnyClaims, parseAnyMandate, parseClaims } from './claims.ts'
import type { ActionV0, AnyClaim, AnyClaimKind, ClaimV0, Mandate } from './claims.ts'
import type { AnyObservation, ClaimResult } from './compare.ts'
import { OUTCOME_CODE } from './verdict.ts'
import type { FailingItem, Verdict } from './verdict.ts'
import { gateDomain, hashIntent } from './sign.ts'
import { premisesHash, premisesOf } from './premises.ts'
import type { Premise } from './premises.ts'
import { tallyOf } from './tally.ts'
import type { Tally } from './tally.ts'

/**
 * REASON-R1 (2026-09-27): the verdict carries the tally the gate derives the outcome from, and the
 * premises the gate re-asserts on chain at execution. REASON-R0 receipts (engine 0.2.x, domain
 * version 1) have neither and were accepted only by the v1 gate.
 */
export const RULESET = 'REASON-R1'
export const ENGINE_VERSION = '0.3.0'

/** Carried by every receipt whose mandate requires no claim kinds. */
export const PREMISE_CHECK_DISABLED = 'premise check disabled by mandate'

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Canonical JSON: object keys sorted by UTF-16 code unit, no whitespace, bigints as base-10
 * strings. undefined, non-finite numbers, and non-plain objects are rejected.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false'
    case 'string':
      return JSON.stringify(value)
    case 'bigint':
      return JSON.stringify(value.toString())
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`non-finite number ${value}`)
      return JSON.stringify(value)
    case 'undefined':
      throw new TypeError('undefined is not allowed in canonical JSON')
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
      if (!isPlainObject(value)) throw new TypeError('only plain objects are allowed in canonical JSON')
      const record = value as Record<string, unknown>
      const keys = Object.keys(record).sort()
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`
    }
    default:
      throw new TypeError(`${typeof value} is not allowed in canonical JSON`)
  }
}

export function hashCanonical(value: unknown): Hex {
  return keccak256(stringToBytes(canonicalJson(value)))
}

/** The claimsHash bound into the on-chain Intent. */
export function claimsHash(claims: readonly ClaimV0[]): Hex {
  return hashCanonical(parseClaims(claims))
}

export type ReceiptInput = {
  chainId: number
  gate: Address
  vault: Address
  data: Hex
  nonce: bigint
  notAfterBlock: bigint
  claims: readonly AnyClaim[]
  action: ActionV0
  mandate: Mandate
  observations: readonly AnyObservation[]
  results: readonly ClaimResult[]
  verdict: Verdict
  checkedAtBlock: bigint
  /** null for typed claims. */
  modelId: string | null
}

/**
 * What the validator wrote to the ERC-8004 Validation Registry for this receipt, or why it could
 * not. It is recorded after the verdict is signed, because the response it posts is this receipt's
 * own hash, so it can never be inside that hash: `registry` is the one key receiptHash does not
 * cover (RECEIPT_UNSEALED_KEYS), and a reader hashes a stored receipt with the same function either
 * way. Writing it is fail-soft: the verdict stands whatever the registry did.
 */
export type ReceiptRegistryRecord = {
  /** ERC-8004 agent id the response was filed against, decimal. */
  agentId: string | null
  /** The interim ValidationRegistry (docs/MONAD.md section 12), or null when none is configured. */
  address: Address | null
  /** 100 for PASS, 50 for WAIT, 0 for FAIL. */
  response: 0 | 50 | 100
  /** The ruleset version, recorded as the ERC-8004 tag. */
  tag: string
  /**
   * The key the record is filed under: registryRequestHash of this receipt's intent hash, agent id,
   * registry and validator (engine/src/registry-key.ts). Absent on receipts from before bound-v1,
   * whose record is filed under the intent hash.
   */
  requestHash?: Hex
  /** 'bound-v1' whenever requestHash is present. */
  key?: 'bound-v1'
  /** The transaction that carries the response, when one was sent. */
  tx?: Hex
  /** Why no transaction carries it. One of tx or error is always present. */
  error?: string
}

/** The only keys receiptHash does not cover. Everything else is sealed. */
export const RECEIPT_UNSEALED_KEYS = ['registry'] as const

export type Receipt = {
  ruleset: typeof RULESET
  engineVersion: string
  modelId: string | null
  /** Human-readable warnings about the check itself. */
  notices: string[]
  intent: {
    chainId: number
    gate: Address
    vault: Address
    data: Hex
    dataHash: Hex
    claimsHash: Hex
    nonce: bigint
    notAfterBlock: bigint
    intentHash: Hex
  }
  claims: AnyClaim[]
  /**
   * The bounds the gate reads back from the chain at execution, derived from the claims by
   * premises.ts. Claims of a kind the chain cannot evaluate have no entry here and stay validator
   * observations at checkedAtBlock. keccak256(abi.encode(premises)) is signed in the Verdict.
   */
  premises: Premise[]
  action: ActionV0
  mandate: Mandate
  observations: AnyObservation[]
  /** Added after the verdict is signed, and never part of receiptHash. */
  registry?: ReceiptRegistryRecord
  results: ClaimResult[]
  verdict: {
    outcome: Verdict['outcome']
    outcomeCode: 1 | 2 | 3
    checkedAtBlock: bigint
    /** Signed next to the outcome; the gate recomputes the outcome from it. */
    tally: Tally
    premisesHash: Hex
    failing: FailingItem[]
    missingKinds: AnyClaimKind[]
  }
}

export function buildReceipt(input: ReceiptInput): Receipt {
  const claims = parseAnyClaims(input.claims)
  const dataHash = keccak256(input.data)
  const boundClaimsHash = hashCanonical(claims)
  const intentHash = hashIntent(gateDomain(input.chainId, input.gate), {
    vault: input.vault,
    dataHash,
    claimsHash: boundClaimsHash,
    nonce: input.nonce,
    notAfterBlock: input.notAfterBlock,
  })
  const mandate = parseAnyMandate(input.mandate)
  const premises = premisesOf(claims)
  return {
    ruleset: RULESET,
    engineVersion: ENGINE_VERSION,
    modelId: input.modelId,
    notices: mandate.requiredKinds.length === 0 ? [PREMISE_CHECK_DISABLED] : [],
    intent: {
      chainId: input.chainId,
      gate: input.gate,
      vault: input.vault,
      data: input.data,
      dataHash,
      claimsHash: boundClaimsHash,
      nonce: input.nonce,
      notAfterBlock: input.notAfterBlock,
      intentHash,
    },
    claims,
    premises,
    action: parseAction(input.action),
    mandate,
    observations: [...input.observations],
    results: [...input.results],
    verdict: {
      outcome: input.verdict.outcome,
      outcomeCode: OUTCOME_CODE[input.verdict.outcome],
      checkedAtBlock: input.checkedAtBlock,
      tally: tallyOf(input.verdict),
      premisesHash: premisesHash(premises),
      failing: input.verdict.failing,
      missingKinds: input.verdict.missingKinds,
    },
  }
}

/** The receipt as it is sealed: every key except the ones written after the signature. */
export function sealedReceipt(receipt: Receipt): Omit<Receipt, 'registry'> {
  const { registry, ...sealed } = receipt
  void registry
  return sealed
}

/**
 * The hash the validator signs and the gate is given. It covers the whole receipt except
 * RECEIPT_UNSEALED_KEYS, so hashing a stored receipt gives the same value before and after the
 * registry write is recorded.
 */
export function receiptHash(receipt: Receipt): Hex {
  return hashCanonical(sealedReceipt(receipt))
}
