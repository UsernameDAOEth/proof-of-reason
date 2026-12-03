import { encodeAbiParameters, keccak256, maxUint256, pad, parseUnits } from 'viem'
import type { Address, Hex } from 'viem'
import { TOLERANCE_SLACK_PP, parseAnyClaims } from './claims.ts'
import type { AnyClaim } from './claims.ts'

/**
 * Ruleset REASON-R1: the premises the chain re-asserts at execution.
 *
 * A premise is an integer bound on one value the gate can read itself, in the same block it forwards
 * the call. The validator derives the bounds from the agent's claims with the functions below, signs
 * keccak256(abi.encode(premises)) inside the Verdict, and the gate reads every subject back before it
 * moves anything (contracts/src/VerdictRule.sol, ReasonGate._reassert, KuruGate._reassert).
 *
 * Only claim kinds the chain can evaluate with integer arithmetic become premises:
 *   utilization  -> kind 1, totalBorrowAssets * 1e18 / totalSupplyAssets, bounds in WAD
 *   liquidity    -> kind 2, totalSupplyAssets - totalBorrowAssets, lower bound in loan-token atomic units
 *   kuru_book    -> kind 3 best bid and kind 4 best ask, quote per base scaled by 1e18
 * Rate claims need the IRM and exp(), identity claims are fixed by construction (the market id is the
 * hash of its parameters), and decision and position claims are not chain state, so none of those
 * become premises. What the chain cannot re-check stays a validator observation at checkedAtBlock,
 * and the receipt says which is which.
 *
 * Bounds are integers derived from the claim's decimals by toUnits: exact for the decimal the agent
 * wrote, cut (never rounded) past the last unit, so a bound can be one unit tighter than the float
 * comparison in compare.ts and never looser. The slack every comparison carries, TOLERANCE_SLACK_PP,
 * is eight or more orders of magnitude wider than that cut.
 *
 * A re-assertion is one more condition on execution, never one less: the gate reverts on a premise
 * outside its bounds and on any kind or subject it cannot read.
 */
export type Premise = {
  /** A Morpho market id, or a venue address left-padded to 32 bytes. */
  subject: Hex
  kind: 1 | 2 | 3 | 4
  lo: bigint
  hi: bigint
}

export const PREMISE_KIND = {
  utilizationWad: 1,
  withdrawable: 2,
  bestBidWad: 3,
  bestAskWad: 4,
} as const

export const PREMISE_KIND_LABEL: Record<Premise['kind'], string> = {
  1: 'utilization (WAD)',
  2: 'withdrawable (loan-token atomic units)',
  3: 'best bid (quote per base, 1e18)',
  4: 'best ask (quote per base, 1e18)',
}

/** ABI shape of VerdictRule.Premise[]; hashed the same way on both sides. */
export const premisesAbi = [
  {
    type: 'tuple[]',
    components: [
      { name: 'subject', type: 'bytes32' },
      { name: 'kind', type: 'uint8' },
      { name: 'lo', type: 'uint256' },
      { name: 'hi', type: 'uint256' },
    ],
  },
] as const

/**
 * A decimal number to fixed-point units, deterministically. The number's shortest round-trip decimal
 * rendering (the string JavaScript prints for it) is parsed exactly, and any digits past `decimals`
 * are cut, never rounded, so a bound is at most one unit tighter than the real number and never
 * looser. Exponent forms (1e-7) fall back to toFixed(decimals). Non-positive values give 0.
 */
export function toUnits(value: number, decimals: number): bigint {
  if (!Number.isFinite(value)) throw new TypeError(`non-finite number ${value}`)
  if (value <= 0) return 0n
  let rendered = value.toString()
  if (rendered.includes('e')) rendered = value.toFixed(decimals)
  const [whole, fraction = ''] = rendered.split('.')
  const cut = fraction.slice(0, decimals)
  return parseUnits(cut.length > 0 ? `${whole}.${cut}` : whole!, decimals)
}

/** A percentage to WAD: 89.54 percent is 895400000000000000. */
export function pctToWad(pct: number): bigint {
  return toUnits(pct, 16)
}

/** A quote-per-base price to its 1e18 scaling: 0.025188 is 25188000000000000. */
export function priceToWad(price: number): bigint {
  return toUnits(price, 18)
}

export function addressSubject(address: Address): Hex {
  return pad(address.toLowerCase() as Address, { size: 32 })
}

/**
 * Bounds mirror compare.ts exactly. An absolute tolerance claim is TRUE when
 * |observed - claimed| <= tolerancePp + slack, so the bound is claimed plus or minus that. A relative
 * tolerance claim is TRUE when |observed - claimed| / claimed * 100 <= tolerancePp + slack, so the
 * bound is claimed times one plus or minus (tolerancePp + slack) / 100. A floor claim has no upper
 * bound. The slack is TOLERANCE_SLACK_PP, the same constant every comparison adds.
 */
export function premisesOf(claimsInput: readonly AnyClaim[]): Premise[] {
  const claims = parseAnyClaims(claimsInput)
  const out: Premise[] = []
  for (const claim of claims) {
    switch (claim.kind) {
      case 'utilization': {
        const tol = claim.tolerancePp + TOLERANCE_SLACK_PP
        out.push({
          subject: claim.market as Hex,
          kind: PREMISE_KIND.utilizationWad,
          lo: pctToWad(claim.valuePct - tol),
          hi: pctToWad(claim.valuePct + tol),
        })
        break
      }
      case 'liquidity':
        out.push({
          subject: claim.market as Hex,
          kind: PREMISE_KIND.withdrawable,
          lo: BigInt(claim.minWithdrawable),
          hi: maxUint256,
        })
        break
      case 'kuru_book': {
        const rel = (claim.tolerancePp + TOLERANCE_SLACK_PP) / 100
        const subject = addressSubject(claim.market as Address)
        out.push({
          subject,
          kind: PREMISE_KIND.bestBidWad,
          lo: priceToWad(claim.bestBid * (1 - rel)),
          hi: priceToWad(claim.bestBid * (1 + rel)),
        })
        out.push({
          subject,
          kind: PREMISE_KIND.bestAskWad,
          lo: priceToWad(claim.bestAsk * (1 - rel)),
          hi: priceToWad(claim.bestAsk * (1 + rel)),
        })
        break
      }
      default:
        break
    }
  }
  return out
}

/** keccak256(abi.encode(premises)), the value signed inside the Verdict as premisesHash. */
export function premisesHash(premises: readonly Premise[]): Hex {
  return keccak256(
    encodeAbiParameters(premisesAbi, [
      premises.map((p) => ({ subject: p.subject, kind: p.kind, lo: p.lo, hi: p.hi })),
    ]),
  )
}

/** true when `observed` lies inside the premise. What the gate computes with VerdictRule.held. */
export function premiseHeld(premise: Premise, observed: bigint): boolean {
  return observed >= premise.lo && observed <= premise.hi
}
