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
export const parseFootnote = (content: string): _Footnote[] => {
  const footnotes: _Footnote[] = []
  for (const [index, part] of content.split(/\\fp\s*/).entries()) {
    const footnote = parseFootnotePart(part, index > 0)
    if (footnote) {
      footnotes.push(footnote)
    }
  }
  return footnotes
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
  for (const verseObject of verseObjects) {
    if (
      (verseObject.type === "text" || verseObject?.tag === "nd") &&
      verseObject.text
    ) {
      const text = verseObject.text?.replace(/[*\n]/g, "")
      verseData.text.push({
        type: "text",
        text,
        normalizedText: normalizeText(text),
        allCaps: verseObject?.tag === "nd",
      })
    } else if (verseObject.type === "quote") {
      const text = verseObject.text?.replace(/[*\n]/g, "") ?? ""
      verseData.text.push({
        type: "quote",
        text,
        normalizedText: normalizeText(text),
        identLevel: Number.parseInt(verseObject.tag?.split("q")[1] ?? "1", 10),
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
  return verseData.text
    .filter(
      (t) => t.type === "text" || t.type === "quote" || t.type === "paragraph",
    )
    .map((t) => t.text.replace(/\u200B/g, "").trim())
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
