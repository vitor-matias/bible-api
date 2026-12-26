import { collapseWhitespace, parseFootnote } from "./storeVerse"

// Intro paragraph variants (indented, quoted, poetic, list-like, closing...)
// that all read as running text; the API has no finer-grained element for them.
const INTRO_PARAGRAPH_BASES = new Set([
  "ip",
  "im",
  "imi",
  "ipi",
  "ipq",
  "imq",
  "ipr",
  "iq",
  "iex",
])

/**
 * Base USFM tags (without their level suffix) that represent book introduction
 * content. usfm-js reports the numbered forms it finds in the file — `\imt1`,
 * `\is1`, `\io2`, `\ili1` — so tags are matched on their base and the trailing
 * digits are read as the level.
 */
const INTRO_TAG_BASES = new Set([
  "imt",
  "imte",
  ...INTRO_PARAGRAPH_BASES,
  "is",
  "io",
  "tr",
  "ili",
  "ms",
  "esb",
  "esbe",
])

type IntroTag = {
  base: string
  level: 1 | 2
}

/**
 * Splits a header tag into its intro base tag and level (`"is2"` -> is/2),
 * or returns null when the tag is not introduction content. Levels beyond 2
 * are clamped, since the API exposes only two heading levels.
 */
const parseIntroTag = (tag: string): IntroTag | null => {
  const match = /^([a-z]+)(\d*)$/.exec(tag)

  if (!match || !INTRO_TAG_BASES.has(match[1])) return null

  const level = match[2] ? Number.parseInt(match[2], 10) : 1

  return { base: match[1], level: level >= 2 ? 2 : 1 }
}

// A note runs from its opening marker to the matching closing one:
// `\f + \fr 1.1 \ft text\f*`, and likewise \fe endnotes. A \x
// cross-reference is removed with its content, as verse text has none.
const NOTE = /\\(f|fe|x) ([\s\S]*?)\\\1\*/g

// A USFM 3 attribute list, `|strong="H1"` in `\w palavra|strong="H1"\w*`:
// markup, not text, up to the closing marker.
const ATTRIBUTES = /\|[^\\|]*(?=\\\+?[a-z][a-z0-9]*\*)/gi

// Character markers only style the text they wrap (`\bk Gênesis\bk*`, nested
// `\+it`), so the opening marker with its delimiting space and the closing
// marker are dropped and the wrapped text is kept.
const CHARACTER_MARKER = /\\\+?[a-z][a-z0-9]*[* ]?/gi

/**
 * Reduces a header's content to readable text. usfm-js keeps inline markup in
 * header content verbatim, so without this an introduction would be served
 * with raw `\bk ...\bk*` and whole `\f ... \f*` notes in its prose. Notes are
 * lifted out into footnotes, parsed as verse footnotes are.
 */
const cleanIntroText = (content: string): IntroText => {
  const footnotes: _Footnote[] = []
  const withoutNotes = content.replace(
    NOTE,
    (_note, tag: string, body: string) => {
      if (tag !== "x") footnotes.push(...parseFootnote(body))
      return ""
    },
  )
  const text = collapseWhitespace(
    withoutNotes.replace(ATTRIBUTES, "").replace(CHARACTER_MARKER, ""),
  )

  return footnotes.length > 0 ? { text, footnotes } : { text }
}

/**
 * Parses a table row content string like "\\th1 Key: \\th2 Value"
 * into an array of cell values: ["Key:", "Value"]
 *
 * Rows may use header cells (\th, \thr, \thc) or regular cells (\tc, \tcr,
 * \tcc), each numbered by column and optionally spanning several (\tc1-2).
 */
const parseTableRow = (content: string): string[] => {
  // The first segment is whatever precedes the first cell marker. Empty cells
  // after it are kept: dropping them would shift every later cell into the
  // wrong column.
  // Column spans are dropped from the raw text first (parseUsfm): here a
  // "-4" after a marker is the cell's own text.
  const [leading, ...cells] = content.split(/\\t[hc][rc]?\d+\s*/)
  // A cell is a plain string, so it has nowhere to keep a note; only its
  // prose survives.
  const row = cells.map((cell) => cleanIntroText(cell).text)
  const lead = cleanIntroText(leading).text

  return lead ? [lead, ...row] : row
}

/**
 * Converts a single USFMHeader into an IntroElement and pushes it
 * onto the target array. Handles table row grouping.
 */
const pushElement = (
  elements: IntroElement[],
  { base, level }: IntroTag,
  content: string,
): void => {
  if (base === "tr") {
    const row = parseTableRow(content)
    const lastElement = elements.at(-1)
    // Group consecutive tr rows into a single IntroTable
    if (lastElement?.type === "introTable") {
      lastElement.rows.push(row)
    } else {
      elements.push({ type: "introTable", rows: [row] })
    }
    return
  }

  const introText = cleanIntroText(content)

  // Content that was nothing but markup has nothing left to represent.
  if (!introText.text && !introText.footnotes) return

  if (INTRO_PARAGRAPH_BASES.has(base)) {
    elements.push({ type: "introParagraph", ...introText })
    return
  }

  switch (base) {
    case "imt":
    case "imte":
      elements.push({ type: "introTitle", level, ...introText })
      break

    case "is":
      elements.push({ type: "introSection", level, ...introText })
      break

    case "io":
      elements.push({ type: "introOutline", ...introText })
      break

    case "ili":
      elements.push({ type: "introListItem", ...introText })
      break

    case "ms":
      elements.push({ type: "introMajorSection", ...introText })
      break
  }
}

type TaggedHeader = {
  header: USFMHeader
  tag: IntroTag
}

// Markers that start with "i" but carry no introduction content to store
// (identification, encoding, end-of-intro, blank line).
const NON_CONTENT_I_TAGS = new Set(["id", "ide", "ie", "ib"])

/** True for an intro-looking `\i*` marker the importer does not represent. */
const isUnhandledIntroTag = (tag: string): boolean => {
  const match = /^(i[a-z]+)\d*$/.exec(tag)

  return match !== null && !NON_CONTENT_I_TAGS.has(match[1])
}

/** Keeps only the headers that carry introduction content, with their parsed tag. */
const collectIntroHeaders = (headers: USFMHeader[]): TaggedHeader[] => {
  const introHeaders: TaggedHeader[] = []
  // The intro header just read, which a wrapped line continues.
  let open: TaggedHeader | undefined

  for (const header of headers) {
    // A paragraph that wraps in the source: its next line comes as a header
    // of its own, untagged.
    if (header.tag === undefined && header.type === "text") {
      if (open && header.text) {
        open.header = {
          ...open.header,
          content: `${open.header.content ?? ""} ${header.text}`,
        }
      }
      continue
    }
    const tag = parseIntroTag(header.tag ?? "")
    open = tag ? { header, tag } : undefined
    if (open) {
      introHeaders.push(open)
    } else if (header.tag && isUnhandledIntroTag(header.tag)) {
      console.warn(
        `bookIntroUtils: ignoring unsupported intro marker \\${header.tag}`,
      )
    }
  }

  return introHeaders
}

/** Closes an open \esb block, pushing it as a single element when it has content. */
const closeSidebar = (
  elements: IntroElement[],
  sidebarContent: IntroElement[] | null,
): void => {
  if (sidebarContent && sidebarContent.length > 0) {
    elements.push({ type: "introSidebar", content: sidebarContent })
  }
}

/**
 * Extracts intro elements from the parsed USFM headers and converts
 * them into properly typed IntroElement objects.
 *
 * usfm-js places intro markers alongside regular headers
 * (id, toc1, toc2, toc3, h) in the headers array.
 *
 * Sidebar blocks (esb/esbe) group their content into IntroSidebar elements.
 */
export const extractBookIntro = (
  headers: USFMHeader[],
): IntroElement[] | undefined => {
  const introHeaders = collectIntroHeaders(headers)

  if (introHeaders.length === 0) return undefined

  const elements: IntroElement[] = []
  let sidebarContent: IntroElement[] | null = null

  for (const { header, tag } of introHeaders) {
    if (tag.base === "esb") {
      // Start collecting sidebar content
      sidebarContent = []
    } else if (tag.base === "esbe") {
      closeSidebar(elements, sidebarContent)
      sidebarContent = null
    } else if (header.content) {
      // Push into sidebar or top-level depending on context; headers with no
      // content carry nothing to represent.
      pushElement(sidebarContent ?? elements, tag, header.content)
    }
  }

  if (sidebarContent !== null) {
    console.warn(
      String.raw`bookIntroUtils: unclosed \esb sidebar block — content discarded`,
    )
  }

  // usfm-js reports everything before the first \c as a header, so a \ms that
  // heads the opening chapter (Psalms' "LIVRO I") arrives here too. A major
  // section with no introduction content after it introduces the body, not
  // the introduction, so it is not stored as one.
  while (elements.at(-1)?.type === "introMajorSection") {
    const heading = elements.pop() as IntroMajorSection
    console.warn(
      String.raw`bookIntroUtils: \ms "${heading.text}" precedes the first chapter, not introduction content; not stored in the introduction`,
    )
  }

  return elements.length > 0 ? elements : undefined
}
