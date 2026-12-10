import { encodeAbiParameters, getAddress, keccak256, stringToHex } from 'viem'
import type { Address, Hex } from 'viem'

/**
 * The key a Proof of Reason verdict is filed under in the ERC-8004 Validation Registry, and the check
 * a reader runs on what it finds there.
 *
 * Before bound-v1 the key was the EIP-712 intent hash alone. That commits to the chain and the gate,
 * which are in the gate's domain, but not to the agent or the validator, and the interim registry
 * keys a record by requestHash only: whoever files a hash first owns that record. A reader that looked
 * a verdict up by its intent hash could be handed a record someone else opened.
 *
 * bound-v1 hashes the intent together with the registry, the ERC-8004 agent id and the validator,
 * under a domain tag. A record found under that key is refused by checkRegistryRecord unless it names
 * the validator and the agent the key commits to. Anyone can still file under a key first, which
 * blocks the validator's own write for that one verdict (the receipt then carries the error), but such
 * a record can no longer pass for the validator's. ReasonGate and KuruGate never read the registry,
 * so execution is unaffected either way.
 */
export const REGISTRY_KEY_VERSION = 'bound-v1' as const

/** keccak256("proof-of-reason/registry-key/bound-v1"): separates these keys from any other hash. */
export const REGISTRY_KEY_TAG: Hex = keccak256(stringToHex('proof-of-reason/registry-key/bound-v1'))

export type RegistryKeyInput = {
  /** The ValidationRegistry the record is filed in. */
  registry: Address
  /** The gate's EIP-712 intent hash: it already commits to the chain id and the gate. */
  intentHash: Hex
  /** The ERC-8004 agent id the record is filed against. */
  agentId: bigint
  /** The validator that signs the verdict and files the record. */
  validator: Address
}

/** keccak256(abi.encode(TAG, registry, intentHash, agentId, validator)). */
export function registryRequestHash(input: RegistryKeyInput): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'address' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
      [REGISTRY_KEY_TAG, getAddress(input.registry), input.intentHash, input.agentId, getAddress(input.validator)],
    ),
  )
}

export type RegistryKey =
  | { kind: typeof REGISTRY_KEY_VERSION; key: Hex }
  /** A receipt from before bound-v1: its record is filed under the intent hash. */
  | { kind: 'legacy'; key: Hex }
  | { kind: 'refused'; reason: string }

/**
 * Where a receipt's record lives. A bound-v1 receipt names its requestHash, and it must equal the key
 * recomputed from the receipt's own intent, agent id and registry and the validator the reader
 * expects, or the receipt is refused. A receipt that names no key is from before bound-v1.
 */
export function registryKeyFor(args: RegistryKeyInput & { requestHash?: Hex | undefined; key?: string | undefined }): RegistryKey {
  if (args.key === undefined && args.requestHash === undefined) return { kind: 'legacy', key: args.intentHash }
  if (args.key !== REGISTRY_KEY_VERSION) return { kind: 'refused', reason: `unknown registry key version ${String(args.key)}` }
  if (args.requestHash === undefined) return { kind: 'refused', reason: 'bound-v1 receipt names no requestHash' }
  const expected = registryRequestHash(args)
  if (args.requestHash.toLowerCase() !== expected.toLowerCase()) {
    return { kind: 'refused', reason: 'requestHash does not commit to this intent, agent, registry and validator' }
  }
  return { kind: REGISTRY_KEY_VERSION, key: expected }
}

/** The fields of ValidationRegistry.getValidation a reader needs. */
export type RegistryRecord = {
  validator: Address
  agentId: bigint
  answered: boolean
  response: number
  responseHash: Hex
  tag: string
}

export type ExpectedRegistryRecord = {
  validator: Address
  agentId: bigint
  response: number
  responseHash: Hex
  tag: string
}

export type RegistryRecordCheck = { ok: boolean; failed: (keyof RegistryRecord)[] }

/**
 * The refusing readback: a record counts only if the expected validator answered it, for the expected
 * agent, with this receipt's hash, outcome and ruleset. Anything else is reported by name.
 */
export function checkRegistryRecord(record: RegistryRecord, expected: ExpectedRegistryRecord): RegistryRecordCheck {
  const failed: (keyof RegistryRecord)[] = []
  if (!record.answered) failed.push('answered')
  if (record.validator.toLowerCase() !== expected.validator.toLowerCase()) failed.push('validator')
  if (record.agentId !== expected.agentId) failed.push('agentId')
  if (record.response !== expected.response) failed.push('response')
  if (record.responseHash.toLowerCase() !== expected.responseHash.toLowerCase()) failed.push('responseHash')
  if (record.tag !== expected.tag) failed.push('tag')
  return { ok: failed.length === 0, failed }
}
