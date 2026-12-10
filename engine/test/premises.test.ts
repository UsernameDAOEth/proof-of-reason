import { describe, expect, it } from 'vitest'
import { decodeAbiParameters, encodeAbiParameters, keccak256, maxUint256 } from 'viem'
import type { Address } from 'viem'
import { TOLERANCE_SLACK_PP } from '../src/claims.ts'
import type { ClaimV0, TypedDecisionClaim } from '../src/claims.ts'
import { compare, withinRelativeTolerance, withinTolerance } from '../src/compare.ts'
import { utilizationWad, withdrawable } from '../src/morpho.ts'
import {
  PREMISE_KIND,
  addressSubject,
  pctToWad,
  premiseHeld,
  premisesAbi,
  premisesHash,
  premisesOf,
  priceToWad,
  toUnits,
} from '../src/premises.ts'
import { FIXTURE_ID, FIXTURE_MARKET } from './fixtures.ts'

const KURU_MARKET: Address = '0x065C9d28E428A0db40191a54d33d5b7c71a9C394'

const utilization: ClaimV0 = {
  id: 'u1',
  kind: 'utilization',
  sourceSpan: null,
  market: FIXTURE_ID,
  valuePct: 80,
  tolerancePp: 1,
}
const liquidity: ClaimV0 = {
  id: 'l1',
  kind: 'liquidity',
  sourceSpan: null,
  market: FIXTURE_ID,
  minWithdrawable: '100000000000',
}
const rate: ClaimV0 = {
  id: 'r1',
  kind: 'rate',
  sourceSpan: null,
  market: FIXTURE_ID,
  side: 'supply',
  valuePct: 2.3,
  basis: 'APY',
  compounding: 'continuous',
  window: { type: 'instant' },
  tolerancePp: 0.1,
}
const book: TypedDecisionClaim = {
  id: 'k1',
  kind: 'kuru_book',
  sourceSpan: null,
  market: KURU_MARKET,
  bestBid: 0.025188,
  bestAsk: 0.025199,
  tolerancePp: 0.5,
}

describe('conversions', () => {
  it('pctToWad is the exact decimal the number prints as, floored at 0', () => {
    expect(pctToWad(80)).toBe(800_000_000_000_000_000n)
    expect(pctToWad(89.54)).toBe(895_400_000_000_000_000n)
    expect(pctToWad(100)).toBe(1_000_000_000_000_000_000n)
    expect(pctToWad(78.999999999)).toBe(789_999_999_990_000_000n)
    expect(pctToWad(0)).toBe(0n)
    expect(pctToWad(-0.5)).toBe(0n)
    expect(pctToWad(1e-9)).toBe(10_000_000n)
    expect(() => pctToWad(Number.NaN)).toThrow(TypeError)
    expect(() => pctToWad(Number.POSITIVE_INFINITY)).toThrow(TypeError)
  })

  it('priceToWad is the exact decimal the number prints as, cut past 18 places', () => {
    expect(priceToWad(0.025188)).toBe(25_188_000_000_000_000n)
    expect(priceToWad(1)).toBe(1_000_000_000_000_000_000n)
    expect(priceToWad(0)).toBe(0n)
    expect(priceToWad(1e-7)).toBe(100_000_000_000n)
    // A computed value with more digits than fit: cut, never rounded up.
    expect(toUnits(0.1 + 0.2, 18)).toBe(300_000_000_000_000_040n)
    expect(toUnits(1.23456789012345678901234, 18)).toBe(1_234_567_890_123_456_700n)
    expect(toUnits(2.5, 0)).toBe(2n)
  })

  it('addressSubject left-pads the address to 32 bytes, lower case', () => {
    expect(addressSubject(KURU_MARKET)).toBe(
      '0x000000000000000000000000065c9d28e428a0db40191a54d33d5b7c71a9c394',
    )
  })
})

describe('premisesOf', () => {
  it('turns utilization and liquidity claims into Morpho premises, in claim order, and skips rate', () => {
    const premises = premisesOf([rate, utilization, liquidity])
    expect(premises).toEqual([
      {
        subject: FIXTURE_ID,
        kind: PREMISE_KIND.utilizationWad,
        lo: pctToWad(80 - 1 - TOLERANCE_SLACK_PP),
        hi: pctToWad(80 + 1 + TOLERANCE_SLACK_PP),
      },
      { subject: FIXTURE_ID, kind: PREMISE_KIND.withdrawable, lo: 100_000_000_000n, hi: maxUint256 },
    ])
    expect(premises[0]!.lo).toBe(789_999_999_990_000_000n)
    expect(premises[0]!.hi).toBe(810_000_000_010_000_000n)
  })

  it('turns a kuru_book claim into a bid premise and an ask premise on the venue', () => {
    const premises = premisesOf([book])
    expect(premises).toHaveLength(2)
    const rel = (0.5 + TOLERANCE_SLACK_PP) / 100
    expect(premises[0]).toEqual({
      subject: addressSubject(KURU_MARKET),
      kind: PREMISE_KIND.bestBidWad,
      lo: priceToWad(0.025188 * (1 - rel)),
      hi: priceToWad(0.025188 * (1 + rel)),
    })
    expect(premises[1]!.kind).toBe(PREMISE_KIND.bestAskWad)
    expect(premises[0]!.lo < priceToWad(0.025188)).toBe(true)
    expect(premises[0]!.hi > priceToWad(0.025188)).toBe(true)
  })

  it('gives no premise for kinds the chain cannot evaluate', () => {
    expect(premisesOf([rate])).toEqual([])
    const identity: ClaimV0 = {
      id: 'i1',
      kind: 'identity',
      sourceSpan: null,
      market: FIXTURE_ID,
      loanToken: '0x0000000000000000000000000000000000001000',
      collateralToken: '0x0000000000000000000000000000000000002000',
      oracle: '0x0000000000000000000000000000000000003000',
      irm: '0x0000000000000000000000000000000000004000',
      lltv: '860000000000000000',
    }
    expect(premisesOf([identity])).toEqual([])
  })

  it('a utilization claim near 0 or 100 clamps at 0 and never below', () => {
    const [p] = premisesOf([{ ...utilization, valuePct: 0.5, tolerancePp: 1 }])
    expect(p!.lo).toBe(0n)
    expect(p!.hi).toBe(pctToWad(1.5 + TOLERANCE_SLACK_PP))
  })
})

describe('bounds agree with compare.ts', () => {
  it('utilization: the chain check on the fixture market matches the engine verdict at the edges', () => {
    const [p] = premisesOf([utilization])
    // The fixture market: 80 percent exactly.
    const observed = utilizationWad(FIXTURE_MARKET)
    expect(observed).toBe(800_000_000_000_000_000n)
    expect(premiseHeld(p!, observed)).toBe(true)
    expect(withinTolerance(80, 80, 1)).toBe(true)

    // 81 percent: at tolerance, TRUE for the engine and held on chain.
    const at = { ...FIXTURE_MARKET, totalBorrowAssets: 810_000_000_000n }
    expect(premiseHeld(p!, utilizationWad(at))).toBe(true)
    expect(withinTolerance(80, 81, 1)).toBe(true)

    // 81.5 percent: FALSE for the engine and refuted on chain.
    const over = { ...FIXTURE_MARKET, totalBorrowAssets: 815_000_000_000n }
    expect(premiseHeld(p!, utilizationWad(over))).toBe(false)
    expect(withinTolerance(80, 81.5, 1)).toBe(false)
  })

  it('liquidity: floor at the same atomic amount, no upper bound', () => {
    const [p] = premisesOf([liquidity])
    expect(premiseHeld(p!, withdrawable(FIXTURE_MARKET))).toBe(true)
    expect(premiseHeld(p!, 100_000_000_000n)).toBe(true)
    expect(premiseHeld(p!, 99_999_999_999n)).toBe(false)
    expect(premiseHeld(p!, maxUint256)).toBe(true)
  })

  it('kuru_book: the relative band matches withinRelativeTolerance', () => {
    const [bid] = premisesOf([book])
    const lo = Number(bid!.lo) / 1e18
    const hi = Number(bid!.hi) / 1e18
    expect(withinRelativeTolerance(0.025188, lo, 0.5)).toBe(true)
    expect(withinRelativeTolerance(0.025188, hi, 0.5)).toBe(true)
    expect(withinRelativeTolerance(0.025188, lo * 0.999, 0.5)).toBe(false)
    expect(withinRelativeTolerance(0.025188, hi * 1.001, 0.5)).toBe(false)
  })

  it('a claim the engine finds FALSE is a premise the chain refutes on the same state', () => {
    const [p] = premisesOf([utilization])
    const drifted = { ...FIXTURE_MARKET, totalBorrowAssets: 820_000_000_000n }
    const result = compare(utilization, {
      kind: 'utilization',
      market: FIXTURE_ID,
      block: 1_000n,
      samples: [{ block: 1_000n, valuePct: 82 }],
      valuePct: 82,
      unverifiable: null,
    })
    expect(result.status).toBe('FALSE')
    expect(premiseHeld(p!, utilizationWad(drifted))).toBe(false)
  })
})

describe('premisesHash', () => {
  it('is keccak256(abi.encode(Premise[])) and the encoding decodes back to the same tuples', () => {
    const premises = premisesOf([utilization, liquidity])
    const tuples = premises.map((p) => ({ subject: p.subject, kind: p.kind, lo: p.lo, hi: p.hi }))
    const encoded = encodeAbiParameters(premisesAbi, [tuples])
    expect(premisesHash(premises)).toBe(keccak256(encoded))
    const [decoded] = decodeAbiParameters(premisesAbi, encoded)
    expect(decoded).toEqual(tuples)
    // abi.encode of one dynamic array: an offset word, the length, then four words per premise.
    expect((encoded.length - 2) / 64).toBe(2 + premises.length * 4)
  })

  it('matches the Solidity vectors: no premises, and the golden two', () => {
    expect(premisesHash([])).toBe('0x569e75fc77c1a856f6daaf9e69d8a9566ca34aa47f9133711ce065a571af0cfd')
    expect(
      premisesHash([
        { subject: FIXTURE_ID, kind: 1, lo: 790_000_000_000_000_000n, hi: 810_000_000_000_000_000n },
        { subject: FIXTURE_ID, kind: 2, lo: 100_000_000_000n, hi: maxUint256 },
      ]),
    ).toBe('0x79c847ee8ad764cf3bfc4c6ae37389c7f334f85171db7964f3ced2d4d4bef49c')
  })

  it('changes with order and every field', () => {
    const premises = premisesOf([utilization, liquidity])
    const base = premisesHash(premises)
    expect(premisesHash([premises[1]!, premises[0]!])).not.toBe(base)
    expect(premisesHash([{ ...premises[0]!, hi: premises[0]!.hi + 1n }, premises[1]!])).not.toBe(base)
    expect(premisesHash([{ ...premises[0]!, kind: 2 }, premises[1]!])).not.toBe(base)
    expect(premisesHash([{ ...premises[0]!, subject: keccak256('0x01') }, premises[1]!])).not.toBe(base)
  })
})
