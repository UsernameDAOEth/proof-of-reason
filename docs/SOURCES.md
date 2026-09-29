# Sources

Every outside claim on proofofreason.com is listed here with the source it came from and the exact
figure that source gives. Read on 2026-09-27. Where two sources disagree, both numbers are recorded
and the page uses the one the majority of reporting supports.

## The hardcoded-price failures, January 2025 to March 2026

The page says: four managed pools lost money the same way in the fourteen months to March 2026, a
price typed in by hand instead of read from the market. Usual, Moonwell, Stream, Resolv.

| # | Source | What it supports |
| --- | --- | --- |
| 1 | KuCoin, [DeFi hardcoded oracle vulnerability recurs for the fourth time in 14 months](https://www.kucoin.com/news/flash/defi-hardcoded-oracle-vulnerability-repeats-for-fourth-time-in-14-months) | "This has occurred at least four times in the past 14 months." Names Usual (January 2025), Stream Finance (November 2025), Moonwell (October and November 2025) and Resolv. Gives Stream exposure as "an estimated $285 million to $700 million in assets on Morpho, Euler, and Silo were at risk." |
| 2 | The Defiant, [DeFi Has Seen Resolv's $25M USR Exploit Many Times Before](https://thedefiant.io/news/hacks/defi-has-seen-resolv-s-usd25m-usr-exploit-many-times-before) | The pattern is not new: "The same structural flaw has drained hundreds of millions from Morpho, Euler, and Fluid over the past year." Partly paywalled; it does not itself enumerate the four. |
| 3 | BlockBeats, [Besides Resolv Hack, This DeFi Vulnerability Type Has Occurred Four Times](https://en.theblockbeats.news/news/61670) | "Over the past 14 months, this situation has occurred at least four times." The Resolv figures: "wstUSR was marked at $1.13, while its secondary market trading price was around $0.63." The bad debt: "Fluid/Instadapp absorbed over $10 million in bad debt in a single day." |
| 4 | AMBCrypto, [Chainlink oracle glitch costs Moonwell $1M as DeFi suffers another exploit](https://ambcrypto.com/chainlink-oracle-glitch-costs-moonwell-1m-as-defi-suffers-another-exploit/) | The Moonwell instance. |

### A discrepancy, recorded rather than hidden

Source 3's English edition gives the Stream exposure as "$2.85 billion to $7 billion". Source 1 and
the original reporting give "$285 million to $700 million". The ten-times difference reads as a unit
error in translation. The page uses **285 million dollars**, the figure source 1 and the majority of
reporting give.

### Dates

The Resolv exploit was 22 March 2026. Usual was January 2025. That is the fourteen month window the
page describes, and it is why the page says "to March 2026".

## The prompt-injected wallet, May 2026

The page says: in May 2026 an AI wallet was tricked by a hidden instruction into handing over 174
thousand dollars, most of it later returned, and that the move was outside its owner's rules.

| # | Source | What it supports |
| --- | --- | --- |
| 5 | OECD.AI incident record, [AI Prompt Injection Exploit Drains Grok-Linked Crypto Wallet](https://oecd.ai/en/incidents/2026-05-04-4a73) | The incident and its date, 4 May 2026. |
| 6 | The Bit Journal, [Grok Bankr Wallet Exploit Shows How a Free NFT Triggered a $174K Loss](https://thebitjournal.com/grok-bankr-wallet-exploit-shows-how-a-free-nft-triggered-a-174k-ai-crypto-loss/) | The 174 thousand dollar figure. |
| 7 | BeInCrypto, [How AI Was Used to Steal $150K From the Grok Wallet](https://beincrypto.com/grok-wallet-bankr-drb-prompt-injection/) | The method, a hidden instruction the wallet obeyed, and the return of most of the funds. |

The target was the Bankr wallet auto-provisioned for a Grok account. Reported values for the same
3 billion DRB range from 150 to 175 thousand dollars depending on the moment of pricing; the page
uses **174 thousand**, the figure source 6 gives. About 80 percent was returned after the token
community identified the attacker, which is why the page says most of it was later returned.

## What is not from an outside source

The first check on 25 September 2026 is our own. Its numbers are rendered from
`vid/receipts/pass.json`, the document `api.proofofreason.com` serves, and never typed by hand:
`scripts/gen-site.ts` renders them and `scripts/test/readme.test.ts` fails if the page and the
receipt disagree. It was our own test AI and it does not count as a customer under the
counting rules in `docs/PREREG.md`.
