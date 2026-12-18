# Contributing

## The rule that shapes everything else

Each provider is **one self-contained `.ts` file**, living in `plugins/`:

```text
index.ts          package entrypoint; composes the twenty-five providers
plugins/          the providers, each one independently copyable
test/             contract tests, harness, and structure guards
scripts/          manual sync into a local OpenCode config
```

It must run when copied on its own into `~/.config/opencode/plugins/` or `<project>/.opencode/plugins/`, with no build step and no sibling imports.

That is why this repository has no `src/core/` shared library. A shared module would make the source cleaner and the files unusable on their own, so the shared logic is instead **copied verbatim** into every file that needs it.

`test/structure.test.ts` enforces this. It fails when:

- a plugin file imports a sibling module;
- a shared block stops being byte-identical across the files that carry it;
- a plugin's IDs drift apart;
- a provider is missing from `index.ts`.

So a fix to shared logic lands in **every** file at once. If one of those assertions fails, the change belongs in all of them — not just the file you were editing.

## The shared blocks

These are copied verbatim. Edit them in every file that carries them, then update the matching constant in `test/structure.test.ts`.

| Block | Carried by | Why it is duplicated |
| --- | --- | --- |
| `envInt` / `envStr` | `envInt`: all twenty-five; `envStr`: all except Context.dev | Environment knobs read once at load time; `envInt` takes whole numbers only, so a fractional value falls back to the default instead of reaching the wire |
| `EMPTY_RESULT_TTL` / cache Map / `cacheKey` / `readCache` / `writeCache` | all twenty-five | Repeat queries are billed dispatches; a hit refreshes recency, an empty result pins briefly |
| `boundDetail` | all except Context.dev (which reports static errors) | A WAF/CDN error page can run tens of kilobytes; the detail is cut at 300 code points before it reaches the tool result |
| `retryHint` | bocha, doubao, keenable, stepfun, yuanbao, zai, zai-coding, zhipu, zhipu-coding | `Retry-After` is delay-seconds or an HTTP-date; only the seconds form earns its "s" |
| `timedSignal` | all twenty-five | The host applies no deadline around `execute` |
| `withRequestSignal` | all twenty-five | Allocate a scoped controller only after cache and credential checks; abort fetch and body reading together, and release unconsumed bodies on every exit |
| `rateLimitError` | all twenty-five | Preserve the host's typed HTTP 429 contract using a static credential-free endpoint, actual request method, an empty synthetic response, and only standard `Retry-After` |
| `parseSearchDate` and its tables | bocha, brave, context-dev, deepseek, doubao, kagi, keenable, metaso, moonshot, moonshot-cn, perplexity, querit, serpapi, serper, stepfun, youcom, yuanbao, zai, zai-coding, zhipu, zhipu-coding | Relative and absolute date shapes, plus the `Date.parse` trap; Yuanbao accepts only explicitly zoned timestamps until its wall-clock timezone is confirmed |
| `trimContent` | context-dev, doubao, jina, linkup, moonshot, moonshot-cn, ollama, stepfun, zai-coding, zhipu-coding | Cut each hit's content to a `*_CONTENT_CHARS` budget before caching; counted in code points so no surrogate pair is split |
| `soften` | all twenty-five | The host types the credential API's failure channel as `unknown` |
| the `Effect.forkScoped` rebind subscription | all except anysearch, keenable, youcom | A rotated or deleted key must rebind the provider without a restart; the three keyless files bind at startup and never rebind. One failed rebind is warned about and retried by the next event -- the subscription itself must survive a host-side defect |
| the marker-delimited Streamable HTTP MCP session client | zai-coding-search, zhipu-coding-search | One initialized session per cache miss, JSON/SSE framing, schema-driven arguments and best-effort cleanup. The block is compared byte-for-byte between the two files because no shared module may be imported |

Files with no date field (anysearch, jina, linkup, ollama) must not carry `parseSearchDate`. The structure test asserts that too.

`timedSignal` is not optional: OpenCode's own providers each bound themselves at 25s, and `WebSearch.query` applies no deadline around `execute`. `withRequestSignal` keeps one controller alive across fetch and body reading and aborts it on scope exit. Call it only for a real dispatch, after cache and credential checks. Body readers must recognize both a `TimeoutError` rejection and a timeout in the scoped signal's reason. `test/structure.test.ts` guards shared-copy consistency; `test/request-lifecycle.test.ts` exercises deadlines and cancellation before and after headers across every adapter.

## Identifiers are public API

Three IDs appear on every plugin, and renaming any of them breaks users:

| ID | Set in | Used by |
| --- | --- | --- |
| `<file>` e.g. `brave-search` | `Plugin.define({ id })` | `plugins` entries and `-` disable control |
| `const ID` e.g. `osp-brave` | `editor.add({ id })` and `editor.update(ID)` | `websearch.provider`, the `enable`/`disable` options, `/api/websearch/provider` |
| `const ID` | `editor.method.update({ integrationID })` | Credentials saved in `/connect` |

The plugin ID equals the filename; the provider ID equals the integration ID. Both are asserted in `test/structure.test.ts`, because a credential saved against one ID is invisible to code reading the other.

The provider ID is the one that can collide with somebody else's, so it carries this package's `osp-` prefix: OpenCode's built-ins are bare vendor names (`exa`, `tavily`), and a vendor's own plugin registers one too — Keenable already ships one. A new provider takes `const ID = "osp-<vendor>"`. The plugin file ID stays unprefixed, because the plugins list already namespaces it by package.

## Adding a provider

1. Copy the closest existing file to `plugins/<name>-search.ts` and change `ID` (to `osp-<vendor>`), the schema, the endpoint, and the mapping.
2. Keep the shared blocks byte-identical — copy them from an existing file rather than retyping.
3. Export both `effect` (so `index.ts` can compose it) and `default Plugin.define({ id: "<name>-search", effect })`.
4. Add an entry to `PROVIDER_CASES` in `test/cases.ts` with a response body and the results it must map to.
5. Add the import and the `["osp-<vendor>", <name>]` tuple to `index.ts`, plus the standalone subpath export in `package.json`. Update its provider count and description.
6. Add the provider to the applicable shared-block lists in `test/structure.test.ts`. Add provider-specific tests for request parameters, response shapes and errors not covered by the shared contract.
7. Update both READMEs' supported-provider links, provider rows and configuration sections, keeping names, variable order and defaults aligned. Explain service activation, credential type, tier restrictions and any provider-specific date or content rules. Add an Unreleased changelog entry.
8. Record what is documented, verified against the live service, or tested only with fixtures. A successful response does not prove all filters or tiers work. Keep sample dates and scope with any latency or content-length measurements; do not claim a provider is available in an already-published version before releasing it.
9. Run `node scripts/audit-readme.mjs` -- cross-checks both READMEs' tables, provider lists and env keys against the plugins and `test/cases.ts`, and exits non-zero on any mismatch.
10. Run `npm run check` and `npm pack --dry-run` to verify the implementation and package contents.

Before inventing a query parameter, check the provider's own documentation. Two of these plugins shipped knobs that the upstream API silently ignores; `plugins/serpapi-search.ts` documents one such removal in a comment.

For random-provider failover, OpenCode checks `HttpClientError.isHttpClientError(cause)` and `cause.response.status === 429`; an ordinary `Error` containing "429" is insufficient. Every adapter uses `rateLimitError` for real HTTP 429, and Yuanbao additionally converts the documented `RequestLimitExceeded` business code. Keep existing 401/402/403/451 and other business errors terminal. Build the typed error outside a generic Promise error mapper so its type survives. Its request must use a static endpoint without credentials or query parameters, with the actual HTTP method; never attach an original request, response body or arbitrary upstream headers. If a known HTTP 429 body fails or times out, retain the typed status and `Retry-After`. Preserve existing fast paths that do not read error bodies, especially AnySearch's credential-bearing 402 response. Verify routing through the host as well as the error type: simulated responses in an isolated OpenCode 2.2.5 host exercised Brave/Zhipu failover, shared cooldown exclusion and fixed-provider errors; Yuanbao was verified separately.

For live checks, have the test process inherit credentials or pass them internally from the environment without printing request headers or secret values. Keep output to the response fields needed for verification. Do not silently switch paid service tiers, drop user filters to make a request pass, or force real rate-limit exhaustion to validate a retry path. A `/connect` credential overrides an environment key; a running server does not automatically inherit later changes to Windows user or system environment variables.

## Tests

| File | Covers |
| --- | --- |
| `test/providers.test.ts` | The contract every provider must satisfy: binding, `/connect` wiring, mapping, caching, error status, request deadline, rebind |
| `test/anysearch-search.test.ts` | AnySearch's anonymous binding and conditional Bearer header, the routing knobs, the FORMAT json-or-markdown rule, the 1-10 clamp, and the 402/HTTP/envelope reports |
| `test/bocha-search.test.ts` | Bocha's request body and knobs, the `dateLastCrawled` UTC+8 rewrite, and the 401/403/429 reports |
| `test/brave-search.test.ts` | Brave-specific request construction and env knobs |
| `test/context-dev-search.test.ts` | Context.dev request and Highlights mapping, query bounds, credential-isolated cache, incomplete responses, static errors and typed throttling |
| `test/deepseek-search.test.ts` | DeepSeek's request body, the 1-50 count clamp, `summary`-to-content with its empty-string fallback, the `results` envelope, and the null date |
| `test/doubao-search.test.ts` | Doubao's PascalCase request body, the 1-50 count clamp, the warn-and-drop closed-set knobs, the `Content`/`Summary`/`Snippet` fallback under both content modes, the code-point cut, both `PublishTime` shapes, and the business error that rides HTTP 200 |
| `test/jina-search.test.ts` | The one provider whose deadline default varies by mode |
| `test/kagi-search.test.ts` | Kagi's request body and knobs, lens/recency precedence, the `data.search`-only mapping with `time` as published, and the 401 report |
| `test/keenable-search.test.ts` | Keyless routing between the public and keyed endpoints, and the 402/429 reports |
| `test/linkup-search.test.ts` | Linkup's request body, the 1-100 clamp, depth validation with its fallback, the flatMap that drops image and URL-less hits, and the code-point content cut |
| `test/metaso-search.test.ts` | Metaso's request body, the always-present `includeRawContent` flag, the 1-100 size clamp, and the `webpages` envelope |
| `test/moonshot-search.test.ts` | Moonshot's request body, the `include_content` opt-in, hit filtering, and the 401/403/429 reports |
| `test/moonshot-cn-search.test.ts` | Moonshot CN's cn-host request body, long-query passthrough, and the cross-site 401 report |
| `test/ollama-search.test.ts` | Ollama's request body, the 1-10 clamp, the flat-result mapping, and the code-point content cut |
| `test/perplexity-search.test.ts` | Perplexity's request body, the documented-only filters, date fallback from `last_updated`, and the 401 envelope |
| `test/querit-search.test.ts` | Querit's request body, the unclamped `QUERIT_COUNT` pass-through, the snippet/sentence content rule, and both error branches |
| `test/serpapi-search.test.ts` | SerpApi's GET query construction, the GL/HL/TBS knobs, and the organic-results-only mapping |
| `test/serper-search.test.ts` | Serper's POST body, the GL/HL/TBS filters riding in the body rather than the URL, the 1-100 clamp, and the organic-only mapping |
| `test/stepfun-search.test.ts` | StepFun's request body and category validation, the snippet-by-default mapping, the code-point content cut, and the 401/402/451/429 reports |
| `test/youcom-search.test.ts` | You.com's request body, the keyless hosted MCP free tier routing and SSE parsing, the 1-100 count clamp, the extraction-mode shapes and fallback, and the web+news merge |
| `test/yuanbao-search.test.ts` | Yuanbao's lite-compatible defaults, optional filters, environment fallback and key rotation, cancellation and response-body deadlines, JSON-string pages, malformed-row isolation, explicit-zone dates, HTTP 200 business errors, typed throttles and uncached policy refusals |
| `test/request-lifecycle.test.ts` | Every provider's header/body deadlines, cancellation with no deadline, typed and uncached 429 errors, standard Retry-After, credential-free error metadata, damaged throttle bodies, and non-throttle status boundaries |
| `test/zai-search.test.ts` | Z.ai's request body, the fixed `search-prime` engine, hit filtering, and the 401/429 reports |
| `test/zai-coding-search.test.ts` | The international Coding Plan MCP endpoint, schema-driven knobs, camelCase tool/SSE compatibility, and the 401/429 reports |
| `test/zhipu-search.test.ts` | Zhipu's request body per engine, the 70-character query cut, hit filtering, and the 401/429 reports |
| `test/zhipu-coding-search.test.ts` | The cn Coding Plan MCP lifecycle, session headers and cleanup, schema-driven filters, result decoding, cache isolation, and refusal reporting |
| `test/dates.test.ts` | The shared date parser, exercised through Brave |
| `test/index.test.ts` | Aggregate registration and the `enable`/`disable` options |
| `test/index-fault.test.ts` | The aggregate loop's fault isolation: a provider that dies or throws while registering is named on stderr while the other twenty-four register, and an interruption still propagates |
| `test/structure.test.ts` | The self-containment and shared-copy guards |
| `test/harness.ts` | The fake plugin context, credential sequences, fetch recorder |

`test/harness.ts` models two things worth understanding:

- **Credential sequences** — a plugin reads the credential once at startup, once per search, and once per credential event. `[cred]` is a stable key; `[undefined, cred]` is a key that appears later, which is what drives the rebind path.
- **Scope and the event stream** — `Effect.scoped` interrupts `forkScoped` fibers when it closes, so `harness.run` waits for the subscription to drain before closing. Without that, rebind tests would race.

## Behaviour changes

Open an issue before changing what a provider sends or how it maps a response. Caching, env knobs, and result counts are easy to adjust and easy to regress quietly; tests should move in the same commit.

## Versioning

The version lives in three places and they must agree: `package.json`, the
top-level `version` in `package-lock.json`, and `version` under
`packages[""]` in the same lockfile. `npm version` writes all three, so prefer
it over editing by hand — a lockfile has many other `"version"` fields that
belong to dependencies and must not be touched.

Adding a provider is **not** a breaking change: it registers a new provider ID,
leaves every existing ID and key variable alone, and a config that never names
the new provider behaves exactly as before. So a provider lands in a **minor**
bump, alongside any new knobs or endpoints for an existing provider.

Reserve a **major** bump for a change an existing configuration cannot survive:

| Change | Bump |
| --- | --- |
| New provider | minor |
| New knob, new endpoint, new field in the mapping | minor |
| Provider or plugin ID renamed | major |
| Key variable renamed | major |
| A provider split into two (one ID becomes two) | major |
| A provider removed | major |

The changelog records the reason, not the arithmetic: a major entry carries a
`**Breaking:**` line naming what stops working, and a minor entry that adds a
provider needs no such line. See the `2.0.0` (`osp-` prefix) and `3.0.0`
(key-variable namespace) entries for what a real major looks like.
