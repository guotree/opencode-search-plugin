import { createHash } from "node:crypto"
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Schema, Stream } from "effect"
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"

const ContextResponse = Schema.Struct({ results: Schema.Array(Schema.Unknown) })
const ID = "osp-context-dev"

function toResult(item: { url: string; title?: string; published_at?: string }, content: string) {
  const published = parseSearchDate(item.published_at)
  return {
    url: item.url,
    title: item.title || item.url,
    content: trimContent(content),
    time: Number.isFinite(published) ? { published } : {},
  }
}
type SearchResult = ReturnType<typeof toResult>
function envInt(name: string, fallback: number): number {
  const raw = (process.env[name] ?? "").trim()
  if (raw === "") return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

const RELATIVE_MS: Record<string, number> = {
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
  month: 2_592_000_000,
  year: 31_536_000_000,
  分钟: 60_000,
  小时: 3_600_000,
  天: 86_400_000,
  周: 604_800_000,
  个月: 2_592_000_000,
  月: 2_592_000_000,
  年: 31_536_000_000,
}

const RELATIVE_DATE =
  /^(\d+)\s*(minute|hour|day|week|month|year|分钟|小时|天|周|个月|月|年)s?\s*(?:ago|前)$/i

const ABSOLUTE_DATE = [
  /^\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}$/, // "3 Jan 2022", "31 Mar 2026"
  /^[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}$/, // "Sep 30, 2026", "Jan 27, 2025"
  /^\d{4}-\d{2}-\d{2}$/, // "2026-10-16"
  // ISO 8601 with a time component, which Brave returns on `page_age`.
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/,
]

function parseSearchDate(value: string | undefined): number {
  const text = value?.trim()
  if (!text) return NaN

  const relative = RELATIVE_DATE.exec(text)
  if (relative) {
    const unit = relative[2] !== undefined ? RELATIVE_MS[relative[2].toLowerCase()] : undefined
    const amount = Number(relative[1])
    if (unit === undefined || !Number.isFinite(amount)) return NaN
    return Date.now() - amount * unit
  }

  // Only trust Date.parse on shapes these providers actually emit -- its lenient
  // parser invents a year for strings like "Nov 1", which would date the result
  // to 2001.
  return ABSOLUTE_DATE.some((shape) => shape.test(text)) ? Date.parse(text) : NaN
}

const CACHE_TTL = envInt("CONTEXT_DEV_CACHE_TTL", 600_000)
const SEARCH_TIMEOUT = envInt("CONTEXT_DEV_TIMEOUT", 25_000)
const SEARCH_SIZE = Math.min(Math.max(envInt("CONTEXT_DEV_MAX_RESULTS", 10), 1), 100)

const CONTENT_CHARS = envInt("CONTEXT_DEV_CONTENT_CHARS", 4000)

const CACHE_LIMIT = 200
// A transient upstream wobble can produce an empty answer, and locking
// retries out for the full TTL turns one bad minute into ten. Empty sets
// are therefore pinned for a short beat instead.
const EMPTY_RESULT_TTL = 30_000
const cache = new Map<string, { at: number; ttl: number; results: SearchResult[] }>()

function cacheKey(query: string): string {
  return query.trim().replace(/\s+/g, " ")
}

function readCache(queryKey: string): SearchResult[] | undefined {
  if (CACHE_TTL <= 0) return undefined
  const hit = cache.get(queryKey)
  if (hit === undefined || Date.now() - hit.at >= hit.ttl) return undefined
  // A hit moves the entry to the tail, so eviction spends the least
  // recently used query rather than whichever one was searched first.
  cache.delete(queryKey)
  cache.set(queryKey, hit)
  return hit.results
}

function writeCache(queryKey: string, results: SearchResult[]): void {
  if (CACHE_TTL <= 0) return
  // A non-empty answer earns the full TTL; an empty one is pinned for the
  // short beat above so a wobble upstream cannot lock retries out.
  const ttl = results.length > 0 ? CACHE_TTL : Math.min(CACHE_TTL, EMPTY_RESULT_TTL)
  cache.delete(queryKey) // a rewrite is a use: it belongs at the tail too
  cache.set(queryKey, { at: Date.now(), ttl, results })
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

// A hung upstream must not hang the agent: the deadline bounds it, and the
// thunk's signal carries host cancellation into the socket. `timeout <= 0`
// removes the deadline but never the cancellation, because
// `AbortSignal.timeout(0)` aborts instantly rather than "never".
function timedSignal(signal: AbortSignal, timeout: number): AbortSignal {
  return timeout > 0 ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : signal
}

function withRequestSignal<A, E>(
  timeout: number,
  run: (signal: AbortSignal) => Effect.Effect<A, E>,
): Effect.Effect<A, E> {
  return Effect.scoped(Effect.gen(function* () {
    const controller = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (controller) => Effect.sync(() => controller.abort()),
    )
    return yield* run(timedSignal(controller.signal, timeout))
  }))
}

function rateLimitError(
  response: Response,
  endpoint: string,
  method: "GET" | "POST",
  description: string,
) {
  const request = method === "GET"
    ? HttpClientRequest.get(endpoint)
    : HttpClientRequest.post(endpoint)
  const retry = response.headers.get("Retry-After")
  return new HttpClientError.HttpClientError({
    reason: new HttpClientError.StatusCodeError({
      request,
      response: HttpClientResponse.fromWeb(request, new Response(null, {
        status: 429,
        headers: retry === null ? {} : { "Retry-After": retry },
      })),
      description,
    }),
  })
}

function trimContent(text: string): string {
  if (CONTENT_CHARS <= 0 || text.length <= CONTENT_CHARS) return text
  const points = [...text]
  if (points.length <= CONTENT_CHARS) return text
  return points.slice(0, CONTENT_CHARS).join("") + "…"
}

function statusMessage(status: number): string {
  const guidance = status === 401 ? ": invalid API key; reconnect Context.dev" :
    status === 402 ? ": insufficient credits; check the Context.dev account balance" :
    status === 403 ? ": access denied; check data:execute permission and access policies" : ""
  return "Context.dev API error " + status + guidance
}

export const effect = (ctx: Plugin.Context) =>
  Effect.gen(function* () {
    yield* ctx.integration.transform((editor) => {
      editor.update(ID, (integration) => {
        integration.name = "Context.dev (osp)"
      })
      editor.method.update({
        integrationID: ID,
        method: { type: "key", label: "Context.dev API key" },
      })
      editor.method.update({
        integrationID: ID,
        method: { type: "env", names: ["OSP_CONTEXT_DEV_API_KEY"] },
      })
    })

    const soften = <A>(read: Effect.Effect<A, unknown>): Effect.Effect<A | undefined, never> =>
      read.pipe(Effect.catch(() => Effect.succeed(undefined)))

    const resolveKey = () =>
      Effect.gen(function* () {
        const connection = yield* soften(ctx.integration.connection.active(ID))
        const credential = connection
          ? yield* soften(ctx.integration.connection.resolve(connection))
          : undefined
        return credential?.type === "key" ? credential.key : process.env.OSP_CONTEXT_DEV_API_KEY
      })
    let bound = Boolean(yield* resolveKey())

    yield* ctx.websearch.transform((editor) => {
      if (!bound) return
      editor.add({
        id: ID,
        name: "Context.dev",
        execute: ({ query }) =>
          Effect.gen(function* () {
            const wireQuery = query.trim()
            const queryLength = [...wireQuery].length
            if (queryLength < 1 || queryLength > 500) {
              return yield* Effect.fail(new Error("Context.dev query must contain 1 to 500 characters"))
            }
            const key = yield* resolveKey()
            if (!key) {
              return yield* Effect.fail(new Error("Connect Context.dev in /connect, or set OSP_CONTEXT_DEV_API_KEY"))
            }
            const identity = createHash("sha256").update(key).digest("hex") + "\0" + cacheKey(wireQuery)
            const cached = readCache(identity)
            if (cached) return cached

            return yield* withRequestSignal(SEARCH_TIMEOUT, (signal) => Effect.gen(function* () {
              const response = yield* Effect.tryPromise({
                try: () => fetch("https://api.context.dev/v1/search", {
                  method: "POST",
                  headers: {
                    Accept: "application/json",
                    "Content-Type": "application/json",
                    Authorization: "Bearer " + key,
                  },
                  redirect: "error",
                  body: JSON.stringify({
                    query: wireQuery,
                    limit: SEARCH_SIZE,
                    index: { id: "web", highlights: { maxCharacters: 4000 } },
                  }),
                  signal,
                }),
                catch: (error) => error instanceof Error && error.name === "TimeoutError"
                  ? new Error("Context.dev search timed out after " + SEARCH_TIMEOUT + "ms")
                  : new Error("Context.dev request failed"),
              })

              if (response.status === 429) {
                const retry = response.headers.get("Retry-After")
                const validRetry = retry !== null && (
                  /^\d+$/.test(retry) ||
                  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retry)
                )
                return yield* Effect.fail(rateLimitError(
                  new Response(null, { status: 429, headers: validRetry ? { "Retry-After": retry } : {} }),
                  "https://api.context.dev/v1/search",
                  "POST",
                  "Context.dev API error 429",
                ))
              }
              if (!response.ok) {
                yield* Effect.tryPromise({
                  try: () => response.text(),
                  catch: (error) => (error instanceof Error && error.name === "TimeoutError") ||
                    (signal.reason instanceof Error && signal.reason.name === "TimeoutError")
                    ? new Error("Context.dev search timed out after " + SEARCH_TIMEOUT + "ms")
                    : new Error(statusMessage(response.status)),
                })
                return yield* Effect.fail(new Error(statusMessage(response.status)))
              }
              const json = yield* Effect.tryPromise({
                try: () => response.json(),
                catch: (error) => (error instanceof Error && error.name === "TimeoutError") ||
                  (signal.reason instanceof Error && signal.reason.name === "TimeoutError")
                  ? new Error("Context.dev search timed out after " + SEARCH_TIMEOUT + "ms")
                  : new Error("Invalid Context.dev response"),
              })
              const body = yield* Schema.decodeUnknownEffect(ContextResponse)(json).pipe(
                Effect.mapError(() => new Error("Invalid Context.dev response")),
              )
              const results = body.results.flatMap((item) => {
                if (item === null || typeof item !== "object" || !("url" in item) ||
                    typeof item.url !== "string" || !item.url.trim()) return []
                const highlights = "highlights" in item && Array.isArray(item.highlights)
                  ? item.highlights.filter((text): text is string => typeof text === "string")
                  : []
                const description = "description" in item && typeof item.description === "string" ? item.description : ""
                return [toResult({
                  url: item.url.trim(),
                  ...("title" in item && typeof item.title === "string" ? { title: item.title } : {}),
                  ...("published_at" in item && typeof item.published_at === "string" ? { published_at: item.published_at } : {}),
                }, highlights.join("\n\n") || description)]
              }).slice(0, SEARCH_SIZE)
              writeCache(identity, results)
              return results
            }))
          }),
      })
    })

    yield* Effect.forkScoped(
      ctx.event.subscribe().pipe(
        Stream.filter(
          (event) =>
            event.type === "credential.updated" ||
            event.type === "credential.switched" ||
            event.type === "integration.updated",
        ),
        Stream.mapEffect(() =>
          // One failed rebind must not kill the subscription: the next
          // credential event still has to reach the reload. `bound` moves
          // before the reload so the transforms it replays build with the
          // new state, and rolls back when the reload dies so the next
          // event retries the binding instead of treating it as done. A
          // defect is named on stderr and the stream moves on; an
          // interruption is teardown rather than failure, and catchDefect
          // propagates it untouched so shutdown never waits behind a warning.
          Effect.gen(function* () {
            const next = Boolean(yield* resolveKey())
            if (next === bound) return
            const previous = bound
            bound = next
            yield* Effect.suspend(() => ctx.websearch.reload()).pipe(
              Effect.catchDefect((defect) =>
                Effect.sync(() => {
                  bound = previous
                  console.warn(
                    "[opencode-search-plugin] " +
                      ID +
                      " failed to rebind: " +
                      (defect instanceof Error ? defect.message : String(defect)),
                  )
                }),
              ),
            )
          }).pipe(
            // The credential read can die on its own (a host-side throw
            // before any reload); the subscription survives that too.
            Effect.catchDefect((defect) =>
              Effect.sync(() =>
                console.warn(
                  "[opencode-search-plugin] " +
                    ID +
                    " failed to rebind: " +
                    (defect instanceof Error ? defect.message : String(defect)),
                ),
              ),
            ),
          ),
        ),
        Stream.runDrain,
      ),
    )
  })

export default Plugin.define({ id: "context-dev-search", effect })
