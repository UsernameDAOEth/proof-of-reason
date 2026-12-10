/**
 * The handler bodies, as pure functions over a context that only gets and sets rows.
 *
 * Nothing here imports `generated`, so the whole reducer is testable with an in-memory store and no
 * `envio codegen` (test/handlers.test.ts). src/EventHandlers.ts is the registration shim that hands
 * envio's context to these functions, and contains no logic of its own.
 *
 * The counting rule, in one place:
 *   a gate emits Executed only for what ran, a PASS or a WAIT the owner signed for, so the gate is
 *   authoritative for pass, wait and override;
 *   a FAIL reverts with Refuted and never reaches a gate, so the registry supplies the fails, plus
 *   the requested flag and the receipt hash;
 *   a PASS seen by both is counted once, from the gate;
 *   the registry's own totals live on RegistryAgent and RegistryVerdict, the audit view, which counts
 *   every response including the passes.
 *
 * The trust rule (bound-v1, engine/src/registry-key.ts): the registry is open, so anyone can file a
 * record under any key. A registry response reaches a gate's verdicts and score only when the gate's
 * own validator filed it. The two sides meet on the receipt hash, which the gate emits as receiptHash
 * and the validator files as responseHash, through a link keyed by that hash and the validator. A gate
 * learns its ERC-8004 agent id only from such a link, never from a request, which can name any agent.
 * Records from before bound-v1 are filed under the intent hash and meet the gate the same way.
 */
import { outcomeOf } from './outcomes.ts'
import {
  EMPTY_COUNTERS,
  EMPTY_REGISTRY_COUNTERS,
  gateOutcome,
  nullableOutcome,
  onGateExecuted,
  onRegistryAgentResponse,
  onRegistryResponse,
  score,
} from './verdicts.ts'
import type { Outcome } from './outcomes.ts'

export type GateKind = 'ReasonGate' | 'KuruGate'

export type ExecutedEvent = {
  srcAddress: string
  params: { intentHash: string; outcome: bigint | number; receiptHash: string; ownerOverride: boolean }
  block: { number: number }
  transaction: { hash: string }
}

export type ValidatorSetEvent = {
  srcAddress: string
  params: { newValidator: string }
  block: { number: number }
}

export type AgentSetEvent = { srcAddress: string; params: { newAgent: string }; block: { number: number } }

export type ValidationRequestEvent = {
  params: { validator: string; agentId: bigint; requestHash: string; requestUri: string }
  block: { number: number }
}

export type ValidationResponseEvent = {
  /** The ValidationRegistry that emitted it. */
  srcAddress: string
  params: {
    validator: string
    agentId: bigint
    requestHash: string
    response: bigint | number
    responseHash: string
    tag: string
    requested: boolean
  }
  block: { number: number }
  transaction: { hash: string }
}

export type Loader = {
  Gate: { get: (id: string) => Promise<GateRow | undefined>; set: (row: GateRow) => void }
  Agent: { get: (id: string) => Promise<AgentRow | undefined>; set: (row: AgentRow) => void }
  Verdict: { get: (id: string) => Promise<VerdictRow | undefined>; set: (row: VerdictRow) => void }
  RegistryAgent: {
    get: (id: string) => Promise<RegistryAgentRow | undefined>
    set: (row: RegistryAgentRow) => void
  }
  RegistryVerdict: {
    get: (id: string) => Promise<RegistryVerdictRow | undefined>
    set: (row: RegistryVerdictRow) => void
  }
  ReceiptLink: {
    get: (id: string) => Promise<ReceiptLinkRow | undefined>
    set: (row: ReceiptLinkRow) => void
  }
}

export type GateRow = {
  id: string
  kind: string
  validator: string | undefined
  agentKey: string | undefined
  executions: number
  passes: number
  waits: number
  overrides: number
  registryAgentId: bigint | undefined
  firstBlock: bigint
  lastBlock: bigint
}

export type AgentRow = {
  id: string
  kind: string | undefined
  validator: string | undefined
  registryAgentId: bigint | undefined
  passes: number
  waits: number
  overrides: number
  fails: number
  others: number
  samples: number
  wilsonLowerBound: number | undefined
  boundStatus: string
  lastOutcome: string | undefined
  lastBlock: bigint
}

export type VerdictRow = {
  id: string
  outcome: string | undefined
  outcomeCode: number | undefined
  source: string
  gate: string | undefined
  ownerOverride: boolean | undefined
  receiptHash: string | undefined
  requested: boolean | undefined
  registryAgentId: bigint | undefined
  tag: string | undefined
  executedBlock: bigint | undefined
  recordedBlock: bigint | undefined
  lastTx: string | undefined
  /** On a row keyed by a bound-v1 registry key: the intent hash whose row now carries this verdict. */
  supersededBy: string | undefined
  firstBlock: bigint
  lastBlock: bigint
}

export type RegistryAgentRow = {
  id: string
  recorded: number
  passes: number
  waits: number
  fails: number
  others: number
  volunteered: number
  gate: string | undefined
  lastOutcome: string | undefined
  lastBlock: bigint
}

export type RegistryVerdictRow = {
  id: string
  registryAgentId: bigint
  validator: string
  /** The ValidationRegistry the record is filed in. */
  registry: string | undefined
  response: number
  outcome: string | undefined
  outcomeCode: number | undefined
  responseHash: string
  tag: string
  requested: boolean
  responses: number
  requestUri: string | undefined
  firstBlock: bigint
  lastBlock: bigint
  lastTx: string
}

/** One receipt hash as one validator filed it, waiting for, or joined to, the gate that executed it. */
export type ReceiptLinkRow = {
  /** receiptHash:validator, lowercase. */
  id: string
  receiptHash: string
  validator: string
  /** The registry side: the key the record is filed under, where, and against which agent id. */
  requestHash: string | undefined
  registry: string | undefined
  registryAgentId: bigint | undefined
  /** The gate side: the intent hash the gate executed, and which gate. */
  intentHash: string | undefined
  gate: string | undefined
  /** True once both sides are present and the gate's own validator is the one that filed it. */
  bound: boolean
  firstBlock: bigint
  lastBlock: bigint
}

const lower = (value: string): string => value.toLowerCase()

const linkId = (receiptHash: string, validator: string): string => `${lower(receiptHash)}:${lower(validator)}`

function emptyLink(receiptHash: string, validator: string, block: bigint): ReceiptLinkRow {
  return {
    id: linkId(receiptHash, validator),
    receiptHash: lower(receiptHash),
    validator: lower(validator),
    requestHash: undefined,
    registry: undefined,
    registryAgentId: undefined,
    intentHash: undefined,
    gate: undefined,
    bound: false,
    firstBlock: block,
    lastBlock: block,
  }
}

/** gate, registry, or both: which sources have seen this intent hash. */
function mergeSource(existing: string | undefined, seen: 'gate' | 'registry'): string {
  if (existing === undefined) return seen
  return existing === seen ? seen : 'both'
}

function emptyGate(id: string, kind: string, block: bigint): GateRow {
  return {
    id,
    kind,
    validator: undefined,
    agentKey: undefined,
    executions: 0,
    passes: 0,
    waits: 0,
    overrides: 0,
    registryAgentId: undefined,
    firstBlock: block,
    lastBlock: block,
  }
}

function emptyAgent(id: string, block: bigint): AgentRow {
  return {
    id,
    kind: undefined,
    validator: undefined,
    registryAgentId: undefined,
    ...EMPTY_COUNTERS,
    samples: 0,
    wilsonLowerBound: undefined,
    boundStatus: 'INSUFFICIENT_HISTORY',
    lastOutcome: undefined,
    lastBlock: block,
  }
}

function emptyVerdict(id: string, block: bigint, source: 'gate' | 'registry' = 'gate'): VerdictRow {
  return {
    id,
    outcome: undefined,
    outcomeCode: undefined,
    source,
    gate: undefined,
    ownerOverride: undefined,
    receiptHash: undefined,
    requested: undefined,
    registryAgentId: undefined,
    tag: undefined,
    executedBlock: undefined,
    recordedBlock: undefined,
    lastTx: undefined,
    supersededBy: undefined,
    firstBlock: block,
    lastBlock: block,
  }
}

function emptyRegistryAgent(id: string, block: bigint): RegistryAgentRow {
  return { id, ...EMPTY_REGISTRY_COUNTERS, gate: undefined, lastOutcome: undefined, lastBlock: block }
}

/**
 * Joins a receipt a gate executed to the record its validator filed for it. Refused, and nothing is
 * learned, unless both sides are present and the gate's current validator is the one that filed the
 * record. Returns the gate id when the join holds.
 */
async function bind(context: Loader, link: ReceiptLinkRow, block: bigint): Promise<string | undefined> {
  if (link.gate === undefined || link.intentHash === undefined || link.requestHash === undefined) return undefined
  if (link.registryAgentId === undefined) return undefined
  const gate = await context.Gate.get(link.gate)
  if (gate === undefined || gate.validator !== link.validator) return undefined
  const agentId = link.registryAgentId

  context.ReceiptLink.set({ ...link, bound: true, lastBlock: block })
  context.Gate.set({ ...gate, registryAgentId: agentId, lastBlock: block })
  const agent = (await context.Agent.get(link.gate)) ?? emptyAgent(link.gate, block)
  context.Agent.set({ ...agent, registryAgentId: agentId, lastBlock: block })
  const registryAgent =
    (await context.RegistryAgent.get(agentId.toString())) ?? emptyRegistryAgent(agentId.toString(), block)
  context.RegistryAgent.set({ ...registryAgent, gate: link.gate })

  // What only the registry saw, onto the intent's own verdict row.
  const record = await context.RegistryVerdict.get(link.requestHash)
  const verdict = await context.Verdict.get(link.intentHash)
  if (verdict !== undefined) {
    context.Verdict.set({
      ...verdict,
      source: mergeSource(verdict.source, 'registry'),
      requested: verdict.requested === true || record?.requested === true,
      registryAgentId: agentId,
      tag: record?.tag ?? verdict.tag,
      recordedBlock: verdict.recordedBlock ?? record?.firstBlock,
      lastBlock: block,
    })
  }
  // Under a bound-v1 key the registry side also has a row of its own, keyed by that key. It is the
  // same verdict, so it points at the intent's row instead of standing as a second one.
  if (link.requestHash !== link.intentHash) {
    const registryRow = await context.Verdict.get(link.requestHash)
    if (registryRow !== undefined) {
      context.Verdict.set({ ...registryRow, supersededBy: link.intentHash, lastBlock: block })
    }
  }
  return link.gate
}

/** One gate execution: the authoritative record of a pass, a wait, and an override. */
export async function handleExecuted(kind: GateKind, event: ExecutedEvent, context: Loader): Promise<void> {
  const block = BigInt(event.block.number)
  const gateId = lower(event.srcAddress)
  const outcome = gateOutcome(event.params.outcome)
  const executed = { outcomeCode: event.params.outcome, ownerOverride: event.params.ownerOverride }

  const gate = (await context.Gate.get(gateId)) ?? emptyGate(gateId, kind, block)
  const gateCounters = onGateExecuted(
    { passes: gate.passes, waits: gate.waits, overrides: gate.overrides, fails: 0, others: 0 },
    executed,
  )

  context.Gate.set({
    ...gate,
    kind,
    executions: gate.executions + 1,
    passes: gateCounters.passes,
    waits: gateCounters.waits,
    overrides: gateCounters.overrides,
    lastBlock: block,
  })

  const verdictId = lower(event.params.intentHash)
  const existingVerdict = await context.Verdict.get(verdictId)
  const verdict = existingVerdict ?? emptyVerdict(verdictId, block)
  // A record filed under this intent hash by anyone but this gate's validator says nothing about
  // this verdict: what it wrote onto the row is cleared, and the row is the gate's alone.
  const record = existingVerdict === undefined ? undefined : await context.RegistryVerdict.get(verdictId)
  const foreign = record !== undefined && record.validator !== gate.validator
  context.Verdict.set({
    ...verdict,
    ...(foreign ? { requested: undefined, registryAgentId: undefined, tag: undefined, recordedBlock: undefined } : {}),
    // The gate is authoritative for the outcome it executed.
    ...(outcome === null ? {} : nullableOutcome(outcome)),
    source: foreign ? 'gate' : mergeSource(existingVerdict?.source, 'gate'),
    gate: gateId,
    ownerOverride: event.params.ownerOverride,
    receiptHash: lower(event.params.receiptHash),
    executedBlock: block,
    lastTx: event.transaction.hash,
    lastBlock: block,
  })

  const agent = (await context.Agent.get(gateId)) ?? emptyAgent(gateId, block)
  const counters = onGateExecuted(agent, executed)
  context.Agent.set({
    ...agent,
    ...score(counters, outcome ?? undefined),
    kind,
    validator: gate.validator,
    registryAgentId: gate.registryAgentId,
    lastBlock: block,
  })

  // The record this gate's validator filed for this receipt, if it is already on the registry.
  if (gate.validator !== undefined) {
    const id = linkId(event.params.receiptHash, gate.validator)
    const link = (await context.ReceiptLink.get(id)) ?? emptyLink(event.params.receiptHash, gate.validator, block)
    // A link is final once bound: one receipt hash, one validator, one verdict.
    if (!link.bound || link.intentHash === verdictId) {
      const updated = { ...link, intentHash: verdictId, gate: gateId, lastBlock: block }
      context.ReceiptLink.set(updated)
      await bind(context, updated, block)
    }
  }
}

export async function handleValidatorSet(event: ValidatorSetEvent, context: Loader, kind: GateKind): Promise<void> {
  const block = BigInt(event.block.number)
  const gateId = lower(event.srcAddress)
  const gate = (await context.Gate.get(gateId)) ?? emptyGate(gateId, kind, block)
  const validator = lower(event.params.newValidator)
  context.Gate.set({ ...gate, kind, validator, lastBlock: block })
  const agent = (await context.Agent.get(gateId)) ?? emptyAgent(gateId, block)
  context.Agent.set({ ...agent, kind, validator, lastBlock: block })
}

export async function handleAgentSet(event: AgentSetEvent, context: Loader, kind: GateKind): Promise<void> {
  const block = BigInt(event.block.number)
  const gateId = lower(event.srcAddress)
  const gate = (await context.Gate.get(gateId)) ?? emptyGate(gateId, kind, block)
  context.Gate.set({ ...gate, kind, agentKey: lower(event.params.newAgent), lastBlock: block })
}

export async function handleValidationRequest(event: ValidationRequestEvent, context: Loader): Promise<void> {
  const block = BigInt(event.block.number)
  const id = lower(event.params.requestHash)

  const row = await context.RegistryVerdict.get(id)
  if (row !== undefined) {
    // A request over a volunteered record flips the flag and leaves the verdict untouched.
    context.RegistryVerdict.set({ ...row, requested: true, requestUri: event.params.requestUri, lastBlock: block })
  }

  const existingVerdict = await context.Verdict.get(id)
  const verdict = existingVerdict ?? emptyVerdict(id, block, 'registry')
  context.Verdict.set({
    ...verdict,
    source: mergeSource(existingVerdict?.source, 'registry'),
    requested: true,
    // No agent id is taken from a request: the requester can name any agent. Only the validator's
    // own response, joined to the gate through the receipt hash, says which agent a verdict is for.
    recordedBlock: verdict.recordedBlock ?? block,
    lastBlock: block,
  })
}

export async function handleValidationResponse(event: ValidationResponseEvent, context: Loader): Promise<void> {
  const block = BigInt(event.block.number)
  const id = lower(event.params.requestHash)
  const validator = lower(event.params.validator)
  const response = Number(event.params.response)
  const outcome: Outcome = outcomeOf(response)
  const agentId = event.params.agentId

  // 1. The audit row: every response, whole, whoever filed it and whatever the gate says.
  const existing = await context.RegistryVerdict.get(id)
  const isRepeat = existing !== undefined && existing.responses > 0
  context.RegistryVerdict.set({
    id,
    registryAgentId: agentId,
    validator,
    registry: lower(event.srcAddress),
    response,
    ...nullableOutcome(outcome),
    responseHash: lower(event.params.responseHash),
    tag: event.params.tag,
    requested: existing?.requested ?? event.params.requested,
    responses: (existing?.responses ?? 0) + 1,
    requestUri: existing?.requestUri,
    firstBlock: existing?.firstBlock ?? block,
    lastBlock: block,
    lastTx: event.transaction.hash,
  })

  // 2. The registry's own totals, which count passes too.
  const registryAgent =
    (await context.RegistryAgent.get(agentId.toString())) ?? emptyRegistryAgent(agentId.toString(), block)
  const registryCounters = onRegistryAgentResponse(registryAgent, {
    response,
    requested: event.params.requested,
    isRepeat,
  })

  // 3. The verdict row under the key the record was filed under. When a gate already owns that row
  //    (a record from before bound-v1, filed under the intent hash), only the gate's own validator
  //    may write onto it.
  const existingVerdict = await context.Verdict.get(id)
  const rowGate = existingVerdict?.gate === undefined ? undefined : await context.Gate.get(existingVerdict.gate)
  const foreign = rowGate !== undefined && rowGate.validator !== validator
  if (!foreign) {
    const verdict = existingVerdict ?? emptyVerdict(id, block, 'registry')
    context.Verdict.set({
      ...verdict,
      // The gate is authoritative where it spoke; the registry fills in what it never saw.
      ...(verdict.outcome === undefined ? nullableOutcome(outcome) : {}),
      source: mergeSource(existingVerdict?.source, 'registry'),
      receiptHash: lower(event.params.responseHash),
      requested: verdict.requested === true ? true : event.params.requested,
      registryAgentId: agentId,
      tag: event.params.tag,
      recordedBlock: block,
      lastTx: event.transaction.hash,
      lastBlock: block,
    })
  }

  // 4. The link to the gate, by receipt hash and this validator; joined now if the gate ran first.
  const link =
    (await context.ReceiptLink.get(linkId(event.params.responseHash, validator))) ??
    emptyLink(event.params.responseHash, validator, block)
  let joinedGate: string | undefined
  if (!link.bound) {
    const updated = { ...link, requestHash: id, registry: lower(event.srcAddress), registryAgentId: agentId, lastBlock: block }
    context.ReceiptLink.set(updated)
    joinedGate = await bind(context, updated, block)
  } else if (link.requestHash === id) {
    // A repeat response under a key that is already joined.
    joinedGate = link.gate
  }

  // A gate is known for this agent id only through a join, this one or an earlier one.
  const gateId = joinedGate ?? registryAgent.gate
  context.RegistryAgent.set({
    ...registryAgent,
    ...registryCounters,
    gate: gateId,
    lastOutcome: outcome,
    lastBlock: block,
  })

  // 5. The agent's score, but only the half the gate cannot report (the fails, and OTHER responses),
  //    and only from the gate's own validator.
  if (gateId !== undefined && !isRepeat) {
    const gate = await context.Gate.get(gateId)
    if (gate !== undefined && gate.validator === validator) {
      const agent = (await context.Agent.get(gateId)) ?? emptyAgent(gateId, block)
      const counters = onRegistryResponse(agent, { response })
      const changed = counters.fails !== agent.fails || counters.others !== agent.others
      context.Agent.set({
        ...agent,
        ...score(counters, changed ? outcome : (agent.lastOutcome as Outcome | undefined)),
        registryAgentId: agentId,
        lastBlock: block,
      })
    }
  }
}
