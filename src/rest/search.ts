import type { Request, Response } from "express"
import type { createClient } from "redis"
import { searchVerses } from "../services/search/searchVerses"
import { semanticSearchVerses } from "../services/search/semanticSearch"
import { getEmbeddingIndexInfo } from "../util/embeddingIndex"
import { isSemanticSearchAvailable } from "../util/importState"
import { normalizeText } from "../util/normalizeText"

// A book that isn't stored would match no vector, and read as an empty index.
// An empty list is left to that check: nothing is loaded.
const namesUnknownBook = async (
  client: ReturnType<typeof createClient>,
  books: string[],
): Promise<boolean> => {
  const stored = await client.lRange("books", 0, -1)
  return stored.length > 0 && books.some((book) => !stored.includes(book))
}

export const searchVersesController = async (req: Request, res: Response) => {
  const { client } = res.locals

  const { text, page = "1", limit = "10", semantic } = req.query

  // validateSearchParams puts the trimmed text on res.locals; req.query still
  // holds the raw value because Express 5 rebuilds it on every access.
  const searchText =
    (res.locals.searchText as string | undefined) ?? (text as string)

  // Parse parameters (validation already done in middleware)
  const pageNumber = Number.parseInt(page as string, 10)
  const limitNumber = Number.parseInt(limit as string, 10)

  if (semantic === "true") {
    // The vector index covers only part of the corpus (failed chapters, or
    // vectors it skipped). Answering anyway would look like a complete result set.
    if (!isSemanticSearchAvailable()) {
      return res.status(503).json({
        error:
          "Semantic search is unavailable: the embedding index is incomplete",
      })
    }

    try {
      const books = (req.query.books as string | undefined)?.split(",")
      if (books && (await namesUnknownBook(client, books))) {
        return res.status(400).json({ error: "Unknown book id" })
      }

      // After a Redis restart RediSearch rebuilds the vector index in the
      // background, and KNN answers from whatever it has indexed so far —
      // often nothing — without any error. Checked before the Voyage call.
      if (Number((await getEmbeddingIndexInfo(client)).indexing) > 0) {
        return res.status(503).json({
          error:
            "Semantic search is unavailable: the embedding index is rebuilding",
        })
      }

      const result = await semanticSearchVerses(
        client,
        searchText,
        pageNumber,
        limitNumber,
        books,
      )
      // null: the KNN found no neighbours at all, so the index is not usable
      // right now. Answering 200 [] would be cached as "no matches" (here and
      // by any proxy) and outlive the outage. An empty page (no relevant
      // match on a healthy index) is a real answer.
      if (result === null) {
        return res.status(503).json({
          error: "Semantic search is unavailable: the embedding index is empty",
        })
      }
      return res.json(result)
    } catch (error) {
      console.error("Semantic search error:", error)
      return res.status(500).json({ error: "Semantic search failed" })
    }
  } else {
    try {
      res.json(
        await searchVerses(
          client,
          normalizeText(searchText),
          pageNumber,
          limitNumber,
        ),
      )
    } catch (error) {
      console.error("Search error:", error)
      return res.status(500).json({ error: "Search failed" })
    }
  }
}
