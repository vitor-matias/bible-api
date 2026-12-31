import assert from "node:assert/strict"
import type { AddressInfo } from "node:net"
import { after, before, describe, it } from "node:test"
import express from "express"
import { createClient } from "redis"
import * as usfm from "usfm-js"
import { storeBook } from "../services/usfmImportService/storeBook"
import { flushDatabase } from "../util/flushDatabase"
import { IMPORT_LOCK_KEY } from "../util/importLock"
import { setImportState } from "../util/importState"
import setEndpoints from "./index"

// What a phrase matches is decided by RediSearch, which the fake Redis does not
// model, so this runs on a real Redis Stack. It FLUSHES that database: hence a
// variable of its own, never DB_URL.
const url = process.env.TEST_REDIS_URL

const BOOKS = {
  "01_GEN.usfm": String.raw`\id GEN
\toc1 Génesis
\c 1
\p
\v 1 No princípio, quando Deus criou os céus e a terra,
\s1 Origem do mundo
\p
\v 2 a terra era informe e vazia.
`,
  "02_PSA.usfm": String.raw`\id PSA
\toc1 Salmos
\c 23
\q1
\v 1 O \nd Senhor\nd* é meu pastor: nada me falta.
\q1
\v 2 Em verdes prados me faz descansar
\q2 e conduz-me às águas refrescantes.
`,
}

describe("search on a real Redis Stack", { skip: !url }, () => {
  let server: ReturnType<express.Express["listen"]>
  let base: string
  let client: ReturnType<typeof createClient>

  before(async () => {
    process.env.DB_URL = url
    client = createClient({ url })
    await client.connect()
    await client.set(IMPORT_LOCK_KEY, "this import")
    await flushDatabase()
    for (const [file, body] of Object.entries(BOOKS)) {
      await storeBook(client, usfm.toJSON(body), file, {
        submit: () => {},
        drain: async () => {},
      })
    }
    setImportState("ready")

    const app = express()
    setEndpoints(app)
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve())
    })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    server?.closeAllConnections()
    server?.close()
    await client?.quit()
    // The routes keep their own shared client open, which nothing closes.
    setImmediate(() => process.exit())
  })

  const find = async (text: string) => {
    const response = await fetch(
      `${base}/v1/search?text=${encodeURIComponent(text)}`,
    )
    const { verses } = (await response.json()) as VersePage
    return verses.map((v) => `${v.bookId} ${v.chapterNumber}:${v.number}`)
  }

  for (const [text, verse] of [
    // Across the divine name, and across two lines of a poem.
    ["O Senhor é meu pastor", "psa 23:1"],
    ["me faz descansar e conduz-me", "psa 23:2"],
    // Words the default, English, stop-word list drops.
    ["No princípio, quando Deus", "gen 1:1"],
    ["a terra era", "gen 1:2"],
    // Inside one part, and in a heading.
    ["quando Deus criou", "gen 1:1"],
    ["Origem do mundo", "gen 1:1"],
  ]) {
    it(`finds «${text}»`, async () => {
      assert.deepEqual(await find(text), [verse])
    })
  }

  it("does not match words in another order", async () => {
    assert.deepEqual(await find("pastor meu é"), [])
  })

  it("keeps the import lock through the flush", async () => {
    assert.equal(await client.get(IMPORT_LOCK_KEY), "this import")
  })
})
