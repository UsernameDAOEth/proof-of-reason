import { describe, expect, it } from 'vitest'
import type { Address, Hex } from 'viem'
import {
  REGISTRY_KEY_TAG,
  checkRegistryRecord,
  registryKeyFor,
  registryRequestHash,
} from '../src/registry-key.ts'
import type { RegistryRecord } from '../src/registry-key.ts'

const REGISTRY: Address = '0x8e2b835d43bB93cE46CcA9994f41596dB162007C'
const VALIDATOR: Address = '0xEC37691732204714DDfd024B67F1B7abfcF3FC9E'
const OTHER: Address = '0x51f4C1d5eF8A91A0b0e8e7b0a6Ba1F2d1A9a8B7c'
const INTENT = `0x${'11'.repeat(32)}` as Hex
const RECEIPT = `0x${'22'.repeat(32)}` as Hex
const AGENT = 10258n

const input = { registry: REGISTRY, intentHash: INTENT, agentId: AGENT, validator: VALIDATOR }

describe('registryRequestHash', () => {
  it('matches the golden vector computed independently with cast', () => {
    // cast keccak "proof-of-reason/registry-key/bound-v1"
    expect(REGISTRY_KEY_TAG).toBe('0x971fc35de3fae86da0eaa3ca88bd4d9c5e713b4ee9a3eee30869706693ecffd7')
    // cast keccak $(cast abi-encode "f(bytes32,address,bytes32,uint256,address)" TAG REGISTRY INTENT 10258 VALIDATOR)
    expect(registryRequestHash(input)).toBe('0x90a64f0fed04f0dbe62e19754d949fdac231f1df3a6b3a0c69d2c8ba41a12967')
  })

  it('is never the intent hash itself', () => {
    expect(registryRequestHash(input)).not.toBe(INTENT)
  })

  it('changes with the agent, the validator, the registry and the intent', () => {
    const base = registryRequestHash(input)
    expect(registryRequestHash({ ...input, agentId: AGENT + 1n })).not.toBe(base)
    expect(registryRequestHash({ ...input, validator: OTHER })).not.toBe(base)
    expect(registryRequestHash({ ...input, registry: OTHER })).not.toBe(base)
    expect(registryRequestHash({ ...input, intentHash: RECEIPT })).not.toBe(base)
  })

  it('does not depend on address case', () => {
    expect(registryRequestHash({ ...input, validator: VALIDATOR.toLowerCase() as Address })).toBe(
      registryRequestHash(input),
    )
  })
})

describe('registryKeyFor', () => {
  it('reads a receipt that names no key as legacy, filed under its intent hash', () => {
    expect(registryKeyFor(input)).toEqual({ kind: 'legacy', key: INTENT })
  })

  it('accepts a bound-v1 receipt whose requestHash commits to its own intent, agent and validator', () => {
    const requestHash = registryRequestHash(input)
    expect(registryKeyFor({ ...input, key: 'bound-v1', requestHash })).toEqual({ kind: 'bound-v1', key: requestHash })
    expect(registryKeyFor({ ...input, key: 'bound-v1', requestHash: requestHash.toUpperCase().replace('0X', '0x') as Hex }))
      .toMatchObject({ kind: 'bound-v1' })
  })

  it('refuses a requestHash made for another agent or another validator', () => {
    const otherAgent = registryRequestHash({ ...input, agentId: 7n })
    const otherValidator = registryRequestHash({ ...input, validator: OTHER })
    expect(registryKeyFor({ ...input, key: 'bound-v1', requestHash: otherAgent }).kind).toBe('refused')
    expect(registryKeyFor({ ...input, key: 'bound-v1', requestHash: otherValidator }).kind).toBe('refused')
  })

  it('refuses an unknown key version and a bound-v1 receipt with no requestHash', () => {
    expect(registryKeyFor({ ...input, key: 'bound-v9', requestHash: registryRequestHash(input) }).kind).toBe('refused')
    expect(registryKeyFor({ ...input, key: 'bound-v1' }).kind).toBe('refused')
  })
})

describe('checkRegistryRecord', () => {
  const expected = { validator: VALIDATOR, agentId: AGENT, response: 100, responseHash: RECEIPT, tag: 'REASON-R1' }
  const record: RegistryRecord = { ...expected, answered: true }

  it('accepts the record the expected validator filed for the expected agent', () => {
    expect(checkRegistryRecord(record, expected)).toEqual({ ok: true, failed: [] })
    expect(checkRegistryRecord({ ...record, validator: VALIDATOR.toLowerCase() as Address }, expected).ok).toBe(true)
  })

  it('refuses a record someone else opened first under the same key', () => {
    // A volunteered record names its sender as validator; a filed request names the requester's agent.
    expect(checkRegistryRecord({ ...record, validator: OTHER }, expected)).toEqual({ ok: false, failed: ['validator'] })
    expect(checkRegistryRecord({ ...record, agentId: 7n }, expected)).toEqual({ ok: false, failed: ['agentId'] })
    expect(checkRegistryRecord({ ...record, answered: false, validator: OTHER, agentId: 7n }, expected).failed).toEqual([
      'answered',
      'validator',
      'agentId',
    ])
  })

  it('refuses a record that disagrees with the receipt it is supposed to seal', () => {
    expect(checkRegistryRecord({ ...record, response: 0 }, expected).failed).toEqual(['response'])
    expect(checkRegistryRecord({ ...record, responseHash: INTENT }, expected).failed).toEqual(['responseHash'])
    expect(checkRegistryRecord({ ...record, tag: 'REASON-R0' }, expected).failed).toEqual(['tag'])
  })
})
