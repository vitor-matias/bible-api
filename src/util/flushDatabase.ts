import { createClient } from "redis"
import { createEmbeddingIndex } from "./embeddingIndex"
import { IMPORT_LOCK_KEY, LOCK_TTL_SECONDS } from "./importLock"

export const flushDatabase = async () => {
  const client = createClient({ url: process.env.DB_URL })
  client.on("error", (err) => console.error(`Redis client error: ${err}`))
  await client.connect()
  try {
    // flushDb only clears the current logical DB, unlike flushAll which wipes
    // every DB on the (possibly shared) Redis instance. The import's own lock
    // is put back in the same step, or another process could take it.
    const lock = await client.get(IMPORT_LOCK_KEY)
    const flush = client.multi().flushDb()
    if (lock) {
      flush.set(IMPORT_LOCK_KEY, lock, {
        expiration: { type: "EX", value: LOCK_TTL_SECONDS },
      })
    }
    await flush.exec()

    await client.ft.create(
      "idx:verseText",
      {
        "$.text[*].text": {
          type: "TEXT",
          AS: "text",
        },
        "$.text[*].normalizedText": {
          type: "TEXT",
          AS: "normalizedText",
        },
        "$.searchId": {
          type: "TEXT",
          AS: "searchId",
        },
        "$.number": {
          type: "NUMERIC",
          AS: "number",
        },
      },
      {
        ON: "JSON",
        PREFIX: "verse:",
        LANGUAGE: "Portuguese",
        // The default list is English whatever the language, and drops "a",
        // "as" and "no": a phrase holding one matched nothing.
        STOPWORDS: [],
      },
    )

    await createEmbeddingIndex(client)
  } finally {
    await client.quit()
  }
}
