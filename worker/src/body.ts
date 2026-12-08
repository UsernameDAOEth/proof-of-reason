import { z } from 'zod'
import { ActionV0, AddressString, ClaimsV0, DecimalString, TypedDecisionClaims } from 'proof-of-reason-engine/claims'
import { MAX_ALLOCATIONS, MAX_BODY_VALUES, MAX_CALLDATA_BYTES, MAX_CLAIMS } from './config.ts'

const UINT64_MAX = 2n ** 64n - 1n

const Calldata = z
  .string()
  .regex(/^0x([0-9a-fA-F]{2})+$/, 'hex bytes with 0x prefix')
  .refine((s) => (s.length - 2) / 2 <= MAX_CALLDATA_BYTES, `at most ${MAX_CALLDATA_BYTES} bytes`)

/** POST /check body. Exactly one of claims or prose. */
export const CheckRequestV0 = z
  .strictObject({
    intent: z.strictObject({
      vault: AddressString,
      data: Calldata,
      nonce: DecimalString,
      notAfterBlock: DecimalString.refine(
        (s) => !/^(0|[1-9][0-9]*)$/.test(s) || BigInt(s) <= UINT64_MAX,
        'exceeds uint64',
      ),
    }),
    action: ActionV0,
    // ClaimV0 kinds under a Morpho mandate, typed-decision kinds under a typed-decision mandate.
    // The count is limited by shapeProblem, before this schema runs: a maximum here would come
    // after ClaimsV0's duplicate-id check, and zod only skips the elements of an oversized list
    // when its length check comes first.
    claims: z.union([ClaimsV0, TypedDecisionClaims]).optional(),
    prose: z.string().min(1).max(8_000).optional(),
    mandateId: z.string().min(1).max(64),
    /** The model version the adapter reports, recorded as the receipt's model id. */
    model: z.string().min(1).max(200).optional(),
  })
  .refine((b) => (b.claims === undefined) !== (b.prose === undefined), {
    message: 'send exactly one of claims or prose',
  })

export type CheckRequestV0 = z.infer<typeof CheckRequestV0>

/**
 * Refuses a body too large for the schema to look at, before the schema looks at it. Zod spends
 * memory on every value it visits and keeps an issue for each failure: 128 KB of `{}` in
 * action.allocations made it allocate 227 MB and send a 7.5 MB reply. The two lists a request
 * carries are counted first, then every value is, in one pass that holds nothing but a stack of
 * values still to count, so a body nested 65,000 deep cannot overflow the call stack. Returns the
 * issue to report, or null when the body may go on to the schema.
 */
export function shapeProblem(body: unknown): string | null {
  if (typeof body === 'object' && body !== null) {
    const { claims, action } = body as { claims?: unknown; action?: unknown }
    if (Array.isArray(claims) && claims.length > MAX_CLAIMS) return `claims: at most ${MAX_CLAIMS} claims per check`
    const allocations = typeof action === 'object' && action !== null ? (action as { allocations?: unknown }).allocations : undefined
    if (Array.isArray(allocations) && allocations.length > MAX_ALLOCATIONS) {
      return `action.allocations: at most ${MAX_ALLOCATIONS} markets per reallocate`
    }
  }
  let values = 0
  const pending: unknown[] = [body]
  while (pending.length > 0) {
    const value = pending.pop()
    if (++values > MAX_BODY_VALUES) return `(root): at most ${MAX_BODY_VALUES} JSON values per request`
    if (typeof value === 'object' && value !== null) {
      for (const child of Object.values(value)) pending.push(child)
    }
  }
  return null
}
