import type { createClient } from "redis"
import {
  type IndexOutcome,
  verifyIndexOrInvalidate,
} from "../../util/embeddingIndex"
import { NotFoundError } from "../../util/errors"
import { withImportLock } from "../../util/importLock"
import { getChapter } from "../chapter/getChapter"
import {
  collectForEmbedding,
  EMBEDDING_FAILURES_KEY,
  embedAndStoreVerses,
  type VerseForEmbedding,
} from "./storeChapter"

// Retrying stops after this many chapters in a row fail: that is an outage or
// a bad key, and hammering the API for every remaining chapter would not help.
const MAX_CONSECUTIVE_RETRY_FAILURES = 3

// Re-embeds one recorded chapter, reading its verses back from Redis. Returns
// false (after logging) when any step fails transiently.
const retryChapter = async (
  client: ReturnType<typeof createClient>,
  member: string,
): Promise<boolean> => {
  const separator = member.lastIndexOf(":")
  const bookId = member.slice(0, separator)
  const chapterNumber = Number(member.slice(separator + 1))

  try {
    const chapter = await getChapter(client, bookId, chapterNumber)
    const versesData: VerseForEmbedding[] = []
    for (const verse of chapter.verses ?? []) {
      if (verse) collectForEmbedding(versesData, verse, verse.number)
    }

    if (versesData.length > 0) {
      await embedAndStoreVerses(client, versesData)
    }
    await client.sRem(EMBEDDING_FAILURES_KEY, member)
    return true
  } catch (error) {
    // A chapter that cannot be read back can never be re-embedded, and left in
    // the set it would keep semantic search disabled until a full reimport.
    // It has no readable verses for semantic search to miss, so drop it.
    if (error instanceof NotFoundError) {
      console.warn(
        `Chapter ${member} cannot be read back; dropping it from the embedding retry set.`,
      )
      await client.sRem(EMBEDDING_FAILURES_KEY, member)
      return true
    }
    console.error(`Retrying embeddings for ${member} failed:`, error)
    return false
  }
}

// Re-embeds only the chapters recorded as failed. Returns how many chapters
// still lack embeddings afterwards.
export const retryFailedEmbeddings = async (
  client: ReturnType<typeof createClient>,
): Promise<number> => {
  const failed = await client.sMembers(EMBEDDING_FAILURES_KEY)
  let consecutiveFailures = 0

  for (const member of failed) {
    if (consecutiveFailures >= MAX_CONSECUTIVE_RETRY_FAILURES) break

    // Sequential on purpose: the loop must stop after repeated failures
    // instead of firing a Voyage request for every remaining chapter.
    const retried = await retryChapter(client, member) // NOSONAR
    consecutiveFailures = retried ? 0 : consecutiveFailures + 1
  }

  return client.sCard(EMBEDDING_FAILURES_KEY)
}

// Re-embeds the chapters recorded as failed and, once none are left, checks the
// index.
export const completeIndex = async (
  client: ReturnType<typeof createClient>,
  completeKey: string,
): Promise<IndexOutcome> => {
  const missing = await retryFailedEmbeddings(client)
  if (missing > 0) {
    console.warn(
      `WARNING: embeddings are missing for ${missing} chapter(s); semantic search is disabled until a retry embeds them.`,
    )
    return "indexUnverified"
  }
  // Under the lock: in the middle of another process's import the index looks
  // short of vectors, and the check would delete that import's marker. Only the
  // check: re-embedding is slow, and would hold up every other start.
  return withImportLock(client, async () =>
    (await client.sCard(EMBEDDING_FAILURES_KEY)) > 0
      ? "indexUnverified"
      : verifyIndexOrInvalidate(client, completeKey),
  )
}

// Repeats `attempt` until the state of the semantic index is known: a Voyage or
// Redis outage that outlasts one attempt must not keep semantic search off
// until someone restarts the process.
export const retryUntilVerified = async (
  attempt: () => Promise<IndexOutcome>,
  waitMs: number,
): Promise<IndexOutcome> => {
  for (;;) {
    try {
      const outcome = await attempt() // NOSONAR
      if (outcome !== "indexUnverified") return outcome
    } catch (error) {
      console.error("Re-embedding failed chapters failed:", error)
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs)) // NOSONAR
  }
}
