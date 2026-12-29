import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"
import { createFakeRedis } from "../testing/fakeRedis"
import { IMPORT_LOCK_KEY, LOCK_TTL_SECONDS, withImportLock } from "./importLock"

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

  describe("renewing during a long import", () => {
    // Runs an import that `during` interferes with, up to its first renewal.
    const renewedAfter = async (
      t: TestContext,
      during: (strings: Map<string, string>) => void,
    ) => {
      t.mock.timers.enable({ apis: ["setInterval"] })
      const fake = createFakeRedis()
      const expire = t.mock.method(fake.client, "expire")
      let own: string | undefined
      let after: string | undefined
      await withImportLock(fake.client, async () => {
        own = fake.strings.get(IMPORT_LOCK_KEY)
        during(fake.strings)
        t.mock.timers.tick(LOCK_TTL_SECONDS * 1000 - 1)
        await new Promise((resolve) => setImmediate(resolve))
        after = fake.strings.get(IMPORT_LOCK_KEY)
      })
      return { own, after, extended: expire.mock.callCount() > 0 }
    }

    it("extends its own lock", async (t) => {
      const { own, after, extended } = await renewedAfter(t, () => {})
      assert.deepEqual([after, extended], [own, true])
    })

    // Redis may evict a key with an expiry when it runs short of memory.
    it("takes back a lock that is gone", async (t) => {
      const { own, after } = await renewedAfter(t, (strings) =>
        strings.delete(IMPORT_LOCK_KEY),
      )
      assert.equal(after, own)
    })

    it("never overwrites another process's lock", async (t) => {
      const warn = t.mock.method(console, "warn", () => {})
      const { after } = await renewedAfter(t, (strings) =>
        strings.set(IMPORT_LOCK_KEY, "another process"),
      )
      assert.equal(after, "another process")
      assert.match(String(warn.mock.calls[0].arguments[0]), /another process/)
    })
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
