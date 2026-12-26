import type express from "express"
import { KNN_MAX_RESULTS } from "../services/search/semanticSearch"
import { parseNumericParam } from "../util/parseParams"

// Must match the defaults searchVersesController applies when the parameters
// are absent, so the offset bound below reflects the query actually issued.
const DEFAULT_PAGE = 1
const DEFAULT_LIMIT = 10
const MAX_LIMIT = 100
const MAX_TEXT_LENGTH = 200
// At most the canon's 73 books, three characters each, at least one a letter.
const BOOK_ID = "(?=[0-9]*[a-z])[a-z0-9]{3}"
const BOOK_LIST = new RegExp(`^${BOOK_ID}(,${BOOK_ID}){0,72}$`)

// RediSearch rejects any query whose LIMIT offset + num exceeds
// MAXSEARCHRESULTS (10000 by default), and that error surfaces as a 500.
const MAX_SEARCH_RESULTS = 10000

// Ids go into the RediSearch query as written, so only ids get through. Only
// the semantic index can be filtered.
const checkBooks = (books: unknown, semantic: unknown): string | undefined => {
  if (books === undefined) return
  if (typeof books !== "string" || !BOOK_LIST.test(books)) {
    return "Books parameter must be a comma-separated list of book ids"
  }
  if (semantic !== "true") return "Books parameter requires semantic=true"
}

// Middleware to validate search query parameters
export const validateSearchParams = (
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) => {
  const { text, page, limit, books } = req.query

  // Validate text parameter
  if (!text || typeof text !== "string") {
    return res.status(400).json({ error: "Text parameter is required" })
  }

  const trimmedText = text.trim()

  if (!trimmedText) {
    return res.status(400).json({ error: "Text parameter cannot be blank" })
  }

  if (trimmedText.length > MAX_TEXT_LENGTH) {
    return res.status(400).json({
      error: `Search text is too long (maximum ${MAX_TEXT_LENGTH} characters)`,
    })
  }

  const booksError = checkBooks(books, req.query.semantic)
  if (booksError) {
    return res.status(400).json({ error: booksError })
  }

  // In Express 5 req.query is a getter that re-parses on every access, so
  // mutating it here would be discarded. Hand the cleaned value to the
  // controller on res.locals instead.
  res.locals.searchText = trimmedText

  // Limit is validated before page because the offset bound needs both.
  let limitNumber = DEFAULT_LIMIT
  if (limit !== undefined) {
    // parseInt would accept "10abc" as 10 and "2.5" as 2.
    limitNumber = parseNumericParam(limit as string)

    if (Number.isNaN(limitNumber) || limitNumber < 1) {
      return res
        .status(400)
        .json({ error: "Limit parameter must be a positive integer" })
    }

    if (limitNumber > MAX_LIMIT) {
      return res
        .status(400)
        .json({ error: `Limit parameter cannot exceed ${MAX_LIMIT}` })
    }
  }

  let pageNumber = DEFAULT_PAGE
  if (page !== undefined) {
    pageNumber = parseNumericParam(page as string)

    if (Number.isNaN(pageNumber) || pageNumber < 1) {
      return res
        .status(400)
        .json({ error: "Page parameter must be a positive integer" })
    }
  }

  // offset + num is (page - 1) * limit + limit, i.e. page * limit. Bounding
  // the page alone let e.g. page=101&limit=100 through and RediSearch 500'd.
  if (pageNumber * limitNumber > MAX_SEARCH_RESULTS) {
    return res.status(400).json({
      error: `page x limit cannot exceed ${MAX_SEARCH_RESULTS} results`,
    })
  }

  // Past the KNN window the service can only answer with zeroed totals,
  // which reads as "no matches" rather than "beyond the search window".
  if (
    req.query.semantic === "true" &&
    (pageNumber - 1) * limitNumber >= KNN_MAX_RESULTS
  ) {
    return res.status(400).json({
      error: `Semantic search returns at most ${KNN_MAX_RESULTS} results; the requested page is beyond that window`,
    })
  }

  next()
}
