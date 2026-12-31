import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createFakeRedis } from "../../testing/fakeRedis"
import type { TaskPool } from "../../util/concurrency"
import { verseKey } from "../verse/getVerse"
import { extractBookIntro } from "./bookIntroUtils"
import { parseUsfm } from "./readBook"
import { storeBook } from "./storeBook"
import { extractVerseText, parseFootnote } from "./storeVerse"

const idlePool: TaskPool = { submit: () => {}, drain: async () => {} }

// The verses of chapter 1 as the import stores them (verse 0 first), from the
// USFM that follows `\c 1`.
const importVerses = async (body: string): Promise<Verse[]> => {
  const fake = createFakeRedis()
  await storeBook(
    fake.client,
    parseUsfm(String.raw`\id GEN
\toc1 Génesis
\c 1
${body}
`),
    "01_Genesis.usfm",
    idlePool,
  )
  const verses: Verse[] = []
  for (let n = 0; n < 10; n++) {
    const verse = fake.json.get(verseKey("gen", 1, n)) as Verse | undefined
    if (verse) verses.push(verse)
  }
  return verses
}

// Parts without their normalizedText, which only repeats the text.
const parts = (verse: Verse) =>
  verse.text.map((part) => {
    const { normalizedText: _, ...rest } = part as Record<string, unknown>
    return rest
  })

const verseOf = async (body: string, number = 1) =>
  (await importVerses(body)).find((verse) => verse.number === number) as Verse

describe("italic words", () => {
  it("come out as a text part with italic: true; unmarked parts gain no field", async () => {
    const verse = await verseOf(String.raw`\p
\v 1 Foi dito: \it Não cometerás\it*. Eu digo.`)
    assert.deepEqual(parts(verse), [
      { type: "text", text: "Foi dito: ", allCaps: false },
      { type: "text", text: "Não cometerás", allCaps: false, italic: true },
      { type: "text", text: ". Eu digo.", allCaps: false },
    ])
    assert.ok(!("italic" in verse.text[0]))
    assert.ok(!("italic" in verse.text[2]))
  })

  it("keep the line break after the mark from creating a part or gluing words", async () => {
    const verse = await verseOf(String.raw`\p
\v 1 a \it b\it*
\it c\it*
fim
\q1 linha \it d\it*
\q1 outra`)
    assert.deepEqual(
      verse.text.map((part) => part.text),
      ["a ", "b", " ", "c", " fim", "linha ", "d", "outra"],
    )
  })

  it("read back exactly, with no part for a break before a line or the end", async () => {
    const body = String.raw`\p
\v 1 Foi dito: \it Não cometerás\it*. Eu digo.
\v 2 Dito \it a\it*
\q1 linha
\v 3 fim \it z\it*
`
    assert.equal(
      (await verseOf(body, 1)).text.map((part) => part.text).join(""),
      "Foi dito: Não cometerás. Eu digo.",
    )
    assert.deepEqual(
      (await verseOf(body, 2)).text.map((part) => part.type),
      ["text", "text", "quote"],
    )
    assert.deepEqual(
      (await verseOf(body, 3)).text.map((part) => part.text),
      ["fim ", "z"],
    )
  })

  it("take no space before punctuation that opens the next line", async () => {
    const joined = async (span: string) =>
      (await verseOf(`\\p\n\\v 1 temente ao ${span}\n, filha de Hilquias`)).text
        .map((part) => part.text)
        .join("")
    for (const span of [
      String.raw`\it Senhor\it*`,
      String.raw`\it \+nd Senhor\+nd*\it*`,
    ]) {
      assert.equal(await joined(span), "temente ao Senhor, filha de Hilquias")
    }
  })

  // The break and the comma come in two objects, with the mark between them.
  for (const [where, body, line] of [
    ["a span", "a \\it palavra\n\\it*, disse", "a palavra, disse"],
    ["a span, before a word", "a \\it palavra\n\\it*disse", "a palavra disse"],
    [
      "a line that is a span",
      "a\n\\q1 \\it palavra\n\\it*, disse",
      "palavra, disse",
    ],
    [
      "a line that is a span, before a word",
      "a\n\\q1 \\it palavra\n\\it*disse",
      "palavra disse",
    ],
    ["the words before a span", "palavra\n\\it , disse\\it*", "palavra, disse"],
  ]) {
    it(`put no space before punctuation after a line break that ends ${where}`, async () => {
      const verse = await verseOf(`\\p\n\\v 1 ${body}`)
      const read = verse.text.map((part) => part.text).join("")
      assert.ok(read.endsWith(line), JSON.stringify(read))
    })
  }

  // Wherever the break and the marks fall, the verse reads, and is searched,
  // as it would without the marks.
  for (const [body, words] of [
    ["a \\it palavra\n\\it* disse", "a palavra disse"],
    ["a \\it palavra \\it*\ndisse", "a palavra disse"],
    ["a \\it ao \\+nd Senhor\\+nd*\n\\it* disse", "a ao Senhor disse"],
    ["a \\it ao \\+nd Senhor\n\\+nd*, filha\\it* b", "a ao Senhor, filha b"],
    ["a \\it ao \\+nd Senhor\n\\+nd* filha\\it* b", "a ao Senhor filha b"],
    ["a \\it ao \\+nd Senhor\n\\+nd*\\it*, filha", "a ao Senhor, filha"],
    ["a \\it ao \\+nd Senhor\n\\+nd*filha\\it* b", "a ao Senhor filha b"],
  ]) {
    it(`read one space or none at the break in ${JSON.stringify(body)}`, async () => {
      const verse = await verseOf(`\\p\n\\v 1 ${body}`)
      assert.equal(
        verse.text
          .map((part) => part.text)
          .join("")
          .trim(),
        words,
      )
    })
  }

  // With a space after it, the marker alone on a line holds that and the break.
  for (const marker of ["\\q1", "\\q1 "]) {
    it(`are the line's own after ${JSON.stringify(marker)} alone on the line before`, async () => {
      const verse = await verseOf(
        `\\p\n\\v 1 Texto\n${marker}\n\\it linha\\it*`,
      )
      assert.deepEqual(parts(verse).slice(1), [
        { type: "quote", text: "linha", identLevel: 1, italic: true },
      ])
    })
  }

  it("read a line break inside a span as one outside it", async () => {
    const joined = async (body: string) =>
      (await verseOf(`\\p\n\\v 1 ${body}`)).text
        .map((part) => part.text)
        .join("")
    assert.equal(
      await joined("\\it Não cometerás\n, disse ele\\it*"),
      "Não cometerás, disse ele",
    )
    assert.equal(
      await joined("\\it ao \\+nd Senhor\\+nd*\n, filha\\it*"),
      "ao Senhor, filha",
    )
    // A name over two lines was glued: «SenhorDeus».
    assert.equal(
      await joined("\\it ao \\+nd Senhor\nDeus\\+nd* dos céus\\it*"),
      "ao Senhor Deus dos céus",
    )
    assert.equal(
      await joined("a\n\\q1 \\it \\+nd Senhor\nDeus\\+nd* vem\\it*"),
      "aSenhor Deus vem",
    )
  })

  it("keep the words of a span that runs over two lines apart", async () => {
    const verse = await verseOf(String.raw`\p
\v 1 \it Não
cometerás\it* nada`)
    assert.deepEqual(
      verse.text.map((part) => part.text),
      ["Não cometerás", " nada"],
    )
  })
})

describe("a poetry line that is one span", () => {
  it("is one quote carrying italic: true", async () => {
    const verse = await verseOf(String.raw`\p
\v 1 Texto
\q1 \it linha\it*
\q2 \it outra\it* e mais`)
    assert.deepEqual(parts(verse), [
      { type: "text", text: "Texto", allCaps: false },
      { type: "quote", text: "linha", identLevel: 1, italic: true },
      { type: "quote", text: "outra", identLevel: 2, italic: true },
      { type: "text", text: " e mais", allCaps: false },
    ])
  })

  it("is one quote carrying allCaps: true for the divine name", async () => {
    const verse = await verseOf(String.raw`\p
\v 1 Texto
\q1 \nd Senhor\nd* é o seu nome.
\q1 Plain`)
    assert.deepEqual(parts(verse), [
      { type: "text", text: "Texto", allCaps: false },
      { type: "quote", text: "Senhor", identLevel: 1, allCaps: true },
      { type: "text", text: " é o seu nome.", allCaps: false },
      { type: "quote", text: "Plain", identLevel: 1 },
    ])
  })

  it("keeps the zero-width space's quote apart from the span after a verse number", async () => {
    const verses = await importVerses(String.raw`\p
\v 46 Texto
\q1
\v 47 \it Deus\it* grande
\q1
\v 48 \nd Senhor\nd* é`)
    const second = verses.find((verse) => verse.number === 2) as Verse
    const third = verses.find((verse) => verse.number === 3) as Verse
    assert.deepEqual(parts(second), [
      { type: "quote", text: "​", identLevel: 1 },
      { type: "text", text: "Deus", allCaps: false, italic: true },
      { type: "text", text: " grande", allCaps: false },
    ])
    assert.deepEqual(parts(third), [
      { type: "quote", text: "​", identLevel: 1 },
      { type: "text", text: "Senhor", allCaps: true },
      { type: "text", text: " é", allCaps: false },
    ])
  })
})

describe("embedding text of a marked verse", () => {
  const embedded = async (body: string) => extractVerseText(await verseOf(body))

  it("equals that of the unmarked verse, with no space inside the sentence", async () => {
    const marked = await embedded(String.raw`\p
\v 1 Foi dito: \it Não cometerás adultério\it*. Eu vos digo \it a\it* \it b\it*
\q1 \it linha\it*
\q1 \nd Senhor\nd* é
\q1 fim`)
    const plain = await embedded(String.raw`\p
\v 1 Foi dito: Não cometerás adultério. Eu vos digo a b
\q1 linha
\q1 \nd Senhor\nd* é
\q1 fim`)
    assert.equal(
      marked,
      "Foi dito: Não cometerás adultério. Eu vos digo a b linha Senhor é fim",
    )
    assert.equal(marked, plain)
    // The old shape of a line made of the divine name embeds the same.
    assert.equal(
      extractVerseText({
        ...(await verseOf(String.raw`\p
\v 1 x`)),
        text: [
          { type: "quote", text: "", normalizedText: "", identLevel: 1 },
          {
            type: "text",
            text: "Senhor",
            normalizedText: "senhor",
            allCaps: true,
          },
        ],
      }),
      "Senhor",
    )
  })

  it("does not glue an italic part to text across a note", () => {
    const text = (value: string, italic?: true) =>
      ({
        type: "text",
        text: value,
        normalizedText: value,
        allCaps: false,
        ...(italic && { italic }),
      }) as const
    const verse = {
      text: [
        text("antes"),
        { type: "footnote", text: "n", reference: "" },
        text("it", true),
        text(" depois"),
      ],
    } as Verse
    assert.equal(extractVerseText(verse), "antes it depois")
  })
})

// Marked and unmarked versions of the same verses must read, search and embed
// alike: the same words, the same normalizedText values for the index, the same
// embedding text.
describe("marked verses against their unmarked twins", () => {
  const twins: [string, string, string][] = [
    [
      "a sentence with a span",
      String.raw`\p
\v 1 Foi dito: \it Não cometerás adultério\it*. Eu vos digo`,
      String.raw`\p
\v 1 Foi dito: Não cometerás adultério. Eu vos digo`,
    ],
    [
      "spans, a line break before one and after another",
      String.raw`\p
\v 1 a \it b\it* c \it d\it* e
\it g\it*
h`,
      String.raw`\p
\v 1 a b c d e g h`,
    ],
    [
      "poetry lines, spans at the start and the middle",
      String.raw`\q1
\v 1 Deus
\q1 \it linha\it* e mais
\q2 antes
\it meio\it* fim
\q1 \it
d\it*
\q1 depois`,
      String.raw`\q1
\v 1 Deus
\q1 linha e mais
\q2 antes meio fim
\q1 d
\q1 depois`,
    ],
    [
      "a span over two lines, with a note's asterisk",
      String.raw`\p
\v 1 x \it Não
cometerás*\it* y`,
      String.raw`\p
\v 1 x Não cometerás y`,
    ],
    [
      "the divine name next to a span",
      String.raw`\p
\v 1 O \nd Senhor\nd* \it disse\it* \it a\it*\nd Deus\nd*`,
      String.raw`\p
\v 1 O \nd Senhor\nd* disse a\nd Deus\nd*`,
    ],
  ]
  const read = (verse: Verse) => ({
    joined: verse.text
      .filter((t) => ["text", "quote", "paragraph"].includes(t.type))
      .map((t) => t.text.replace(/\u200B/g, "").replace(/\*/g, ""))
      .join(""),
    search: verse.text
      .map((t) => ("normalizedText" in t ? t.normalizedText : ""))
      .filter(Boolean),
    embedded: extractVerseText(verse),
  })

  twins.push(
    [
      "a paragraph that holds words before a span",
      String.raw`\p Foram doze \it os filhos\it* de Jacob:
\v 1 x`,
      String.raw`\p Foram doze os filhos de Jacob:
\v 1 x`,
    ],
    [
      "a paragraph that opens directly on a span",
      String.raw`\p
\v 1 x
\p \it Abre\it* resto`,
      String.raw`\p
\v 1 x
\p Abre resto`,
    ],
  )

  // The divine name inside italics is a plain \nd without the marks.
  const nested = (
    name: string,
    marked: string,
    plain: string,
  ): [string, string, string] => [
    `the divine name ${name} inside italics`,
    String.raw`\p
${marked}`,
    String.raw`\p
${plain}`,
  ]
  twins.push(
    nested(
      "in the middle",
      String.raw`\v 1 Era \it mulher temente ao \+nd Senhor\+nd*, filha\it* de Abraão`,
      String.raw`\v 1 Era mulher temente ao \nd Senhor\nd*, filha de Abraão`,
    ),
    nested(
      "first",
      String.raw`\v 1 Era \it \+nd Senhor\+nd* é bom\it* aqui`,
      String.raw`\v 1 Era \nd Senhor\nd* é bom aqui`,
    ),
    nested(
      "last",
      String.raw`\v 1 Era \it ao \+nd Senhor\+nd*\it* aqui`,
      String.raw`\v 1 Era ao \nd Senhor\nd* aqui`,
    ),
    nested(
      "alone",
      String.raw`\v 1 Era \it \+nd Senhor\+nd*\it* aqui`,
      String.raw`\v 1 Era \nd Senhor\nd* aqui`,
    ),
    nested(
      "next to a note's asterisk",
      String.raw`\v 1 Era \it ao* \+nd Senhor*\+nd*, filha*\it* aqui`,
      String.raw`\v 1 Era ao* \nd Senhor*\nd*, filha* aqui`,
    ),
    nested(
      "opening and closing a poetry line",
      String.raw`\q1
\v 1 Deus
\q1 \it \+nd Senhor\+nd* é\it*
\q1 \it ao \+nd Senhor\+nd*\it*
\q1 fim`,
      String.raw`\q1
\v 1 Deus
\q1 \nd Senhor\nd* é
\q1 ao \nd Senhor\nd*
\q1 fim`,
    ),
    nested(
      "after a verse number in poetry",
      String.raw`\q1
\v 1 Deus
\q1
\v 2 \it \+nd Senhor\+nd* é\it*`,
      String.raw`\q1
\v 1 Deus
\q1
\v 2 \nd Senhor\nd* é`,
    ),
  )

  for (const [name, marked, plain] of twins) {
    it(`agree for ${name}`, async () => {
      const [as, bs] = [await importVerses(marked), await importVerses(plain)]
      assert.equal(as.length, bs.length)
      for (const [i, a] of as.entries()) {
        const [m, p] = [read(a), read(bs[i])]
        // Where the unmarked source wraps, its words join with a space, and a
        // paragraph keeps the line break it ends with.
        const spaced = (v: string) => v.replace(/\s+/g, " ").trim()
        assert.deepEqual(m.search.map(spaced), p.search.map(spaced))
        assert.equal(m.embedded, p.embedded)
        assert.equal(m.joined.replace(/\s/g, ""), p.joined.replace(/\s/g, ""))
      }
    })
  }

  it("keeps the whole unsplit text in the first piece's normalizedText", async () => {
    const verse = await verseOf(String.raw`\p
\v 1 Foi dito: \it Não cometerás adultério\it*. Eu digo`)
    assert.deepEqual(
      verse.text.map((t) => (t as _Text).normalizedText),
      ["foi dito: nao cometeras adulterio. eu digo", "", ""],
    )
  })
})

// The index matches a phrase inside one value only, so a verse split over
// several parts is searched through one value holding all its words.
describe("a verse's search text", () => {
  const search = async (body: string) =>
    (await verseOf(body)).text.map((t) => (t as Partial<_Text>).normalizedText)

  it("runs across the divine name and the lines of a poem", async () => {
    const values = await search(String.raw`\q1
\v 1 O \nd Senhor\nd* é meu pastor:
\q2 nada me falta.`)

    const [whole, ...rest] = values.filter(Boolean)
    assert.equal(
      whole?.replace(/\s+/g, " "),
      "o senhor e meu pastor: nada me falta.",
    )
    assert.deepEqual(rest, [])
  })

  it("leaves a heading its own value", async () => {
    const values = await search(String.raw`\p
\v 1 Antes
\s1 Título
\p depois`)

    assert.deepEqual(values.filter(Boolean), ["antes depois", "titulo"])
  })
})

describe("the divine name inside italics", () => {
  it("comes out as italic words, the name with both flags, italic words", async () => {
    const verse = await verseOf(String.raw`\p
\v 1 \it mulher temente ao \+nd Senhor\+nd*, filha\it*`)
    assert.deepEqual(parts(verse), [
      {
        type: "text",
        text: "mulher temente ao ",
        allCaps: false,
        italic: true,
      },
      { type: "text", text: "Senhor", allCaps: true, italic: true },
      { type: "text", text: ", filha", allCaps: false, italic: true },
    ])
  })

  it("makes a poetry line that opens on it one quote with both flags", async () => {
    const verse = await verseOf(String.raw`\q1
\v 1 Deus
\q1 \it \+nd Senhor\+nd* é\it*`)
    assert.deepEqual(parts(verse).slice(-2), [
      {
        type: "quote",
        text: "Senhor",
        identLevel: 1,
        allCaps: true,
        italic: true,
      },
      { type: "text", text: " é", allCaps: false, italic: true },
    ])
  })
})

describe("italics in headings and references", () => {
  it("keep their words in the element and leave the body alone", async () => {
    const verse = await verseOf(String.raw`\p
\v 1 Texto
\s1 Título \it x\it* fim
Corpo
\r (Mt \it 1\it*,2) fim
\sr ref \it a\it* b
\ms Livro \it I\it* II
\d Salmo \it d\it* e
\s2 H \it i\it*
corpo
\v 2 w`)
    assert.deepEqual(
      verse.text.map((t) => [t.type, t.text]),
      [
        ["text", "Texto"],
        ["section", "Título x fim"],
        ["text", "Corpo"],
        ["references", "(Mt 1,2) fim"],
        ["references", "ref a b"],
        ["section", "Livro I II"],
        ["section", "H i"],
        ["text", "corpo"],
      ],
    )
    assert.ok(!verse.text.some((t) => "italic" in t))
  })

  it("keep the words of an element that opens on a span", async () => {
    const verse = await verseOf(String.raw`\p
\v 1 Antes.
\s1 \it Prólogo\it* fim
\r \it (cf. Mt 5,1)\it*
\ms \it Livro\it* I
\p
\v 2 Corpo`)
    assert.deepEqual(
      verse.text.slice(1, 4).map((part) => [part.type, part.text.trim()]),
      [
        ["section", "Prólogo fim"],
        ["references", "(cf. Mt 5,1)"],
        ["section", "Livro I"],
      ],
    )
  })

  it("keep two spans that touch in one heading", async () => {
    const verse = await verseOf(String.raw`\p
\v 1 Antes.
\s1 Livro \it I\it*\it II\it* fim
\p
\v 2 Corpo`)
    assert.equal(
      verse.text.find((part) => part.type === "section")?.text,
      "Livro III fim",
    )
    assert.ok(!verse.text.some((part) => "italic" in part))
  })

  it("does not take a body line that starts with a span", async () => {
    const verse = await verseOf(String.raw`\p
\v 1 Texto
\s1 Título
\it Corpo\it* e mais
\v 2 w`)
    assert.deepEqual(
      verse.text.map((t) => [t.type, t.text]),
      [
        ["text", "Texto"],
        ["section", "Título"],
        ["text", "Corpo"],
        ["text", " e mais"],
      ],
    )
  })
})

describe("footnotes and introductions with italics", () => {
  it("keep a note's italic words and the punctuation right after them", () => {
    assert.deepEqual(
      parseFootnote(
        String.raw`+ \fr 1.1 \ft Ver \it isto\it*. E \+it aquilo\+it*, sim.\f*`,
      ),
      [
        {
          type: "footnote",
          text: "Ver isto. E aquilo, sim.",
          reference: "1.1",
        },
      ],
    )
  })

  it("keep an introduction's italic words", () => {
    const intro = extractBookIntro(
      parseUsfm(String.raw`\id GEN
\toc1 Génesis
\ip Dito \it Não\it*. Fim \it Sim\it*
\c 1
\p
\v 1 x
`).headers,
    )
    assert.deepEqual(intro, [
      { type: "introParagraph", text: "Dito Não. Fim Sim" },
    ])
  })
})
