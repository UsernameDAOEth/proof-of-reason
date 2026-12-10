/**
 * The demo's three takes against a v2 gate, as calldata.
 *
 * scripts/demo-check.ts encodes `execute` for the v2 gate with an ABI written by hand. This module
 * renders contracts/test/fixtures/demo-execute-v2.json: the PASS, the FAIL and the WAIT the Worker
 * serves in process under domain version 2, each turned into the exact calldata `execute` would
 * send. contracts/test/DemoVector.t.sol sends that calldata, byte for byte, to the compiled gate,
 * and scripts/test/demo-check.test.ts fails if the file is not what this renders today. So the
 * script's ABI, the Worker's signature and the gate cannot drift apart unnoticed.
 *
 * The keys below are test keys, published here on purpose. They hold nothing and sign nothing live.
 * Regenerate the file with `node scripts/gen-demo-vector.ts`.
 */
import { encodeFunctionData } from 'viem'
import type { Address, Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { observeAll } from 'proof-of-reason-engine/morpho'
import type { ClaimV0 } from 'proof-of-reason-engine/claims'
import { createApp } from '../../worker/src/app.ts'
import { CHAIN_ID } from '../../worker/src/config.ts'
import { MANDATES } from '../../worker/src/mandates.ts'
import {
  FakeFacilitator,
  FakeReader,
  GATE as VECTOR_GATE,
  HEAD,
  MemoryStore,
  PAY_TO,
  STATES,
  checkDeps,
} from '../../worker/test/helpers.ts'
import {
  MARKET_A,
  MARKET_B,
  MORPHO,
  VAULT,
  buildCheckBody,
  executeArgsV2,
  gateAbiV2,
  payAndCheck,
  signOverride,
  verdictMatchesIntent,
} from '../demo-check.ts'
import type { CheckResponse, SavedCheck } from '../demo-check.ts'

export { VECTOR_GATE }
export const VECTOR_CHAIN_ID = CHAIN_ID
export const VECTOR_PATH = new URL('../../contracts/test/fixtures/demo-execute-v2.json', import.meta.url)

const key = (byte: string): Hex => `0x${byte.repeat(32)}`
export const vectorValidator = privateKeyToAccount(key('0a'))
export const vectorAgent = privateKeyToAccount(key('0b'))
export const vectorOwner = privateKeyToAccount(key('0c'))

type TakeOptions = { from: 'A' | 'B'; claimFalse?: boolean; omit?: 'liquidity' }

const fakeObserve = (claims: ClaimV0[], block: bigint) => observeAll(new FakeReader(), claims, block)

/** One check through the Worker in process, saved the way `check` saves it. */
export async function vectorTake(nonce: bigint, options: TakeOptions): Promise<SavedCheck> {
  const { body } = await buildCheckBody({
    observe: fakeObserve,
    fromCurrentAssets: 10_000_000n,
    head: HEAD,
    pinned: HEAD - 2n,
    nonce,
    ...options,
  })
  const instance = createApp({
    facilitator: new FakeFacilitator(),
    payTo: PAY_TO,
    receipts: new MemoryStore(),
    mandates: MANDATES,
    checkDeps: () => checkDeps(vectorValidator, new FakeReader(), { vault: VAULT }),
  })
  const result = await payAndCheck({
    origin: 'https://api.test',
    body,
    signer: vectorAgent,
    fetchImpl: async (url, init) => instance.request(url, init),
  })
  if (result.status !== 200) throw new Error(`the Worker answered ${result.status}: ${JSON.stringify(result.body)}`)
  const response = result.body as CheckResponse
  const saved: SavedCheck = {
    savedAt: '2026-12-03T00:00:00.000Z',
    mandateId: response.mandateId,
    outcome: response.verdict.outcome,
    intent: body.intent,
    signed: response.signed,
    receiptUrl: `https://api.test/receipts/${response.signed.intentHash}`,
    registryTx: null,
  }
  const mismatch = verdictMatchesIntent(saved, VECTOR_GATE, VECTOR_CHAIN_ID, '2', vectorValidator.address)
  if (mismatch !== null) throw new Error(`the vector's own verdict is refused: ${mismatch}`)
  return saved
}

export type DemoVectorTakes = { pass: SavedCheck; fail: SavedCheck; wait: SavedCheck; waitOwnerSig: Hex }

/** The demo's three takes (docs/DEMO.md): PASS A to B, FAIL with a false rate, WAIT B to A without liquidity. */
export async function vectorTakes(): Promise<DemoVectorTakes> {
  const pass = await vectorTake(42n, { from: 'A' })
  const fail = await vectorTake(43n, { from: 'A', claimFalse: true })
  const wait = await vectorTake(44n, { from: 'B', omit: 'liquidity' })
  const waitOwnerSig = await signOverride(vectorOwner, wait.signed.intentHash, VECTOR_GATE, '2')
  return { pass, fail, wait, waitOwnerSig }
}

const calldata = (saved: SavedCheck, ownerSig: Hex = '0x'): Hex =>
  encodeFunctionData({ abi: gateAbiV2, functionName: 'execute', args: executeArgsV2(saved, ownerSig) })

function marketRow(id: Hex) {
  const state = STATES[id.toLowerCase()]
  if (state === undefined) throw new Error(`the Worker's test reader has no market ${id}`)
  return {
    id,
    totalSupplyAssets: state.totalSupplyAssets.toString(),
    totalBorrowAssets: state.totalBorrowAssets.toString(),
  }
}

function take(saved: SavedCheck, expectedOutcome: SavedCheck['outcome']) {
  if (saved.outcome !== expectedOutcome) throw new Error(`expected ${expectedOutcome}, the Worker said ${saved.outcome}`)
  return {
    outcome: saved.signed.outcome,
    intentHash: saved.signed.intentHash,
    receiptHash: saved.signed.receiptHash,
    data: saved.intent.data,
    premises: saved.signed.premises ?? [],
    calldata: calldata(saved),
  }
}

/** The file, as text. Decimal strings for integers, so Foundry and JSON.parse read the same values. */
export async function renderDemoVector(): Promise<string> {
  const takes = await vectorTakes()
  const addresses: Record<string, Address> = {
    gate: VECTOR_GATE,
    vault: VAULT,
    morpho: MORPHO,
    owner: vectorOwner.address,
    validator: vectorValidator.address,
    agent: vectorAgent.address,
  }
  const vector = {
    note: 'Generated by `node scripts/gen-demo-vector.ts` from scripts/test/demo-vector.ts. Do not edit by hand. Test keys only.',
    ruleset: 'REASON-R1',
    domainVersion: '2',
    chainId: VECTOR_CHAIN_ID,
    head: HEAD.toString(),
    ...addresses,
    markets: [marketRow(MARKET_A.id), marketRow(MARKET_B.id)],
    pass: take(takes.pass, 'PASS'),
    fail: take(takes.fail, 'FAIL'),
    wait: { ...take(takes.wait, 'WAIT'), calldataWithOwnerOverride: calldata(takes.wait, takes.waitOwnerSig) },
  }
  return `${JSON.stringify(vector, null, 2)}\n`
}
