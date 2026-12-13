import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { handleTransfer } from '../src/handlers.ts'
import type { Loader, PayerRow, PaymentRow, PaymentTotalsRow, TransferEvent } from '../src/handlers.ts'
import { KPI_ID, OWN_WALLETS, PAY_TO, PRICE_RAW, USDC, classifyTransfer, usdcFromRaw } from '../src/payments.ts'

/** The same in-memory get/set store as test/handlers.test.ts, holding the three payment tables. */
function store() {
  const tables = {
    Payment: new Map<string, PaymentRow>(),
    Payer: new Map<string, PayerRow>(),
    PaymentTotals: new Map<string, PaymentTotalsRow>(),
  }
  const table = <T extends { id: string }>(map: Map<string, T>) => ({
    get: async (id: string) => map.get(id),
    set: (row: T) => {
      map.set(row.id, row)
    },
  })
  const context = {
    Payment: table(tables.Payment),
    Payer: table(tables.Payer),
    PaymentTotals: table(tables.PaymentTotals),
  } as unknown as Loader
  return { context, tables }
}

const DEMO_AGENT = '0x876a294aB4D313798EA44fFdCEC37EA741D792AF'
const OUTSIDE_A = '0x1111111111111111111111111111111111111111'
const OUTSIDE_B = '0x2222222222222222222222222222222222222222'
const ELSEWHERE = '0x3333333333333333333333333333333333333333'

let blockCounter = 200_000_000
let logCounter = 0

function transfer(options: {
  from: string
  to?: string
  value?: bigint
  hash?: string
  logIndex?: number
  token?: string
}): TransferEvent {
  const block = ++blockCounter
  return {
    srcAddress: options.token ?? USDC,
    params: { from: options.from, to: options.to ?? PAY_TO, value: options.value ?? PRICE_RAW },
    block: { number: block, timestamp: 1_800_000_000 + block },
    logIndex: options.logIndex ?? ++logCounter,
    transaction: { hash: options.hash ?? `0x${block.toString(16).padStart(64, '0')}` },
  }
}

const kpi = (tables: ReturnType<typeof store>['tables']) => tables.PaymentTotals.get(KPI_ID)

describe('the KPI counts outside wallets paying exactly the check price', () => {
  it('counts a qualifying transfer in both counters and keeps it whole', async () => {
    const { context, tables } = store()
    const event = transfer({ from: OUTSIDE_A, hash: `0x${'AB'.repeat(32)}`, logIndex: 7 })
    await handleTransfer(event, context)

    expect(kpi(tables)).toMatchObject({
      outsideWalletsPaying: 1,
      paidChecks: 1,
      revenueRaw: 100_000n,
      usdcRevenue: 0.1,
      ownPaidChecks: 0,
      otherTransfersIn: 0,
    })
    const id = `0x${'ab'.repeat(32)}-7`
    expect(tables.Payment.get(id)).toEqual({
      id,
      payer: OUTSIDE_A,
      amountRaw: 100_000n,
      outside: true,
      blockNumber: BigInt(event.block.number),
      blockTimestamp: BigInt(event.block.timestamp),
      txHash: `0x${'ab'.repeat(32)}`,
      logIndex: 7,
    })
    expect(tables.Payer.get(OUTSIDE_A)).toMatchObject({ outside: true, paidChecks: 1 })
  })

  it('counts a second payment from the same wallet as a check, not as a new wallet', async () => {
    const { context, tables } = store()
    await handleTransfer(transfer({ from: OUTSIDE_A }), context)
    await handleTransfer(transfer({ from: OUTSIDE_A }), context)

    expect(kpi(tables)).toMatchObject({ outsideWalletsPaying: 1, paidChecks: 2, revenueRaw: 200_000n, usdcRevenue: 0.2 })
    expect(tables.Payer.get(OUTSIDE_A)?.paidChecks).toBe(2)
    expect(tables.Payment.size).toBe(2)
  })

  it('counts distinct wallets, and sums revenue from base units so three checks read 0.3', async () => {
    const { context, tables } = store()
    await handleTransfer(transfer({ from: OUTSIDE_A }), context)
    await handleTransfer(transfer({ from: OUTSIDE_B }), context)
    await handleTransfer(transfer({ from: OUTSIDE_B }), context)

    expect(kpi(tables)).toMatchObject({ outsideWalletsPaying: 2, paidChecks: 3, revenueRaw: 300_000n })
    expect(kpi(tables)?.usdcRevenue).toBe(0.3)
    expect(0.1 + 0.1 + 0.1).not.toBe(0.3)
  })

  it('matches addresses whatever their case', async () => {
    const { context, tables } = store()
    const mixed = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01'
    await handleTransfer(transfer({ from: mixed, to: PAY_TO.toLowerCase() }), context)
    await handleTransfer(transfer({ from: mixed.toLowerCase(), to: PAY_TO.toUpperCase().replace('0X', '0x') }), context)
    await handleTransfer(transfer({ from: DEMO_AGENT.toLowerCase() }), context)

    expect(kpi(tables)).toMatchObject({ outsideWalletsPaying: 1, paidChecks: 2, ownPaidChecks: 1 })
    expect([...tables.Payer.keys()]).toEqual([mixed.toLowerCase(), DEMO_AGENT.toLowerCase()])
  })
})

describe('what the KPI leaves out', () => {
  it('leaves a 100001 transfer out of the KPI and counts it as another amount', async () => {
    const { context, tables } = store()
    await handleTransfer(transfer({ from: OUTSIDE_A, value: 100_001n }), context)

    expect(kpi(tables)).toMatchObject({ outsideWalletsPaying: 0, paidChecks: 0, revenueRaw: 0n, usdcRevenue: 0, otherTransfersIn: 1 })
    expect(tables.Payment.size).toBe(0)
    expect(tables.Payer.size).toBe(0)
  })

  it('ignores another token sent to the payment address, even at exactly the check price', async () => {
    const { context, tables } = store()
    await handleTransfer(transfer({ from: OUTSIDE_A, token: '0x4444444444444444444444444444444444444444' }), context)

    expect(tables.PaymentTotals.size).toBe(0)
    expect(tables.Payment.size).toBe(0)
    expect(tables.Payer.size).toBe(0)
  })

  it('ignores a transfer to another address entirely', async () => {
    const { context, tables } = store()
    await handleTransfer(transfer({ from: OUTSIDE_A, to: ELSEWHERE }), context)

    expect(tables.PaymentTotals.size).toBe(0)
    expect(tables.Payment.size).toBe(0)
    expect(tables.Payer.size).toBe(0)
  })

  it('keeps a demo-agent payment on the record and out of the KPI', async () => {
    const { context, tables } = store()
    await handleTransfer(transfer({ from: DEMO_AGENT }), context)

    expect(kpi(tables)).toMatchObject({ outsideWalletsPaying: 0, paidChecks: 0, usdcRevenue: 0, ownPaidChecks: 1 })
    expect([...tables.Payment.values()].map((p) => p.outside)).toEqual([false])
    expect(tables.Payer.get(DEMO_AGENT.toLowerCase())).toMatchObject({ outside: false, paidChecks: 1 })
  })

  it('treats the payment address paying itself as our own', async () => {
    const { context, tables } = store()
    await handleTransfer(transfer({ from: PAY_TO }), context)

    expect(kpi(tables)).toMatchObject({ outsideWalletsPaying: 0, paidChecks: 0, ownPaidChecks: 1 })
  })

  it('counts the same log once if it is ever seen twice', async () => {
    const { context, tables } = store()
    const event = transfer({ from: OUTSIDE_A })
    await handleTransfer(event, context)
    await handleTransfer(event, context)

    expect(kpi(tables)).toMatchObject({ outsideWalletsPaying: 1, paidChecks: 1 })
    expect(tables.Payment.size).toBe(1)
  })

  it('fails by name when the transaction hash was not selected, rather than writing a bad id', async () => {
    const { context, tables } = store()
    const event = { ...transfer({ from: OUTSIDE_A }), transaction: {} } as unknown as TransferEvent
    await expect(handleTransfer(event, context)).rejects.toThrow(/field_selection must list hash/)
    expect(tables.Payment.size).toBe(0)
  })

  it('classifies without a store, and lists only named wallets as ours', () => {
    const usdc = { token: USDC.toLowerCase() }
    expect(classifyTransfer({ ...usdc, from: OUTSIDE_A, to: ELSEWHERE, value: PRICE_RAW })).toEqual({ kind: 'elsewhere' })
    expect(classifyTransfer({ token: ELSEWHERE, from: OUTSIDE_A, to: PAY_TO, value: PRICE_RAW })).toEqual({ kind: 'elsewhere' })
    expect(classifyTransfer({ ...usdc, from: OUTSIDE_A, to: PAY_TO, value: 99_999n }).kind).toBe('other-amount')
    expect(classifyTransfer({ ...usdc, from: DEMO_AGENT, to: PAY_TO, value: PRICE_RAW })).toMatchObject({ kind: 'check', outside: false })
    expect(classifyTransfer({ ...usdc, from: OUTSIDE_B, to: PAY_TO, value: PRICE_RAW })).toMatchObject({ kind: 'check', outside: true })
    expect(usdcFromRaw(100_000n)).toBe(0.1)
    for (const [address, reason] of OWN_WALLETS) {
      expect(address).toBe(address.toLowerCase())
      expect(reason.length, address).toBeGreaterThan(0)
    }
  })
})

/**
 * Every USDC transfer into the payment address on Monad, as of 2026-12-12: the Monadscan
 * token-transfer list for 0xA6Ad...9275 (seven rows, all 100000 base units, all
 * transferWithAuthorization from the demo agent), each row confirmed with eth_getLogs on
 * rpc.monad.xyz for its block, which gave the log index. The first is the first paid check, 25 Sep;
 * the next three the 29 Sep rehearsal; the last three the demo takes (docs/DEMO.md: 0.40 USDC before
 * the demo, 0.70 after).
 */
const CHAIN = [
  { hash: '0x0c97e65b6238652dbe61792be81b03f52e68868b139ff0fb2ea72f419be45540', block: 107991656, timestamp: 1790369099, logIndex: 155 },
  { hash: '0x3dddc63f5d2c6aa00933cf1cec40b92fde087931c0da9c2706474abc1527e5db', block: 109163754, timestamp: 1790723495, logIndex: 68 },
  { hash: '0x0b3de71e8c2fe1432bbfabbb305f7ba1d09c5ba6e7be5164de6e09f867e2f5c2', block: 109163787, timestamp: 1790723505, logIndex: 75 },
  { hash: '0xf60e568d9b8fcecd619a58a48f402956a2f56b66a1c3fa9c367647d74be31efe', block: 109163819, timestamp: 1790723515, logIndex: 74 },
  { hash: '0xac154b9c638be1676dfb77f6e1b27586efdb5bf1e611160912f5ef0d88952319', block: 109188843, timestamp: 1790731070, logIndex: 65 },
  { hash: '0x60f0832888ca4ed79524f76521d9a7085eb55a2a27b1612e7208dda922563c74', block: 109190417, timestamp: 1790731546, logIndex: 198 },
  { hash: '0xe52b24b379e61fcee3952eb49e2f6d15ceb92c0a420533003174bab15f3ecfd0', block: 109193845, timestamp: 1790732581, logIndex: 296 },
] as const

describe('the chain as it stands', () => {
  it('reads seven own payments and an outside KPI of 0, 0, 0.0', async () => {
    const { context, tables } = store()
    for (const row of CHAIN) {
      await handleTransfer(
        {
          // Checksummed, as envio delivers addresses by default.
          srcAddress: USDC,
          params: { from: DEMO_AGENT, to: PAY_TO, value: 100_000n },
          block: { number: row.block, timestamp: row.timestamp },
          logIndex: row.logIndex,
          transaction: { hash: row.hash },
        },
        context,
      )
    }

    expect(kpi(tables)).toEqual({
      id: KPI_ID,
      outsideWalletsPaying: 0,
      paidChecks: 0,
      revenueRaw: 0n,
      usdcRevenue: 0,
      ownPaidChecks: 7,
      otherTransfersIn: 0,
      lastBlock: 109193845n,
    })
    expect([...tables.Payment.keys()]).toEqual(CHAIN.map((row) => `${row.hash}-${row.logIndex}`))
    expect([...tables.Payment.values()].every((p) => !p.outside && p.amountRaw === 100_000n)).toBe(true)
    expect(tables.Payer.get(DEMO_AGENT.toLowerCase())).toEqual({
      id: DEMO_AGENT.toLowerCase(),
      outside: false,
      paidChecks: 7,
      firstBlock: 107991656n,
      lastBlock: 109193845n,
    })
  })
})

describe('the indexer counts what the worker charges', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  const one = (text: string, pattern: RegExp, what: string) => {
    const match = text.match(pattern)
    expect(match, what).not.toBeNull()
    return match![1]!
  }

  it('pins the asset, the price, the payment address and the demo agent to their sources', () => {
    const workerConfig = read('../../worker/src/config.ts')
    expect(one(workerConfig, /export const USDC: Address = '(0x[0-9a-fA-F]{40})'/, 'worker USDC')).toBe(USDC)
    expect(BigInt(one(workerConfig, /export const PRICE_ATOMIC = '(\d+)'/, 'worker PRICE_ATOMIC'))).toBe(PRICE_RAW)
    expect(one(read('../../worker/wrangler.toml'), /^PAY_TO = "(0x[0-9a-fA-F]{40})"$/m, 'wrangler PAY_TO')).toBe(PAY_TO)
    const agent = one(read('../../scripts/demo-check.ts'), /export const AGENT: Address = '(0x[0-9a-fA-F]{40})'/, 'demo AGENT')
    expect(OWN_WALLETS.has(agent.toLowerCase())).toBe(true)
  })

  it('indexes that USDC, with the hash selected and the source filtered on the payment address', () => {
    const config = parse(read('../config.yaml')) as {
      field_selection?: { transaction_fields?: string[] }
      contracts: { name: string; events: { event: string }[] }[]
      networks: { contracts: { name: string; address: string }[] }[]
    }
    expect(config.field_selection?.transaction_fields).toContain('hash')
    expect(config.networks[0]!.contracts.find((c) => c.name === 'USDC')?.address).toBe(USDC)
    expect(config.contracts.find((c) => c.name === 'USDC')?.events.map((e) => e.event)).toEqual([
      'Transfer(address indexed from, address indexed to, uint256 value)',
    ])
    // Without the filter the indexer would pull every USDC transfer on Monad and drop all but a few;
    // without the wildcard, envio's RPC source refuses the filter and the RPC fallback stops.
    expect(read('../src/EventHandlers.ts')).toContain('{ wildcard: true, eventFilters: { to: PAY_TO } }')
  })

  it('reads the Transfer event from an ABI that matches the config signature', () => {
    const abi = JSON.parse(read('../abis/USDC.json')) as {
      type: string
      name?: string
      inputs?: { name: string; type: string; indexed?: boolean }[]
    }[]
    const event = abi.find((item) => item.type === 'event' && item.name === 'Transfer')
    expect(event?.inputs?.map((input) => [input.name, input.type, input.indexed])).toEqual([
      ['from', 'address', true],
      ['to', 'address', true],
      ['value', 'uint256', false],
    ])
  })
})
