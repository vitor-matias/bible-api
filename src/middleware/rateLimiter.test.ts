import assert from "node:assert/strict"
import type { AddressInfo } from "node:net"
import { after, before, describe, it } from "node:test"
import express from "express"
import {
  fullBookConcurrencyLimit,
  fullBookRateLimit,
  MAX_FULL_BOOK_REPLIES,
  searchRateLimit,
} from "./rateLimiter"

let server: ReturnType<ReturnType<typeof express>["listen"]>
let base: string
// Requests to /slow wait here until the test answers them.
const waiting: (() => void)[] = []
let gone = 0

before(async () => {
  const app = express()
  app.get("/search", searchRateLimit, (_req, res) => {
    res.json({ ok: true })
  })
  app.get("/books", fullBookRateLimit, (_req, res) => {
    res.json({ ok: true })
  })
  app.get("/slow", fullBookConcurrencyLimit, (_req, res) => {
    waiting.push(() => res.json({ ok: true }))
  })
  // The client is gone by the time the cap sees the request.
  app.get(
    "/gone",
    (_req, res, next) => {
      res.once("close", () => {
        next()
        gone++
      })
    },
    fullBookConcurrencyLimit,
    (_req, res) => {
      res.end()
    },
  )
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve())
  })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(() => {
  server.close()
})

// Sends `count` requests and returns the status of each.
const hit = async (path: string, count: number) => {
  const statuses: number[] = []
  for (let i = 0; i < count; i++) {
    // Sequential on purpose: the limit is counted per request in order.
    const response = await fetch(`${base}${path}`) // NOSONAR
    await response.arrayBuffer()
    statuses.push(response.status)
  }
  return statuses
}

describe("searchRateLimit", () => {
  it("allows ten semantic searches a minute", async () => {
    const statuses = await hit("/search?semantic=true", 11)
    assert.deepEqual(statuses.slice(0, 10), new Array(10).fill(200))
    assert.equal(statuses[10], 429)
  })

  it("counts plain searches against their own, larger budget", async () => {
    const statuses = await hit("/search?text=a", 11)
    assert.deepEqual(statuses, new Array(11).fill(200))
  })
})

describe("fullBookRateLimit", () => {
  it("leaves plain listings unlimited and limits full-book reads", async () => {
    assert.deepEqual(await hit("/books", 12), new Array(12).fill(200))

    const statuses = await hit("/books?withChapters=true", 11)
    assert.deepEqual(statuses.slice(0, 10), new Array(10).fill(200))
    assert.equal(statuses[10], 429)
  })
})

describe("fullBookConcurrencyLimit", () => {
  const until = async (count: number) => {
    while (waiting.length < count)
      await new Promise((resolve) => setTimeout(resolve, 5))
  }

  it("refuses a full read past the cap, and serves again once one ends", async () => {
    const full = `${base}/slow?withChapters=true`
    const open = Array.from({ length: MAX_FULL_BOOK_REPLIES }, () =>
      fetch(full),
    )
    await until(MAX_FULL_BOOK_REPLIES)

    const refused = await fetch(full)
    assert.equal(refused.status, 503)
    assert.equal(refused.headers.get("retry-after"), "5")

    // A plain listing is small, so it is never held back.
    const plain = fetch(`${base}/slow`)
    await until(MAX_FULL_BOOK_REPLIES + 1)

    for (const answer of waiting.splice(0)) answer()
    for (const reply of [...open, plain]) {
      const response = await reply
      await response.arrayBuffer()
      assert.equal(response.status, 200)
    }

    const again = fetch(full)
    await until(1)
    waiting.splice(0)[0]()
    assert.equal((await again).status, 200)
  })

  it("keeps no place for a client that left before its turn", async () => {
    for (let i = 1; i <= MAX_FULL_BOOK_REPLIES; i++) {
      const leaving = new AbortController()
      const request = fetch(`${base}/gone?withChapters=true`, {
        signal: leaving.signal,
      })
      setTimeout(() => leaving.abort(), 10)
      await assert.rejects(request) // NOSONAR
      while (gone < i) await new Promise((resolve) => setTimeout(resolve, 1)) // NOSONAR
    }

    const next = fetch(`${base}/slow?withChapters=true`)
    const status = await Promise.race([
      next.then((response) => response.status),
      until(1).then(() => {
        waiting.splice(0)[0]()
        return next.then((response) => response.status)
      }),
    ])
    assert.equal(status, 200)
  })
})
