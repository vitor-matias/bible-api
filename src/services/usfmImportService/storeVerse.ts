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

// \it and \nd come from the parser as objects of their own, with the words in
// `text`.
const isSpan = (o?: USFMVerseObject): o is USFMVerseObject =>
  (o?.tag === "it" || o?.tag === "nd") && Boolean(o.text)

// What an \it span holds: the parser puts the lines after its first, and any
// nested marker, in `children`.
const italicWords = (o: USFMVerseObject): string =>
  (o.text ?? "") + (o.children ?? []).map(italicWords).join("")

// Italic words keep their spacing: a line break inside the span, as at its
// edges, is the space between two words, where the usual cleaning below drops
// it and would glue them.
const spanText = (o: USFMVerseObject): string =>
  o.tag === "it"
    ? italicWords(o)
        .replace(/\s*\n\s*/g, " ")
        .replace(/\*/g, "")
    : (o.text ?? "").replace(/[*\n]/g, "")

const isEmptyQuote = (o: USFMVerseObject): boolean => !o.text

const isInline = (o?: USFMVerseObject): boolean =>
  o?.type === "text" || o?.tag === "it" || o?.tag === "nd"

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
  for (const [index, verseObject] of verseObjects.entries()) {
    const previous = verseObjects[index - 1]
    const next = verseObjects[index + 1]
    // After an empty quote a span is the quote's own text (below).
    if (
      isSpan(verseObject) &&
      previous?.type === "quote" &&
      isEmptyQuote(previous)
    ) {
      continue
    }
    if (verseObject.tag === "it") {
      const text = spanText(verseObject)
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
        if (previous?.tag === "it") raw = raw.replace(/^[ \t\r]*\n\s*/, " ")
        if (next?.tag === "it") raw = raw.replace(/\s*\n[ \t\r]*$/, " ")
        // Nothing but that break, before a line or the end of the verse.
        if (raw === " " && raw !== verseObject.text && !isInline(next)) continue
      }
      const text = raw.replace(/[*\n]/g, "")
      verseData.text.push({
        type: "text",
        text,
        normalizedText: normalizeText(text),
        allCaps: verseObject?.tag === "nd",
      })
    } else if (verseObject.type === "quote") {
      // A line that is one span («\q1 \it linha\it*», «\q1 \nd Senhor\nd* ...»)
      // comes as an empty quote and the span after it. The readers drop an
      // empty quote, line break and all, so the span's words become the
      // quote's. A quote with the zero-width space, a verse number's place, is
      // not empty and keeps its shape.
      const span = isEmptyQuote(verseObject) && isSpan(next) ? next : undefined
      const text = span
        ? spanText(span)
        : (verseObject.text?.replace(/[*\n]/g, "") ?? "")
      verseData.text.push({
        type: "quote",
        text,
        normalizedText: normalizeText(text),
        identLevel: Number.parseInt(verseObject.tag?.split("q")[1] ?? "1", 10),
        ...(span?.tag === "nd" && { allCaps: true }),
        ...(span?.tag === "it" && { italic: true }),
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
  const pieces: string[] = []
  let previousItalic = false
  // False after a part left out (a note, a heading) or at the start.
  let adjacent = false
  for (const t of verseData.text) {
    if (t.type !== "text" && t.type !== "quote" && t.type !== "paragraph") {
      adjacent = false
      continue
    }
    const text = t.text.replace(/\u200B/g, "")
    const italic = "italic" in t && t.italic === true
    // An italic span is words in the middle of a sentence: it joins the text
    // around it as it was written, so a marked verse embeds as the unmarked one.
    const glue = adjacent && t.type === "text" && (italic || previousItalic)
    previousItalic = italic
    adjacent = true
    if (glue) pieces[pieces.length - 1] += text
    else pieces.push(text)
  }
  return pieces
    .map((piece) => piece.trim())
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
