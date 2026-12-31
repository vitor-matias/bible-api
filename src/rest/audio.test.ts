import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { fakeRequest, fakeResponse } from "../testing/fakeExpress"
import {
  loadData,
  makeAudioController,
  makePlanController,
  makePlanDayController,
  type PlanDay,
} from "./audio"

const episode = {
  day: 3,
  title: "Dia 3 - A Arca de Noé",
  url: "https://x/3.m4a",
  start: 56.5,
  end: 280.8,
}
const controller = makeAudioController({ "gen/5": [episode] })

const call = (book: string, chapter: string) => {
  const { res, sent } = fakeResponse()
  controller(fakeRequest({ params: { book, chapter } }), res)
  return sent
}

describe("audio controller", () => {
  it("answers a chapter's episodes", () => {
    assert.deepEqual(call("gen", "5"), {
      status: 200,
      body: { episodes: [episode] },
    })
  })

  it("answers 404 for a chapter no episode reads", () => {
    assert.equal(call("gen", "50").status, 404)
  })

  it("does not answer inherited object keys", () => {
    assert.equal(call("constructor", "x").status, 404)
    assert.equal(call("__proto__", "").status, 404)
  })

  it("loads the committed index", () => {
    const index = loadData().chapters
    assert.ok(Object.keys(index).length > 0)
    for (const [key, episodes] of Object.entries(index)) {
      assert.match(key, /^[0-9a-z]{3}\/\d+$/)
      for (const e of episodes) assert.match(e.url, /^https:\/\/anchor\.fm\//)
    }
  })

  // The next heading was found seconds early, taking the last sentence with
  // it: each reading ends after that sentence, the next one starts after it.
  for (const [day, from, to, heard] of [
    [69, "deu/22", "psa/102", 643.5],
    [277, "est/4", "pro/21", 883.9],
    [306, "wis/8", "pro/25", 730.1],
    [315, "luk/6", "luk/7", 431.5],
  ] as const) {
    it(`keeps ${from}'s last sentence in it on Dia ${day}`, () => {
      const { chapters } = loadData()
      const before = chapters[from]?.find((e) => e.day === day)
      const after = chapters[to]?.find((e) => e.day === day)
      assert.ok(before?.end != null && before.end >= heard)
      assert.ok(after?.start != null && after.start >= before.end)
    })
  }

  it("starts a reading at its heading, not inside it", () => {
    const { chapters } = loadData()
    for (const [day, key, start] of [
      [150, "1ki/8", 57.38],
      [202, "isa/24", 202.73],
      [205, "zep/3", 479.06],
      [321, "luk/23", 286.5],
    ] as const)
      assert.equal(chapters[key]?.find((e) => e.day === day)?.start, start)
  })

  it("starts Maccabees at its heading, not the day's announcement", () => {
    const { days } = loadData()
    let checked = 0
    for (const d of days) {
      const first = d.readings[0]
      if (!first?.bookId.endsWith("ma")) continue
      const { start, verses } = first.episode
      const verseOne = verses?.find(([number]) => number > 0)?.[1]
      assert.ok(start != null && verseOne != null)
      assert.ok(verseOne - start < 8, `Dia ${d.day}`)
      checked++
    }
    assert.ok(checked >= 31)
  })

  it("ends a reading clear of the jingle after it", () => {
    const { chapters } = loadData()
    // The jingle is heard from these seconds on.
    for (const [day, key, jingle] of [
      [269, "zec/4", 599.49],
      [269, "zec/5", 706.48],
    ] as const) {
      const end = chapters[key]?.find((e) => e.day === day)?.end
      assert.ok(end != null && end <= jingle - 0.09, `${key} ${end}`)
    }
  })

  it("starts a heading that opens on «s» before it", () => {
    const { chapters } = loadData()
    // The «s» of «Sabedoria» is heard from these seconds on.
    for (const [day, key, sound] of [
      [303, "wis/1", 351.32],
      [305, "wis/6", 585.58],
      [116, "psa/63", 491.95],
    ] as const) {
      const start = chapters[key]?.find((e) => e.day === day)?.start
      assert.ok(start != null && start <= sound - 0.07, `${key} ${start}`)
      assert.ok(start >= sound - 0.3, `${key} ${start}`)
    }
  })

  it("starts a reading before its heading's first sound, not inside it", () => {
    const { chapters } = loadData()
    // Heard from these seconds on: Génesis 1, Eclesiastes 2, Judite 2,
    // and Eclesiastes 7, which started on the jingle before it.
    for (const [day, key, voice] of [
      [1, "gen/1", 61.35],
      [149, "ecc/2", 689.52],
      [246, "jdt/2", 655.1],
      [151, "ecc/7", 604.1],
    ] as const) {
      const start = chapters[key]?.find((e) => e.day === day)?.start
      assert.ok(start != null && start <= voice - 0.05, `${key} ${start}`)
      assert.ok(start >= voice - 0.3, `${key} ${start}`)
    }
  })

  it("ends no reading past a whole jingle, nor into the next one", () => {
    const { chapters, days } = loadData()
    const end = (key: string, day: number) =>
      chapters[key]?.find((e) => e.day === day)?.end ?? Number.NaN
    assert.ok(end("job/39", 25) < 800.58)
    assert.ok(end("jdt/1", 246) < 649.89)
    assert.ok(end("luk/16", 318) < 1059.66)
    for (const d of days) {
      let before = 0
      for (const { episode } of d.readings) {
        assert.ok(
          episode.start == null || episode.start >= before,
          `Dia ${d.day} ${episode.start}`,
        )
        before = episode.end ?? before
      }
    }
  })

  it("starts the Magnificat at its words, after the reflection", () => {
    const { days } = loadData()
    for (const [day, prayer] of [
      [6, 1169.16],
      [116, 934.9],
    ] as const)
      assert.equal(days.find((d) => d.day === day)?.prayer, prayer)
    for (const d of days)
      if (d.prayer != null) assert.ok(d.prayer > d.reflection)
  })

  // Each ran on into the day's reflection, by up to six minutes.
  it("ends a day's last reading where its text does", () => {
    const { chapters, days } = loadData()
    for (const [day, key, end] of [
      [180, "psa/124", 1158.15],
      [196, "pro/10", 1183.5],
      [269, "pro/20", 869.91],
      [307, "pro/25", 720.35],
    ] as const) {
      const reading = chapters[key]?.find((e) => e.day === day)
      assert.equal(reading?.end, end)
      assert.ok(reading?.verses?.every(([, at]) => at < end))
      assert.equal(days.find((d) => d.day === day)?.reflection, end)
    }
  })

  it("times Mateus 5's first beatitudes as heard on Dia 259", () => {
    const five = loadData().chapters["mat/5"]?.find((e) => e.day === 259)
    const at = new Map(five?.verses)
    assert.deepEqual(
      [4, 5, 6, 8].map((verse) => at.get(verse)),
      [71.27, 74.55, 77.59, 86.82],
    )
  })
})

describe("plan controllers", () => {
  const day: PlanDay = {
    day: 6,
    title: "Confiança no Senhor",
    theme: "Confiança no Senhor",
    priest: "Padre Miguel Vasconcelos",
    url: "https://anchor.fm/s/x/6.m4a",
    duration: 1275,
    readings: [
      {
        bookId: "pro",
        bookName: "Provérbios",
        chapter: 1,
        range: [1, 7],
        episode: { ...episode, day: 6, range: [1, 7], verses: [[1, 60]] },
      },
    ],
    reflection: 400,
  }
  const intro: PlanDay = { ...day, day: 6.5, readings: [], reflection: 0 }
  const send = (
    controller: (
      req: ReturnType<typeof fakeRequest>,
      res: ReturnType<typeof fakeResponse>["res"],
    ) => unknown,
    params: Record<string, string> = {},
  ) => {
    const { res, sent } = fakeResponse()
    controller(fakeRequest({ params }), res)
    return sent
  }

  it("lists every day without its verse timings", () => {
    const { body } = send(makePlanController([day, intro])) as {
      body: { days: PlanDay[] }
    }
    assert.equal(body.days.length, 2)
    assert.equal(body.days[0].readings[0].episode.verses, undefined)
    assert.deepEqual(body.days[0].readings[0].range, [1, 7])
  })

  it("answers one day in full, an introduction by its half day", () => {
    const controller = makePlanDayController([day, intro])
    assert.deepEqual(send(controller, { day: "6" }).body, day)
    assert.equal((send(controller, { day: "6.5" }).body as PlanDay).day, 6.5)
    assert.equal(send(controller, { day: "7" }).status, 404)
  })

  it("carries every episode's speakers, on the day and on its chapters", () => {
    const { chapters, days } = loadData()
    for (const d of days) {
      assert.equal(d.speakers?.[0].name, "Francisco Mendes", `Dia ${d.day}`)
      for (const { instagram } of d.speakers ?? [])
        assert.ok(instagram === undefined || /^[\w.]+$/.test(instagram))
      assert.ok((d.speakers?.length ?? 0) > 1, `Dia ${d.day}`)
      for (const { episode } of d.readings)
        assert.deepEqual(episode.speakers, d.speakers)
    }
    for (const episodes of Object.values(chapters))
      for (const episode of episodes) assert.ok(episode.speakers?.length)
  })

  it("loads the committed plan, in order", () => {
    const days = loadData().days
    assert.ok(days.length > 0)
    assert.deepEqual(
      days.map((d) => d.day),
      [...days.map((d) => d.day)].sort((a, b) => a - b),
    )
  })
})
