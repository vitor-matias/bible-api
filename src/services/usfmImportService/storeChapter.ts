import type { createClient } from "redis"
import type { TaskPool } from "../../util/concurrency"
import { EMBEDDING_KEY_PREFIX } from "../../util/embeddingIndex"
import { toFloat32Buffer } from "../../util/vectorBuffer"
import { chapterTitleKey } from "../chapter/getBookChapterTitle"
import { chapterVerseMaxKey } from "../chapter/verseCountKey"
import { verseKey } from "../verse/getVerse"
import { generateChapterEmbeddings } from "../voyage/embeddings"
import { chapterDocument, saveChapterOutline } from "./chapterDocument"
import { extractVerseText, storeVerse } from "./storeVerse"

// Chapters whose embeddings failed transiently, as "bookId:chapter" members.
// Persisted in Redis (and cleared by flushDatabase with everything else) so a
// later start can re-embed just these chapters instead of reimporting the
// whole corpus; semantic search stays disabled while the set is non-empty.
export const EMBEDDING_FAILURES_KEY = "embeddingFailures"

export type VerseForEmbedding = {
  verseData: Verse
  text: string
}

// Single definition of what qualifies for the semantic index: real verses
// (verse 0 is the "front" pseudo-verse) that carry some text.
export const collectForEmbedding = (
  versesData: VerseForEmbedding[],
  verseData: Verse,
  verseNumber: number,
): void => {
  if (verseNumber <= 0) return

  const text = extractVerseText(verseData)
  if (text.trim().length > 0) {
    versesData.push({ verseData, text })
  }
}

// An empty \va names no verse: its text stays where it is.
const startsVerse = (o: USFMVerseObject) =>
  o.tag === "va" && Boolean(o.content?.trim())

// Whitespace, or the zero-width space an empty \q1 is given.
const isBlank = (o: USFMVerseObject) =>
  (o.type === "text" || o.type === "quote" || o.type === "paragraph") &&
  !(o.text ?? o.nextChar ?? "").replace(/\u200B/g, "").trim()

// What \ca says, without the parentheses and spacing it is typed with:
// "(113, 1-8)" is "113,1-8".
const alternateNumber = (front: USFMVerse): string =>
  front.verseObjects
    .find((o) => o.tag === "ca")
    ?.content?.replace(/[()\s]/g, "") ?? ""

const compareVerseLabels = (
  a: [string, USFMVerse],
  b: [string, USFMVerse],
): number => {
  const parseKey = (key: string) => {
    // Handle numeric parts, taking the first part if it's a compound key like "8-9"
    const numPart = Number.parseInt(key.split("-")[0], 10)
    // If it's not a number (like "front"), return Infinity to sort it first
    return Number.isNaN(numPart) ? Number.NEGATIVE_INFINITY : numPart
  }
  const aValue = parseKey(a[0])
  const bValue = parseKey(b[0])

  // Sort numerically for valid numeric keys, otherwise keep their original order
  return aValue - bValue
}

export const storeChapter = async (
  client: ReturnType<typeof createClient>,
  bookCode: string,
  bookNumber: number,
  chapterNumber: number,
  chapter: USFMChapter,
  embeddings: TaskPool,
): Promise<void> => {
  // Its first heading names it, and a stored name would win: a reimport kept
  // Ez 30's «Julgamento do » (review).
  await client.del(chapterTitleKey(bookCode, chapterNumber))
  let verseNumber = 1
  const versesData: VerseForEmbedding[] = []
  // Every verse as stored, verse 0 included, in order: the chapter's section
  // outline is read from them.
  const storedVerses: Verse[] = []
  const storeInOrder = async (...args: Parameters<typeof storeVerse>) => {
    const verseData = await storeVerse(...args)
    storedVerses.push(verseData)
    return verseData
  }

  // Tracks an empty quote (like \q1) that appears at the end of a verse, so it can
  // be applied to the beginning of the next verse.
  let pendingQuote: USFMVerseObject | null = null

  const { front } = chapter
  const alternate = front && alternateNumber(front)
  if (alternate) front.extra = { ...front.extra, alternateNumber: alternate }

  const verseEntries = Object.entries(chapter).sort(compareVerseLabels)

  // Sequential on purpose: each verse's number, the empty quote carried into
  // the next verse and the order the section outline is read in all depend on
  // storing the verses one at a time, in order.
  for (const [index, [key, verse]] of verseEntries.entries()) {
    const verseLabel = verse.label ?? key
    // If the previous verse ended with an empty quote block, apply its tag
    // to the first object of the current verse if it's plain text.
    // USFM authors sometimes place a quote tag (e.g. \q1) before a verse marker (\v)
    // to style the upcoming verse, but the parser assigns that empty quote to the
    // end of the *previous* verse. This retroactively fixes that.
    if (pendingQuote) {
      pendingQuote.text = "\u200B"
      verse.verseObjects.unshift(pendingQuote)
      pendingQuote = null
    }

    // Check if the current verse ends with an empty quote block.
    // If so, remove it from this verse and save it as pending
    // so it can be applied to the beginning of the next verse instead.
    // The last verse keeps its trailing quote: there is no next verse to move
    // it to, and stashing it there would drop it entirely.
    const hasNextVerse = index < verseEntries.length - 1
    if (hasNextVerse && verse.verseObjects.length > 0) {
      const lastObj = verse.verseObjects[verse.verseObjects.length - 1]
      if (
        lastObj.type === "quote" &&
        (!lastObj.text || lastObj.text.trim() === "")
      ) {
        pendingQuote = lastObj
        verse.verseObjects.pop()
      }
    }

    // \va gives an alternative verse number (Zc 4 reordered, Sir 51's lettered
    // litany): each one starts a verse of its own, labelled with it.
    if (verse.verseObjects.some((o) => o.tag === "ms" || startsVerse(o))) {
      let objectsForVerse: USFMVerseObject[] = []
      verseNumber = key === "front" ? 0 : verseNumber
      // A range ("8-9") is spelled out by its \va pieces.
      let labelForVerse = key === "front" ? "0" : verseLabel
      if (verseLabel.includes("-")) labelForVerse = ""
      // Only the first piece is the verse the parser gave us.
      let extraForVerse = verse.extra

      for (const verseObject of Object.values(verse.verseObjects)) {
        if (startsVerse(verseObject)) {
          // An empty \q1 just before the \va indents the verse it starts.
          const last = objectsForVerse.at(-1)
          const carriedQuote =
            last?.type === "quote" && isBlank(last)
              ? objectsForVerse.pop()
              : undefined
          // Nothing but blanks before the first \va (\v 5 \va 6\va*): that
          // \va is the verse, so its label replaces the \v one.
          const hasText = key === "front" || !objectsForVerse.every(isBlank)
          if (labelForVerse !== "" && hasText) {
            const verseData = /* NOSONAR */ await storeInOrder(client, {
              bookId: bookCode,
              bookNumber,
              chapterNumber,
              verseNumber,
              verseLabel: labelForVerse,
              verseObjects: objectsForVerse,
              extra: extraForVerse,
            })
            collectForEmbedding(versesData, verseData, verseNumber)
            extraForVerse = undefined
            objectsForVerse = []
            verseNumber++
          }
          if (carriedQuote) {
            objectsForVerse.push({ ...carriedQuote, text: "\u200B" })
          }
          labelForVerse = (verseObject.content ?? "").trim()
        } else {
          objectsForVerse.push(verseObject)
        }
      }

      if (labelForVerse !== "") {
        const verseData = /* NOSONAR */ await storeInOrder(client, {
          bookId: bookCode,
          bookNumber,
          chapterNumber,
          verseNumber,
          verseLabel: labelForVerse,
          verseObjects: objectsForVerse,
          extra: extraForVerse,
        })
        collectForEmbedding(versesData, verseData, verseNumber)
        verseNumber++
      }
    } else if (key !== "front") {
      const verseData = /* NOSONAR */ await storeInOrder(client, {
        bookId: bookCode,
        bookNumber,
        chapterNumber,
        verseNumber,
        verseLabel,
        verseObjects: verse.verseObjects,
        extra: verse.extra,
      })
      collectForEmbedding(versesData, verseData, verseNumber)
      verseNumber++
    } else {
      /* NOSONAR */ await storeInOrder(client, {
        bookId: bookCode,
        bookNumber,
        chapterNumber,
        verseNumber: 0,
        verseLabel,
        verseObjects: verse.verseObjects,
        extra: verse.extra,
      })
    }
  }
  if (chapter.front === null) {
    await storeInOrder(client, {
      bookId: bookCode,
      bookNumber,
      chapterNumber,
      verseNumber: 0,
      verseLabel: "front",
      verseObjects: [],
    })
  }

  // Record the chapter's highest verse number so getChapter can address the
  // verse keys directly instead of scanning the keyspace for them.
  await client.set(
    chapterVerseMaxKey(bookCode, chapterNumber),
    String(Math.max(0, verseNumber - 1)),
  )

  // Before the chapter's embedding is queued: its document reads the outline.
  await saveChapterOutline(client, bookCode, chapterNumber, storedVerses)

  // The chapter's verses are embedded in one batch, in the background: the
  // import goes on storing later chapters instead of waiting on the API. The
  // caller drains the pool before it reads the failure set.
  if (versesData.length > 0) {
    embeddings.submit(async () => {
      console.log(
        `Generating embeddings for ${bookCode} ${chapterNumber} with ${versesData.length} verses...`,
      )
      try {
        await embedAndStoreVerses(client, versesData)
      } catch (error) {
        // Never stop the import over embeddings: the primary data matters
        // more. The chapter is recorded and re-embedded on a later start, and
        // semantic search stays disabled until then.
        console.error(
          `Failed to generate embeddings for ${bookCode} ${chapterNumber}:`,
          error,
        )
        await client.sAdd(
          EMBEDDING_FAILURES_KEY,
          `${bookCode}:${chapterNumber}`,
        )
      }
    })
  }
}

// Embeds a chapter's verses in one Voyage call and writes the vectors in one
// pipelined round trip. Throws if either step fails.
export const embedAndStoreVerses = async (
  client: ReturnType<typeof createClient>,
  versesData: VerseForEmbedding[],
): Promise<void> => {
  const embeddings = await generateChapterEmbeddings(
    await chapterDocument(client, versesData),
  )

  // generateChapterEmbeddings leaves [] for any entry the API response
  // lacked. Writing the rest would count the chapter as embedded while some
  // verses have no vector, so treat a partial response as a failure before
  // writing anything.
  const missing = versesData.filter((_, i) => !embeddings[i]?.length).length
  if (missing > 0) {
    throw new Error(
      `Embedding response was missing vectors for ${missing} of ${versesData.length} verses`,
    )
  }

  // Each vector is kept as its raw float32 bytes in a hash: RedisJSON would
  // spend ~27 bytes per number, turning a 4 KB vector into ~27 KB. A vector
  // of the wrong length makes toFloat32Buffer throw, so the chapter counts as
  // an embedding failure instead of being stored unindexed. Encoding
  // everything before queueing keeps a bad vector from leaving a half-written
  // chapter.
  const multi = client.multi()
  for (let i = 0; i < versesData.length; i++) {
    const v = versesData[i].verseData
    multi.hSet(
      `${EMBEDDING_KEY_PREFIX}${v.bookId}:${v.chapterNumber}:${v.number}`,
      {
        key: verseKey(v.bookId, v.chapterNumber, v.number),
        embedding: toFloat32Buffer(embeddings[i]),
      },
    )
  }
  await multi.exec()
}
