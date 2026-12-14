# proofofreason.com

One page, three files served and one redirect file, no JavaScript. A Cloudflare Worker with static
assets: `site/public/` is the whole site and there is no Worker script, so nothing runs on a request
but the asset server.

| File | What it is |
| --- | --- |
| `site/public/index.html` | the page. Every fact on it is literal and checked by a test. |
| `site/public/style.css` | the DJZS token block, copied from https://djzs.ai/style.css, with the source named in a comment. |
| `site/public/favicon.svg` | the phosphor prompt mark, 292 bytes. |
| `site/public/_redirects` | sends `/docs`, and every path under it, to the docs on GitBook with a `302`. The asset server reads it and never serves it. |
| `site/wrangler.toml` | account, custom domain, assets directory. No secrets, no bindings. |
| `site/test/site.test.ts` | the brand and content checks, run by `pnpm -r test`. |

## Check before deploying

```sh
cd ~/proof-of-reason/site
pnpm install
pnpm test
```

Expected: every test passes, including the weight check, which prints the byte count of each file.
The suite refuses a page that grows a script tag, an em dash, a second font family, a rounded corner,
a saturated colour outside PASS, WAIT and FAIL, or an address that does not match the deployment.

## Deploy

One command, run from `site/`:

```sh
cd ~/proof-of-reason/site
pnpm exec wrangler login        # once per machine
pnpm exec wrangler deploy
```

`wrangler deploy` reads `wrangler.toml`, uploads `public/`, and attaches the custom domain
`proofofreason.com` on account `b4223803d1bd8d0ffb0136a064a0fb16`. `workers_dev = false`, so there is
no `*.workers.dev` URL to leak.

First deploy only: Cloudflare creates the DNS record for `proofofreason.com` as part of attaching the
Custom Domain. If a record for the apex already exists, delete it in the dashboard first or the
deploy fails, the same way `api.proofofreason.com` behaves in `docs/DEPLOY_RUNBOOK.md` step 7.

## Verify after deploying

```sh
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' http://proofofreason.com/
curl -s https://proofofreason.com/ | grep -c '<script'
curl -s https://proofofreason.com/ | grep -c 'href="/docs"'
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' https://proofofreason.com/docs
curl -s -o /dev/null -w '%{size_download}\n' https://proofofreason.com/
curl -s -o /dev/null -w '%{http_code}\n' https://proofofreason.com/style.css
curl -s -o /dev/null -w '%{http_code}\n' https://proofofreason.com/nothing-here
```

Expected: `301 https://proofofreason.com/` (Always Use HTTPS), `0` script tags, `2` lines that link
`/docs`, `302 https://djzsx.gitbook.io/proof-of-reason`, a body under 18000 bytes, `200` for the
stylesheet, and `404` for anything else.

The body limit was 12000 bytes until 2026-09-27, when the page gained the plain-language half that
sits above the "For developers" line. The page is 13.4 KB at that rewrite. It was 15000 until
2026-09-29, when the failures paragraph was rewritten with every case named and dated and its source
line recorded, taking the page to 15.4 KB. The number is no longer only documented here:
`site/test/site.test.ts` asserts `index.html` is under the same limit, so this line and the suite
cannot disagree. Raising it again means editing both. It was 16000 until 2026-12-02, when the header
gained a status line, one action, a link to the first check and a list of the page's blocks, the head
gained sharing tags, and the limits gained the Private Settlement line, taking the page to 16.5 KB.

## When a fact on the page changes

The page states addresses, an agent id, a hash and three dates. They are duplicated in
`site/test/site.test.ts` on purpose: change one and the test fails until both are changed, which is
the point. The addresses were checked on chain before first publication: the gate's `vault()` and
`validator()` match the vault and validator listed, the registry's `identityRegistry()` matches the
identity registry listed, and `ownerOf(10258)` returns an owner.

The agent compliance page is published as a pattern rather than a live link because the indexer is
not deployed (docs/ENVIO.md, "The 28 September rule"; the page said "Indexer deploys 28 Sep." until
2026-12-02, by which time that date had passed). When it is live, the link can point
at a real gate address; the pattern stays correct either way.

## The docs button and /docs

The header list ends with a Docs button, and the "For developers" block links
`proofofreason.com/docs`. Both point at `/docs` on this site, and `site/public/_redirects` sends
`/docs`, and every path under it, to the docs: the GitBook site "Proof of Reason" in the DJZSX
organization, at https://djzsx.gitbook.io/proof-of-reason (organization hostname `djzsx`, site
basename `proof-of-reason`, free plan). No trailing slash: GitBook answers the slashed form with a 308
to this one. The docs pages are written and reviewed in GitBook, not synced from this repository, and
their header links back to https://proofofreason.com/.

The redirect is a `302`, so browsers do not remember it. A custom domain such as
`docs.proofofreason.com` needs a paid GitBook site plan; if the docs ever move, change
`_redirects`, the test and this file together, and the page itself stays as it is.

A page that links the docs is deployed only after the GitBook site is published. Unpublished, the
docs address answers `307` to the GitBook sign-in page, which is where a visitor would land. Before
`wrangler deploy`, the docs must answer `200`:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://djzsx.gitbook.io/proof-of-reason
```
