// Writes contracts/test/fixtures/verdict-rule.json: every tally over 0..2 per count with the outcome
// the rule derives. Foundry (contracts/test/VerdictRule.t.sol) and vitest (engine/test/tally.test.ts)
// both hold their implementation against this one file, so the two rules cannot drift apart.
// Usage: node scripts/gen-verdict-rule.ts   (run from engine/)
import { writeFileSync } from 'node:fs'
import { renderVerdictRuleFixture } from '../src/tally.ts'

const out = new URL('../../contracts/test/fixtures/verdict-rule.json', import.meta.url)
writeFileSync(out, renderVerdictRuleFixture())
console.log(`wrote ${out.pathname}`)
