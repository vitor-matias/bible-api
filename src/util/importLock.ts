import { randomUUID } from "node:crypto"
import type { createClient } from "redis"

type Client = ReturnType<typeof createClient>

export const IMPORT_LOCK_KEY = "importLock"
// A process that dies holding the lock blocks the next start this long.
export const LOCK_TTL_SECONDS = 60
const RENEW_MS = 20_000

/**
 * Runs `task` while no other process on this Redis runs one: two imports at
 * once would list every book twice. Waits for the lock, and for a Redis still
 * reading its dump after a reboot, which refuses commands with LOADING.
 */
export const withImportLock = async <T>(
  client: Client,
  task: () => Promise<T>,
  pollMs = 1000,
): Promise<T> => {
  const token = randomUUID()
  const expiration = { type: "EX", value: LOCK_TTL_SECONDS } as const

  let reported = ""
  for (;;) {
    let obstacle = "another process is importing"
    try {
      const options = { condition: "NX", expiration } as const
      if (await client.set(IMPORT_LOCK_KEY, token, options)) break // NOSONAR
    } catch (error) {
      if (!/\bLOADING\b/.test(String(error))) throw error
      obstacle = "Redis is loading its data"
    }
    if (obstacle !== reported) console.info(`Import waiting: ${obstacle}.`)
    reported = obstacle
    await new Promise((resolve) => setTimeout(resolve, pollMs)) // NOSONAR
  }

  const renewal = setInterval(() => {
    client
      .set(IMPORT_LOCK_KEY, token, { expiration })
      .catch((error) => console.warn(`Import lock not renewed: ${error}`))
  }, RENEW_MS)
  try {
    return await task()
  } finally {
    clearInterval(renewal)
    // Best-effort: it expires by itself, and must not hide the task's error.
    try {
      if ((await client.get(IMPORT_LOCK_KEY)) === token)
        await client.del(IMPORT_LOCK_KEY)
    } catch (error) {
      console.warn(`Import lock not released: ${error}`)
    }
  }
}
