// Maps the +365 podcast (EJNS Portugal, a Bible-in-a-year reading) onto
// chapters: which episode reads a chapter, and where in it the reading starts.
// Episodes are only streamed from the podcast's own host, never stored here.

export type BookName = { id: string; shortName: string; chapterCount: number }
/** A chapter read, or only `verses` [first, last] of it (Provérbios 1:1-7). */
export type Reading = {
  bookId: string
  chapter: number
  verses?: [number, number]
}
/** A stretch of the transcript; `end` is known for Whisper's own segments. */
export type Segment = { start: number; end?: number; text: string }

export const normalize = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()

// How the descriptions and the readers name a book besides its short name.
const ALIASES: Record<string, string[]> = {
  psa: ["salmo"],
  job: ["jo"],
  act: ["atos"],
  oba: ["obadias"],
  est: ["esther"],
  // How Whisper mishears headings, again and again: "Ozeias 10", "Jusué 5".
  hos: ["ozeias", "edeias", "euseias"],
  jos: ["jusue"],
  // "Ben-Sirah 7", "Enesirá 37", "Bene cerá cinco", "Bênisirá 36".
  sir: [
    "benesira",
    "ben sira",
    "ben sirah",
    "enesira",
    "bene cera",
    "pensira",
    "benisira",
    "ben se se ira",
  ],
  exo: ["a exodo", "a isodo", "autodo", "eis o do"],
  deu: ["patinomio"],
  zec: ["ascarias"],
  tob: ["tubite"],
  nam: ["naume"],
  hab: ["abacuque"],
  bar: ["baruch"],
}

// Readers say "2º Livro dos Reis 25" or "Segundo o livro das Crónicas, 36"
// for what the books list calls "2 Reis" and "2 Crónicas"; letters likewise,
// "Primeira Carta aos Tessalonicenses 1", "Carta de São Tiago 1".
const ORDINALS = /^(primeir|segund|terceir)[oa]\b/
const asShortName = (said: string): string =>
  said
    .replace(ORDINALS, (_, stem: string) =>
      String(["primeir", "segund", "terceir"].indexOf(stem) + 1),
    )
    .replace(/^(\d )?(?:o )?livro d[aeo]s? /, "$1")
    .replace(/^(\d )?carta (?:(?:de|a|ao|aos) )?(?:sao )?/, "$1")

// Whisper now and then writes a heading's number as a numeral ("Jó I",
// "Ben Sirá XX") or in words ("Bene cerá cinco").
const ROMAN: Record<string, number> = { i: 1, v: 5, x: 10, l: 50 }
const romanValue = (numeral: string): number => {
  let value = 0
  for (let i = 0; i < numeral.length; i++) {
    const here = ROMAN[numeral[i]]
    const next = ROMAN[numeral[i + 1]] ?? 0
    value += here < next ? -here : here
  }
  return value
}
const NUMBER_WORDS = [
  "um",
  "dois",
  "tres",
  "quatro",
  "cinco",
  "seis",
  "sete",
  "oito",
  "nove",
  "dez",
]
export const arabicTail = (said: string): string =>
  said
    .replace(/ ([ivxl]+)$/, (_, numeral: string) => ` ${romanValue(numeral)}`)
    .replace(/ ([a-z]+)$/, (whole, word: string) => {
      const value = NUMBER_WORDS.indexOf(word) + 1
      return value ? ` ${value}` : whole
    })

const namesOf = (book: BookName) => [
  normalize(book.shortName),
  ...(ALIASES[book.id] ?? []),
]

const findBook = (name: string, books: BookName[]) => {
  const wanted = normalize(name)
  return books.find((book) => namesOf(book).includes(wanted))
}

// "5", "10–11", "26:27-28", "22:39–24:50", "20–22:38": the chapters read.
/** A part read to the chapter's end ("22:39–24:50"'s Lucas 22): its last verse. */
export const OPEN_END = 999

const readingsOf = (numbers: string, book: BookName): Reading[] => {
  const match = /^(\d+)(?::(\d+))?(?:\s*[–-]\s*(\d+)(?::(\d+))?)?/.exec(numbers)
  if (!match)
    return book.chapterCount === 1 ? [{ bookId: book.id, chapter: 1 }] : []
  const first = Number(match[1])
  // A second number is a verse when the first had one and it has none.
  const inOne =
    match[3] === undefined || (match[2] !== undefined && match[4] === undefined)
  if (inOne && match[2] !== undefined) {
    // "1:1-7" (or "3:5"): part of one chapter, those verses.
    const from = Number(match[2])
    const to = match[3] === undefined ? from : Number(match[3])
    return [{ bookId: book.id, chapter: first, verses: [from, to] }]
  }
  const last = inOne ? first : Number(match[3])
  const readings: Reading[] = []
  for (let c = first; c <= Math.min(last, book.chapterCount); c++) {
    // "22:39–24:50", "20–22:38": the ends read in part. An open end runs to
    // the chapter's last verse (OPEN_END, capped once its verses are known).
    const from = c === first && match[2] !== undefined ? Number(match[2]) : 1
    const to =
      c === last && match[4] !== undefined ? Number(match[4]) : OPEN_END
    readings.push(
      from === 1 && to === OPEN_END
        ? { bookId: book.id, chapter: c }
        : { bookId: book.id, chapter: c, verses: [from, to] },
    )
  }
  return readings
}

/** Up to the first full stop that ends a sentence, not a "3.5" in a number. */
const untilSentenceEnd = (text: string): string => {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "." && !/\d/.test(text[i + 1] ?? ""))
      return text.slice(0, i)
  }
  return text
}

/**
 * The readings an episode description announces, e.g. "Hoje vamos ler
 * Génesis 37; Job 27–28; Provérbios 3:25-27." Parts it cannot place are
 * returned in `unparsed`, so the caller can report them instead of guessing.
 */
/** The sentence that lists the day's readings, without what leads to it. */
const announcementOf = (description: string): string | null => {
  // Tags out, whitespace in one run: what follows reads plain text. Each
  // pattern here is linear, so a hostile description can't stall the parse.
  const text = description.replace(/<[^<>]*>/g, " ").replace(/\s+/g, " ")
  // "Hoje vamos ler …", or "Hoje lemos: …" (as from Dia 28).
  const after = /vamos (?:ler|ouvir)|\blemos\b/.exec(text)
  if (!after) return null
  return untilSentenceEnd(
    text.slice(after.index + after[0].length).replace(/^[ :]+/, ""),
  )
}

export const parseReadings = (
  description: string,
  books: BookName[],
): { readings: Reading[]; unparsed: string[] } => {
  const announced = announcementOf(description)
  const readings: Reading[] = []
  const unparsed: string[] = []
  if (announced === null) return { readings, unparsed }

  let book: BookName | undefined
  for (const raw of announced.split(/;|,| e /)) {
    const part = raw.trim().replace(/^(?:o|a|os|as)\s+/i, "")
    // Ester's Greek additions are lettered (Ester 5, D, 6–7) and have no
    // chapter number here.
    if (part === "" || /^[A-F]$/.test(part)) continue
    // "1 Samuel 21-22": the name runs to the first digit after any "1 ".
    const prefix = /^[1-3] ?/.exec(part)?.[0] ?? ""
    const digit = part.slice(prefix.length).search(/\d/)
    const split = digit < 0 ? part.length : prefix.length + digit
    const namedBook = findBook(part.slice(0, split).trim(), books)
    if (namedBook) book = namedBook
    const numbers = namedBook ? part.slice(split) : part
    const found =
      book && /^\d|^$/.test(numbers) ? readingsOf(numbers, book) : []
    if (!book || found.length === 0) {
      unparsed.push(part)
      continue
    }
    readings.push(...found)
  }
  return { readings, unparsed }
}

/**
 * Where each reading starts in the episode. The readers announce every
 * chapter on its own ("Génesis 5", "Salmo 136") before reading it, so the
 * start is the transcript segment that opens with that heading. Headings are
 * looked for in reading order, each after the last one found, so the priest's
 * commentary, which follows the readings, cannot claim one.
 */
export const findChapterStarts = (
  segments: Segment[],
  readings: Reading[],
  books: BookName[],
): (number | undefined)[] => {
  // What a reading's heading can be heard as; `strict`, its name and number
  // alone and nothing else: not the shorter forms Whisper sometimes leaves,
  // nor the day's announcement listing it ("Provérbios 3, 28 a 32").
  const headingOf = ({ bookId, chapter, verses }: Reading, strict = false) => {
    const book = books.find((b) => b.id === bookId)
    if (!book) return () => false
    const headings = namesOf(book).map((name) => `${name} ${chapter}`)
    if (strict) return (said: string) => headings.includes(said)
    // Read in part, its verses alone can be all Whisper keeps of the heading
    // ("Provérbios 1, 1 a 7" heard as "1 a 7").
    const range = verses && `${verses[0]} a ${verses[1]}`
    // A book of one chapter is named without its number: "Judas".
    const alone = book.chapterCount === 1 ? namesOf(book) : []
    return (said: string, announcing = false) =>
      (!announcing && alone.includes(said)) ||
      headings.some(
        (h) =>
          said === h ||
          // Not the day's announcement listing it: "Jó 29 e 30", "3, 28 a 32".
          (said.startsWith(`${h} `) && !/^ [ea] \d/.test(said.slice(h.length))),
      ) ||
      said === range ||
      // The book's name dropped, the number alone: "41".
      said === String(chapter)
  }
  // A heading can straddle segments: "Levítico" | "24", "Cântico" |
  // "dos Cânticos" | "8".
  const heardAt = (i: number) =>
    [1, 2, 3].map((size) =>
      arabicTail(
        asShortName(
          normalize(
            segments
              .slice(i, i + size)
              .map((s) => s.text)
              .join(" "),
          ),
        ),
      ),
    )
  // Where the sentence announcing the day's readings begins and closes: a
  // book's bare name within it is no heading.
  const announced = segments.findIndex((s) =>
    /vamos (?:ler|ouvir)|\blemos\b/.test(normalize(s.text)),
  )
  const closes =
    announced < 0
      ? -1
      : segments.findIndex(
          (s, i) => i >= announced && s.text.trim().endsWith("."),
        )
  let cursor = 0
  const starts = readings.map((reading, index) => {
    const heading = headingOf(reading)
    // The next reading's own heading alone: a later one's can be part of the
    // day's announcement (Dia 65: "…Deuteronómio 15 e 16," | "Salmo 97").
    const next = readings[index + 1]
    const later = next ? [headingOf(next, true)] : []
    for (let i = cursor; i < segments.length; i++) {
      const joined = heardAt(i)
      if (joined.some((said) => heading(said, i <= closes))) {
        cursor = i + 1
        return segments[i].start
      }
      // The next reading's heading first: this one wasn't heard. Looking on
      // took a mention in the commentary for it (Dia 262: "capítulo 16"),
      // and every reading after it with it.
      // Only past a heading already found: before the first, the day's
      // announcement can name the next reading on its own ("Salmo 97.").
      if (cursor > 0 && later.some((next) => joined.some((said) => next(said))))
        return undefined
    }
    return undefined
  })
  // The first chapter is often read without its heading, straight after the
  // sentence that announces the day's readings.
  if (starts[0] === undefined) {
    const first = announced < 0 || closes < 0 ? undefined : segments[closes + 1]
    const next = starts.find((s) => s !== undefined)
    if (first && (next === undefined || first.start < next))
      starts[0] = first.start
  }
  return starts
}

const REPEAT_GAP = 30

/**
 * Where a chapter read without its heading starts: the first segment, from
 * `from` and before `to`, that says its first verse's opening words.
 */
export const findChapterOpening = (
  segments: Segment[],
  from: number,
  to: number | undefined,
  firstVerse: string,
): number | undefined => {
  const words = normalize(firstVerse).split(" ").filter(Boolean)
  const within = segments.filter(
    (s) => s.start >= from && (to === undefined || s.start < to),
  )
  let joined = ""
  const at = within.map((segment) => {
    const offset = joined.length
    joined += ` ${normalize(segment.text)}`
    return offset
  })
  joined += " "
  // Then the words after a misheard first one ("Jusué estava velho").
  const openings = [words.slice(0, 5), words.slice(0, 4), words.slice(1, 5)]
  for (const opening of openings) {
    if (opening.length < 4) continue
    const found = joined.indexOf(` ${opening.join(" ")} `)
    if (found < 0) continue
    return within[at.filter((offset) => offset <= found).length - 1].start
  }
  return undefined
}

// Psalm 119's stanzas are headed by a Hebrew letter, which the text puts at
// the end of the verse before ("… instruções! \n Het").
const STANZA_LETTERS = new Set(
  "Alef Bet Guimel Dalet He Vau Zain Het Tet Yod Caf Lamed Mem Nun Samec Ain Phe Sadé Qof Resh Shin Tau".split(
    " ",
  ),
)
/**
 * When a chapter's verse 0 is a stanza's letter (Salmo 119's «Alef»), the
 * time it's said between the heading and verse 1 (`from`, `to`): it has no
 * time of its own, so a part's skip past the verses named ("1 a 56") went
 * on through it to verse 1. Whisper writes it its own way («Aleph»): the
 * first three letters match.
 */
export const stanzaLetterAt = (
  words: { start: number; text: string }[],
  verseZero: string,
  from: number,
  to: number,
): number | undefined => {
  const letter = verseZero.replace(/\u200b/g, "").trim()
  if (!STANZA_LETTERS.has(letter)) return undefined
  const stem = normalize(letter).slice(0, 3)
  return words.find(
    (word) =>
      word.start > from &&
      word.start < to &&
      normalize(word.text).replace(/ /g, "").startsWith(stem),
  )?.start
}

const withoutStanzaLetter = (verse: string): string => {
  const lines = verse.trimEnd().split("\n")
  const last = lines.at(-1)?.trim() ?? ""
  return lines.length > 1 && STANZA_LETTERS.has(last)
    ? lines.slice(0, -1).join("\n")
    : verse
}

/**
 * Where a chapter's reading ends: the last transcript segment, after its
 * start and before the next chapter's, that says the closing words of its
 * last verse. Failing that (Whisper wrote a number as digits, say), the next
 * chapter's start; a last reading with neither stays unknown.
 */
export const findChapterEnd = (
  segments: Segment[],
  start: number,
  nextStart: number | undefined,
  lastVerse: string,
  // The next start is the very next chapter's, not one after a chapter that
  // couldn't be placed.
  nextFollows = true,
): number | undefined => {
  const words = normalize(withoutStanzaLetter(lastVerse))
    .split(" ")
    .filter(Boolean)
    // Whisper writes "Amém" for the text's "Ámen".
    .map((word) => (word === "amen" ? "amem" : word))
  const within = segments.filter(
    (s) => s.start >= start && (nextStart === undefined || s.start < nextStart),
  )
  // Joined, as the closing words can straddle two segments ("… o Senhor" |
  // "Aleluia"); each segment's place in the join finds who said the last word.
  let joined = ""
  const at = within.map((segment) => {
    const offset = joined.length
    joined += ` ${normalize(segment.text)}`
    return offset
  })
  joined += " "
  // The closing words, then those before a misheard last word ("Aarão" said
  // as "Arão").
  const phrases = [
    words.slice(-3),
    words.slice(-2),
    words.slice(-4, -1),
    words.slice(-3, -1),
  ].filter((phrase) => phrase.length >= 2)
  for (const phrase of phrases) {
    const said = ` ${phrase.join(" ")} `
    const found = joined.lastIndexOf(said)
    if (found < 0) continue
    const lastWord = found + said.length - 2
    // Offsets ascend, so the ones up to the last word end at its segment.
    const index = at.filter((offset) => offset <= lastWord).length - 1
    const segment = within[index]
    const next = segments[segments.indexOf(segment) + 1]
    const end = segment.end ?? next?.start ?? segment.start
    // Chapters follow within seconds: so far before the next one, the closing
    // words were said earlier in the chapter too, and not heard at its end.
    if (nextFollows && nextStart !== undefined && nextStart - end > REPEAT_GAP)
      break
    return end
  }
  return nextStart
}

/**
 * A run over some days laid over the plan before it: those days, and their
 * chapters' timings, replaced; every other day kept as it was.
 */
export const mergePlan = <
  Day extends { day: number },
  Timing extends { day: number },
>(
  before: { chapters: Record<string, Timing[]>; days: Day[] },
  run: { chapters: Record<string, Timing[]>; days: Day[] },
): { chapters: Record<string, Timing[]>; days: Day[] } => {
  const redone = new Set(run.days.map((day) => day.day))
  const chapters: Record<string, Timing[]> = {}
  // In the order they were, so a run over a day changes only its lines.
  for (const [key, entries] of Object.entries(before.chapters)) {
    chapters[key] = entries.filter((entry) => !redone.has(entry.day))
  }
  // Only days that finished: one that failed partway keeps its old timings.
  for (const [key, entries] of Object.entries(run.chapters)) {
    const done = entries.filter((entry) => redone.has(entry.day))
    chapters[key] = [...(chapters[key] ?? []), ...done]
  }
  for (const [key, entries] of Object.entries(chapters)) {
    if (entries.length === 0) delete chapters[key]
  }
  return {
    chapters,
    days: [...before.days.filter((day) => !redone.has(day.day)), ...run.days],
  }
}

/**
 * Whether Whisper dropped words in a reading: a segment over 10 s with
 * fewer than 1.3 words a second, where reading runs at about 2.5 (Marcos
 * 1:1-4, 24 s heard as 16 words). Names read slowly can look so too.
 */
export const losesWords = (
  segments: Segment[],
  start: number,
  end: number,
): boolean =>
  segments.some(
    (segment) =>
      segment.end !== undefined &&
      segment.start >= start - 0.6 &&
      segment.end <= end + 0.5 &&
      segment.end - segment.start > 10 &&
      segment.text.trim().split(/\s+/).length / (segment.end - segment.start) <
        1.3,
  )

/**
 * Verse 1 moved past the pause after a heading Whisper didn't hear on its
 * own («Marcos 16», «Êxodo 1»): placed from the heading, it was underlined
 * while the chapter was named. The heading is the sound before the first
 * pause of 0.4 s or more that starts within 3 s; verse 1 ends up 0.1 s
 * before that pause ends, if it was earlier and verse 2 is later still.
 */
// How far after the voice a verse's time may be and still be its first word's,
// and how far before the voice it starts then.
const LATE_REACH = 0.4
const LEAD = 0.1

/**
 * Each verse timed just after a pause ends, moved just before it: Whisper's
 * and the aligner's times fall about 0.1 s into the first syllable, which
 * playing from the verse cut («(Ha)dad», «(An)tíoco»). Never back to the
 * verse before.
 */
export const beforeVoice = (
  verses: [number, number][],
  pauses: [number, number][],
): [number, number][] => {
  let last = 0
  return verses.map(([number, time]) => {
    const pause = pauses.filter(([, to]) => to <= time).at(-1)
    let at = time
    if (pause && time - pause[1] <= LATE_REACH) {
      const early = Math.max(pause[0], pause[1] - LEAD)
      const rounded = Math.round(early * 100) / 100
      if (rounded > last) at = rounded
    }
    last = at
    return [number, at]
  })
}

export const pastHeadingPause = (
  verses: [number, number][],
  start: number,
  pauses: [number, number][],
): [number, number][] => {
  const pause = pauses.find(([from]) => from > start + 0.5 && from <= start + 3)
  const [first, second] = verses
  if (!pause || !first) return verses
  const after = Math.round((pause[1] - 0.1) * 100) / 100
  if (first[1] >= pause[1] - 0.3 || (second && after >= second[1])) {
    return verses
  }
  return [[first[0], after], ...verses.slice(1)]
}

/**
 * Where a chapter's reading begins after its heading: the segment after the
 * one that is just the heading («Marcos 1», starting at `start`), whose time
 * Whisper keeps even when it loses the words that follow (Marcos 1:1-3).
 * `start` when the heading runs on into the text.
 */
export const findReadingStart = (
  segments: Segment[],
  start: number,
  chapter: number,
): number => {
  const index = segments.findIndex(
    (segment) => Math.abs(segment.start - start) < 1,
  )
  const heading = segments[index]
  const next = segments[index + 1]
  const words = heading ? normalize(heading.text).split(" ") : []
  return next && words.length <= 3 && words.at(-1) === String(chapter)
    ? next.start
    : start
}

/**
 * Where a heading's chapter name is said, when the day's verses follow it
 * ("Provérbios 3, 1 a 4"): from just before the book's name to just before
 * the first verse's number. Found from the first verse back: the chapter's
 * number with a name before it and a number after. The segment the heading
 * starts in can begin seconds earlier (the reading before, the jingle) or,
 * heard as "1 a 7", after the name: so not from it. Undefined when the
 * heading names no verses or isn't in the words.
 */
export const findTitle = (
  words: { start: number; text: string }[],
  start: number,
  firstVerse: number,
  chapter: number,
): { start: number; end: number } | undefined => {
  const heading = words.filter(
    (word) => word.start >= start - 8 && word.start < firstVerse,
  )
  const isNumber = (word?: { text: string }) =>
    !!word && /^\d+$/.test(normalize(word.text))
  for (let i = heading.length - 2; i > 0; i--) {
    const [name, number, next] = heading.slice(i - 1, i + 2)
    if (
      normalize(number.text) !== String(chapter) ||
      isNumber(name) ||
      !isNumber(next)
    ) {
      continue
    }
    const round = (seconds: number) => Math.round(seconds * 100) / 100
    // A numbered book's name begins with its number: «2 Reis».
    const before = heading[i - 2]
    const first =
      before && /^[123]$/.test(normalize(before.text)) ? before : name
    // A word's time marks a moment into it: a breath before each.
    return {
      start: round(first.start - 0.35),
      end: round(Math.max(number.start + 0.3, next.start - 0.15)),
    }
  }
  return undefined
}

/**
 * How far back a start may move to where the voice comes in, seconds: the
 * first word comes 0.1-0.5 s before Whisper times it (Zacarias 4: 0.38 s).
 * Further back is the silence before a short jingle (Dia 191: 1 s of it
 * before «Segundo Livro das Crónicas»), not before the voice.
 */
/**
 * Where a reading's heading begins when it was said just before `start`
 * (within `reach` seconds), as the last words heard: the start placed from
 * its first verse, past a heading said mid-segment («… Zacarias 12»).
 */
export const headingBefore = (
  words: { start: number; text: string }[],
  start: number,
  { bookId, chapter }: Reading,
  books: BookName[],
  reach = 4,
): number | undefined => {
  const book = books.find((b) => b.id === bookId)
  if (!book) return undefined
  const headings = namesOf(book).map((name) => `${name} ${chapter}`)
  const near = words.filter(
    (word) => word.start >= start - reach && word.start < start,
  )
  // Or straddling the start, its number just after: «Daniel ‖ 11».
  const after = words
    .filter((word) => word.start >= start && word.start < start + 1.5)
    .slice(0, 2)
  // The longest run of last words that is the heading: «Segundo Livro dos Reis 17».
  for (let i = Math.max(0, near.length - 6); i < near.length; i++) {
    for (let j = 0; j <= after.length; j++) {
      const said = arabicTail(
        asShortName(
          normalize(
            [...near.slice(i), ...after.slice(0, j)]
              .map((word) => word.text)
              .join(" "),
          ),
        ),
      )
      // Said together: a first syllable timed seconds early («G… énesis 30»)
      // would take the start back into the jingle.
      const run = [...near.slice(i), ...after.slice(0, j)]
      const together = run.every(
        (word, k) => k === 0 || word.start - run[k - 1].start < 2.5,
      )
      if (together && headings.includes(said)) return near[i].start
    }
  }
  return undefined
}

/**
 * When a reading's heading is first heard, at or after `start` (within
 * `reach` s): a heading's segment can begin seconds before the name is said
 * (Dia 67: «Deuteronómio» from 630.4, said at 635.5, the jingle between).
 */
export const headingAfter = (
  words: { start: number; text: string }[],
  start: number,
  { bookId, chapter }: Reading,
  books: BookName[],
  reach = 8,
): number | undefined => {
  const book = books.find((b) => b.id === bookId)
  if (!book) return undefined
  const headings = namesOf(book).map((name) => `${name} ${chapter}`)
  const near = words.filter(
    (word) => word.start >= start - 0.05 && word.start < start + reach,
  )
  for (let i = 0; i < near.length; i++) {
    for (let j = i + 1; j <= Math.min(near.length, i + 6); j++) {
      const run = near.slice(i, j)
      const together = run.every(
        (word, k) => k === 0 || word.start - run[k - 1].start < 2.5,
      )
      if (!together) break
      const said = arabicTail(
        asShortName(normalize(run.map((word) => word.text).join(" "))),
      )
      if (headings.includes(said)) return near[i].start
    }
  }
  return undefined
}

/**
 * The middle of the longest quiet stretch (20 dB under the loudest, 80 ms
 * at least) in `levels` (dB per `frame` s from `from`): the pause between
 * two words, a skip's safe place to begin. `fallback` when there's none.
 */
export const quietMiddle = (
  levels: number[],
  frame: number,
  from: number,
  fallback: number,
): number => {
  if (!levels.length) return fallback
  const quiet = Math.max(...levels) - 20
  let best: [number, number] | undefined
  let runStart = -1
  for (let i = 0; i <= levels.length; i++) {
    if (i < levels.length && levels[i] < quiet) {
      if (runStart < 0) runStart = i
      continue
    }
    if (runStart >= 0 && (!best || i - runStart > best[1] - best[0]))
      best = [runStart, i]
    runStart = -1
  }
  if (!best || (best[1] - best[0]) * frame < 0.08) return fallback
  return Math.round((from + ((best[0] + best[1]) / 2) * frame) * 100) / 100
}

export const ONSET_REACH = 0.5

/**
 * Where the voice comes in, at or before a reading's start: Whisper times
 * the first word after the jingle late («Zacarias 4» heard as «carias
 * quatro», 0.4 s in). `levels` are dB over `frame`-second frames from
 * `from` to just after `at`. The voice's level is the loudest within 0.2 s
 * of `at`; going back from `at`, the first 80 ms in a row 20 dB below it is
 * the gap before the voice, which comes in where that gap ends. Shorter
 * dips are inside a word (the «c» of «Zacarias» is 40 ms of silence). `at`
 * itself when there is no gap within ONSET_REACH (the voice over the
 * jingle, or straight on from the reading before).
 */
export const voiceOnset = (
  levels: number[],
  frame: number,
  from: number,
  at: number,
): number => {
  const index = (time: number) => Math.round((time - from) / frame)
  const near = levels.slice(Math.max(0, index(at) - 2), index(at + 0.2) + 1)
  if (!near.length) return at
  const voice = Math.max(...near)
  const gap = Math.max(1, Math.round(0.08 / frame))
  const reach = Math.max(0, index(at - ONSET_REACH))
  let quiet = 0
  for (let i = Math.min(index(at), levels.length - 1); i >= reach; i--) {
    quiet = levels[i] <= voice - 20 ? quiet + 1 : 0
    if (quiet === gap) {
      // Never later than Whisper's time: a frame's end can round past it.
      const end = from + (i + gap) * frame
      return Math.min(at, Math.round(end * 100) / 100)
    }
  }
  return at
}

/**
 * Where the voice comes in after a start that lies in silence: the heading's
 * segment can begin seconds before it is said (Génesis 16 on Dia 8 started
 * on the jingle's fading tail, then 4.6 s of silence before «Génesis 16»).
 * `levels` are dB over `frame`-second frames from `at`. Moved when the first
 * 0.3 s after `at` are silent (under -50 dB), or when a silence of 2.5 s or
 * more (under -55 dB) begins within 3 s of it: past the jingle's tail too,
 * but not past a heading's own pause before verse 1, which is shorter. Then
 * to 50 ms before the first frame over -45 dB after that silence; not at
 * all if that is past `until`: the first word heard after `at`, or verse 1.
 * A heading before a long pause («Êxodo 19», then 3 s) is that first word.
 */
export const voiceAfterSilence = (
  levels: number[],
  frame: number,
  at: number,
  until: number,
): number => {
  const count = (seconds: number) => Math.max(1, Math.round(seconds / frame))
  let silent = -1
  if (
    levels.length >= count(0.3) &&
    levels.slice(0, count(0.3)).every((db) => db <= -50)
  ) {
    silent = 0
  } else {
    const long = count(2.5)
    for (let i = 0; i <= Math.min(count(3), levels.length - long); i++) {
      if (levels.slice(i, i + long).every((db) => db <= -55)) {
        silent = i
        break
      }
    }
  }
  if (silent < 0) return at
  const voice = levels.findIndex((db, i) => i >= silent && db > -45)
  if (voice < 0) return at
  const moved = Math.round((at + voice * frame - 0.05) * 100) / 100
  return moved > until ? at : Math.max(at, moved)
}

/**
 * The Magnificat's lines as Whisper hears them, to find it however it splits
 * them: each line's phrases, any of which is that line.
 */
const MAGNIFICAT = [
  ["minha alma glorifica", "glorifica o senhor"],
  ["meu espirito se alegra", "se alegra em deus"],
  ["olhos na humildade"],
  ["fez em mim maravilhas"],
  ["santo e o seu nome"],
  ["sua misericordia se estende", "de geracao em geracao"],
  ["manifestou o poder"],
  ["dispersou os soberbos"],
  ["derrubou os poderosos"],
  ["exaltou os humildes"],
  ["encheu de bens"],
  ["maos vazias"],
  ["acolheu a israel"],
]

/** The lead a start keeps before its first sound, and the most it is moved. */
const SIBILANT_LEAD = 0.1
const SIBILANT_REACH = 0.6

/**
 * A start drawn back before the «s» its heading opens on («Sabedoria»,
 * «Salmo»): too quiet for the level that finds the voice, it left the start on
 * the vowel after it. `levels` are those above 4 kHz, dB per `frame` s from
 * `from`, 1.2 s before the start to 0.5 s after: there the «s» stands clear of
 * the jingle's tail. Never later; left as it is with no such sound.
 */
export const beforeSibilant = (
  levels: number[],
  frame: number,
  from: number,
  start: number,
): number => {
  const quiet = levels.slice(0, Math.round(0.7 / frame)).sort((a, b) => a - b)
  const floor = quiet[Math.floor(quiet.length / 2)]
  const loud = levels.map((level) => level > floor + 9)
  const at = (seconds: number) => Math.round((seconds - from) / frame)
  let i = 0
  while (i < loud.length) {
    if (!loud[i]) {
      i++
      continue
    }
    let end = i
    // Dips of up to 40 ms are inside the sound.
    while (end < loud.length && (loud[end] || loud[end + 1] || loud[end + 2]))
      end++
    // The first sound of 60 ms or more that reaches the start.
    if (end - i >= 0.06 / frame && end >= at(start - 0.25)) {
      const drawn = Math.round((from + i * frame - SIBILANT_LEAD) * 100) / 100
      return drawn < start && start - drawn <= SIBILANT_REACH ? drawn : start
    }
    i = end + 1
  }
  return start
}

/** How long before the jingle is heard a reading ends, if its voice allows. */
const JINGLE_CLEARANCE = 0.3
/** Quieter than this (dB) is no voice: a last consonant is let out near -50. */
const VOICE_FLOOR = -55

/**
 * A reading's end drawn back from the jingle heard at `jingle`, since a player
 * stops a little late: to JINGLE_CLEARANCE before it, but not into the voice
 * (`levels`, dB per `frame` s from `from`). Never later; left as it is where
 * the voice runs into the jingle.
 */
export const beforeJingle = (
  levels: number[],
  frame: number,
  from: number,
  end: number,
  jingle: number,
): number => {
  const before = levels.slice(0, Math.floor((jingle - from) / frame))
  let last = before.length - 1
  while (last >= 0 && before[last] <= VOICE_FLOOR) last--
  // No levels (ffmpeg failed) says nothing of the voice: left as it is.
  if (last === before.length - 1) return end
  const voice = from + (last + 1) * frame
  const drawn = Math.max(voice + frame, jingle - JINGLE_CLEARANCE)
  return Math.min(end, Math.round(drawn * 100) / 100)
}

/**
 * Where the day's closing prayer, the Magnificat, begins: the first of the
 * last run of its lines among the segments after `from` (the reflection's
 * start), none of them more than 20 s from the next. Its first line can be missing
 * or misheard («A minha alma» alone, then «glorifica o Senhor»): the run's
 * first segment is where it starts. Undefined when fewer than three of its
 * lines are heard (counted once each, however many phrases of one are heard):
 * no Magnificat that day.
 */
export const prayerStart = (
  segments: Segment[],
  from: number,
): number | undefined => {
  const lines = segments.filter((segment) => segment.start >= from)
  const joined = (from: number, to: number) =>
    normalize(
      lines
        .slice(from, to)
        .map((segment) => segment.text)
        .join(" "),
    )
  // The lines that begin in this segment: a phrase split over up to three
  // segments counts here, but not one the next segments hold without it.
  const sung = (index: number) => {
    const here = joined(index, index + 3)
    const after = joined(index + 1, index + 3)
    return MAGNIFICAT.flatMap((phrases, line) =>
      phrases.some((phrase) => here.includes(phrase) && !after.includes(phrase))
        ? [line]
        : [],
    )
  }
  // The last run: a reflection quoting a few of its lines («derrubou os
  // poderosos…», Dia 15, 249, 315) comes before the prayer itself.
  let found: number | undefined
  // The prayer found so far: its last line and when it was heard. A run
  // going on from it (Whisper's repeats can leave a 20 s gap mid-prayer,
  // Dia 232) is the same prayer, not a later one.
  let reached = -1
  let ended = Number.NEGATIVE_INFINITY
  for (let i = 0; i < lines.length; i++) {
    const first = sung(i)
    if (!first.length) continue
    const heard = new Set(first)
    let last = lines[i].start
    for (let j = i + 1; j < lines.length && lines[j].start - last <= 20; j++) {
      const these = sung(j)
      if (!these.length) continue
      for (const line of these) heard.add(line)
      last = lines[j].start
    }
    const goesOn = lines[i].start - ended <= 60 && Math.min(...heard) > reached
    if (goesOn) {
      reached = Math.max(...heard)
      ended = last
    } else if (heard.size >= 3) {
      found = lines[i].start
      reached = Math.max(...heard)
      ended = last
    }
    // On past this run: its later lines aren't runs of their own.
    while (i + 1 < lines.length && lines[i + 1].start <= last) i++
  }
  return found
}

/**
 * The feed's titles in European Portuguese, as the Bible's text spells
 * them: a few came in Brazilian forms (blind playtest).
 */
const EUROPEAN: [RegExp, string][] = [
  [/Babilônico/g, "babilónico"],
  [/\bExilio\b/g, "Exílio"],
  [/\bTobit\b/g, "Tobite"],
  [/\bEgito\b/g, "Egipto"],
]

export const europeanTitle = (title: string): string =>
  EUROPEAN.reduce((text, [from, to]) => text.replace(from, to), title)

/** Someone heard in an episode, with their Instagram (no «@») when known. */
export type Speaker = { name: string; instagram?: string }

/**
 * The names with their handles from data/mais365-instagram.json, filled in by
 * the owner: an empty or missing one is unknown. Never looked up or guessed.
 */
export const withHandles = (
  names: string[],
  handles: Record<string, string>,
): Speaker[] =>
  names.map((name) => ({
    name,
    ...(handles[name] && { instagram: handles[name] }),
  }))

// Reads every day's readings, and leads the introductions' conversations; only
// the latter descriptions name him.
const READER = "Francisco Mendes"
// A title and its capitalised name, particles and all («Andrade e Sousa»,
// «da Cunha»); the next title starts the next name («Vasconcelos e Padre»).
const TITLE = String.raw`(?:Padre|Pe\.|P\.|D\.|Bispo|Cónego|Frei)`
const WORD = String.raw`(?!${TITLE}\s)\p{Lu}\p{L}+`
const NAMED = new RegExp(
  String.raw`(?<!\p{L})(${TITLE})\s+(${WORD}(?:\s+(?:(?:de|da|do|das|dos|e)\s+)?${WORD})*)`,
  "gu",
)

/**
 * Who is heard in an episode, in speaking order: the reader, then the priests
 * or bishops its description says accompany the day («O Padre X acompanha-nos»)
 * or talk in an introduction («conversa com o Padre X e o Padre Y»). Names
 * elsewhere in it are not speakers.
 */
export const speakersOf = (description: string): string[] => {
  const text = description.replace(/<[^<>]*>/g, " ").replace(/&nbsp;|\s+/g, " ")
  // The words just before it: «P.» and «D.» have dots of their own.
  const accompanies = /(.{0,80})\bacompanha/i.exec(text)
  const talk = /conversa com (.*?)(?:, que |\. (?:Juntos|Neste|Este)|$)/i.exec(
    text,
  )
  const before = [...(accompanies?.[1] ?? "").matchAll(NAMED)].slice(-1)
  const names = [...before, ...(talk?.[1].matchAll(NAMED) ?? [])].map(
    ([, title, name]) => {
      const full = /^(P|Pe)\.$/.test(title) ? "Padre" : title
      return `${full} ${name.replace(/\bAntonio\b/g, "António")}`
    },
  )
  return names.length ? [READER, ...new Set(names)] : []
}
