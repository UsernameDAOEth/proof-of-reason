import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  encodeAbiParameters,
  encodeFunctionData,
  hexToBigInt,
  keccak256,
  parseAbiParameters,
  recoverTypedDataAddress,
  stringToBytes,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { vaultAbi } from '../src/action.ts'
import {
  DOMAIN_NAME,
  DOMAIN_VERSION,
  gateDomain,
  hashIntent,
  overrideDigest,
  signVerdict,
  verdictDigest,
  verdictTypes,
} from '../src/sign.ts'
import type { VerdictMessage } from '../src/sign.ts'
import { premisesHash } from '../src/premises.ts'
import type { Premise } from '../src/premises.ts'
import { FIXTURE_ID, FIXTURE_PARAMS } from './fixtures.ts'

// Test-only key, the same value as validatorKey in ReasonGate.t.sol. Never a real key.
const TEST_VALIDATOR_KEY = `0x${(0xb0bn).toString(16).padStart(64, '0')}` as const
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n

// Golden vector shared with test_goldenVector_matchesEngine in contracts/test/ReasonGate.t.sol
// (domain version 2, ruleset REASON-R1). scripts/gen-vector.ts prints it.
const VECTOR = {
  chainId: 31337,
  gate: '0x1111111111111111111111111111111111111111',
  vault: '0x2222222222222222222222222222222222222222',
  adapter: '0x3333333333333333333333333333333333333333',
  dataHash: '0x6bfe543c311e01a4e0ae47c86eb1296148673e5cffc81fcc561470328455401d',
  intentHash: '0x156609e498cb1fb514f6218cb25fe4c1306058113d4448a91ce8f98f5d004d69',
  premisesHash: '0x79c847ee8ad764cf3bfc4c6ae37389c7f334f85171db7964f3ced2d4d4bef49c',
  emptyPremisesHash: '0x569e75fc77c1a856f6daaf9e69d8a9566ca34aa47f9133711ce065a571af0cfd',
  verdictDigest: '0x2e82beb6f7c4907f771f7d49c81376d316ee25a008cc891551eea1c5bd757ee3',
  overrideDigest: '0x5018264b9538b172a2e68bef80c600657431a73e9026ce7055e0246ddc3518a6',
  signature:
    '0xf00685b861e6378af5ebab0cb766a35695ea5e65b1c067512ac7ca9af2124c1c4f972a02392c0bdcd7278495e851441c2dfd93dd244888b60a3eba7ba1e645371b',
} as const

/** Utilization 80 percent plus or minus 1 pp and a 100,000e6 withdrawable floor on the fixture market. */
const VECTOR_PREMISES: Premise[] = [
  { subject: FIXTURE_ID, kind: 1, lo: 790_000_000_000_000_000n, hi: 810_000_000_000_000_000n },
  { subject: FIXTURE_ID, kind: 2, lo: 100_000_000_000n, hi: (1n << 256n) - 1n },
]
const CLEAR_TALLY = { falseCount: 0, unverifiableCount: 0, missingCount: 0, mismatchCount: 0, violationCount: 0 }

function vectorData() {
  return encodeFunctionData({
    abi: vaultAbi,
    functionName: 'allocate',
    args: [
      VECTOR.adapter,
      encodeAbiParameters(parseAbiParameters('(address,address,address,address,uint256)'), [
        [
          FIXTURE_PARAMS.loanToken,
          FIXTURE_PARAMS.collateralToken,
          FIXTURE_PARAMS.oracle,
          FIXTURE_PARAMS.irm,
          FIXTURE_PARAMS.lltv,
        ],
      ]),
      1_000_000_000n,
    ],
  })
}

function vectorVerdict(intentHash: `0x${string}`): VerdictMessage {
  return {
    intentHash,
    outcome: 1,
    checkedAtBlock: 999n,
    receiptHash: keccak256(stringToBytes('receipt')),
    tally: CLEAR_TALLY,
    premisesHash: premisesHash(VECTOR_PREMISES),
  }
}

describe('EIP-712 domain and golden vector', () => {
  const domain = gateDomain(VECTOR.chainId, VECTOR.gate)

  it('uses the Proof of Reason domain', () => {
    expect(DOMAIN_NAME).toBe('Proof of Reason')
    expect(DOMAIN_VERSION).toBe('2')
    expect(domain).toEqual({
      name: 'Proof of Reason',
      version: '2',
      chainId: 31337,
      verifyingContract: VECTOR.gate,
    })
  })

  it('reproduces the Solidity intentHash, verdict digest, override digest, and signature', async () => {
    const data = vectorData()
    expect(keccak256(data)).toBe(VECTOR.dataHash)
    const intentHash = hashIntent(domain, {
      vault: VECTOR.vault,
      dataHash: keccak256(data),
      claimsHash: keccak256(stringToBytes('claims')),
      nonce: 7n,
      notAfterBlock: 1_010n,
    })
    expect(intentHash).toBe(VECTOR.intentHash)
    expect(premisesHash(VECTOR_PREMISES)).toBe(VECTOR.premisesHash)
    expect(premisesHash([])).toBe(VECTOR.emptyPremisesHash)
    expect(verdictDigest(domain, vectorVerdict(intentHash))).toBe(VECTOR.verdictDigest)
    expect(overrideDigest(domain, intentHash)).toBe(VECTOR.overrideDigest)

    const account = privateKeyToAccount(TEST_VALIDATOR_KEY)
    expect(await signVerdict(account, domain, vectorVerdict(intentHash))).toBe(VECTOR.signature)
  })
})

describe('signVerdict', () => {
  const account = privateKeyToAccount(TEST_VALIDATOR_KEY)
  const domain = gateDomain(VECTOR.chainId, VECTOR.gate)
  const verdict = vectorVerdict(VECTOR.intentHash)

  it('recovers to the signing account', async () => {
    const signature = await signVerdict(account, domain, verdict)
    const recovered = await recoverTypedDataAddress({
      domain,
      types: verdictTypes,
      primaryType: 'Verdict',
      message: verdict,
      signature,
    })
    expect(recovered).toBe(account.address)
  })

  it('produces a low-s signature', async () => {
    const signature = await signVerdict(account, domain, verdict)
    const s = hexToBigInt(`0x${signature.slice(66, 130)}`)
    expect(s <= SECP256K1_HALF_N).toBe(true)
  })

  it('binds the chain id and the gate', () => {
    const base = verdictDigest(domain, verdict)
    expect(verdictDigest(gateDomain(1, VECTOR.gate), verdict)).not.toBe(base)
    expect(verdictDigest(gateDomain(VECTOR.chainId, VECTOR.vault), verdict)).not.toBe(base)
  })

  it('binds every tally count and the premises', () => {
    const base = verdictDigest(domain, verdict)
    for (const key of Object.keys(CLEAR_TALLY) as (keyof typeof CLEAR_TALLY)[]) {
      expect(verdictDigest(domain, { ...verdict, tally: { ...CLEAR_TALLY, [key]: 1 } })).not.toBe(base)
    }
    expect(verdictDigest(domain, { ...verdict, premisesHash: premisesHash([]) })).not.toBe(base)
    const widened = [VECTOR_PREMISES[0]!, { ...VECTOR_PREMISES[1]!, lo: 0n }]
    expect(verdictDigest(domain, { ...verdict, premisesHash: premisesHash(widened) })).not.toBe(base)
  })

  it('never reads keys from disk or env', () => {
    const source = readFileSync(new URL('../src/sign.ts', import.meta.url), 'utf8')
    expect(source).not.toMatch(/process\.env|node:fs|readFile|privateKeyToAccount|mnemonicToAccount/)
  })
})
