import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { Mandate } from 'proof-of-reason-engine/claims'
import { createApp } from '../src/app.ts'
import { shapeProblem } from '../src/body.ts'
import {
  MAX_ALLOCATIONS,
  MAX_BODY_BYTES,
  MAX_BODY_VALUES,
  MAX_CALLDATA_BYTES,
  MAX_CLAIMS,
  MAX_ISSUES_LISTED,
} from '../src/config.ts'
import { MANDATES } from '../src/mandates.ts'
import {
  FakeFacilitator,
  FakeReader,
  JEV_MANDATES,
  MAX_VAULT_MARKETS,
  MemoryStore,
  PAY_TO,
  checkBody,
  checkDeps,
  largestRealBody,
  typedDecisionBody,
} from './helpers.ts'

const validator = privateKeyToAccount(generatePrivateKey())

function setup(mandates: Readonly<Record<string, Mandate>> = { ...MANDATES, ...JEV_MANDATES }) {
  const facilitator = new FakeFacilitator()
  const app = createApp({
    facilitator,
    payTo: PAY_TO,
    receipts: new MemoryStore(),
    mandates,
    checkDeps: () => checkDeps(validator, new FakeReader()),
  })
  return { app, facilitator }
}

type App = ReturnType<typeof setup>['app']

/** POST /check with the body as text and, unless told otherwise, the Content-Length it really has. */
function post(app: App, body: string, headers: Record<string, string> = {}) {
  return app.request('/check', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), ...headers },
  })
}

/** A refusal is free: no payment was asked for, verified or settled. */
function expectFree(res: Response, facilitator: FakeFacilitator) {
  expect(res.headers.get('payment-required')).toBeNull()
  expect(facilitator.calls).not.toContain('verify')
  expect(facilitator.calls).not.toContain('settle')
}

/** JSON values in a body, counted by recursion: an independent check on shapeProblem's loop. */
function valuesIn(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 1
  return 1 + Object.values(value).reduce<number>((sum, child) => sum + valuesIn(child), 0)
}

const rateClaim = checkBody().claims[0]!
const manyRateClaims = (count: number) => Array.from({ length: count }, (_, i) => ({ ...rateClaim, id: `r${i}` }))
const decisionClaim = typedDecisionBody().claims[1]!
const manyDecisionClaims = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ ...decisionClaim, id: `d${i}` }))

/** The body padded with trailing spaces, which JSON ignores, to exactly `bytes` bytes. */
function paddedTo(bytes: number): string {
  const text = JSON.stringify(checkBody())
  return text + ' '.repeat(bytes - Buffer.byteLength(text))
}

/** A request init with a stream body; Node needs duplex 'half' for one. */
function streamed(body: ReadableStream<Uint8Array>, headers: Record<string, string>): RequestInit {
  return { method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/json', ...headers } } as RequestInit
}

describe('POST /check body cap', () => {
  it('refuses a declared Content-Length over the cap with 413, without reading the body', async () => {
    const { app, facilitator } = setup()
    let pulled = false
    const body = new ReadableStream<Uint8Array>(
      { pull: (controller) => (pulled = true, controller.close()) },
      { highWaterMark: 0 },
    )
    const res = await app.request('/check', streamed(body, { 'content-length': String(MAX_BODY_BYTES + 1) }))
    expect(res.status).toBe(413)
    expect(await res.json()).toEqual({ error: `request body exceeds ${MAX_BODY_BYTES} bytes` })
    expect(pulled).toBe(false)
    expectFree(res, facilitator)
  })

  it('stops reading a body sent without a Content-Length at the cap', async () => {
    const { app, facilitator } = setup()
    const chunk = new Uint8Array(16 * 1024).fill(0x20)
    const chunks = 640 // 10 MB, eighty times the cap: only the cap stops it early
    let pulls = 0
    const body = new ReadableStream<Uint8Array>(
      { pull: (controller) => (++pulls < chunks ? controller.enqueue(chunk) : controller.close()) },
      { highWaterMark: 0 },
    )
    const res = await app.request('/check', streamed(body, {}))
    expect(res.status).toBe(413)
    expect(pulls).toBeLessThanOrEqual(MAX_BODY_BYTES / chunk.length + 1)
    expectFree(res, facilitator)
  })

  it('admits a body of exactly the cap and refuses one byte more, declared or streamed', async () => {
    const { app, facilitator } = setup()
    const atCap = paddedTo(MAX_BODY_BYTES)
    const over = paddedTo(MAX_BODY_BYTES + 1)
    expect((await post(app, atCap)).status).toBe(402)
    expect((await post(app, over)).status).toBe(413)
    const asStream = (text: string) => new Blob([text]).stream()
    expect((await app.request('/check', streamed(asStream(atCap), {}))).status).toBe(402)
    const refused = await app.request('/check', streamed(asStream(over), {}))
    expect(refused.status).toBe(413)
    expect(facilitator.calls).not.toContain('verify')
    expect(facilitator.calls).not.toContain('settle')
  })
})

describe('POST /check claims cap', () => {
  it(`admits ${MAX_CLAIMS} claims and refuses ${MAX_CLAIMS + 1}, before payment`, async () => {
    const { app, facilitator } = setup()
    const admitted = await post(app, JSON.stringify(checkBody({ claims: manyRateClaims(MAX_CLAIMS) })))
    expect(admitted.status).toBe(402)
    const refused = await post(app, JSON.stringify(checkBody({ claims: manyRateClaims(MAX_CLAIMS + 1) })))
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({
      error: 'invalid check request',
      issues: [`claims: at most ${MAX_CLAIMS} claims per check`],
    })
    expectFree(refused, facilitator)
  })

  it('holds for typed-decision claims too', async () => {
    const { app, facilitator } = setup()
    const body = (count: number) =>
      JSON.stringify(typedDecisionBody({ claims: manyDecisionClaims(count) }))
    expect((await post(app, body(MAX_CLAIMS))).status).toBe(402)
    const refused = await post(app, body(MAX_CLAIMS + 1))
    expect(refused.status).toBe(400)
    expectFree(refused, facilitator)
  })

  it('refuses a list of empty objects the same way, with one issue', async () => {
    const { app, facilitator } = setup()
    const empties = Array.from({ length: 40_000 }, () => ({}))
    const res = await post(app, JSON.stringify({ ...checkBody(), claims: empties }))
    expect(res.status).toBe(400)
    expect(((await res.json()) as { issues: string[] }).issues).toEqual([`claims: at most ${MAX_CLAIMS} claims per check`])
    expectFree(res, facilitator)
  })
})

describe('POST /check allocations cap', () => {
  const allocations = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ market: `0x${(i + 1).toString(16).padStart(64, '0')}`, assets: '1' }))
  const body = (count: number) => JSON.stringify(checkBody({ action: { fn: 'reallocate', allocations: allocations(count) } }))

  it(`admits ${MAX_ALLOCATIONS} markets and refuses ${MAX_ALLOCATIONS + 1}, before payment`, async () => {
    const { app, facilitator } = setup()
    expect(MAX_ALLOCATIONS).toBeGreaterThanOrEqual(2 * MAX_VAULT_MARKETS)
    expect((await post(app, body(MAX_ALLOCATIONS))).status).toBe(402)
    const refused = await post(app, body(MAX_ALLOCATIONS + 1))
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({
      error: 'invalid check request',
      issues: [`action.allocations: at most ${MAX_ALLOCATIONS} markets per reallocate`],
    })
    expectFree(refused, facilitator)
  })

  it('refuses a list of empty objects the same way, with one issue', async () => {
    const { app, facilitator } = setup()
    const empties = Array.from({ length: 40_000 }, () => ({}))
    const res = await post(app, JSON.stringify({ ...checkBody(), action: { fn: 'reallocate', allocations: empties } }))
    expect(res.status).toBe(400)
    expect(((await res.json()) as { issues: string[] }).issues).toHaveLength(1)
    expectFree(res, facilitator)
  })
})

describe('POST /check JSON value cap', () => {
  const allocationsOf = (count: number) => ({
    ...checkBody(),
    action: { fn: 'reallocate', allocations: Array.from({ length: count }, () => ({})) },
  })

  it('refuses more values than any real request holds, wherever they are, with one issue', async () => {
    const { app, facilitator } = setup()
    // A key the schema does not know: the schema would raise a single issue for it, after the
    // request had already been walked.
    const res = await post(app, JSON.stringify({ ...checkBody(), extra: Array.from({ length: MAX_BODY_VALUES }, () => 0) }))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: 'invalid check request',
      issues: [`(root): at most ${MAX_BODY_VALUES} JSON values per request`],
    })
    expectFree(res, facilitator)
  })

  it('counts a body nested 65,000 deep without overflowing the stack', async () => {
    const { app, facilitator } = setup()
    const deep = '['.repeat(65_000) + ']'.repeat(65_000)
    expect(Buffer.byteLength(deep)).toBeLessThan(MAX_BODY_BYTES)
    const res = await post(app, deep)
    expect(res.status).toBe(400)
    expectFree(res, facilitator)
  })

  it('counts exactly: MAX_BODY_VALUES values pass, one more does not', () => {
    // The array itself is one value.
    expect(shapeProblem(Array.from({ length: MAX_BODY_VALUES - 1 }, () => 0))).toBeNull()
    expect(shapeProblem(Array.from({ length: MAX_BODY_VALUES }, () => 0))).toMatch(/JSON values/)
  })

  it('lists at most the first issues of a request that has many, and says how many it left out', async () => {
    const { app } = setup()
    const res = await post(app, JSON.stringify(allocationsOf(40)))
    expect(res.status).toBe(400)
    const body = (await res.json()) as { issues: string[]; moreIssues?: number }
    expect(body.issues).toHaveLength(MAX_ISSUES_LISTED)
    expect(body.moreIssues).toBeGreaterThan(0)
  })

  it('leaves moreIssues out when every issue is listed', async () => {
    const { app } = setup()
    const res = await post(app, JSON.stringify({ ...checkBody(), extra: true }))
    expect(res.status).toBe(400)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.issues).toHaveLength(1)
    expect(body).not.toHaveProperty('moreIssues')
  })
})

describe('the largest real request fits every limit', () => {
  it('30 markets, every claim kind, tx data and a 160 character sourceSpan on each claim', async () => {
    const { app } = setup()
    const body = largestRealBody({ sourceSpan: 'x'.repeat(160) })
    const text = JSON.stringify(body)
    expect(body.claims).toHaveLength(MAX_VAULT_MARKETS * 5)
    expect(body.action.allocations).toHaveLength(MAX_VAULT_MARKETS)
    // Room to spare, so a limit moved later has to be moved on purpose.
    expect(Buffer.byteLength(text)).toBeLessThan(MAX_BODY_BYTES * 0.75)
    expect(valuesIn(body)).toBeLessThan(MAX_BODY_VALUES / 2)
    expect(body.claims.length).toBeLessThan(MAX_CLAIMS)
    expect((body.intent.data.length - 2) / 2).toBeLessThan(MAX_CALLDATA_BYTES)
    expect(shapeProblem(body)).toBeNull()
    expect((await post(app, text)).status).toBe(402)
  })

  it(`${MAX_CLAIMS} claims of the widest numeric kind with the 30-market action still fit`, async () => {
    const { app } = setup()
    const real = largestRealBody()
    const median = real.claims[0]!
    const body = { ...real, claims: Array.from({ length: MAX_CLAIMS }, (_, i) => ({ ...median, id: `m${i}` })) }
    const text = JSON.stringify(body)
    expect(Buffer.byteLength(text)).toBeLessThan(MAX_BODY_BYTES)
    expect(valuesIn(body)).toBeLessThanOrEqual(MAX_BODY_VALUES)
    expect(shapeProblem(body)).toBeNull()
    expect((await post(app, text)).status).toBe(402)
  })
})

describe('docs/INTEGRATE.md', () => {
  it('states the limits the worker enforces', () => {
    const doc = readFileSync(new URL('../../docs/INTEGRATE.md', import.meta.url), 'utf8').replace(/\s+/g, ' ')
    for (const phrase of [
      `413\` body over ${MAX_BODY_BYTES} bytes`,
      `a body of at most ${MAX_BODY_BYTES} bytes`,
      `at most ${MAX_CLAIMS} claims`,
      `at most ${MAX_ALLOCATIONS} allocations`,
      `at most ${MAX_BODY_VALUES} JSON values`,
      `first ${MAX_ISSUES_LISTED} issues`,
    ]) {
      expect(doc, phrase).toContain(phrase)
    }
  })
})
