import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CLAIM_KINDS } from '../src/claims.ts'
import type { ClaimKind } from '../src/claims.ts'
import type { ClaimResult, ClaimStatus } from '../src/compare.ts'
import type { ActionMismatch } from '../src/action.ts'
import type { MandateViolation } from '../src/mandate.ts'
import { OUTCOME_CODE, decide } from '../src/verdict.ts'
import { TALLY_MAX, allTallies, decideFromTally, renderVerdictRuleFixture, tallyOf } from '../src/tally.ts'
import type { Tally } from '../src/tally.ts'

const STATUSES: readonly ClaimStatus[] = ['TRUE', 'FALSE', 'UNVERIFIABLE']
const MISMATCH: ActionMismatch = { source: 'action', field: 'assets', claimed: '1', observed: '2', block: null }
const VIOLATION: MandateViolation = {
  source: 'mandate',
  rule: 'allowedMarkets',
  claimed: '0x01',
  observed: 'not in mandate.allowedMarkets',
  block: null,
}

type Slot = { kind: ClaimKind; status: ClaimStatus }

function* claimLists(max: number): Generator<Slot[]> {
  const slots: Slot[] = CLAIM_KINDS.flatMap((kind) => STATUSES.map((status) => ({ kind, status })))
  function* build(prefix: Slot[]): Generator<Slot[]> {
    yield prefix
    if (prefix.length === max) return
    for (const slot of slots) yield* build([...prefix, slot])
  }
  yield* build([])
}

function toResults(slots: Slot[]): ClaimResult[] {
  return slots.map((s, i) => ({
    id: `c${i}`,
    kind: s.kind,
    status: s.status,
    claimed: i,
    observed: s.status === 'UNVERIFIABLE' ? null : i,
    block: 1_000n + BigInt(i),
  }))
}

describe('tallyOf and decideFromTally', () => {
  it('derives the same outcome as decide over every input combination, and counts exactly', () => {
    let cases = 0
    for (const slots of claimLists(2)) {
      const results = toResults(slots)
      for (let mask = 0; mask < 1 << CLAIM_KINDS.length; mask++) {
        const requiredKinds = CLAIM_KINDS.filter((_, i) => (mask & (1 << i)) !== 0)
        for (const actionMismatches of [[], [MISMATCH], [MISMATCH, MISMATCH]] as const) {
          for (const mandateViolations of [[], [VIOLATION]] as const) {
            cases++
            const verdict = decide({ results, actionMismatches, mandateViolations, requiredKinds })
            const tally = tallyOf(verdict)
            expect(decideFromTally(tally)).toBe(verdict.outcome)
            expect(tally.falseCount).toBe(slots.filter((s) => s.status === 'FALSE').length)
            expect(tally.unverifiableCount).toBe(slots.filter((s) => s.status === 'UNVERIFIABLE').length)
            expect(tally.missingCount).toBe(verdict.missingKinds.length)
            expect(tally.mismatchCount).toBe(actionMismatches.length)
            expect(tally.violationCount).toBe(mandateViolations.length)
          }
        }
      }
    }
    expect(cases).toBe((1 + 12 + 144) * 16 * 3 * 2)
  })

  it('applies the REASON-R1 rule to every tally over 0..2', () => {
    for (const t of allTallies(2)) {
      const fail = t.falseCount > 0 || t.mismatchCount > 0 || t.violationCount > 0
      const wait = !fail && (t.unverifiableCount > 0 || t.missingCount > 0)
      expect(decideFromTally(t)).toBe(fail ? 'FAIL' : wait ? 'WAIT' : 'PASS')
    }
  })

  it('clamps every count at the uint8 the gate reads', () => {
    const failing = Array.from({ length: 300 }, (_, i) => ({
      source: 'claim' as const,
      id: `c${i}`,
      kind: 'rate' as const,
      status: 'FALSE' as const,
      claimed: 1,
      observed: 2,
      block: 1n,
    }))
    const tally = tallyOf({ outcome: 'FAIL', failing, missingKinds: [] })
    expect(TALLY_MAX).toBe(255)
    expect(tally.falseCount).toBe(255)
    expect(decideFromTally(tally)).toBe('FAIL')
  })

  it('maps outcomes to the gate codes the fixture uses', () => {
    expect(OUTCOME_CODE).toEqual({ PASS: 1, WAIT: 2, FAIL: 3 })
  })
})

describe('contracts/test/fixtures/verdict-rule.json', () => {
  const path = new URL('../../contracts/test/fixtures/verdict-rule.json', import.meta.url)
  const onDisk = readFileSync(path, 'utf8')

  it('is exactly what gen-verdict-rule.ts renders today', () => {
    expect(onDisk).toBe(renderVerdictRuleFixture())
  })

  it('holds 243 rows that decideFromTally reproduces, and Foundry reads the same file', () => {
    const doc = JSON.parse(onDisk) as { count: number; flat: number[]; cases: (Tally & { outcome: number })[] }
    expect(doc.count).toBe(243)
    expect(doc.flat).toHaveLength(243 * 6)
    for (const [i, c] of doc.cases.entries()) {
      const { outcome, ...tally } = c
      expect(OUTCOME_CODE[decideFromTally(tally)]).toBe(outcome)
      expect(doc.flat.slice(i * 6, i * 6 + 6)).toEqual([
        c.falseCount,
        c.unverifiableCount,
        c.missingCount,
        c.mismatchCount,
        c.violationCount,
        outcome,
      ])
    }
    // The Solidity side reads this file by the same path, with read permission in foundry.toml.
    const foundryToml = readFileSync(new URL('../../contracts/foundry.toml', import.meta.url), 'utf8')
    expect(foundryToml).toContain('path = "./test/fixtures"')
    const solidity = readFileSync(new URL('../../contracts/test/VerdictRule.t.sol', import.meta.url), 'utf8')
    expect(solidity).toContain('vm.readFile("test/fixtures/verdict-rule.json")')
  })
})
