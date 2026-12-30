import { createHash } from "node:crypto"
import type { Request, Response } from "express"
import type { createClient } from "redis"
import { getBook } from "../services/book/getBook"
import { mapWithConcurrency } from "../util/concurrency"

// Books are read a few at a time; each one already fans out over its chapters,
// so an unbounded Promise.all here multiplies the two.
const BOOK_CONCURRENCY = 4

const listBooks = async (
  client: ReturnType<typeof createClient>,
  withChapters: boolean,
) => {
  const bookIds: string[] = await client.lRange("books", 0, -1)
  return mapWithConcurrency(bookIds, BOOK_CONCURRENCY, (bookId) =>
    getBook(client, bookId, withChapters),
  )
}

export const getBooksController = async (req: Request, res: Response) => {
  const { withChapters } = req.query as { withChapters?: string }
  res.json(await listBooks(res.locals.client, withChapters === "true"))
}

const hashCatalog = async (client: ReturnType<typeof createClient>) => {
  const books = await listBooks(client, true)
  return createHash("sha256").update(JSON.stringify(books)).digest("hex")
}

// The build in progress, which every request that misses meanwhile awaits:
// one of its own each would hold the ~20 MB catalog once per reader.
let building: Promise<string> | undefined

/**
 * The hash of the full catalog (/v1/books?withChapters=true), which the apps
 * keep offline: one that hashes differently from their copy downloads it
 * again, and stores the download only if its JSON text hashes the same. So
 * this hashes exactly the text that route sends. Served behind checkCache, so it is kept in Redis, shared by every
 * process, and evicted with the other cached responses when a start imports.
 */
export const getCatalogHashController = async (
  _req: Request,
  res: Response,
) => {
  building ??= hashCatalog(res.locals.client).finally(() => {
    building = undefined
  })
  res.json({ hash: await building })
}
