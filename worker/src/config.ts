import type { Address } from 'viem'

// Every value below is resolved with a source in docs/MONAD.md.

/** x402 v2 CAIP-2 network id for Monad mainnet. */
export const NETWORK = 'eip155:143' as const
export const CHAIN_ID = 143

/** Monad USDC. Its on-chain EIP-712 domain is name "USDC", version "2" (docs/MONAD.md section 1). */
export const USDC: Address = '0x754704Bc059F8C67012fEd69BC8A327a5aafb603'
export const USDC_EIP712 = { name: 'USDC', version: '2' } as const

export const FACILITATOR_URL = 'https://x402-facilitator.molandak.org'

/** 0.10 USDC in atomic units (6 decimals). */
export const PRICE_ATOMIC = '100000'

export const MORPHO: Address = '0xD5D960E8C380B724a48AC59E2DfF1b2CB4a1eAee'

/**
 * The pinned block is the RPC head minus this lag, so every node behind a load-balanced public
 * endpoint already has the state. 2 blocks is about 0.6 s on Monad.
 */
export const CHECK_LAG_BLOCKS = 2n

/** Upper bound on the calldata the worker will decode, in bytes. */
export const MAX_CALLDATA_BYTES = 16_384

// Request limits for POST /check. The route validates a body before it asks for payment, so every
// refusal is free to send, and these bound what an unpaid request can make the worker allocate. A
// Cloudflare isolate is limited to 128 MB. scripts/measure-check-memory.ts measures them.

/**
 * The most bytes of request body the worker reads, 128 KiB. A larger body is refused with 413
 * before it is read. The largest real request, a reallocate across a vault's 30 markets with every
 * claim kind, is 51 KB with typed claims and 74 KB with a 160 character sourceSpan on each claim.
 * Raise this with MAX_CLAIMS: 256 claims with 160 character spans come to 120 KB.
 */
export const MAX_BODY_BYTES = 128 * 1024

/** The most claims one check may carry. A vault with 30 markets needs 150 for every kind on both rate sides. */
export const MAX_CLAIMS = 256

/**
 * The most markets one reallocate may name. A MetaMorpho vault enables at most 30 markets
 * (ConstantsLib.MAX_QUEUE_LENGTH in morpho-org/metamorpho-v1.1 bounds its withdraw queue, and
 * reallocate only accepts enabled markets), so a reallocate that names each market once carries
 * at most 30. The contract does not forbid naming a market twice, so twice that is allowed, which
 * is still under the 85 allocations the calldata cap can carry. Without this cap, 128 KB of
 * empty allocations made zod allocate 227 MB.
 */
export const MAX_ALLOCATIONS = 64

/** JSON values a claim can hold: the widest numeric claim, a median rate claim, holds 13. */
const VALUES_PER_CLAIM = 16
/** JSON values outside the claims: the top level, the intent, and an action naming MAX_ALLOCATIONS markets (about 200). */
const VALUES_OUTSIDE_CLAIMS = 512

/**
 * The most JSON values (each string, number, array and object counts once) a body may hold. It
 * follows MAX_CLAIMS, so no body of MAX_CLAIMS numeric claims is refused for it. The schema does
 * work for every value it visits and keeps an issue for each failure; this bounds that work for
 * whatever the schema leaves open, so a list it gains later cannot reopen the hole.
 */
export const MAX_BODY_VALUES = MAX_CLAIMS * VALUES_PER_CLAIM + VALUES_OUTSIDE_CLAIMS

/** Schema issues listed in a 400. A request with more is told how many were left out. */
export const MAX_ISSUES_LISTED = 20
