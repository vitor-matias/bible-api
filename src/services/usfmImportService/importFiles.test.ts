import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { after, before, describe, it } from "node:test"
import { createFakeRedis } from "../../testing/fakeRedis"
import { startVoyageStub } from "../../testing/voyageStub"
import { createTaskPool } from "../../util/concurrency"
import { FILE_HASHES_KEY, hashFiles } from "../../util/fileHashes"
import { importFiles } from "./importFiles"

const COMPLETE = "importComplete:test"

let stub: Awaited<ReturnType<typeof startVoyageStub>>

before(async () => {
  stub = await startVoyageStub()
  process.env.VOYAGE_API_KEY = "al-test"
  process.env.VOYAGE_BASE_URL = stub.url
})

after(async () => {
  await stub.close()
})

const book = (id: string, body: string) =>
  `\\id ${id}\n\\toc1 Livro ${id}\n${body}`
const intro = (text: string) =>
  `\\id FRT\n\\toc1 Geral\n\\imt1 Geral\n\\ip ${text}\n`

const ORIGINAL = {
  "00_Intro.usfm": intro("Antes."),
  "01_GEN.usfm": book(
    "GEN",
    "\\c 1\n\\s1 Origem\n\\p\n\\v 1 um\n\\v 2 dois\n\\c 2\n\\s1 Fim\n\\p\n\\v 1 tres\n",
  ),
  "02_EXO.usfm": book("EXO", "\\c 1\n\\p\n\\v 1 quatro\n"),
  // Never edited: a partial run must leave it alone.
  "03_NUM.usfm": book("NUM", "\\c 1\n\\p\n\\v 1 seis\n"),
}
// A new heading and verse text, a verse and a chapter gone, a new intro.
const EDITED = {
  ...ORIGINAL,
  "00_Intro.usfm": intro("Depois."),
  "01_GEN.usfm": book("GEN", "\\c 1\n\\s1 Principio\n\\p\n\\v 1 outro\n"),
  // The second book: its position, and so its searchId, must be kept.
  "02_EXO.usfm": book("EXO", "\\c 1\n\\p\n\\v 1 cinco\n"),
}

const write = (dir: string, corpus: Record<string, string>) => {
  for (const [file, content] of Object.entries(corpus)) {
    fs.writeFileSync(path.join(dir, file), content)
  }
}

const dirs: string[] = []
after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

const run = async (
  fake: ReturnType<typeof createFakeRedis>,
  corpus: Record<string, string>,
  changed?: string[],
) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "import-"))
  dirs.push(dir)
  write(dir, corpus)
  const files = Object.keys(corpus).sort()
  const pool = createTaskPool(2)
  // While a partial run is storing, nothing may pass for complete data.
  const embeddings: typeof pool = {
    ...pool,
    submit: (task) => {
      assert.equal(fake.strings.has(COMPLETE), false)
      pool.submit(task)
    },
  }
  let flushed = 0
  await importFiles(fake.client, {
    dir,
    files,
    changed,
    completeKey: COMPLETE,
    embeddings,
    flush: async () => {
      flushed++
      for (const store of stores(fake)) store.clear()
    },
  })
  await embeddings.drain()
  await fake.client.hSet(FILE_HASHES_KEY, hashFiles(dir, files))
  await fake.client.set(COMPLETE, "1")
  return flushed
}

const stores = (fake: ReturnType<typeof createFakeRedis>) => [
  fake.json,
  fake.strings,
  fake.hashes,
  fake.sets,
  fake.lists,
]
// A set emptied by SREM no longer exists in Redis.
const snapshot = (fake: ReturnType<typeof createFakeRedis>) =>
  stores(fake).map((store) =>
    Object.fromEntries(
      [...store].filter(([, v]) => !(v instanceof Set && v.size === 0)),
    ),
  )

describe("importFiles", () => {
  it("replaces only the changed books, matching a full import", async () => {
    const expected = createFakeRedis()
    await run(expected, EDITED)

    const fake = createFakeRedis()
    await run(fake, ORIGINAL)
    await fake.client.sAdd("embeddingFailures", "gen:2")
    const before = stub.requests.length

    const flushed = await run(fake, EDITED, [
      "00_Intro.usfm",
      "01_GEN.usfm",
      "02_EXO.usfm",
    ])

    assert.equal(flushed, 0)
    // One chapter in each changed book, none for the unchanged one.
    assert.equal(stub.requests.length - before, 2)
    assert.deepEqual(snapshot(fake), snapshot(expected))
  })

  it("reimports everything when the list of books changes", async () => {
    const fake = createFakeRedis()
    await run(fake, ORIGINAL)
    const added = {
      ...ORIGINAL,
      "04_LEV.usfm": book("LEV", "\\c 1\n\\v 1 a\n"),
    }

    assert.equal(await run(fake, added, ["04_LEV.usfm"]), 1)
    assert.deepEqual(fake.lists.get("books"), ["gen", "exo", "num", "lev"])
  })

  it("reimports everything when an id is repeated or not safe to scan", async () => {
    for (const id of ["GEN", "EXO [x]"]) {
      const corpus = {
        "01_GEN.usfm": book("GEN", "\\c 1\n\\v 1 a\n"),
        "02_B.usfm": book(id, "\\c 1\n\\v 1 b\n"),
      }
      const fake = createFakeRedis()
      await run(fake, corpus)

      assert.equal(await run(fake, corpus, ["02_B.usfm"]), 1, id)
    }
  })

  it("leaves no hash behind for a removed file", async () => {
    const fake = createFakeRedis()
    await run(fake, ORIGINAL)
    const { "00_Intro.usfm": _, ...removed } = ORIGINAL

    assert.equal(await run(fake, removed, ["00_Intro.usfm"]), 0)

    const stored = await fake.client.hGetAll(FILE_HASHES_KEY)
    assert.deepEqual(Object.keys(stored).sort(), Object.keys(removed).sort())
    assert.equal(fake.lists.has("intros"), false)
  })
})
