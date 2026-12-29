import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createFakeRedis } from "../testing/fakeRedis"
import { IMPORT_LOCK_KEY, withImportLock } from "./importLock"

const POLL_MS = 1

describe("withImportLock", () => {
  it("runs one import at a time", async () => {
    const fake = createFakeRedis()
    const events: string[] = []
    const run = (name: string) =>
      withImportLock(
        fake.client,
        async () => {
          events.push(`${name} starts`)
          await new Promise((resolve) => setTimeout(resolve, 10))
          events.push(`${name} ends`)
        },
        POLL_MS,
      )

    await Promise.all([run("a"), run("b")])

    assert.deepEqual(events, ["a starts", "a ends", "b starts", "b ends"])
    assert.equal(fake.strings.has(IMPORT_LOCK_KEY), false)
  })

  it("releases the lock when the import fails", async () => {
    const fake = createFakeRedis()

    await assert.rejects(
      withImportLock(fake.client, async () => {
        throw new Error("disk full")
      }),
      /disk full/,
    )

    assert.equal(fake.strings.has(IMPORT_LOCK_KEY), false)
  })

  it("leaves alone a lock another process has taken since", async () => {
    const fake = createFakeRedis()

    await withImportLock(fake.client, async () => {
      fake.strings.set(IMPORT_LOCK_KEY, "another process")
    })

    assert.equal(fake.strings.get(IMPORT_LOCK_KEY), "another process")
  })

  // After a reboot Redis refuses commands until it has read its dump.
  it("waits while Redis loads its data", async () => {
    const fake = createFakeRedis()
    const set = fake.client.set.bind(fake.client)
    let refusals = 3
    Object.assign(fake.client, {
      set: async (...args: Parameters<typeof set>) => {
        if (refusals-- > 0)
          throw new Error("LOADING Redis is loading the dataset in memory")
        return set(...args)
      },
    })

    assert.equal(
      await withImportLock(fake.client, async () => "ran", POLL_MS),
      "ran",
    )
  })

  it("gives up on any other Redis error", async () => {
    const fake = createFakeRedis()
    Object.assign(fake.client, {
      set: async () => {
        throw new Error("NOAUTH Authentication required.")
      },
    })

    await assert.rejects(
      withImportLock(fake.client, async () => {}, POLL_MS),
      /NOAUTH/,
    )
  })
})
