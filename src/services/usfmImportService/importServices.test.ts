import assert from "node:assert/strict"
import { after, before, describe, it } from "node:test"
import * as usfm from "usfm-js"
import { fakeBible } from "../../testing/bibleFixture"
import { createFakeRedis } from "../../testing/fakeRedis"
import {
  errorResponse,
  reversedVectors,
  startVoyageStub,
} from "../../testing/voyageStub"
import type { TaskPool } from "../../util/concurrency"
import { IMPORT_LOCK_KEY } from "../../util/importLock"
import { verseKey } from "../verse/getVerse"
import {
  completeIndex,
  retryFailedEmbeddings,
  retryUntilVerified,
} from "./retryEmbeddings"
import { storeBook } from "./storeBook"
import { EMBEDDING_FAILURES_KEY } from "./storeChapter"
import {
  INTRO_LIST_KEY,
  introSlugFromFileName,
  isPeripheralBookId,
  storeIntro,
} from "./storeIntro"
import { parseFootnote, storeVerse } from "./storeVerse"

// Runs nothing: these tests check what is stored, not the embedding calls.
const idlePool: TaskPool = { submit: () => {}, drain: async () => {} }

let stub: Awaited<ReturnType<typeof startVoyageStub>>

before(async () => {
  stub = await startVoyageStub()
  process.env.VOYAGE_API_KEY = "al-test"
  process.env.VOYAGE_BASE_URL = stub.url
})

after(async () => {
  await stub.close()
})

describe("introSlugFromFileName / isPeripheralBookId", () => {
  it("derives a stable slug from the file name", () => {
    assert.equal(
      introSlugFromFileName("00_Intro_Pentateuco.usfm"),
      "pentateuco",
    )
    assert.equal(
      introSlugFromFileName("00_Intro_CartasPaulo.USFM"),
      "cartaspaulo",
    )
    assert.equal(introSlugFromFileName("00_Intro_Génesis.usfm"), "genesis")
    // Nothing left after the prefixes: fall back to the whole name.
    assert.equal(introSlugFromFileName("00_Intro.usfm"), "00-intro")
    // "Intro" only as its own word, not the start of a longer one.
    assert.equal(
      introSlugFromFileName("00_Introducao_Geral.usfm"),
      "introducao-geral",
    )
    // No slug-able character at all: hex of the name.
    assert.equal(introSlugFromFileName("__.usfm"), "5f5f")
  })

  it("recognises front-matter ids, even with trailing text", () => {
    assert.equal(isPeripheralBookId("frt"), true)
    assert.equal(isPeripheralBookId("int intro geral"), true)
    assert.equal(isPeripheralBookId("gen"), false)
  })
})

describe("storeIntro", () => {
  it("stores introductions by slug and suffixes a colliding slug", async () => {
    const fake = createFakeRedis()

    await storeIntro(fake.client, "geral", "Geral", [])
    await storeIntro(fake.client, "geral", "Geral 2", [])

    assert.deepEqual(fake.lists.get(INTRO_LIST_KEY), ["geral", "geral-2"])
    assert.equal((fake.json.get("intro:geral-2") as BookIntro).name, "Geral 2")
  })

  it("gives up after too many collisions", async () => {
    const fake = createFakeRedis()
    await fake.client.rPush(INTRO_LIST_KEY, "x")
    for (let n = 2; n <= 100; n++)
      await fake.client.rPush(INTRO_LIST_KEY, `x-${n}`)

    await assert.rejects(storeIntro(fake.client, "x", "X", []), /collides/)
  })
})

describe("storeBook", () => {
  it("stores a book with its introduction and chapters", async () => {
    const fake = createFakeRedis()
    const book = usfm.toJSON(String.raw`\id GEN
\toc1 Génesis
\toc2 Gn
\toc3 Gn
\ip Introdução.
\c 1
\p
\v 1 No princípio.
`)

    await storeBook(fake.client, book, "01_Genesis.usfm", idlePool)

    assert.deepEqual(fake.lists.get("books"), ["gen"])
    assert.deepEqual(fake.json.get("book:gen"), {
      id: "gen",
      name: "Génesis",
      shortName: "Gn",
      abrv: "Gn",
      chapterCount: 1,
      introduction: [{ type: "introParagraph", text: "Introdução." }],
    })
    assert.ok(fake.json.has(verseKey("gen", 1, 1)))
  })

  it("stores front matter as an introduction, outside the book list", async () => {
    const fake = createFakeRedis()
    const frontMatter = (intro: string) =>
      usfm.toJSON(String.raw`\id FRT
\h Introdução geral
${intro}
`)

    await storeBook(
      fake.client,
      frontMatter(String.raw`\ip Texto.`),
      "00_Intro_Geral.usfm",
      idlePool,
    )
    // No introduction content: skipped.
    await storeBook(
      fake.client,
      frontMatter(""),
      "00_Intro_Vazia.usfm",
      idlePool,
    )
    // No id at all: skipped.
    await storeBook(
      fake.client,
      usfm.toJSON(String.raw`\h Nada`),
      "x.usfm",
      idlePool,
    )

    assert.equal(fake.lists.get("books"), undefined)
    assert.deepEqual(fake.lists.get(INTRO_LIST_KEY), ["geral"])
    assert.equal(
      (fake.json.get("intro:geral") as BookIntro).name,
      "Introdução geral",
    )
  })
})

describe("parseFootnote / storeVerse", () => {
  it("reads reference and body, including \\fp paragraphs and notes without \\fr", () => {
    assert.deepEqual(
      parseFootnote(String.raw`+ \fr 1.1 \ft Primeira. \fp Segunda parte.\f*`),
      [
        { type: "footnote", text: "Primeira.", reference: "1.1" },
        { type: "footnote", text: "Segunda parte.", reference: "" },
      ],
    )
    assert.deepEqual(parseFootnote(String.raw`+ \ft Sem referência.\f*`), [
      { type: "footnote", text: "Sem referência.", reference: "" },
    ])
    // A decorative \ft before the reference does not hide the note.
    assert.deepEqual(
      parseFootnote(String.raw`+ \ft ❑ \fr 7. \ft Ver Lc 4,18.\f*`),
      [{ type: "footnote", text: "Ver Lc 4,18.", reference: "7." }],
    )
    assert.deepEqual(parseFootnote(String.raw`+ \fr 1.1 \f*`), [])
  })

  it("keeps the supplement mark on a stored heading, and the verse's extra fields", async () => {
    const fake = createFakeRedis()
    const verse = await storeVerse(fake.client, {
      bookId: "est",
      bookNumber: 1,
      chapterNumber: 1,
      verseNumber: 1,
      verseLabel: "1",
      verseObjects: [
        { type: "section", tag: "s2", content: "Oração", supplement: true },
        { type: "section", tag: "s2", content: "Outro" },
      ],
      extra: { supplement: true },
    })
    assert.equal(verse.supplement, true)
    assert.deepEqual(
      verse.text.map((t) => t.type === "section" && t.supplement === true),
      [true, false],
    )
  })

  it("replaces a verse stored before instead of adding to it", async () => {
    const fake = createFakeRedis()
    const store = () =>
      storeVerse(fake.client, {
        bookId: "gen",
        bookNumber: 1,
        chapterNumber: 1,
        verseNumber: 1,
        verseLabel: "1",
        verseObjects: [{ type: "text", text: "Texto" }],
      })

    const first = await store()

    assert.deepEqual(await store(), first)
    assert.deepEqual(fake.json.get(verseKey("gen", 1, 1)), first)
  })

  it("stores each kind of verse object", async () => {
    const fake = createFakeRedis()

    const verse = await storeVerse(fake.client, {
      bookId: "gen",
      bookNumber: 1,
      chapterNumber: 1,
      verseNumber: 1,
      verseLabel: "1",
      verseObjects: [
        { type: "text", text: "Texto*\n" },
        { type: "quote", tag: "q2", text: "Citação" },
        { type: "paragraph", tag: "p", nextChar: "\n" },
        { type: "section", tag: "s1", content: "Título" },
        { type: "section", tag: "ms", content: "LIVRO I" },
        { type: "section", tag: "r", content: "(Mt 1,1)" },
        { tag: "r", content: "(Mc 1,1)" },
        { tag: "f", content: String.raw`+ \fr 1.1 \ft Nota.\f*` },
      ] as unknown as USFMVerseObject[],
    })

    assert.deepEqual(
      verse.text.map((part) => [part.type, part.text]),
      [
        ["text", "Texto"],
        ["quote", "Citação"],
        ["paragraph", "\n"],
        ["section", "Título"],
        ["section", "LIVRO I"],
        ["section", "(Mt 1,1)"],
        ["references", "(Mc 1,1)"],
        ["footnote", "Nota."],
      ],
    )
    assert.equal(fake.strings.get("chapterTitle:gen:1"), "Título")
  })

  // Ez 30's title was «Julgamento do »: the \nd Senhor\nd* in its heading
  // and the words after it come apart from the section, as text.
  it("titles a chapter with all of a heading around the divine name", async () => {
    const fake = createFakeRedis()
    await storeVerse(fake.client, {
      bookId: "ezk",
      bookNumber: 26,
      chapterNumber: 30,
      verseNumber: 1,
      verseLabel: "1",
      verseObjects: [
        { type: "section", tag: "s2", content: "Julgamento do " },
        { type: "text", tag: "nd", text: "Senhor" },
        { type: "text", text: " contra o Egito" },
        { type: "paragraph", tag: "p", nextChar: "\n" },
        { type: "text", text: "Foi-me dirigida a palavra" },
      ] as unknown as USFMVerseObject[],
    })
    assert.equal(
      fake.strings.get("chapterTitle:ezk:30"),
      "Julgamento do Senhor contra o Egito",
    )
  })
})

describe("retryFailedEmbeddings", () => {
  it("re-embeds recorded chapters and clears them", async () => {
    const fake = await fakeBible()
    await fake.client.sAdd(EMBEDDING_FAILURES_KEY, "gen:1")
    stub.respondWith(reversedVectors)

    assert.equal(await retryFailedEmbeddings(fake.client), 0)
    for (const n of [1, 2, 3]) {
      assert.ok(fake.hashes.has(`embedding:gen:1:${n}`), `verse ${n}`)
    }
  })

  it("drops a chapter that cannot be read back", async () => {
    const fake = await fakeBible()
    await fake.client.sAdd(EMBEDDING_FAILURES_KEY, "gen:3")

    assert.equal(await retryFailedEmbeddings(fake.client), 0)
  })

  it("keeps failing chapters and stops after three in a row", async () => {
    const fake = await fakeBible()
    for (const member of ["gen:1", "gen:2", "gen:1", "gen:2"]) {
      await fake.client.sAdd(EMBEDDING_FAILURES_KEY, member)
    }
    for (let n = 4; n <= 6; n++) {
      await fake.client.set(`chapterVerseMax:gen:${n}`, "1")
      await fake.client.json.set(verseKey("gen", n, 1), "$", {
        bookId: "gen",
        chapterNumber: n,
        number: 1,
        numberLabel: "1",
        searchId: "",
        text: [{ type: "text", text: "x", normalizedText: "x" }],
      })
      await fake.client.sAdd(EMBEDDING_FAILURES_KEY, `gen:${n}`)
    }
    stub.respondWith(errorResponse(400))
    const before = stub.requests.length

    assert.equal(await retryFailedEmbeddings(fake.client), 5)
    assert.equal(stub.requests.length - before, 3)
  })
})

describe("completeIndex", () => {
  const MARKER = "importComplete:test"

  // A check started while another process imports: that process has stored a
  // vector the index doesn't hold yet, and ends its import with `finish`.
  const duringImport = async (
    finish: (fake: ReturnType<typeof createFakeRedis>) => void,
  ) => {
    let indexed = 0
    const fake = createFakeRedis(undefined, () => ({
      indexing: 0,
      num_docs: indexed,
      hash_indexing_failures: 0,
    }))
    fake.strings.set(IMPORT_LOCK_KEY, "another process")
    fake.hashes.set("embedding:gen:1:1", { key: "verse:gen:1:1" })

    const outcome = completeIndex(fake.client, MARKER)
    await new Promise((resolve) => setTimeout(resolve, 20))
    indexed = 1
    fake.strings.set(MARKER, "1")
    finish(fake)
    fake.strings.delete(IMPORT_LOCK_KEY)
    return { outcome: await outcome, marked: fake.strings.has(MARKER) }
  }

  it("leaves an import in progress to finish before it checks the index", async (t) => {
    t.mock.method(console, "info", () => {})
    assert.deepEqual(await duringImport(() => {}), {
      outcome: "complete",
      marked: true,
    })
  })

  it("goes on retrying the chapters that import failed to embed", async (t) => {
    t.mock.method(console, "info", () => {})
    const { outcome } = await duringImport((fake) => {
      fake.sets.set(EMBEDDING_FAILURES_KEY, new Set(["gen:1"]))
    })
    assert.equal(outcome, "indexUnverified")
  })
})

describe("retryUntilVerified", () => {
  it("tries again after a failed or unfinished attempt, until one settles", async (t) => {
    t.mock.method(console, "error", () => {})
    let attempts = 0

    const outcome = await retryUntilVerified(async () => {
      attempts++
      if (attempts === 1) throw new Error("Redis is away")
      return attempts === 2 ? "indexUnverified" : "complete"
    }, 1)

    assert.deepEqual([outcome, attempts], ["complete", 3])
  })

  // The next start reimports; no retry can add a vector the index refused.
  it("stops at an index that lacks vectors", async () => {
    let attempts = 0

    const outcome = await retryUntilVerified(async () => {
      attempts++
      return "indexIncomplete"
    }, 1)

    assert.deepEqual([outcome, attempts], ["indexIncomplete", 1])
  })
})
