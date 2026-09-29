/**
 * Render the first check's five lines into site/public/index.html from vid/receipts/pass.json.
 *
 *   node scripts/gen-site.ts          rewrite the block in the page
 *   node scripts/gen-site.ts --check  exit 1 if the block is stale, write nothing
 *
 * The page says what the receipt says, in plain words, and nobody types the numbers. Everything
 * except the execution delay comes out of the receipt; the delay is not in it, because a receipt is
 * sealed before the money moves, so that one value comes from scripts/facts.json and says so there.
 *
 * scripts/test/readme.test.ts fails if the page and the receipt disagree.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { loadFacts } from './gen-readme.ts'
import type { Facts } from './gen-readme.ts'

const root = join(new URL('..', import.meta.url).pathname)
const PAGE_PATH = join(root, 'site', 'public', 'index.html')
const RECEIPT_PATH = join(root, 'vid', 'receipts', 'pass.json')

export const BEGIN = '<!-- BEGIN GENERATED first-check: node scripts/gen-site.ts -->'
export const END = '<!-- END GENERATED first-check -->'

/** USDC is six decimals. Grouped for reading, every digit kept. */
function dollars(base: string): string {
  const units = base.padStart(7, '0')
  const whole = units.slice(0, -6).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${whole}.${units.slice(-6)}`
}

/** Small counts read as words on this half of the page. */
const WORDS = ['no', 'one', 'both', 'three', 'four', 'five', 'six']
function count(n: number): string {
  return WORDS[n] ?? String(n)
}

/** The read value at the precision the claim itself was stated to, never more. */
function atClaimPrecision(claimed: number, observed: number): string {
  const decimals = (String(claimed).split('.')[1] ?? '').length
  return observed.toFixed(decimals)
}

export function firstCheckLines(receipt: any, facts: Facts): string[] {
  const results = new Map(receipt.results.map((r: any) => [r.id, r]))
  const lines: string[] = []

  for (const claim of receipt.claims) {
    const result: any = results.get(claim.id)
    const yes = result.status === 'TRUE' ? 'True.' : `${result.status}.`
    if (claim.kind === 'rate') {
      lines.push(
        `It said this market pays ${claim.valuePct} percent. ` +
          `The market read ${atClaimPrecision(claim.valuePct, result.observed)} percent. ${yes}`,
      )
    } else if (claim.kind === 'liquidity') {
      lines.push(
        `It said at least ${dollars(claim.minWithdrawable)} dollars could be taken out on demand. ` +
          `The market read ${dollars(String(result.observed))} dollars. ${yes}`,
      )
    } else {
      throw new Error(`no plain wording for a ${claim.kind} claim yet`)
    }
  }

  const touched = new Set(receipt.action.allocations.map((a: any) => a.market))
  const allowed = [...touched].every((m) => receipt.mandate.allowedMarkets.includes(m))
  if (!allowed) throw new Error('the receipt says the move went outside the list; rewrite this line')
  lines.push(
    `Allowed: ${count(touched.size)} markets it touched were on the list the owner had approved.`,
  )

  const missing = receipt.verdict.missingKinds.length
  if (missing > 0) throw new Error('the receipt is missing a required kind; rewrite this line')
  lines.push(
    `Complete: ${count(receipt.mandate.requiredKinds.length)} kinds of reason it was required to give were there.`,
  )

  // The three questions the page asks, in the order it asks them: true, allowed, complete.
  const answers = [
    receipt.results.length > 0 && receipt.results.every((r: any) => r.status === 'TRUE'),
    allowed && receipt.verdict.failing.length === 0,
    missing === 0,
  ]
  const yeses = answers.filter(Boolean).length
  lines.push(
    `Result: ${count(yeses)} yeses, at block ${receipt.verdict.checkedAtBlock}, ` +
      `and the money moved ${facts.firstReceipt.executionDelay} later.`,
  )
  return lines
}

/**
 * The three links under the summary, in the order the thing happened. Plain labels: this half of
 * the page names no machinery, so "the filing on the chain" rather than the registry, and "the
 * money moving" rather than the execution. The developer half names both properly.
 */
export function firstCheckLinks(facts: Facts): string {
  const { intentHash, registryTx, executionTx } = facts.firstReceipt
  const tx = (h: string) => `${facts.chain.explorer}/tx/${h}`
  return (
    `<p>See it yourself: <a href="${facts.api.url}/receipts/${intentHash}">the public record</a>, ` +
    `<a href="${tx(registryTx)}">the filing on the chain</a>, ` +
    `<a href="${tx(executionTx)}">the money moving</a>.</p>`
  )
}

export function firstCheckBlock(receipt: any, facts: Facts): string {
  const items = firstCheckLines(receipt, facts).map((line) => `<li>${line}</li>`)
  return [BEGIN, '<ul class="plain">', ...items, '</ul>', firstCheckLinks(facts), END].join('\n')
}

export function rewrite(page: string, block: string): string {
  const start = page.indexOf(BEGIN)
  const end = page.indexOf(END)
  if (start < 0 || end < 0) throw new Error(`index.html is missing the ${BEGIN} / ${END} markers`)
  return page.slice(0, start) + block + page.slice(end + END.length)
}

function main(argv: string[]): number {
  const facts = loadFacts()
  const receipt = JSON.parse(readFileSync(RECEIPT_PATH, 'utf8'))
  const page = readFileSync(PAGE_PATH, 'utf8')
  const next = rewrite(page, firstCheckBlock(receipt, facts))
  if (argv.includes('--check')) {
    if (next === page) {
      console.log('index.html is in sync with vid/receipts/pass.json')
      return 0
    }
    console.error('index.html is stale. Run: node scripts/gen-site.ts')
    return 1
  }
  if (next === page) {
    console.log('index.html already in sync with vid/receipts/pass.json')
    return 0
  }
  writeFileSync(PAGE_PATH, next)
  console.log('rewrote the first-check block in index.html from vid/receipts/pass.json')
  return 0
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)))
