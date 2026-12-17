import { afterEach, describe, expect, it, vi } from "vitest"
import { Effect } from "effect"
import { HttpClientError } from "effect/http"
import { jsonResponse, loadPlugin, makeHarness, stubFetch } from "./harness"

type ContextProvider = typeof import("../plugins/context-dev-search")
const SECRET = 'synthetic-context-key-"-marker'
const fixture = (passages: string[] = ["First", "Second"]) => ({
  results: [
    {
      title: "Source",
      url: "https://example.com/source",
      description: "not a Highlight",
      highlights: passages,
    },
  ],
})
async function bind(env: Record<string, string> = {}, keys = [SECRET]) {
  const mod = await loadPlugin<ContextProvider>("../plugins/context-dev-search", {
    OSP_CONTEXT_DEV_API_KEY: "",
    ...env,
  })
  const harness = makeHarness({
    credentialSequence: keys.map((key) => ({ type: "key" as const, key })),
  })
  await harness.run(mod.effect(harness.ctx))
  return { harness, provider: harness.providers[0]! }
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe("context-dev-search", () => {
  it("sends documented POST search with Highlights enabled and preserved interior whitespace", async () => {
    const { harness, provider } = await bind()
    const fetch = stubFetch(() => jsonResponse(fixture()))
    expect(await harness.run(provider.execute({ query: "  hello   world " }))).toEqual([
      { url: "https://example.com/source", title: "Source", content: "First\n\nSecond", time: {} },
    ])
    expect(fetch.calls[0]!.url.href).toBe("https://api.context.dev/v1/search")
    expect(fetch.calls[0]!.init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { Authorization: "Bearer " + SECRET },
    })
    expect(fetch.calls[0]!.body).toEqual({
      query: "hello   world",
      limit: 10,
      index: { id: "web", highlights: { maxCharacters: 4000 } },
    })
  })
  it.each([
    ["0", 1],
    ["999", 100],
  ])("clamps count %s to %i", async (value, count) => {
    const { harness, provider } = await bind({ CONTEXT_DEV_MAX_RESULTS: value })
    const fetch = stubFetch(() => jsonResponse({ results: [] }))
    await harness.run(provider.execute({ query: "q" }))
    expect(fetch.calls[0]!.body).toMatchObject({ limit: count })
  })
  it.each([" ", "x".repeat(501)])(
    "rejects unsupported query length before network",
    async (query) => {
      const { harness, provider } = await bind()
      const fetch = stubFetch(() => jsonResponse(fixture()))
      await expect(harness.run(provider.execute({ query }))).rejects.toThrow("1 to 500")
      expect(fetch.calls).toHaveLength(0)
    },
  )
  it("uses description when Highlights are empty", async () => {
    const { harness, provider } = await bind()
    stubFetch(() => jsonResponse(fixture([])))
    expect(await harness.run(provider.execute({ query: "q" }))).toMatchObject([{ content: "not a Highlight" }])
  })
  it.each([
    { results: null },
  ])(
    "rejects malformed envelopes without caching or leaking payloads",
    async (body) => {
      const { provider } = await bind()
      const fetch = stubFetch(() => jsonResponse(body))
      for (let i = 0; i < 2; i++) {
        const error = await Effect.runPromise(provider.execute({ query: "q" }).pipe(Effect.flip))
        expect(String(error)).not.toContain(SECRET)
        expect(JSON.stringify(error)).not.toContain(JSON.stringify(SECRET).slice(1, -1))
        expect(String(error)).toMatch(
          /Invalid Context.dev response|incomplete|Highlights unavailable/,
        )
      }
      expect(fetch.calls).toHaveLength(2)
    },
  )
  it.each([401, 402, 403, 451, 500])(
    "keeps HTTP%i terminal, uncached and credential-safe",
    async (status) => {
      const { provider } = await bind()
      const fetch = stubFetch(() => new Response(JSON.stringify({ error: SECRET }), { status }))
      for (let i = 0; i < 2; i++) {
        const error = await Effect.runPromise(provider.execute({ query: "q" }).pipe(Effect.flip))
        expect(HttpClientError.isHttpClientError(error)).toBe(false)
        expect(String(error)).toContain(String(status))
        expect(String(error)).not.toContain(SECRET)
      }
      expect(fetch.calls).toHaveLength(2)
    },
  )
  it("does not leak transport exceptions", async () => {
    const { provider } = await bind()
    stubFetch(() => {
      throw new Error(SECRET)
    })
    const error = await Effect.runPromise(provider.execute({ query: "q" }).pipe(Effect.flip))
    expect(String(error)).toContain("Context.dev request failed")
    expect(String(error)).not.toContain(SECRET)
  })
  it("drops an invalid reflected Retry-After value from typed429 metadata", async () => {
    const { provider } = await bind()
    stubFetch(() => new Response(SECRET, { status: 429, headers: { "Retry-After": SECRET } }))
    const error = await Effect.runPromise(
      provider.execute({ query: "private query" }).pipe(Effect.flip),
    )
    expect(HttpClientError.isHttpClientError(error)).toBe(true)
    expect(JSON.stringify(error)).not.toContain(SECRET)
    if (HttpClientError.isHttpClientError(error))
      expect(error.response?.headers).not.toHaveProperty("retry-after")
  })
  it("isolates cache entries by resolved credential", async () => {
    const { harness, provider } = await bind({}, ["key-one", "key-one", "key-two"])
    const fetch = stubFetch(() => jsonResponse(fixture()))
    await harness.run(provider.execute({ query: "same" }))
    await harness.run(provider.execute({ query: "same" }))
    expect(fetch.calls).toHaveLength(2)
  })
  it("preserves healthy hits and drops missing URLs in a partial page", async () => {
    const { harness, provider } = await bind()
    stubFetch(() => jsonResponse({
      results: [
        null,
        {},
        { url: " " },
        ...fixture().results,
        { url: "https://example.com/fallback", title: null, description: "fallback" },
      ],
      partial: true,
    }))
    expect(await harness.run(provider.execute({ query: "q" }))).toMatchObject([
      { content: "First\n\nSecond" },
      { url: "https://example.com/fallback", title: "https://example.com/fallback", content: "fallback" },
    ])
  })
  it("bounds Unicode content and maps publication dates", async () => {
    const { harness, provider } = await bind({ CONTEXT_DEV_CONTENT_CHARS: "3" })
    stubFetch(() => jsonResponse({
      results: [{
        url: "https://example.com",
        highlights: ["😀😀😀😀"],
        published_at: "2026-12-15T12:00:00Z",
      }],
    }))
    expect(await harness.run(provider.execute({ query: "q" }))).toMatchObject([{
      content: "😀😀😀…",
      time: { published: Date.parse("2026-12-15T12:00:00Z") },
    }])
  })
  it("retains HTTP status when an error body fails without exposing its cause", async () => {
    const { provider } = await bind()
    stubFetch(() => new Response(new ReadableStream({
      start(controller) { controller.error(new Error(SECRET)) },
    }), { status: 403 }))
    const error = await Effect.runPromise(provider.execute({ query: "q" }).pipe(Effect.flip))
    expect(String(error)).toContain("403")
    expect(String(error)).toContain("data:execute")
    expect(String(error)).not.toContain(SECRET)
  })
})
