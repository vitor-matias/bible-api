import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { fakeRequest, fakeResponse } from "../testing/fakeExpress"
import { createFakeRedis } from "../testing/fakeRedis"
import { checkCache, clearCache } from "./checkCache"

const OK = { ok: true }
// /v1/gen/1, as Express hands it over.
const CHAPTER = {
  route: "/v1/:book/:chapter",
  params: { book: "gen", chapter: "1" },
  query: {},
  originalUrl: "/v1/gen/1",
}
const KEY = 'cache:/v1/:book/:chapter|{"book":"gen","chapter":"1"}|[]'

// Runs checkCache, then (when it passes the request on) a handler that
// answers with `status` and `body`, the way a controller would.
const serve = async (
  client: ReturnType<typeof createFakeRedis>["client"],
  status: number,
  body: unknown,
  request: Parameters<typeof fakeRequest>[0] = CHAPTER,
) => {
  const { res, sent } = fakeResponse({ client })
  let reachedHandler = false
  await checkCache(fakeRequest(request), res, () => {
    reachedHandler = true
    res.status(status).json(body)
  })
  // The cache write is fire-and-forget; let it land.
  await new Promise((resolve) => setImmediate(resolve))
  return { sent, reachedHandler }
}

describe("checkCache", () => {
  it("stores a 200 under a namespaced key and replays it verbatim as JSON", async () => {
    const fake = createFakeRedis()

    const miss = await serve(fake.client, 200, OK)
    assert.equal(miss.reachedHandler, true)
    // A miss goes out through Express's own json().
    assert.deepEqual(miss.sent.body, OK)
    assert.equal(fake.strings.get(KEY), '{"ok":true}')

    const hit = await serve(fake.client, 200, { ok: false })
    assert.equal(hit.reachedHandler, false)
    assert.equal(hit.sent.body, '{"ok":true}')
    assert.equal(hit.sent.type, "application/json")
  })

  // The raw URL spells one request many ways (`?&&`, `/v1/%67en/1`,
  // reordered or encoded parameters): they share one entry.
  it("keys on the route, params and query, not the URL's spelling", async () => {
    const fake = createFakeRedis()
    await serve(fake.client, 200, OK)
    for (const originalUrl of ["/v1/gen/1?&&", "/v1/%67en/1"]) {
      const hit = await serve(
        fake.client,
        200,
        { ok: false },
        {
          ...CHAPTER,
          originalUrl,
        },
      )
      assert.equal(hit.reachedHandler, false, originalUrl)
    }

    const search = (query: Record<string, string>) => ({
      route: "/v1/search",
      query,
    })
    await serve(fake.client, 200, OK, search({ text: "amor", page: "2" }))
    const reordered = await serve(
      fake.client,
      200,
      { ok: false },
      search({ page: "2", text: "amor" }),
    )
    assert.equal(reordered.reachedHandler, false)
    assert.equal(fake.strings.size, 2)
  })

  it("does not cache other statuses", async () => {
    const fake = createFakeRedis()

    await serve(fake.client, 404, { error: "Chapter not found" })

    assert.equal(fake.strings.size, 0)
  })

  it("hands an undefined body to the original json()", async () => {
    const fake = createFakeRedis()

    const { sent } = await serve(fake.client, 200, undefined)

    assert.equal(sent.body, undefined)
    assert.equal(fake.strings.size, 0)
  })

  it("still serves the response when the cache write fails", async () => {
    const fake = createFakeRedis()
    Object.assign(fake.client, {
      set: async () => {
        throw new Error("OOM")
      },
    })

    const { sent } = await serve(fake.client, 200, OK)

    assert.deepEqual(sent.body, OK)
  })

  it("passes the request on when the cache cannot be read", async () => {
    const fake = createFakeRedis()
    Object.assign(fake.client, {
      get: async () => {
        throw new Error("connection lost")
      },
    })

    const { reachedHandler } = await serve(fake.client, 200, OK)

    assert.equal(reachedHandler, true)
  })
})

describe("clearCache", () => {
  it("drops cached responses and leaves the primary data", async () => {
    const fake = createFakeRedis()
    await serve(fake.client, 200, OK)
    fake.strings.set("importComplete:v5", "1")
    fake.hashes.set("fileHashes", { "a.usfm": "x" })

    assert.equal(await clearCache(fake.client), 1)

    assert.equal(fake.strings.has(`cache:${URL}`), false)
    assert.equal(fake.strings.get("importComplete:v5"), "1")
    assert.ok(fake.hashes.has("fileHashes"))
  })
})
