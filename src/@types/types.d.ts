declare module "usfm-js" {
  export function toJSON(input: string): USFMBook
}

type USFMBook = {
  code: string
  headers: USFMHeader[]
  chapters: {
    [chapterNumber: string]: USFMChapter
  }
}

type USFMHeader = {
  // Absent on a line that continues the header before it: usfm-js hands it
  // over as { type: "text", text }.
  tag?: string
  content?: string
  type?: string
  text?: string
}

type USFMChapter = {
  [verseNumber: string]: USFMVerse
  front?: USFMVerse
}

type USFMVerse = {
  verseObjects: USFMVerseObject[]
  // The printed verse number when it is not the key (an addition's "B1").
  label?: string
  // Fields the stored verse carries besides its text.
  extra?: Partial<Verse>
}

type Footnote = {
  tag: "f"
  type: "footnote"
  content: string
  endTag: string
}

type Text = {
  type: "text"
  text: string
}

type USFMVerseObject = {
  tag?: string
  type: string
  content?: string
  endTag?: string
  text?: string
  nextChar?: string
  // On a heading inside a Greek supplement (see greekAdditions.ts).
  supplement?: boolean
  // The lines after an \\it span's first, and markers nested in it.
  children?: USFMVerseObject[]
  // Set by the import on a divine name that sits inside an \\it span.
  italic?: boolean
}

type Book = {
  id: string
  name: string
  shortName: string
  abrv: string
  chapterCount: number
  introduction?: IntroElement[]
  chapters?: Chapter[]
}

type IntroElement =
  | IntroTitle
  | IntroParagraph
  | IntroSection
  | IntroOutline
  | IntroTable
  | IntroListItem
  | IntroSidebar
  | IntroMajorSection

// The prose of a text-bearing intro element, with any notes the source attached
// to it lifted out into their own list rather than left inline as markup.
type IntroText = {
  text: string
  footnotes?: _Footnote[]
}

type IntroTitle = IntroText & {
  type: "introTitle"
  level: 1 | 2
}

type IntroParagraph = IntroText & {
  type: "introParagraph"
}

type IntroSection = IntroText & {
  type: "introSection"
  level: 1 | 2
}

type IntroOutline = IntroText & {
  type: "introOutline"
}

type IntroTable = {
  type: "introTable"
  rows: string[][]
}

type IntroListItem = IntroText & {
  type: "introListItem"
}

type IntroSidebar = {
  type: "introSidebar"
  content: IntroElement[]
}

type IntroMajorSection = IntroText & {
  type: "introMajorSection"
}

// Front-matter introductions (USFM \id FRT / INT). Stored outside the book
// namespace because every such file shares one id, and outside every search
// index because introductions are not search content.
type BookIntro = {
  slug: string
  name: string
  introduction: IntroElement[]
}

type IntroSummary = Pick<BookIntro, "slug" | "name">

type Chapter = {
  bookId: Book["id"]
  number: number
  introduction?: string
  verses?: Verse[]
  title?: string
}

type Verse = {
  bookId: Book["id"]
  chapterNumber: Chapter["number"]
  number: number
  numberLabel: string
  // Set on verse 0 of a chapter that opens with a supplement ("A"): the
  // chapter mark printed there instead of the chapter number.
  chapterLabel?: string
  // Set on verse 0 of a chapter with a \ca: its number in the other numbering,
  // as printed beside its own ("113,9-26" for Psalm 115, in the liturgy's).
  alternateNumber?: string
  // Set on the last verse of such a supplement: the chapter number is printed
  // at the heading it ends with, where the numbered text starts.
  chapterNumberStarts?: boolean
  // Set on the verse a supplement in mid-chapter ("C") opens at: the letter is
  // printed at its closing heading, or its first line when it has none.
  supplementLetter?: string
  // Set on the verses of a supplement, which the printed edition sets in italics.
  supplement?: boolean
  text: (_Text | Section | Paragraph | Quote | References | _Footnote)[]
  searchId: string
}

type Section = {
  type: "section"
  tag: string
  text: string
  normalizedText: string
  // A heading inside a Greek supplement: the printed edition sets it black,
  // bold and italic, where the main text's headings are red.
  supplement?: boolean
}

type _Text = {
  type: "text"
  text: string
  normalizedText: string
  allCaps?: boolean
  // Set only on text marked \it; absent otherwise.
  italic?: boolean
}

type _Footnote = {
  type: "footnote"
  text: string
  reference: string
}

type Paragraph = {
  type: "paragraph"
  text: string
  normalizedText: string
}

type Quote = {
  type: "quote"
  text: string
  normalizedText: string
  identLevel: number
  // A poetry line that is one \nd or \it span: the span's marks ride on the quote.
  allCaps?: boolean
  italic?: boolean
}

type References = {
  type: "references"
  text: string
  normalizedText: string
}

type VersePage = {
  verses: Verse[]
  total: number
  currentPage: number
  totalPages: number
}
