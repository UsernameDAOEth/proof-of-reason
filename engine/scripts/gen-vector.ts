// Prints the golden vector shared by engine/test/sign.test.ts and
// contracts/test/ReasonGate.t.sol (test_goldenVector_matchesEngine). Test key only; never a real key.
// Usage: node --experimental-strip-types scripts/gen-vector.ts   (run from engine/)
import { encodeAbiParameters, encodeFunctionData, keccak256, parseAbiParameters, stringToBytes } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { marketId, vaultAbi } from '../src/action.ts'
import { premisesHash } from '../src/premises.ts'
import type { Premise } from '../src/premises.ts'
import { gateDomain, hashIntent, overrideDigest, signVerdict, verdictDigest } from '../src/sign.ts'

const TEST_VALIDATOR_KEY = `0x${(0xb0bn).toString(16).padStart(64, '0')}` as const
const params = {
  loanToken: '0x0000000000000000000000000000000000001000',
  collateralToken: '0x0000000000000000000000000000000000002000',
  oracle: '0x0000000000000000000000000000000000003000',
  irm: '0x0000000000000000000000000000000000004000',
  lltv: 860_000_000_000_000_000n,
} as const
const domain = gateDomain(31337, '0x1111111111111111111111111111111111111111')
const data = encodeFunctionData({
  abi: vaultAbi,
  functionName: 'allocate',
  args: [
    '0x3333333333333333333333333333333333333333',
    encodeAbiParameters(parseAbiParameters('(address,address,address,address,uint256)'), [
      [params.loanToken, params.collateralToken, params.oracle, params.irm, params.lltv],
    ]),
    1_000_000_000n,
  ],
})
const intentHash = hashIntent(domain, {
  vault: '0x2222222222222222222222222222222222222222',
  dataHash: keccak256(data),
  claimsHash: keccak256(stringToBytes('claims')),
  nonce: 7n,
  notAfterBlock: 1010n,
})
const market = marketId(params)
const premises: Premise[] = [
  { subject: market, kind: 1, lo: 790_000_000_000_000_000n, hi: 810_000_000_000_000_000n },
  { subject: market, kind: 2, lo: 100_000_000_000n, hi: (1n << 256n) - 1n },
]
const verdict = {
  intentHash,
  outcome: 1 as const,
  checkedAtBlock: 999n,
  receiptHash: keccak256(stringToBytes('receipt')),
  tally: { falseCount: 0, unverifiableCount: 0, missingCount: 0, mismatchCount: 0, violationCount: 0 },
  premisesHash: premisesHash(premises),
}
const account = privateKeyToAccount(TEST_VALIDATOR_KEY)
console.log(
  JSON.stringify(
    {
      marketId: market,
      dataHash: keccak256(data),
      intentHash,
      premisesHash: verdict.premisesHash,
      emptyPremisesHash: premisesHash([]),
      verdictDigest: verdictDigest(domain, verdict),
      overrideDigest: overrideDigest(domain, intentHash),
      signature: await signVerdict(account, domain, verdict),
    },
    null,
    2,
  ),
)
