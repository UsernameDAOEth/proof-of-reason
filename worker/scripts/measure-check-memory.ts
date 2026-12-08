// Measures the memory one POST /check body costs the worker before any payment is asked for: the
// numbers behind the request limits in src/config.ts. Each case runs alone in its own process, and
// the young generation is sized so the garbage collector stays out of the way, so the figure is
// what the request allocated (garbage included), not what survived. A Cloudflare isolate is
// limited to 128 MB, and one isolate serves many requests at once.
//
// Usage: node scripts/measure-check-memory.ts          every case, one process each
//        node scripts/measure-check-memory.ts <case>   one case, in this process
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { createApp } from '../src/app.ts'
import { MAX_ALLOCATIONS, MAX_CLAIMS } from '../src/config.ts'
import { MANDATES } from '../src/mandates.ts'
import { FakeFacilitator, FakeReader, MemoryStore, PAY_TO, checkDeps, largestRealBody } from '../test/helpers.ts'

/** `open`, then as many `element`s as fit in `bytes`, then `close`. */
function repeated(open: string, element: string, close: string, bytes: number): string {
  const count = Math.floor((bytes - open.length - close.length + 1) / (element.length + 1))
  return open + Array.from({ length: count }, () => element).join(',') + close
}

// A rate claim with every field the wrong type: the most issues one claim can raise.
const WRONG_RATE_CLAIM =
  '{"id":1,"kind":"rate","sourceSpan":1,"market":1,"side":1,"valuePct":"x","basis":1,"compounding":1,"window":1,"tolerancePp":"x"}'

const DECISION = '{"id":"d1","kind":"decision","sourceSpan":null,"answer":"buy","allowedValues":['

const CASES: Record<string, () => string> = {
  // The probe from the first report: 293 KB of empty claim objects.
  'empty-claims-293k': () => repeated('{"claims":[', '{}', ']}', 293_000),
  'empty-claims-128k': () => repeated('{"claims":[', '{}', ']}', 131_072),
  'empty-allocations-128k': () => repeated('{"action":{"fn":"reallocate","allocations":[', '{}', ']}}', 131_072),
  'empty-strings-128k': () => repeated(`{"claims":[${DECISION}`, '""', '],"probability":0.7,"minProbability":0.6}]}', 131_072),
  // The most work a body can make the schema do inside the limits: as many failing elements as the
  // caps allow in each list, and claims that fail on every field.
  'empty-allocations-at-cap': () =>
    `{"action":{"fn":"reallocate","allocations":[${Array.from({ length: MAX_ALLOCATIONS }, () => '{}').join(',')}]}}`,
  'empty-claims-at-cap': () => `{"claims":[${Array.from({ length: MAX_CLAIMS }, () => '{}').join(',')}]}`,
  'wrong-types-at-cap': () =>
    `{"claims":[${Array.from({ length: MAX_CLAIMS }, () => WRONG_RATE_CLAIM).join(',')}]}`,
  // What a real agent sends at the most: 30 markets, every claim kind, tx data.
  'largest-real-request': () => JSON.stringify(largestRealBody({ sourceSpan: 'the pool pays a steady supply rate' })),
}

async function runCase(name: string) {
  const make = CASES[name]
  if (make === undefined) throw new Error(`unknown case ${name}; cases: ${Object.keys(CASES).join(', ')}`)
  const body = make()
  const app = createApp({
    facilitator: new FakeFacilitator(),
    payTo: PAY_TO,
    receipts: new MemoryStore(),
    mandates: MANDATES,
    checkDeps: () => checkDeps(privateKeyToAccount(generatePrivateKey()), new FakeReader()),
  })
  // Warm the code paths with a small valid request so one-time costs are not charged to the case.
  await app.request('/check', {
    method: 'POST',
    body: JSON.stringify(largestRealBody()),
    headers: { 'content-type': 'application/json' },
  })
  globalThis.gc?.()
  const before = process.memoryUsage().heapUsed
  const started = performance.now()
  const res = await app.request('/check', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
  })
  const text = await res.text()
  const ms = performance.now() - started
  const allocated = process.memoryUsage().heapUsed - before
  console.log(
    JSON.stringify({
      case: name,
      bodyBytes: Buffer.byteLength(body),
      status: res.status,
      responseBytes: Buffer.byteLength(text),
      ms: Math.round(ms),
      allocatedMB: Math.round((allocated / 1024 / 1024) * 10) / 10,
    }),
  )
}

const requested = process.argv[2]
if (requested !== undefined) {
  await runCase(requested)
} else {
  const self = fileURLToPath(import.meta.url)
  console.log('case                     body bytes  status  response bytes  ms     allocated MB')
  for (const name of Object.keys(CASES)) {
    const child = spawnSync(
      process.execPath,
      ['--expose-gc', '--min-semi-space-size=512', '--max-semi-space-size=512', self, name],
      { encoding: 'utf8' },
    )
    if (child.status !== 0) {
      const reason = /heap out of memory/i.test(child.stderr) ? 'out of memory' : `exit ${child.status}`
      console.log(`${name.padEnd(24)} crashed: ${reason}`)
      continue
    }
    const r = JSON.parse(child.stdout.trim().split('\n').pop()!) as Record<string, number>
    console.log(
      `${name.padEnd(24)} ${String(r.bodyBytes).padStart(10)}  ${String(r.status).padStart(6)}  ${String(r.responseBytes).padStart(14)}  ${String(r.ms).padEnd(5)}  ${r.allocatedMB}`,
    )
  }
}
