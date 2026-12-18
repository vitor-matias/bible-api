import type { createClient } from "redis"
import { EMBEDDING_DIMENSIONS, EMBEDDING_VECTOR_TYPE } from "./vectorBuffer"

type Client = ReturnType<typeof createClient>

export const EMBEDDING_INDEX = "idx:verseEmbeddings"
export const EMBEDDING_KEY_PREFIX = "embedding:"

const INDEX_BUILD_TIMEOUT_MS = 10 * 60 * 1000

// The part of FT.INFO this codebase reads. The client types the reply loosely,
// so it is asserted once here.
type EmbeddingIndexInfo = {
  indexing: number
  num_docs: number
  hash_indexing_failures: number
  index_definition: { key_type: string }
}

export const getEmbeddingIndexInfo = async (
  client: Client,
): Promise<EmbeddingIndexInfo> =>
  (await client.ft.info(EMBEDDING_INDEX)) as unknown as EmbeddingIndexInfo

// Hashes, not JSON: a vector is stored as its raw float32 bytes (see
// storeChapter). The "key" field is no longer read by queries (the
// verse key comes from the document id); it is still written so a rollback
// works, and stays out of the schema.
export const createEmbeddingIndex = (client: Client) =>
  client.ft.create(
    EMBEDDING_INDEX,
    {
      embedding: {
        type: "VECTOR",
        ALGORITHM: "HNSW",
        TYPE: EMBEDDING_VECTOR_TYPE,
        DIM: EMBEDDING_DIMENSIONS,
        DISTANCE_METRIC: "COSINE",
      },
    },
    { ON: "HASH", PREFIX: EMBEDDING_KEY_PREFIX },
  )

/** The built index lacks stored vectors, as opposed to a check that failed. */
export class EmbeddingShortfallError extends Error {}

// Waits for the index to finish building, then checks that it holds every
// stored vector. HSET succeeds for a vector RediSearch cannot index, so a
// shortfall here is the only sign of one.
export const verifyEmbeddingIndex = async (client: Client): Promise<void> => {
  // SCAN can return a key more than once, so count distinct keys.
  const stored = new Set<string>()
  for await (const keys of client.scanIterator({
    MATCH: `${EMBEDDING_KEY_PREFIX}*`,
    COUNT: 1000,
  })) {
    for (const key of keys) stored.add(key)
  }

  const deadline = Date.now() + INDEX_BUILD_TIMEOUT_MS
  let info = await getEmbeddingIndexInfo(client)
  while (Number(info.indexing) !== 0) {
    if (Date.now() > deadline) {
      throw new Error(`${EMBEDDING_INDEX} did not finish building in time`)
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
    info = await getEmbeddingIndexInfo(client)
  }

  const indexed = Number(info.num_docs)
  const failures = Number(info.hash_indexing_failures)
  if (indexed !== stored.size || failures > 0) {
    throw new EmbeddingShortfallError(
      `${EMBEDDING_INDEX} holds ${indexed} of ${stored.size} vectors (${failures} indexing failures)`,
    )
  }
}

// Whether the index checks out. Retrying chapters cannot repair a vector it
// skipped, so on a shortfall the completion marker is dropped: the next start
// reimports instead of serving a partial index as complete. Any other error
// (Redis unreachable or loading, a slow build) says nothing about the data,
// and dropping the marker would flush and re-embed all of it for nothing.
export const verifyIndexOrInvalidate = async (
  client: Client,
  completeKey: string,
): Promise<boolean> => {
  try {
    await verifyEmbeddingIndex(client)
    return true
  } catch (error) {
    if (error instanceof EmbeddingShortfallError) {
      await client.del(completeKey)
      console.warn(
        `WARNING: the embedding index is incomplete, so the import is not marked complete and the next start will reimport: ${error}`,
      )
    } else {
      console.warn(
        `WARNING: the embedding index could not be checked; semantic search is disabled until the next start checks it again: ${error}`,
      )
    }
    return false
  }
}
