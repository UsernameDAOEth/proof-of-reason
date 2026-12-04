// Writes contracts/test/fixtures/demo-execute-v2.json: the demo's three takes against a v2 gate, as
// the calldata scripts/demo-check.ts sends. Foundry (contracts/test/DemoVector.t.sol) sends it to the
// compiled gate and vitest (scripts/test/demo-check.test.ts) holds the file against the renderer, so
// the demo script's hand-written v2 ABI, the Worker's signature and the gate cannot drift apart.
// Usage: node scripts/gen-demo-vector.ts   (run from the repository root)
import { writeFileSync } from 'node:fs'
import { VECTOR_PATH, renderDemoVector } from './test/demo-vector.ts'

writeFileSync(VECTOR_PATH, await renderDemoVector())
console.log(`wrote ${VECTOR_PATH.pathname}`)
