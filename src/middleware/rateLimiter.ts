import type { NextFunction, Request, Response } from "express"
import { rateLimit } from "express-rate-limit"

// Rate limiter for regular search endpoints
export const searchRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 60, // 60 requests per minute
  message: {
    error: "Too many search requests, please try again later.",
  },
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
})

// Stricter limiter for semantic search (uses the Voyage AI API)
export const semanticSearchRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10, // 10 requests per minute
  message: {
    error: "Too many semantic search requests, please try again later.",
  },
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
})

// Applies the stricter limiter to semantic searches (which call the Voyage API)
// and the regular limiter to everything else on the search endpoint.
export const searchRateLimit = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (req.query.semantic === "true") {
    return semanticSearchRateLimiter(req, res, next)
  }
  return searchRateLimiter(req, res, next)
}

// Strict limiter for the full-book materializations, which fetch every verse of
// every requested chapter on a cache miss.
export const fullBookRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10, // 10 requests per minute
  message: {
    error: "Too many requests, please try again later.",
  },
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
})

// Reminder writes: a client sends one when enabling, changing the time or
// marking a day read, so a few a minute is generous.
export const remindersRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 20, // 20 requests per minute
  message: {
    error: "Too many requests, please try again later.",
  },
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
})

const isFullBookRead = (req: Request) =>
  req.query.withChapters === "true" || req.query.withVerses === "true"

// shortcut: a guess at what the server can hold, per process; every full-Bible
// reply in progress keeps its own ~20 MB copy (20 at once peaked near 760 MB).
// Raise it if readers are refused while memory is free.
export const MAX_FULL_BOOK_REPLIES = 20
let fullBookReplies = 0

// Caps the full reads in progress, cached ones included, which the rate limiter
// never sees. Not counted per client: behind a proxy without TRUST_PROXY every
// reader has the same address.
export const fullBookConcurrencyLimit = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (!isFullBookRead(req)) return next()
  // Gone already: its "close" was emitted, so its place would never be freed.
  if (res.destroyed) return
  if (fullBookReplies >= MAX_FULL_BOOK_REPLIES) {
    return res
      .status(503)
      .set("Retry-After", "5")
      .json({ error: "Too many downloads at once, please try again shortly." })
  }
  fullBookReplies++
  // Emitted once, whether the reply was sent or the client left.
  res.once("close", () => {
    fullBookReplies--
  })
  next()
}

// Rate-limits the variants that fan out to getBook(..., true) — withChapters on
// the books listing and withVerses on a single book. Both read every verse of
// every chapter they touch; the plain listings are cheap and cached.
export const fullBookRateLimit = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (isFullBookRead(req)) {
    return fullBookRateLimiter(req, res, next)
  }
  return next()
}
