import assert from "node:assert/strict"
import { after, before, describe, it } from "node:test"
import { createFakeRedis } from "../../testing/fakeRedis"
import { startVoyageStub } from "../../testing/voyageStub"
import {
  capPerChapter,
  KNN_MAX_RESULTS,
  MAX_VERSES_PER_CHAPTER,
  MIN_SIMILARITY,
  semanticSearchVerses,
} from "./semanticSearch"

const key = (book: string, chapter: number, verse: number) =>
  `verse:${book}:${chapter}:${verse}`

describe("capPerChapter", () => {
  it("keeps at most two verses per chapter by default", () => {
    assert.equal(MAX_VERSES_PER_CHAPTER, 2)
    const ranked = [
      key("rom", 13, 8),
      key("rom", 13, 9),
      key("rom", 13, 10),
      key("mrk", 12, 31),
      key("rom", 13, 7),
      key("lev", 19, 18),
    ]
    assert.deepEqual(capPerChapter(ranked), [
      key("rom", 13, 8),
      key("rom", 13, 9),
      key("mrk", 12, 31),
      key("lev", 19, 18),
    ])
  })

  it("keeps the ranked order of what survives", () => {
    const ranked = [key("luk", 10, 33), key("jhn", 8, 4), key("luk", 10, 30)]
    assert.deepEqual(capPerChapter(ranked), ranked)
  })

  it("counts each chapter of a book separately", () => {
    const ranked = [
      key("mat", 5, 3),
      key("mat", 5, 4),
      key("mat", 6, 1),
      key("mat", 5, 5),
      key("mat", 6, 2),
    ]
    assert.deepEqual(capPerChapter(ranked), [
      key("mat", 5, 3),
      key("mat", 5, 4),
      key("mat", 6, 1),
      key("mat", 6, 2),
    ])
  })

  it("does not confuse chapters or books that share a prefix", () => {
    const ranked = [
      key("mat", 1, 1),
      key("mat", 11, 1),
      key("mat", 1, 2),
      key("mat", 11, 2),
      key("1co", 13, 4),
      key("2co", 13, 4),
      key("mat", 1, 3),
    ]
    assert.deepEqual(capPerChapter(ranked), ranked.slice(0, 6))
  })

  it("honours a different limit", () => {
    const ranked = [key("psa", 23, 1), key("psa", 23, 4), key("jhn", 10, 11)]
    assert.deepEqual(capPerChapter(ranked, 1), [
      key("psa", 23, 1),
      key("jhn", 10, 11),
    ])
  })

  it("returns an empty list for no results", () => {
    assert.deepEqual(capPerChapter([]), [])
  })
})

// The search's page, failing the test where it answered null (no neighbours).
const pageOf = async (...args: Parameters<typeof semanticSearchVerses>) => {
  const page = await semanticSearchVerses(...args)
  assert.ok(page, "expected a page, not null")
  return page
}

describe("semanticSearchVerses", () => {
  let stub: Awaited<ReturnType<typeof startVoyageStub>>

  before(async () => {
    stub = await startVoyageStub()
    process.env.VOYAGE_API_KEY = "al-test"
    process.env.VOYAGE_BASE_URL = stub.url
  })

  after(async () => {
    await stub.close()
  })

  // The index's ranked answer, best first: three verses of Romans 13 ahead of
  // the parallels elsewhere.
  const ranked = [
    key("rom", 13, 8),
    key("rom", 13, 9),
    key("rom", 13, 10),
    key("mrk", 12, 31),
    key("lev", 19, 18),
  ]

  const searchOver = async (keys: string[]) => {
    type Options = { LIMIT: { size: number }; TIMEOUT: number }
    const calls: { query: string; options: Options }[] = []
    const fake = createFakeRedis((_index, query, options) => {
      calls.push({ query, options: options as Options })
      return {
        total: keys.length,
        documents: keys.map((verseKey) => ({
          id: verseKey.replace("verse:", "embedding:"),
          value: {},
        })),
      }
    })
    for (const verseKey of keys) {
      const [, bookId, chapter, verse] = verseKey.split(":")
      await fake.client.json.set(verseKey, "$", {
        bookId,
        chapterNumber: Number(chapter),
        number: Number(verse),
      })
    }
    return { client: fake.client, calls }
  }

  const refs = (page: { verses: Verse[] }) =>
    page.verses.map((v) => `${v.bookId} ${v.chapterNumber}:${v.number}`)

  it("caps each chapter at two verses before paging", async () => {
    const { client, calls } = await searchOver(ranked)

    const first = await pageOf(client, "amar o próximo", 1, 2)
    const second = await pageOf(client, "amar o próximo", 2, 2)

    assert.deepEqual(refs(first), ["rom 13:8", "rom 13:9"])
    assert.deepEqual(refs(second), ["mrk 12:31", "lev 19:18"])
    assert.equal(first.total, 4)
    assert.equal(first.totalPages, 2)
    assert.equal(second.currentPage, 2)
    // Enough neighbours are fetched for the cap to still fill the window.
    assert.match(calls[0].query, /KNN 1000 @embedding/)
    assert.equal(calls[0].options.LIMIT.size, 1000)
    // Above RediSearch's 500 ms default, which ends a slow KNN with no results.
    assert.ok(calls[0].options.TIMEOUT > 500)
  })

  it("restricts the neighbours to the given books", async () => {
    const { client, calls } = await searchOver(ranked)

    await semanticSearchVerses(client, "amar o próximo", 1, 2, ["rom", "1co"])

    assert.match(calls[0].query, /^\(@key:\{rom\|1co\}\)=>\[KNN /)
  })

  it("does not cap a filter with too few chapters to fill the window", async () => {
    const { client } = await searchOver(ranked)
    await client.json.set("book:rom", "$", { chapterCount: 16 })

    const page = await pageOf(client, "amor", 1, 50, ["rom"])

    assert.equal(page.total, ranked.length)
  })

  it("keeps the cap when a wide filter's neighbours cluster", async () => {
    // As many as asked for, so the filter holds more than came back.
    const { client } = await searchOver(
      Array.from({ length: 1000 }, (_, i) => key("psa", 119, i + 1)),
    )
    await client.json.set("book:psa", "$", { chapterCount: 150 })

    const page = await pageOf(client, "lei", 1, 50, ["psa"])

    assert.equal(page.total, MAX_VERSES_PER_CHAPTER)
  })

  it("lifts the cap for a long book of few chapters", async () => {
    // Over a thousand verses, so the query comes back full.
    const { client } = await searchOver(
      Array.from({ length: 1000 }, (_, i) => key("exo", (i % 40) + 1, i + 1)),
    )
    await client.json.set("book:exo", "$", { chapterCount: 40 })

    const page = await semanticSearchVerses(client, "aliança", 1, 50, ["exo"])

    assert.equal(page.total, KNN_MAX_RESULTS)
  })

  it("keeps the cap when a book's record cannot be read", async () => {
    const { client } = await searchOver(ranked)

    const page = await semanticSearchVerses(client, "amor", 1, 50, ["rom"])

    assert.equal(page.total, capPerChapter(ranked).length)
  })

  it("counts a book named twice once", async () => {
    const { client } = await searchOver(ranked)
    await client.json.set("book:rom", "$", { chapterCount: 30 })

    const page = await semanticSearchVerses(client, "amor", 1, 50, [
      "rom",
      "rom",
    ])

    assert.equal(page.total, ranked.length)
  })

  it("derives the verse key from the embedding id", async () => {
    const fake = createFakeRedis(() => ({
      total: 1,
      documents: [{ id: "embedding:rom:13:8", value: { score: "0.3" } }],
    }))
    await fake.client.json.set("verse:rom:13:8", "$", {
      bookId: "rom",
      chapterNumber: 13,
      number: 8,
    })

    const page = await pageOf(fake.client, "amar", 1, 10)

    assert.deepEqual(refs(page), ["rom 13:8"])
  })

  it("keeps the window at KNN_MAX_RESULTS after the cap", async () => {
    const many = Array.from({ length: 150 }, (_, i) => key("psa", i + 1, 1))
    const { client } = await searchOver(many)

    const page = await pageOf(client, "louvor", 1, 10)

    assert.equal(page.total, KNN_MAX_RESULTS)
    assert.equal(page.totalPages, KNN_MAX_RESULTS / 10)
  })

  it("returns null when the KNN finds no neighbours at all", async () => {
    const { client } = await searchOver([])

    assert.equal(await semanticSearchVerses(client, "nada", 1, 10), null)
  })

  // "xqzvw" got 100 verses: a KNN search always answers. The best match's
  // distance and the words of the search decide whether it should.
  describe("a search nothing in the Bible answers", () => {
    const scored = async (bestSimilarity: number, wordsInText: string[]) => {
      const calls: { index: string; query: string; options: unknown }[] = []
      const fake = createFakeRedis((index, query, options) => {
        calls.push({ index, query, options })
        if (index === "idx:verseText") {
          const found = wordsInText.some((word) => query.includes(`"${word}"`))
          return { total: found ? 3 : 0, documents: [] }
        }
        return {
          total: ranked.length,
          documents: ranked.map((verseKey, rank) => ({
            id: verseKey.replace("verse:", "embedding:"),
            // Distances, best first, from the best match's similarity down.
            value: {
              score: String(1 - bestSimilarity + rank / 100),
            },
          })),
        }
      })
      for (const verseKey of ranked) {
        const [, bookId, chapter, verse] = verseKey.split(":")
        await fake.client.json.set(verseKey, "$", {
          bookId,
          chapterNumber: Number(chapter),
          number: Number(verse),
        })
      }
      return { client: fake.client, calls }
    }

    it("answers nothing when the match is weak and no word is in the text", async () => {
      const { client, calls } = await scored(0.12, [])

      assert.deepEqual(await pageOf(client, "xqzvw", 1, 10), {
        verses: [],
        total: 0,
        currentPage: 1,
        totalPages: 0,
      })
      assert.deepEqual(
        calls.filter((c) => c.index === "idx:verseText").map((c) => c.query),
        ['@normalizedText: "xqzvw" @number:[1 +inf]'],
      )
    })

    it("answers a weak match whose word is in the text («paz» peaks at 0.17)", async () => {
      const { client } = await scored(0.17, ["paz"])

      const page = await pageOf(client, "Paz", 1, 10)

      assert.equal(page.total, 4)
    })

    it("looks words up without accents, and skips the stopwords", async () => {
      const { client, calls } = await scored(0.15, ["fe"])

      const page = await pageOf(client, "a oração de fé", 1, 10)

      assert.equal(page.total, 4)
      // "a" and "de" are in every chapter; "fé" is short but a real search.
      assert.deepEqual(
        calls.filter((c) => c.index === "idx:verseText").map((c) => c.query),
        [
          '@normalizedText: "oracao" @number:[1 +inf]',
          '@normalizedText: "fe" @number:[1 +inf]',
        ],
      )
    })

    it("answers a strong match without looking at the words", async () => {
      const { client, calls } = await scored(MIN_SIMILARITY + 0.02, [])

      const page = await pageOf(client, "ansiedade", 1, 10)

      assert.equal(page.total, 4)
      assert.equal(calls.filter((c) => c.index === "idx:verseText").length, 0)
    })

    it("answers as before when the index gives no score", async () => {
      const { client } = await searchOver(ranked)

      const page = await pageOf(client, "xqzvw", 1, 10)

      assert.equal(page.total, 4)
    })

    it("asks the index for each verse's distance", async () => {
      const { client, calls } = await scored(0.5, [])

      await pageOf(client, "amar", 1, 10)

      assert.deepEqual((calls[0].options as { RETURN: string[] }).RETURN, [
        "score",
      ])
    })
  })

  it("does not call the API for a page beyond the window", async () => {
    const { client, calls } = await searchOver(ranked)
    stub.requests.length = 0

    const page = await pageOf(client, "amar", 11, 10)

    assert.equal(page.total, 0)
    assert.equal(stub.requests.length, 0)
    assert.equal(calls.length, 0)
  })
})
