import type { createClient } from "redis"
import { normalizeText } from "../../util/normalizeText"
import { getVerse, verseKey } from "../verse/getVerse"

// Runs of ASCII whitespace collapse to one space, so a note that wraps
// mid-sentence in the source reads as a single line. Non-breaking spaces are
// load-bearing inside references like "Sl 104,3", and folding only ASCII
// leaves those untouched. trim() is deliberately Unicode-aware: at the ends of
// a note it clears the stray non-breaking spaces and leading byte-order marks
// this corpus carries, which are noise rather than typesetting.
export const collapseWhitespace = (value: string): string =>
  value.replace(/[\t\n\r ]+/g, " ").trim()

// \ft introduces the note body and \bd / \bdit only style it, so the markers
// themselves are dropped and the text they wrap is kept.
const FOOTNOTE_MARKERS = /\\[a-z0-9+]+\*?/gi

// The caller that opens a note's content ("+" in `\f + \fr 1.1 \ft ...\f*").
const FOOTNOTE_CALLER = /^\s*[+\-?]\s*/

/**
 * Isolates the prose of a footnote part, before its markers are stripped.
 *
 * The body is whatever follows \fr's value. Everything before it is the caller
 * or a decorative marker — sources in the wild write
 * `\f + \ft ❑ \fr 7. \ft Ver Lc 4,18.\f*`, where the first \ft holds "❑" and the
 * note itself only appears after the reference. Anchoring on the reference
 * rather than on the first \ft is what keeps that note from being lost.
 */
const footnoteBody = (
  part: string,
  frMatch: RegExpExecArray | null,
  isContinuation: boolean,
): string => {
  if (frMatch) return part.slice(frMatch.index + frMatch[0].length)
  // A \fp paragraph opens mid-note, so it carries neither caller nor reference
  // and its prose starts right at the marker.
  if (isContinuation) return part
  return part.replace(FOOTNOTE_CALLER, "")
}

/**
 * Reads one footnote part into its reference and body.
 *
 * `isContinuation` marks the parts after a \fp: those open a new paragraph of
 * the same note, so they carry neither a caller nor a reference, and often no
 * \ft either — their text follows the marker directly.
 *
 * Returns null when the part has no body, which is not a note worth storing.
 */
const parseFootnotePart = (
  part: string,
  isContinuation: boolean,
): _Footnote | null => {
  const frMatch = /\\fr\s+([^\\]*)/.exec(part)
  const body = footnoteBody(part, frMatch, isContinuation)

  const text = collapseWhitespace(body.replace(FOOTNOTE_MARKERS, " "))
  if (!text) return null

  // \fr is optional in USFM, and \fp paragraphs never repeat it, so a note
  // without one keeps its text instead of being discarded.
  return {
    type: "footnote",
    text,
    reference: frMatch ? collapseWhitespace(frMatch[1]) : "",
  }
}

/**
 * Reads a note's content (everything between `\f` and `\f*`) into footnote
 * entries. \fp opens an additional paragraph of the same note; each part
 * becomes its own entry. Asterisks survive: they are stripped only as part of
 * a closing marker, so a literal "*" in the prose is kept.
 */
export const parseFootnote = (rawContent: string): _Footnote[] => {
  // An \it span's closing marker leaves no space: a note's «\it isto\it*.»
  // reads «isto.», where the general marker rule below would give «isto .».
  const content = rawContent.replace(/\\\+?it\*/g, "")
  const footnotes: _Footnote[] = []
  for (const [index, part] of content.split(/\\fp\s*/).entries()) {
    const footnote = parseFootnotePart(part, index > 0)
    if (footnote) {
      footnotes.push(footnote)
    }
  }
  return footnotes
}

// What an \it span holds: the parser puts the lines after its first, and any
// nested marker, in `children`.
const italicWords = (o: USFMVerseObject): string =>
  (o.text ?? "") + (o.children ?? []).map(italicWords).join("")

// What a line break between words stands for: a space, but nothing before
// punctuation that closes the line before, or where there is a space already.
const breakBefore = (next: string): string =>
  next !== "" && (",.;:!?»)”’…".includes(next) || !next.trim()) ? "" : " "

// Runs of spacing that hold a line break become one space. Plain string work at
// the two ends: the patterns for it backtrack on long runs of spaces. A break
// that ends the text stands before `next`, what is read after it.
const breaksToSpaces = (text: string, next = ""): string =>
  text.replace(/\s+/g, (run: string, at: number) =>
    run.includes("\n")
      ? breakBefore(text.charAt(at + run.length) || next.charAt(0))
      : run,
  )

const leadingBreakToSpace = (text: string, previous: string): string => {
  const words = text.trimStart()
  const spacing = text.slice(0, text.length - words.length)
  if (!spacing.includes("\n")) return text
  return (/\s$/.test(previous) ? "" : breakBefore(words.charAt(0))) + words
}

const trailingBreakToSpace = (text: string, next: string): string => {
  const words = text.trimEnd()
  return text.slice(words.length).includes("\n")
    ? words + breakBefore(next.charAt(0))
    : text
}

// Italic words keep their spacing: a line break inside the span, as at its
// edges, is the space between two words, where the usual cleaning below drops
// it and would glue them.
const spanText = (o: USFMVerseObject, next?: USFMVerseObject): string =>
  o.tag === "it"
    ? breaksToSpaces(italicWords(o), inlineWords(next)).replace(/\*/g, "")
    : (o.text ?? "").replace(/[*\n]/g, "")

const isInline = (o?: USFMVerseObject): boolean =>
  o?.type === "text" || o?.tag === "it" || o?.tag === "nd"

// The words of what follows on the same line; none for a new line or a note.
const inlineWords = (o?: USFMVerseObject): string =>
  o && isInline(o) ? italicWords(o) : ""

// \it and \nd come from the parser as objects of their own, with the words in
// `text`.
const isSpan = (o?: USFMVerseObject): o is USFMVerseObject =>
  o?.tag === "it" ? italicWords(o) !== "" : o?.tag === "nd" && Boolean(o.text)

const isNestedName = (o: USFMVerseObject) => o.tag === "+nd" || o.tag === "nd"

const hasNestedName = (o: USFMVerseObject): boolean =>
  (o.children ?? []).some((c) => isNestedName(c) || hasNestedName(c))

// An \it span that holds the divine name («\it ao \+nd Senhor\+nd*, filha\it*»)
// becomes the pieces it is made of, in order: italic words, the name (an \nd
// that is also italic), italic words. The name keeps the split a plain \nd makes.
const splitNestedNames = (objects: USFMVerseObject[]): USFMVerseObject[] =>
  objects.flatMap((o, at) => {
    if (o.tag !== "it" || !hasNestedName(o)) return [o]
    const pieces: USFMVerseObject[] = []
    let words = o.text ?? ""
    const flush = () => {
      if (words) pieces.push({ tag: "it", type: "text", text: words })
      words = ""
    }
    // `after`: the words that follow these children.
    const walk = (children: USFMVerseObject[], after: string) => {
      for (const [i, child] of children.entries()) {
        const next =
          children
            .slice(i + 1)
            .map(italicWords)
            .join("") || after
        if (isNestedName(child)) {
          flush()
          pieces.push({
            tag: "nd",
            type: "text",
            text: breaksToSpaces(italicWords(child), next),
            italic: true,
          })
        } else {
          words += child.text ?? ""
          walk(child.children ?? [], next)
        }
      }
    }
    walk(o.children ?? [], inlineWords(objects[at + 1]))
    flush()
    return pieces
  })

const isItalicObject = (o?: USFMVerseObject): boolean =>
  o?.tag === "it" || o?.italic === true

const isEmptyQuote = (o: USFMVerseObject): boolean => !o.text?.trim()

// Headings and references are one line each: usfm-js ends them at the first
// \it and sends the rest of the line after it as objects of their own, which
// would read as body text. The span's words (marks dropped) and the rest of the
// line go back into the element; what follows the line break stays body text.
const HEADING_TAGS = new Set(["ms", "r", "sr", "d"])

const isHeading = (o: USFMVerseObject): boolean =>
  o.type === "section" || HEADING_TAGS.has(o.tag ?? "")

// Takes the spans that go on a heading's line, and the words between them, off
// the front of `rest`, and returns them.
const takeHeadingWords = (rest: USFMVerseObject[]): string => {
  let words = ""
  for (let span = rest[0]; span?.tag === "it"; span = rest[0]) {
    words += spanText(span, rest[1])
    rest.shift()
    const after = rest[0]
    if (after?.tag === "it") continue
    if (after?.type !== "text" || !after.text) break
    const [line, ...body] = after.text.split("\n")
    words += line
    // What follows the line break is body text; a break alone is nothing.
    const bodyText = body.join("\n")
    if (bodyText) rest[0] = { ...after, text: bodyText }
    else rest.shift()
    if (body.length) break
  }
  return words
}

const absorbHeadingSpans = (objects: USFMVerseObject[]): USFMVerseObject[] => {
  const rest = [...objects]
  const out: USFMVerseObject[] = []
  for (let element = rest.shift(); element; element = rest.shift()) {
    // The parser puts a heading's words in `content`, and none at all when it
    // opens on the span; only \d, which it displays, has them in `text`.
    const key = element.tag === "d" ? "text" : "content"
    const own = element[key] ?? ""
    // A heading that keeps its line break is whole: a span after it starts a
    // body line.
    const words =
      isHeading(element) && !own.endsWith("\n") ? takeHeadingWords(rest) : ""
    out.push(words ? { ...element, [key]: own + words } : element)
  }
  return out
}

const isItalic = (part: Verse["text"][number]) =>
  "italic" in part && part.italic === true

// Consecutive parts that, without the \it marks, were one text part. A part
// joins the one before it when either is italic and it is text, neither is the
// divine name, and the one before holds words of its own or opens the line (an empty quote or
// the zero-width space of a verse number is a split the marks did not make).
// The embedding text and the search values both come from these runs.
const unsplitRuns = (parts: Verse["text"]): Verse["text"][] => {
  const runs: Verse["text"][] = []
  for (const part of parts) {
    const previous = runs.at(-1)?.at(-1)
    const joins =
      previous !== undefined &&
      part.type === "text" &&
      !part.allCaps &&
      (previous.type === "text" ||
        // A paragraph opened on the same line (its words, or a space before a
        // span), as against one that ends the line.
        (previous.type === "paragraph" && !previous.text.includes("\n")) ||
        (previous.type === "quote" &&
          previous.text.replace(/\u200B/g, "").trim() !== "")) &&
      !("allCaps" in previous && previous.allCaps) &&
      (isItalic(part) || isItalic(previous))
    if (joins) runs.at(-1)?.push(part)
    else runs.push([part])
  }
  return runs
}

export const storeVerse = async (
  client: ReturnType<typeof createClient>,
  {
    bookId,
    bookNumber,
    chapterNumber,
    verseNumber,
    verseLabel,
    verseObjects,
    extra = {},
  }: {
    bookId: string
    bookNumber: number
    chapterNumber: number
    verseNumber: number
    verseLabel: string
    verseObjects: USFMVerseObject[]
    extra?: Partial<Verse>
  },
): Promise<Verse> => {
  const searchId = `${String(bookNumber).padStart(2, "0")}-${String(chapterNumber).padStart(3, "0")}-${String(verseNumber).padStart(3, "0")}`
  const verseData: Verse = (await getVerse(
    client,
    bookId,
    chapterNumber,
    verseNumber,
  )) || {
    bookId,
    searchId,
    chapterNumber,
    number: verseNumber,
    text: [],
    numberLabel: verseLabel,
    ...extra,
  }

  const titles: { at: number; overlap: boolean }[] = []
  // \mt inside a chapter is a part's title (Isaiah's three): the released apps
  // draw \ms and don't know \mt. A book's own \mt is a header, not read here.
  const headed = verseObjects.map((o) =>
    o.tag === "mt" ? { ...o, tag: "ms" } : o,
  )
  const objects = splitNestedNames(absorbHeadingSpans(headed))
  const firstNew = verseData.text.length
  for (const [index, verseObject] of objects.entries()) {
    const previous = objects[index - 1]
    const next = objects[index + 1]
    // After an empty quote a span is the quote's own text (below).
    if (
      isSpan(verseObject) &&
      previous?.type === "quote" &&
      isEmptyQuote(previous)
    ) {
      continue
    }
    if (verseObject.tag === "it") {
      const text = spanText(verseObject, next)
      if (text) {
        verseData.text.push({
          type: "text",
          text,
          normalizedText: normalizeText(text),
          allCaps: false,
          italic: true,
        })
      }
    } else if (
      (verseObject.type === "text" || verseObject?.tag === "nd") &&
      verseObject.text
    ) {
      let raw = verseObject.text
      if (verseObject.type === "text") {
        // A line break next to an italic span is the space between words.
        if (isItalicObject(previous))
          raw = leadingBreakToSpace(raw, verseData.text.at(-1)?.text ?? "")
        if (isItalicObject(next))
          raw = trailingBreakToSpace(raw, inlineWords(next))
        // Nothing but that break, before a line or the end of the verse.
        if (raw === " " && raw !== verseObject.text && !isInline(next)) continue
      }
      const text = raw.replace(/[*\n]/g, "")
      verseData.text.push({
        type: "text",
        text,
        normalizedText: normalizeText(text),
        allCaps: verseObject?.tag === "nd",
        ...(verseObject.italic && { italic: true }),
      })
    } else if (verseObject.type === "quote") {
      // A line that is one span («\q1 \it linha\it*», «\q1 \nd Senhor\nd* ...»)
      // comes as an empty quote and the span after it. The readers drop an
      // empty quote, line break and all, so the span's words become the
      // quote's. A quote with the zero-width space, a verse number's place, is
      // not empty and keeps its shape.
      const span = isEmptyQuote(verseObject) && isSpan(next) ? next : undefined
      // «antes», line break, \it span: the break is a space.
      const own = isItalicObject(next)
        ? trailingBreakToSpace(verseObject.text ?? "", inlineWords(next))
        : (verseObject.text ?? "")
      const text = span
        ? spanText(span, objects[index + 2])
        : own.replace(/[*\n]/g, "")
      verseData.text.push({
        type: "quote",
        text,
        normalizedText: normalizeText(text),
        identLevel: Number.parseInt(verseObject.tag?.split("q")[1] ?? "1", 10),
        ...(span?.tag === "nd" && { allCaps: true }),
        ...(isItalicObject(span) && { italic: true }),
      })
    } else if (
      verseObject.type === "paragraph" &&
      (verseObject.nextChar || verseObject.text)
    ) {
      const text = verseObject.nextChar ?? verseObject.text ?? ""
      verseData.text.push({
        type: "paragraph",
        text,
        normalizedText: normalizeText(text),
      })
    } else if (verseObject.type === "section" || verseObject.tag === "ms") {
      const text = verseObject.content?.replace(/[*\n]/g, "") ?? ""

      verseData.text.push({
        type: "section",
        tag: verseObject.tag ?? "s2",
        text,
        normalizedText: normalizeText(text),
        ...(verseObject.supplement && { supplement: true }),
      })

      if (verseObject.type === "section") {
        titles.push({
          at: verseData.text.length - 1,
          overlap: verseObject.tag === "s1",
        })
      }
    } else if (verseObject.tag === "r" || verseObject.tag === "sr") {
      const text = verseObject.content?.replace(/[*\n]/g, "") ?? ""
      verseData.text.push({
        type: "references",
        text,
        normalizedText: normalizeText(text),
      })
    } else if (verseObject.tag === "f") {
      verseData.text.push(...parseFootnote(verseObject.content ?? ""))
    }
  }

  // Where \it marks split what would have been one text part, the first piece
  // carries the whole part's normalizedText and the others none, so the search
  // index holds the values it would hold for the unmarked text: a phrase that
  // runs across a span still matches.
  for (const run of unsplitRuns(verseData.text.slice(firstNew))) {
    if (run.length < 2) continue
    const [head, ...tail] = run as (_Text | Quote | Paragraph)[]
    head.normalizedText = normalizeText(run.map((t) => t.text).join(""))
    for (const part of tail) part.normalizedText = ""
  }

  // A heading's \nd Senhor\nd* and the words after it come apart from it, as
  // text: «Julgamento do » alone was Ez 30's title. The heading runs to the
  // paragraph, as the app reads it.
  for (const { at, overlap } of titles) {
    let title = verseData.text[at].text
    for (let i = at + 1; verseData.text[i]?.type === "text"; i++) {
      title += verseData.text[i].text
    }
    await saveChapterTitle(client, bookId, chapterNumber, title, overlap)
  }

  await client.json.set(
    verseKey(bookId, chapterNumber, verseNumber),
    "$",
    verseData,
  )
  return verseData
}

/**
 * Extracts the plain text content from a verse for embedding generation.
 * Includes text, quote, and paragraph types; excludes section headings (sent to
 * the model as context chunks of their own, see chapterDocument), footnotes,
 * references, and the zero-width spaces that mark empty quote tags.
 */
export const extractVerseText = (verseData: Verse): string => {
  return unsplitRuns(verseData.text)
    .filter(([head]) => ["text", "quote", "paragraph"].includes(head.type))
    .map((run) =>
      run
        .map((t) => t.text.replace(/\u200B/g, ""))
        .join("")
        .trim(),
    )
    .filter(Boolean)
    .join(" ")
}

export const saveChapterTitle = async (
  client: ReturnType<typeof createClient>,
  bookId: string,
  chapterNumber: number,
  title: string,
  overlap = false,
) => {
  const currentTitle = await client.get(
    `chapterTitle:${bookId}:${chapterNumber}`,
  )

  if (!currentTitle || overlap) {
    await client.set(`chapterTitle:${bookId}:${chapterNumber}`, title)
  }
}
