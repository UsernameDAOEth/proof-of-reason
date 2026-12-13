/**
 * The paid-check rule, pure: which USDC transfers are paid checks, and whose.
 *
 * The north-star KPI is outside wallets paying for a check: distinct wallets that sent exactly the
 * check price in USDC to the payment address. x402's exact scheme settles with USDC's
 * transferWithAuthorization, so the Transfer event's `from` is the wallet that signed the payment,
 * not the facilitator that submitted the transaction. Counting `from` counts the payer.
 *
 * Every value below is pinned to the worker by test/payments.test.ts, so the indexer cannot count a
 * price, an asset or an address the worker does not charge:
 *   USDC and PRICE_RAW   worker/src/config.ts (USDC, PRICE_ATOMIC)
 *   PAY_TO               worker/wrangler.toml (PAY_TO)
 *   the demo agent       scripts/demo-check.ts (AGENT)
 */

/** Monad USDC, 6 decimals. */
export const USDC = '0x754704Bc059F8C67012fEd69BC8A327a5aafb603'

/** Where x402 settles every check. */
export const PAY_TO = '0xA6Ad9B6e390979c8e4BA9c7Eb7cFd701dE1F9275'

/** One check, 0.10 USDC, in base units. */
export const PRICE_RAW = 100_000n

export const USDC_DECIMALS = 6

/** The single PaymentTotals row. */
export const KPI_ID = 'kpi'

/**
 * Wallets that are ours, so their payments are never outside demand. Each one is named: a wallet is
 * listed here only when it is known to be ours, never because it cannot be classified. A wallet not
 * listed counts as outside. Adding one changes history, so it takes a re-index (a fresh deploy).
 */
export const OWN_WALLETS: ReadonlyMap<string, string> = new Map([
  ['0x876a294ab4d313798ea44ffdcec37ea741d792af', 'demo agent (scripts/demo-check.ts AGENT)'],
  ['0xa6ad9b6e390979c8e4ba9c7eb7cfd701de1f9275', 'the payment address itself'],
])

/** `token` is the contract that emitted the Transfer, envio's event.srcAddress. */
export type TransferInput = { token: string; from: string; to: string; value: bigint }

export type Classified =
  /** Not a USDC transfer into the payment address: another token, or another recipient. */
  | { kind: 'elsewhere' }
  /** Into the payment address at any other amount: not a check, counted so nothing is dropped. */
  | { kind: 'other-amount'; payer: string; amountRaw: bigint }
  /** Exactly the check price into the payment address. */
  | { kind: 'check'; payer: string; amountRaw: bigint; outside: boolean }

const PAY_TO_LOWER = PAY_TO.toLowerCase()
const USDC_LOWER = USDC.toLowerCase()

export function isOwnWallet(address: string): boolean {
  return OWN_WALLETS.has(address.toLowerCase())
}

export function classifyTransfer(transfer: TransferInput): Classified {
  // The source asks for every Transfer into the payment address, from any contract (a wildcard
  // event, src/EventHandlers.ts), so a token that only calls itself USDC is refused here.
  if (transfer.token.toLowerCase() !== USDC_LOWER) return { kind: 'elsewhere' }
  if (transfer.to.toLowerCase() !== PAY_TO_LOWER) return { kind: 'elsewhere' }
  const payer = transfer.from.toLowerCase()
  if (transfer.value !== PRICE_RAW) return { kind: 'other-amount', payer, amountRaw: transfer.value }
  return { kind: 'check', payer, amountRaw: transfer.value, outside: !isOwnWallet(payer) }
}

/**
 * Base units to USDC, from the exact integer, so three checks read 0.3 and not the
 * 0.30000000000000004 that adding 0.1 three times gives.
 */
export function usdcFromRaw(raw: bigint): number {
  return Number(raw) / 10 ** USDC_DECIMALS
}
