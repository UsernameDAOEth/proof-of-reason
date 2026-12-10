#!/usr/bin/env node
/**
 * Re-check a Proof of Reason receipt without trusting the validator.
 *
 *   node scripts/verify-receipt.ts <intentHash | receipt.json | URL> [options]
 *
 * Steps, each reported on its own line:
 *   1. seal      hash the served receipt minus its unsealed keys; this is receiptHash
 *   2. intent    recompute dataHash, claimsHash and the EIP-712 intentHash from the receipt's own fields
 *   3. premises  read every claim again at checkedAtBlock through YOUR rpc, re-run the engine, and
 *                compare each result and the outcome with what the receipt says
 *   4. registry  read the validation registry: the validator filed this receiptHash, with this
 *                outcome, against this agent
 *   5. gate      look for the gate's Executed event over this intentHash; a FAIL must have none
 *   6. signature (only with --sig) recover the signer of the verdict the agent was handed
 *
 * Reads only. No key, no payment, no write. Exit code 0 when every step agrees, 1 otherwise.
 * The engine reads one claim at a time at a pinned block, so any Monad RPC that still holds state at
 * that block works. Monad has no separate archive tier (docs/MONAD.md section 8).
 */
import { readFileSync } from 'node:fs'
import { createPublicClient, http, keccak256, parseAbi, parseAbiItem, recoverTypedDataAddress } from 'viem'
import type { Address, Hex } from 'viem'
import { monad } from 'viem/chains'
import { checkAction } from 'proof-of-reason-engine/action'
import { chainById } from 'proof-of-reason-engine/chains'
import { isTypedDecisionMandate, parseAnyClaims, parseAnyMandate } from 'proof-of-reason-engine/claims'
import type { ClaimV0, TypedDecisionClaim } from 'proof-of-reason-engine/claims'
import { compare } from 'proof-of-reason-engine/compare'
import type { AnyObservation } from 'proof-of-reason-engine/compare'
import { observeTypedDecisionAll, viemKuruReader } from 'proof-of-reason-engine/kuru'
import { checkMandate, checkTypedDecisionMandate } from 'proof-of-reason-engine/mandate'
import { observeAll, viemMorphoReader } from 'proof-of-reason-engine/morpho'
import { RECEIPT_UNSEALED_KEYS, hashCanonical } from 'proof-of-reason-engine/receipt'
import type { Receipt } from 'proof-of-reason-engine/receipt'
import { checkRegistryRecord, registryKeyFor } from 'proof-of-reason-engine/registry-key'
import { premisesHash, premisesOf } from 'proof-of-reason-engine/premises'
import { LEGACY_V1, gateDomain, hashIntent, legacyGateDomain, verdictTypes } from 'proof-of-reason-engine/sign'
import { decideFromTally, tallyOf } from 'proof-of-reason-engine/tally'
import { OUTCOME_CODE, decide } from 'proof-of-reason-engine/verdict'

// Defaults are the published deployment (scripts/facts.json). Every one can be overridden, so the
// same script checks a receipt from any validator on any gate.
const DEFAULT_ORIGIN = 'https://api.proofofreason.com'
const DEFAULT_RPC = 'https://rpc.monad.xyz'
const DEFAULT_VALIDATOR: Address = '0xEC37691732204714DDfd024B67F1B7abfcF3FC9E'
const DEFAULT_MAX_AGE_BLOCKS = 60n
const RESPONSE_FOR = { PASS: 100, WAIT: 50, FAIL: 0 } as const

const registryAbi = parseAbi([
  'function getValidationStatus(bytes32 requestHash) view returns (address validator, uint256 agentId, uint8 response, string tag, uint64 lastUpdate)',
  'function getValidation(bytes32 requestHash) view returns ((address validator, uint256 agentId, uint8 response, bytes32 responseHash, string tag, string requestUri, uint64 requestedAtBlock, uint64 lastUpdate, uint64 responses, bool requested, bool answered))',
])
const executedEvent = parseAbiItem(
  'event Executed(bytes32 indexed intentHash, uint8 outcome, bytes32 receiptHash, bool ownerOverride)',
)

// The served document: the same shape as engine Receipt, with every bigint as a decimal string.
// REASON-R0 documents (the v1 gate) carry no tally, premisesHash or premises; REASON-R1 documents do.
type ServedReceipt = Omit<Receipt, 'intent' | 'verdict' | 'premises'> & {
  intent: Omit<Receipt['intent'], 'nonce' | 'notAfterBlock'> & { nonce: string; notAfterBlock: string }
  verdict: Omit<Receipt['verdict'], 'checkedAtBlock' | 'tally' | 'premisesHash'> & {
    checkedAtBlock: string
    tally?: Receipt['verdict']['tally']
    premisesHash?: Hex
  }
  premises?: { subject: Hex; kind: number; lo: string; hi: string }[]
}

type Options = {
  source: string
  origin: string
  rpc: string
  validator: Address
  registry: Address | null
  sig: Hex | null
  maxAge: bigint
  json: boolean
}

type Step = { step: string; ok: boolean | null; detail: string }

function parseArgs(argv: string[]): Options {
  const o: Options = {
    source: '',
    origin: process.env['POR_ORIGIN'] ?? DEFAULT_ORIGIN,
    rpc: process.env['MONAD_RPC_URL'] ?? DEFAULT_RPC,
    validator: DEFAULT_VALIDATOR,
    registry: null,
    sig: null,
    maxAge: DEFAULT_MAX_AGE_BLOCKS,
    json: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const next = (): string => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`${a} needs a value`)
      return v
    }
    if (a === '--origin') o.origin = next()
    else if (a === '--rpc') o.rpc = next()
    else if (a === '--validator') o.validator = next() as Address
    else if (a === '--registry') o.registry = next() as Address
    else if (a === '--sig') o.sig = next() as Hex
    else if (a === '--max-age') o.maxAge = BigInt(next())
    else if (a === '--json') o.json = true
    else if (a === '--help' || a === '-h') usage(0)
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`)
    else o.source = a
  }
  if (o.source === '') usage(1)
  return o
}

function usage(code: number): never {
  process.stderr.write(`usage: node scripts/verify-receipt.ts <intentHash | receipt.json | URL>
  --rpc URL          Monad RPC to re-read the chain through (default $MONAD_RPC_URL or ${DEFAULT_RPC})
  --origin URL       where GET /receipts/{intentHash} lives (default ${DEFAULT_ORIGIN})
  --validator ADDR   the validator the registry entry must name (default ${DEFAULT_VALIDATOR})
  --registry ADDR    validation registry (default: the one the receipt records)
  --sig 0x..         the validator signature from the /check response, to recover the signer
  --max-age N        blocks the gate accepts a verdict for, used to bound the Executed search (default ${DEFAULT_MAX_AGE_BLOCKS})
  --json             machine-readable output
`)
  process.exit(code)
}

async function loadReceipt(o: Options): Promise<{ raw: string; receipt: ServedReceipt }> {
  let raw: string
  if (/^0x[0-9a-fA-F]{64}$/.test(o.source)) {
    const res = await fetch(`${o.origin}/receipts/${o.source.toLowerCase()}`)
    if (!res.ok) throw new Error(`GET ${o.origin}/receipts/${o.source}: ${res.status}`)
    raw = await res.text()
  } else if (/^https?:\/\//.test(o.source)) {
    const res = await fetch(o.source)
    if (!res.ok) throw new Error(`GET ${o.source}: ${res.status}`)
    raw = await res.text()
  } else {
    raw = readFileSync(o.source, 'utf8')
  }
  const parsed = JSON.parse(raw) as ServedReceipt & { provenance?: unknown }
  // vid/receipts/*.json carry a `provenance` note the vid kit adds after download. It is not part
  // of the served document, so it is dropped before anything is hashed, and said so.
  if (parsed.provenance !== undefined) {
    process.stderr.write('note: dropping the vid kit\'s provenance key; it is not part of the served receipt\n')
    delete parsed.provenance
  }
  return { raw, receipt: parsed }
}

/** Every key except the unsealed ones, hashed exactly as the validator hashed it. */
function sealedHash(receipt: ServedReceipt): Hex {
  const copy: Record<string, unknown> = { ...receipt }
  for (const key of RECEIPT_UNSEALED_KEYS) delete copy[key]
  return hashCanonical(copy)
}

function same(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase()
}

async function main(): Promise<void> {
  const o = parseArgs(process.argv.slice(2))
  const { receipt } = await loadReceipt(o)
  const steps: Step[] = []
  const report = (step: string, ok: boolean | null, detail: string): void => {
    steps.push({ step, ok, detail })
  }

  const chainId = receipt.intent.chainId
  const gate = receipt.intent.gate
  const checkedAtBlock = BigInt(receipt.verdict.checkedAtBlock)
  const outcome = receipt.verdict.outcome
  // REASON-R1 receipts carry a tally and premises and were signed under domain version 2. REASON-R0
  // receipts (the v1 gate) have neither and were signed under version 1. Both stay verifiable.
  const servedTally = receipt.verdict.tally
  const servedPremisesHash = receipt.verdict.premisesHash
  const legacy = servedTally === undefined || servedPremisesHash === undefined
  const domain = legacy ? legacyGateDomain(chainId, gate) : gateDomain(chainId, gate)

  // 1. seal
  const receiptHash = sealedHash(receipt)
  report('seal', true, `receiptHash ${receiptHash} (keys outside the seal: ${RECEIPT_UNSEALED_KEYS.join(', ')})`)

  // 2. intent
  const claims = parseAnyClaims(receipt.claims)
  const dataHash = keccak256(receipt.intent.data)
  const claimsHash = hashCanonical(claims)
  const intentHash = hashIntent(domain as ReturnType<typeof gateDomain>, {
    vault: receipt.intent.vault,
    dataHash,
    claimsHash,
    nonce: BigInt(receipt.intent.nonce),
    notAfterBlock: BigInt(receipt.intent.notAfterBlock),
  })
  const intentOk =
    same(dataHash, receipt.intent.dataHash) &&
    same(claimsHash, receipt.intent.claimsHash) &&
    same(intentHash, receipt.intent.intentHash)
  report(
    'intent',
    intentOk,
    intentOk
      ? `intentHash ${intentHash} recomputed from vault, calldata, claims, nonce ${receipt.intent.nonce}, notAfterBlock ${receipt.intent.notAfterBlock}`
      : `recomputed dataHash ${dataHash} claimsHash ${claimsHash} intentHash ${intentHash}; receipt says ${receipt.intent.dataHash} ${receipt.intent.claimsHash} ${receipt.intent.intentHash}`,
  )

  // 3. premises, through the caller's own RPC, at the block the validator recorded
  const client = createPublicClient({ chain: monad, transport: http(o.rpc, { batch: false }) })
  const mandate = parseAnyMandate(receipt.mandate)
  let observations: AnyObservation[]
  if (isTypedDecisionMandate(mandate)) {
    observations = await observeTypedDecisionAll(viemKuruReader(client), claims as TypedDecisionClaim[], checkedAtBlock)
  } else {
    observations = await observeAll(viemMorphoReader(client, chainById(chainId)), claims as ClaimV0[], checkedAtBlock)
  }
  const results = claims.map((claim, i) => compare(claim, observations[i]!))
  const action = checkAction(receipt.action, receipt.intent.data)
  const verdict = decide({
    results,
    actionMismatches: action.mismatches,
    mandateViolations: isTypedDecisionMandate(mandate)
      ? checkTypedDecisionMandate(claims, mandate)
      : checkMandate(action.decoded, mandate),
    requiredKinds: mandate.requiredKinds,
  })
  const lines: string[] = []
  let premisesOk = verdict.outcome === outcome && results.length === receipt.results.length
  results.forEach((r, i) => {
    const served = receipt.results[i]
    const statusOk = served !== undefined && served.status === r.status && served.id === r.id
    const observedOk = served !== undefined && JSON.stringify(served.observed) === JSON.stringify(r.observed)
    if (!statusOk) premisesOk = false
    lines.push(
      `${r.id} ${r.kind}: claimed ${JSON.stringify(r.claimed)}, read ${JSON.stringify(r.observed)} at ${r.block}, ${r.status}` +
        (statusOk ? '' : ` (receipt says ${served?.status ?? 'nothing'})`) +
        (statusOk && !observedOk ? ` (receipt read ${JSON.stringify(served?.observed)})` : ''),
    )
  })
  if (action.mismatches.length > 0) lines.push(`action: ${action.mismatches.length} mismatch(es) between stated action and calldata`)
  if (servedTally !== undefined && servedPremisesHash !== undefined) {
    // REASON-R1: the signed tally must be the count of what was re-run, must derive the outcome, and
    // the signed premisesHash must be the hash of the premises these claims derive.
    const tally = tallyOf(verdict)
    const tallyOk = JSON.stringify(tally) === JSON.stringify(servedTally)
    const ruleOk = decideFromTally(servedTally) === outcome
    const premises = premisesOf(claims)
    const asServed = premises.map((p) => ({ subject: p.subject, kind: p.kind, lo: p.lo.toString(), hi: p.hi.toString() }))
    const premisesHashOk =
      same(premisesHash(premises), servedPremisesHash) && JSON.stringify(asServed) === JSON.stringify(receipt.premises ?? [])
    if (!tallyOk || !ruleOk || !premisesHashOk) premisesOk = false
    lines.push(
      `tally ${JSON.stringify(servedTally)}` +
        (tallyOk ? ' matches the re-run' : ` but the re-run counts ${JSON.stringify(tally)}`) +
        (ruleOk ? `, and derives ${outcome}` : `, which derives ${decideFromTally(servedTally)}, not ${outcome}`),
    )
    lines.push(
      `${premises.length} premise(s) the gate re-asserts on chain` +
        (premisesHashOk ? `, premisesHash ${servedPremisesHash}` : ': premisesHash does not match the claims'),
    )
  } else {
    lines.push('REASON-R0 receipt: no tally or premises to check; verified as the v1 gate would')
  }
  report(
    'premises',
    premisesOk,
    `re-run at block ${checkedAtBlock} through ${o.rpc}: ${verdict.outcome}` +
      (premisesOk ? ', same as the receipt' : `, receipt says ${outcome}`) +
      '\n    ' +
      lines.join('\n    '),
  )

  // 4. registry: find the record under the key the receipt commits to, and refuse a record that the
  // expected validator did not file for the expected agent (engine/src/registry-key.ts).
  const registryAddress = o.registry ?? receipt.registry?.address ?? null
  const wantAgent = mandate.agentId ?? null
  if (registryAddress === null) {
    report('registry', null, 'the receipt names no validation registry and none was given with --registry')
  } else if (wantAgent === null || !/^[0-9]+$/.test(wantAgent)) {
    report('registry', false, 'the mandate names no ERC-8004 agent id, so no record can be bound to it')
  } else {
    const located = registryKeyFor({
      registry: registryAddress,
      intentHash: receipt.intent.intentHash,
      agentId: BigInt(wantAgent),
      validator: o.validator,
      requestHash: receipt.registry?.requestHash,
      key: receipt.registry?.key,
    })
    if (located.kind === 'refused') {
      report('registry', false, `${registryAddress}: refused, ${located.reason}`)
    } else {
      const v = await client.readContract({
        address: registryAddress,
        abi: registryAbi,
        functionName: 'getValidation',
        args: [located.key],
      })
      const check = checkRegistryRecord(
        { validator: v.validator, agentId: v.agentId, answered: v.answered, response: v.response, responseHash: v.responseHash, tag: v.tag },
        { validator: o.validator, agentId: BigInt(wantAgent), response: RESPONSE_FOR[outcome], responseHash: receiptHash, tag: receipt.ruleset },
      )
      const where = located.kind === 'legacy' ? 'legacy key (the intent hash)' : `bound-v1 key ${located.key}`
      report(
        'registry',
        check.ok,
        `${registryAddress}, ${where}: validator ${v.validator}, agent ${v.agentId}, response ${v.response}, tag ${v.tag}, responseHash ${v.responseHash}, answered ${v.responses} time(s)` +
          (check.ok ? '' : `; failed: ${check.failed.join(', ')}`),
      )
    }
  }

  // 5. gate
  const logs = await client.getLogs({
    address: gate,
    event: executedEvent,
    args: { intentHash: receipt.intent.intentHash },
    fromBlock: checkedAtBlock,
    toBlock: checkedAtBlock + o.maxAge,
  })
  if (logs.length === 0) {
    report(
      'gate',
      outcome === 'FAIL' ? true : null,
      outcome === 'FAIL'
        ? `no Executed event in blocks ${checkedAtBlock} to ${checkedAtBlock + o.maxAge}: the FAIL was not executed`
        : `no Executed event in blocks ${checkedAtBlock} to ${checkedAtBlock + o.maxAge}: not executed, or executed with a later verdict`,
    )
  } else {
    const log = logs[0]!
    const ok =
      outcome !== 'FAIL' &&
      same(log.args.receiptHash, receiptHash) &&
      log.args.outcome === OUTCOME_CODE[outcome]
    report(
      'gate',
      ok,
      `Executed in block ${log.blockNumber}, tx ${log.transactionHash}, outcome ${log.args.outcome}, receiptHash ${log.args.receiptHash}, ownerOverride ${log.args.ownerOverride}`,
    )
  }

  // 6. signature, when the caller has the /check response
  if (o.sig !== null) {
    let signer: Address | null = null
    try {
      const base = { intentHash: receipt.intent.intentHash, outcome: OUTCOME_CODE[outcome], checkedAtBlock, receiptHash }
      signer = legacy
        ? await recoverTypedDataAddress({
            domain: legacyGateDomain(chainId, gate),
            types: LEGACY_V1.verdictTypes,
            primaryType: 'Verdict',
            message: base,
            signature: o.sig,
          })
        : await recoverTypedDataAddress({
            domain: gateDomain(chainId, gate),
            types: verdictTypes,
            primaryType: 'Verdict',
            message: { ...base, tally: servedTally!, premisesHash: servedPremisesHash! },
            signature: o.sig,
          })
    } catch {
      // An unrecoverable signature is a bad signature, not a crash.
    }
    const ok = signer !== null && same(signer, o.validator)
    report(
      'signature',
      ok,
      signer === null ? 'the signature does not recover to any address' : `verdict signed by ${signer}` + (ok ? '' : `, expected ${o.validator}`),
    )
  }

  const failed = steps.filter((s) => s.ok === false)
  if (o.json) {
    process.stdout.write(`${JSON.stringify({ intentHash: receipt.intent.intentHash, receiptHash, outcome, ok: failed.length === 0, steps }, null, 2)}\n`)
  } else {
    for (const s of steps) {
      const mark = s.ok === true ? 'OK  ' : s.ok === false ? 'FAIL' : 'SKIP'
      process.stdout.write(`${mark} ${s.step.padEnd(10)} ${s.detail}\n`)
    }
    process.stdout.write(
      failed.length === 0
        ? `\n${outcome} at block ${checkedAtBlock} holds: the receipt, the chain state it cites, the registry and the gate agree.\n`
        : `\n${failed.length} step(s) disagree: ${failed.map((s) => s.step).join(', ')}. The chain is the record.\n`,
    )
  }
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch((error: unknown) => {
  process.stderr.write(`verify-receipt: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(2)
})
