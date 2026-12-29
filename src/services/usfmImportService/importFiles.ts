import * as path from "node:path"
import type { createClient } from "redis"
import type { TaskPool } from "../../util/concurrency"
import { EMBEDDING_KEY_PREFIX } from "../../util/embeddingIndex"
import { FILE_HASHES_KEY } from "../../util/fileHashes"
import { getBookId } from "../book/getBookId"
import { readBook } from "./readBook"
import { storeBook } from "./storeBook"
import { EMBEDDING_FAILURES_KEY } from "./storeChapter"
import { INTRO_LIST_KEY, introKey, isPeripheralBookId } from "./storeIntro"

type Client = ReturnType<typeof createClient>

type BookUpdate = {
  // The changed book files, each with the position its book keeps.
  books: { file: string; id: string; position: number }[]
  // Front-matter files: no embeddings, and their slugs depend on each other,
  // so all of them are stored again.
  peripherals: string[]
}

// The changed books can be replaced in place only while every book keeps its
// position, which numbers its verses: the files must yield exactly the stored
// "books" list. Anything else (a book added, removed, renamed out of order, a
// new \id) resolves to undefined, and so do a repeated id and one that would
// act as a pattern in deleteBook's SCAN.
const planBookUpdate = async (
  client: Client,
  dir: string,
  files: string[],
  changed: string[],
): Promise<BookUpdate | undefined> => {
  const ids: string[] = []
  const update: BookUpdate = { books: [], peripherals: [] }
  for (const file of files) {
    const id = getBookId(
      await readBook(path.join(dir, file)), // NOSONAR
    )?.toLowerCase()
    if (!id) continue
    if (isPeripheralBookId(id)) {
      update.peripherals.push(file)
      continue
    }
    ids.push(id)
    if (changed.includes(file)) {
      update.books.push({ file, id, position: ids.length })
    }
  }
  const stored = await client.lRange("books", 0, -1)
  const inPlace =
    new Set(ids).size === ids.length &&
    !ids.some((id) => /[*?[\]\\]/.test(id)) &&
    JSON.stringify(ids) === JSON.stringify(stored)
  return inPlace ? update : undefined
}

// Everything storeBook writes for a book. It must all go first: a verse or
// chapter the new file no longer has would stay.
const deleteBook = async (client: Client, id: string): Promise<void> => {
  const prefixes = [
    "verse:",
    "chapterTitle:",
    "chapterOutline:",
    "chapterVerseMax:",
    EMBEDDING_KEY_PREFIX,
  ]
  for (const prefix of prefixes) {
    const scan = client.scanIterator({ MATCH: `${prefix}${id}:*`, COUNT: 1000 })
    // Sequential on purpose: one keyspace scan at a time.
    for await (const keys of scan) /* NOSONAR */ {
      if (keys.length > 0) await client.unlink(keys) // NOSONAR
    }
  }
  for (const member of await client.sMembers(EMBEDDING_FAILURES_KEY)) {
    if (member.startsWith(`${id}:`)) {
      await client.sRem(EMBEDDING_FAILURES_KEY, member) // NOSONAR
    }
  }
  await client.del(`book:${id}`)
}

const deleteIntros = async (client: Client): Promise<void> => {
  const slugs = await client.lRange(INTRO_LIST_KEY, 0, -1)
  await client.del([INTRO_LIST_KEY, ...slugs.map(introKey)])
}

// Stores the source files. With `changed` (the files whose hash differs from
// the stored one) only those books are replaced, when they can be in place;
// otherwise the database is flushed and every file stored. The caller drains
// `embeddings` and writes the hashes and the completion marker afterwards.
export const importFiles = async (
  client: Client,
  options: {
    dir: string
    files: string[]
    changed?: string[]
    completeKey: string
    flush: () => Promise<void>
    embeddings: TaskPool
  },
): Promise<void> => {
  const { dir, files, changed, embeddings } = options
  const store = async (file: string, position?: number) => {
    console.log(file)
    const book = await readBook(path.join(dir, file))
    await storeBook(client, book, file, embeddings, position)
  }

  const update = changed && (await planBookUpdate(client, dir, files, changed))

  if (!update) {
    if (changed) {
      console.info("The list of books changed; reimporting everything.")
    }
    // The flush also clears the completion marker, the hashes and the record
    // of chapters whose embeddings failed.
    await options.flush()
    // Sequential on purpose: each book's position in the "books" list numbers
    // its verses, so books must be stored in file order.
    for (const file of files) await store(file) // NOSONAR
    return
  }

  // shortcut: a start interrupted from here on reimports everything, since a
  // half-replaced book must not pass for complete data. Resuming just the
  // changed books would need its own "in progress" record.
  await client.del([options.completeKey, FILE_HASHES_KEY])
  console.info(
    `Replacing only: ${update.books.map((b) => b.id).join(", ") || "introductions"}`,
  )
  await deleteIntros(client)
  for (const file of update.peripherals) await store(file) // NOSONAR
  for (const { file, id, position } of update.books) {
    await deleteBook(client, id) // NOSONAR
    await store(file, position) // NOSONAR
  }
}
