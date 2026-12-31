import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  arabicTail,
  type BookName,
  beforeJingle,
  beforeSibilant,
  beforeVoice,
  europeanTitle,
  findChapterEnd,
  findChapterOpening,
  findChapterStarts,
  findReadingStart,
  findTitle,
  headingAfter,
  headingBefore,
  losesWords,
  mergePlan,
  OPEN_END,
  parseReadings,
  pastHeadingPause,
  prayerStart,
  quietMiddle,
  type Reading,
  speakersOf,
  stanzaLetterAt,
  voiceAfterSilence,
  voiceOnset,
  withHandles,
} from "./mais365"

const books: BookName[] = [
  { id: "gen", shortName: "Génesis", chapterCount: 50 },
  { id: "job", shortName: "Job", chapterCount: 42 },
  { id: "psa", shortName: "Salmos", chapterCount: 150 },
  { id: "pro", shortName: "Provérbios", chapterCount: 31 },
  { id: "est", shortName: "Ester", chapterCount: 10 },
  { id: "luk", shortName: "Lucas", chapterCount: 24 },
  { id: "mat", shortName: "Mateus", chapterCount: 28 },
  { id: "zec", shortName: "Zacarias", chapterCount: 14 },
  { id: "oba", shortName: "Abdias", chapterCount: 1 },
  { id: "2ki", shortName: "2 Reis", chapterCount: 25 },
  { id: "sng", shortName: "Cântico dos Cânticos", chapterCount: 8 },
]

const read = (text: string) =>
  parseReadings(
    `<p>Bem-vindo!</p><p>Hoje vamos ler ${text}</p><p>O Padre…</p>`,
    books,
  )

const chapters = (text: string) =>
  read(text).readings.map((r) => `${r.bookId} ${r.chapter}`)

describe("parseReadings", () => {
  it("reads books, chapter ranges and verse ranges", () => {
    assert.deepEqual(chapters("Génesis 37; Job 27–28; Provérbios 3:25-27."), [
      "gen 37",
      "job 27",
      "job 28",
      "pro 3",
    ])
  })

  it("keeps the verses of a chapter read only in part", () => {
    assert.deepEqual(
      read("Génesis 12–13; Provérbios 1:1-7; Salmo 119:57–120.").readings,
      [
        { bookId: "gen", chapter: 12 },
        { bookId: "gen", chapter: 13 },
        { bookId: "pro", chapter: 1, verses: [1, 7] },
        { bookId: "psa", chapter: 119, verses: [57, 120] },
      ],
    )
    // Across chapters, the ends read in part (Dia 321 read all of Lucas 22).
    assert.deepEqual(read("Lucas 22:39–24:50.").readings[0], {
      bookId: "luk",
      chapter: 22,
      verses: [39, OPEN_END],
    })
  })

  it("reads the readings after «lemos» too", () => {
    const lemos = (text: string) =>
      parseReadings(`<p>Hoje ${text}</p><p>O P. Bernardo…</p>`, books).readings
    assert.equal(lemos("lemos: Génesis 3; Salmo 45.").length, 2)
    assert.equal(
      lemos("dentro do tempo bíblico lemos: Génesis 10-11; Salmo 50.").length,
      3,
    )
  })

  it("carries the book over a bare chapter and joins with 'e'", () => {
    assert.deepEqual(chapters("Génesis 1 e 2 e o Salmo 19."), [
      "gen 1",
      "gen 2",
      "psa 19",
    ])
  })

  it("spans chapters when a range crosses them", () => {
    assert.deepEqual(chapters("Lucas 22:39–24:50; Provérbios 26:20-23."), [
      "luk 22",
      "luk 23",
      "luk 24",
      "pro 26",
    ])
    assert.deepEqual(chapters("Lucas 20–22:38."), [
      "luk 20",
      "luk 21",
      "luk 22",
    ])
  })

  it("skips Ester's lettered additions and reads its chapters", () => {
    assert.deepEqual(read("Ester 5, D, 6–7; Provérbios 21:13–16.").unparsed, [])
    assert.deepEqual(chapters("Ester 5, D, 6–7."), ["est 5", "est 6", "est 7"])
  })

  it("takes a one-chapter book named without a number", () => {
    assert.deepEqual(chapters("Obadias; Provérbios 18:13–16."), [
      "oba 1",
      "pro 18",
    ])
  })

  it("matches names regardless of accents and case", () => {
    assert.deepEqual(chapters("Cântico dos cânticos 1."), ["sng 1"])
    assert.deepEqual(chapters("2 Reis 25."), ["2ki 25"])
  })

  it("reports what it cannot place instead of guessing", () => {
    assert.deepEqual(read("Crónicas 9; Salmo 48.").unparsed, ["Crónicas 9"])
    assert.deepEqual(chapters("Crónicas 9; Salmo 48."), ["psa 48"])
  })

  it("stops at the end of the announcement", () => {
    assert.deepEqual(
      chapters(
        "Salmo 147.O Padre Lourenço Lino acompanha-nos — Sansão e Dalila",
      ),
      ["psa 147"],
    )
  })

  it("finds nothing in an episode that announces no readings", () => {
    assert.deepEqual(parseReadings("<p>Introdução à Igreja</p>", books), {
      readings: [],
      unparsed: [],
    })
  })
})

describe("findChapterStarts", () => {
  const segments = [
    { start: 0, text: " Olá, bem-vindo ao Mais 365" },
    { start: 50, text: " e vamos ouvir Génesis 5 e 6 e o Salmo 136" },
    { start: 56.5, text: " Génesis 5" },
    { start: 63.8, text: " Este é o livro da descendência de Adão" },
    { start: 280.8, text: " Génesis 6" },
    { start: 492.1, text: " Salmo 136." },
    { start: 626.7, text: " Eu sou o Padre Miguel. Em Génesis 6 vimos…" },
  ]
  const readings = [
    { bookId: "gen", chapter: 5 },
    { bookId: "gen", chapter: 6 },
    { bookId: "psa", chapter: 136 },
  ]

  it("starts each chapter at its spoken heading, not at the announcement", () => {
    assert.deepEqual(
      findChapterStarts(segments, readings, books),
      [56.5, 280.8, 492.1],
    )
  })

  it("hears a letter's heading, with or without a chapter number", () => {
    const letters: BookName[] = [
      { id: "1th", shortName: "1 Tessalonicenses", chapterCount: 5 },
      { id: "jas", shortName: "Tiago", chapterCount: 5 },
      { id: "3jn", shortName: "3 João", chapterCount: 1 },
    ]
    const heard = [
      { start: 10, text: " Primeira Carta aos Tessalonicenses 1" },
      { start: 90, text: " 1ª Carta aos Tessalonicenses 2" },
      { start: 170, text: " Carta de São Tiago 1" },
      { start: 250, text: " Terceira carta de João" },
    ]
    assert.deepEqual(
      findChapterStarts(
        heard,
        [
          { bookId: "1th", chapter: 1 },
          { bookId: "1th", chapter: 2 },
          { bookId: "jas", chapter: 1 },
          { bookId: "3jn", chapter: 1 },
        ],
        letters,
      ),
      [10, 90, 170, 250],
    )
  })

  it("doesn't take a book named in the announcement for its heading", () => {
    const heard = [
      { start: 5, text: " Hoje vamos ouvir" },
      { start: 8, text: " Judas" },
      { start: 9, text: " e Provérbios 30." },
      { start: 40, text: " Judas" },
    ]
    assert.deepEqual(
      findChapterStarts(
        heard,
        [{ bookId: "jud", chapter: 1 }],
        [{ id: "jud", shortName: "Judas", chapterCount: 1 }],
      ),
      [40],
    )
  })

  it("starts an unannounced first reading after the day's announcement", () => {
    // Dia 6: "…vamos ouvir Génesis 12 e 13," | "Jó 1 e 2 e Provérbios 1, 1 a 7."
    // then Génesis 12 read straight away; Jó and Provérbios headed, the
    // latter cut by Whisper to its verses.
    const day6 = [
      { start: 42.3, text: " Hoje é o dia 6 e vamos ouvir Génesis 12 e 13," },
      { start: 50.1, text: " Jó 1 e 2 e Provérbios 1, 1 a 7." },
      { start: 58.3, text: " O Senhor disse a Abrão, deixa a tua terra" },
      { start: 254.4, text: " Génesis 13" },
      { start: 380, text: " Jó I" },
      { start: 632.3, text: " Jó 2" },
      { start: 770.8, text: " 1 a 7" },
    ]
    assert.deepEqual(
      findChapterStarts(
        day6,
        [
          { bookId: "gen", chapter: 12 },
          { bookId: "gen", chapter: 13 },
          { bookId: "job", chapter: 1 },
          { bookId: "job", chapter: 2 },
          { bookId: "pro", chapter: 1, verses: [1, 7] },
        ],
        books,
      ),
      [58.3, 254.4, 380, 632.3, 770.8],
    )
  })

  // Dia 270: Whisper heard "Zacarias 8" as "Ascarias 8".
  it("takes a heading Whisper misheard as it often does", () => {
    assert.deepEqual(
      findChapterStarts(
        [
          { start: 637.8, text: " Zacarias 7" },
          { start: 762.3, text: " Ascarias 8" },
        ],
        [
          { bookId: "zec", chapter: 7 },
          { bookId: "zec", chapter: 8 },
        ],
        books,
      ),
      [637.8, 762.3],
    )
  })

  // Dia 262: "Mateus 16" never heard; "capítulo 16" in the commentary after
  // the readings was taken for it, and Mateus 17 and Provérbios 19 after it.
  it("leaves a heading unheard once a later reading's comes first", () => {
    const day262 = [
      { start: 293.2, text: " Mateus 15" },
      { start: 831.2, text: " Mateus 17" },
      { start: 1064.7, text: " Provérbios 19" },
      { start: 1148.4, text: " nestes capítulos" },
      { start: 1411.8, text: " 16" },
      { start: 1600, text: " Mateus 17 diz-nos" },
    ]
    assert.deepEqual(
      findChapterStarts(
        day262,
        [
          { bookId: "mat", chapter: 15 },
          { bookId: "mat", chapter: 16 },
          { bookId: "mat", chapter: 17 },
          { bookId: "pro", chapter: 19, verses: [9, 12] },
        ],
        books,
      ),
      [293.2, undefined, 831.2, 1064.7],
    )
  })

  it("leaves a chapter without a heading unknown and keeps looking after it", () => {
    const withoutFirst = segments.filter((s) => s.start !== 56.5)
    assert.deepEqual(findChapterStarts(withoutFirst, readings, books), [
      undefined,
      280.8,
      492.1,
    ])
  })

  // Dia 20: "…e vamos ouvir Génesis 38" | "Jó 29 e 30" | "Provérbios 3, 28 a 32".
  it("takes no heading from the day's announcement of its readings", () => {
    const announced = [
      { start: 47.2, text: " e vamos ouvir Génesis 38" },
      { start: 49.5, text: " Jó 29 e 30" },
      { start: 59, text: " Naquele tempo, Judá apartou-se dos seus irmãos" },
      { start: 300, text: " Jó 29" },
    ]
    assert.deepEqual(
      findChapterStarts(announced, [{ bookId: "job", chapter: 29 }], books),
      [300],
    )
  })

  // The announcement names a later reading with its verses: no reason to
  // think the readings before it unheard.
  it("finds every heading past an announcement naming a later reading", () => {
    const day20 = [
      { start: 47.2, text: " e vamos ouvir Génesis 38" },
      { start: 49.5, text: " Jó 29 e 30" },
      { start: 52, text: " Provérbios 3, 28 a 32." },
      { start: 59, text: " Naquele tempo, Judá apartou-se dos seus irmãos" },
      { start: 300, text: " Jó 29" },
      { start: 500, text: " Jó 30" },
      { start: 700, text: " Provérbios 3, 28 a 32" },
    ]
    assert.deepEqual(
      findChapterStarts(
        day20,
        [
          { bookId: "gen", chapter: 38 },
          { bookId: "job", chapter: 29 },
          { bookId: "job", chapter: 30 },
          { bookId: "pro", chapter: 3, verses: [28, 32] },
        ],
        books,
      ),
      [59, 300, 500, 700],
    )
  })

  // Dia 65: the announcement runs on to "Salmo 97" in a segment of its own,
  // just before Números 16's heading.
  it("doesn't take a later reading's name in the announcement for a heading", () => {
    const day65 = [
      { start: 49.6, text: " vamos ouvir números 16, Deuteronómio 15 e 16," },
      { start: 58, text: " Salmo 97" },
      { start: 59.9, text: " Números 16" },
      { start: 395.4, text: " Deuteronómio 15" },
      { start: 643.4, text: " Deuteronómio 16" },
      { start: 885.4, text: " Salmo 97" },
    ]
    const withMoses = [
      ...books,
      { id: "num", shortName: "Números", chapterCount: 36 },
      { id: "deu", shortName: "Deuteronómio", chapterCount: 34 },
    ]
    assert.deepEqual(
      findChapterStarts(
        day65,
        [
          { bookId: "num", chapter: 16 },
          { bookId: "deu", chapter: 15 },
          { bookId: "deu", chapter: 16 },
          { bookId: "psa", chapter: 97 },
        ],
        withMoses,
      ),
      [59.9, 395.4, 643.4, 885.4],
    )
  })

  // The announcement can name the next reading alone, as a heading would be.
  it("doesn't take the next reading named in the announcement for its heading", () => {
    const withNumbers = [
      ...books,
      { id: "num", shortName: "Números", chapterCount: 36 },
    ]
    assert.deepEqual(
      findChapterStarts(
        [
          { start: 49.6, text: " vamos ouvir números 16" },
          { start: 58, text: " Salmo 97." },
          { start: 59.9, text: " Números 16" },
          { start: 885.4, text: " Salmo 97" },
        ],
        [
          { bookId: "num", chapter: 16 },
          { bookId: "psa", chapter: 97 },
        ],
        withNumbers,
      ),
      [59.9, 885.4],
    )
  })

  it("hears ordinals, 'Livro de' and Esther's old spelling", () => {
    const spoken = [
      { start: 1, text: " 2º Livro dos Reis 25" },
      { start: 2, text: " Segundo o livro das Crónicas, 36" },
      { start: 3, text: " Esther 6" },
      { start: 4, text: " Nos capítulos finais do 2º Livro dos Reis 25" },
    ]
    const wanted = [
      { bookId: "2ki", chapter: 25 },
      { bookId: "2ch", chapter: 36 },
      { bookId: "est", chapter: 6 },
    ]
    const withChronicles = [
      ...books,
      { id: "2ch", shortName: "2 Crónicas", chapterCount: 36 },
    ]
    assert.deepEqual(
      findChapterStarts(spoken, wanted, withChronicles),
      [1, 2, 3],
    )
  })
})

describe("findChapterStarts, misheard", () => {
  it("hears the headings Whisper keeps getting wrong", () => {
    const spoken = [
      { start: 1, text: " Edeias 8" },
      { start: 2, text: " Ozeias 10" },
      { start: 3, text: " Jusué 5" },
      { start: 4, text: " A Ísodo 3" },
    ]
    const wanted = [
      { bookId: "hos", chapter: 8 },
      { bookId: "hos", chapter: 10 },
      { bookId: "jos", chapter: 5 },
      { bookId: "exo", chapter: 3 },
    ]
    const withThem = [
      ...books,
      { id: "hos", shortName: "Oseias", chapterCount: 14 },
      { id: "jos", shortName: "Josué", chapterCount: 24 },
      { id: "exo", shortName: "Êxodo", chapterCount: 40 },
    ]
    assert.deepEqual(findChapterStarts(spoken, wanted, withThem), [1, 2, 3, 4])
  })
})

describe("findChapterEnd", () => {
  const segments = [
    { start: 56.5, end: 63.8, text: " Génesis 5" },
    { start: 63.8, end: 270, text: " Este é o livro da descendência de Adão" },
    { start: 270, end: 278.4, text: " Noé gerou Sem, Cam e Jafet." },
    { start: 280.8, end: 290, text: " Génesis 6" },
    {
      start: 480,
      end: 489.9,
      text: " Noé encontrou graça aos olhos do Senhor.",
    },
    { start: 492.1, end: 500, text: " Salmo 136." },
  ]

  it("ends where the last verse's closing words are said", () => {
    assert.equal(
      findChapterEnd(segments, 56.5, 280.8, "e gerou Sem, Cam e Jafet."),
      278.4,
    )
  })

  it("looks only before the next chapter's start", () => {
    assert.equal(findChapterEnd(segments, 280.8, 492.1, "Cam e Jafet"), 492.1)
  })

  it("falls back to the next chapter's start, or nothing for the last one", () => {
    assert.equal(
      findChapterEnd(segments, 56.5, 280.8, "quinhentos anos"),
      280.8,
    )
    assert.equal(
      findChapterEnd(segments, 492.1, undefined, "o seu amor é eterno"),
      undefined,
    )
  })

  it("finds closing words split across two segments", () => {
    const split = [
      { start: 776.6, end: 779, text: " Bem diz ó minha alma o Senhor" },
      { start: 779, end: 780.5, text: " Aleluia" },
      { start: 780.5, end: 800, text: " Eu sou o Padre Miguel" },
    ]
    assert.equal(
      findChapterEnd(
        split,
        700,
        undefined,
        "Bendiz, ó minha alma, o Senhor! Aleluia!",
      ),
      780.5,
    )
  })

  it("matches two closing words when three are not said alike", () => {
    assert.equal(
      findChapterEnd(segments, 280.8, 492.1, "achou graça ao olhar do Senhor"),
      489.9,
    )
  })

  it("hears the text's 'Ámen' as Whisper's 'Amém', and leaves out a stanza's letter", () => {
    const psalm = [
      { start: 690, end: 695, text: " Bendito seja o Senhor, Deus de Israel," },
      { start: 695, end: 700, text: " desde agora e para sempre. Amém. Amém." },
    ]
    assert.equal(
      findChapterEnd(psalm, 690, undefined, "para sempre. Ámen! Ámen!"),
      700,
    )
    assert.equal(
      findChapterEnd(psalm, 690, undefined, "para sempre. Amém! \n Het"),
      700,
    )
  })

  it("ends at the words before a misheard last one", () => {
    const said = [
      { start: 869, end: 872, text: " conduziste o teu povo como um rebanho" },
      { start: 872.5, end: 875, text: " pela mão de Moisés e de Arão" },
    ]
    assert.equal(
      findChapterEnd(said, 860, undefined, "pela mão de Moisés e de Aarão."),
      875,
    )
  })

  // Deuteronómio 22: verses 19 and 29 close alike; the 29th went unheard.
  it("takes the next chapter's start over closing words said long before it", () => {
    const repeated = [
      {
        start: 540,
        end: 544.7,
        text: " e não poderá repudiá-la em toda a sua vida.",
      },
      { start: 545.5, end: 637, text: " Mas se a acusação for verdadeira" },
      { start: 641.3, end: 650, text: " Oração de um aflito" },
    ]
    assert.equal(
      findChapterEnd(
        repeated,
        384,
        641.3,
        "Não poderá repudiá-la em toda a sua vida.",
      ),
      641.3,
    )
  })
})

describe("findChapterOpening", () => {
  const segments = [
    { start: 600, text: " e ela tornar-se-á a sua mulher porque abusou dela." },
    { start: 641.3, text: " Oração de um aflito que na sua miséria" },
    { start: 656, text: " Senhor, escuta a minha oração" },
  ]

  it("starts a chapter read without its heading where its first verse is said", () => {
    assert.equal(
      findChapterOpening(
        segments,
        384,
        undefined,
        "Oração de um aflito que, na sua miséria, expõe a sua angústia",
      ),
      641.3,
    )
  })

  it("finds the words after a misheard first one", () => {
    const misheard = [
      { start: 232.2, text: " Ao todo, 31 reis." },
      { start: 239, text: " Jusué estava velho, avançado em anos." },
    ]
    assert.equal(
      findChapterOpening(
        misheard,
        50,
        546,
        "Josué estava velho, avançado em anos, e o Senhor disse-lhe",
      ),
      239,
    )
  })

  it("finds nothing outside its window", () => {
    assert.equal(
      findChapterOpening(segments, 384, 641, "Oração de um aflito que na sua"),
      undefined,
    )
  })
})

describe("findTitle", () => {
  it("starts a numbered book's name at its number", () => {
    const named = [
      { start: 100.2, text: " 2" },
      { start: 100.6, text: " Reis" },
      { start: 101.2, text: " 3," },
      { start: 102.0, text: " 1" },
      { start: 102.3, text: " a" },
      { start: 102.5, text: " 7" },
      { start: 104.0, text: " Josafá" },
    ]
    assert.equal(findTitle(named, 100.2, 104, 3)?.start, 99.85)
  })

  // Dia 14: "Provérbios 3, 1 a 4" before Provérbios 3:1.
  const words = [
    { start: 871.9, text: " Provérbios" },
    { start: 872.8, text: " 3," },
    { start: 873.6, text: " 1" },
    { start: 873.9, text: " a" },
    { start: 874.1, text: " 4" },
    { start: 875.8, text: " Meu" },
  ]

  it("says where the chapter's name starts and ends, before the verses named", () => {
    assert.deepEqual(findTitle(words, 871.82, 875.8, 3), {
      start: 871.55,
      end: 873.45,
    })
  })

  // Dia 6: the heading's segment, heard as "1 a 7", starts after the name.
  it("finds a name said before the heading's segment, and a verse 1 after it", () => {
    const dia6 = [
      { start: 764.84, text: " grande." },
      { start: 769.32, text: " Provérbios" },
      { start: 770.1, text: " 1" },
      { start: 770.98, text: " 1" },
      { start: 771.42, text: " a" },
      { start: 771.68, text: " 7" },
      { start: 773.22, text: " Provérbios" },
    ]
    assert.deepEqual(findTitle(dia6, 770.76, 773.22, 1), {
      start: 768.97,
      end: 770.83,
    })
  })

  // Dia 9: the segment starts on the reading before, 5 s ahead of the name.
  it("starts at the name, not at the reading before it in the segment", () => {
    const dia9 = [
      { start: 969.04, text: " não" },
      { start: 969.36, text: " subsistirá" },
      { start: 974.54, text: " Provérbios" },
      { start: 975.2, text: " 2," },
      { start: 975.94, text: " 1" },
      { start: 976.24, text: " a" },
      { start: 976.58, text: " 5" },
    ]
    assert.equal(findTitle(dia9, 969.24, 978.14, 2)?.start, 974.19)
  })

  it("finds nothing for a heading that names no verses, or another chapter", () => {
    assert.equal(findTitle(words.slice(0, 2), 871.82, 875.8, 3), undefined)
    assert.equal(findTitle(words, 871.82, 875.8, 4), undefined)
  })
})

describe("findReadingStart", () => {
  // Dia 154: Whisper lost Marcos 1:1-3, its words timed from verse 4 on.
  const segments = [
    { start: 40.1, end: 49.2, text: " E agora a leitura." },
    { start: 49.72, end: 50.76, text: " Marcos 1" },
    { start: 52.84, end: 77.12, text: " João Batista apareceu no deserto" },
  ]

  it("begins after a heading said on its own", () => {
    assert.equal(findReadingStart(segments, 49.76, 1), 52.84)
  })

  it("keeps the heading's start when it runs on into the text", () => {
    const runOn = [{ start: 49.72, text: " Marcos 1 Princípio do Evangelho" }]
    assert.equal(findReadingStart(runOn, 49.76, 1), 49.76)
  })

  it("keeps the heading's start for another chapter's number", () => {
    assert.equal(findReadingStart(segments, 49.76, 2), 49.76)
  })
})

describe("beforeVoice", () => {
  const pauses: [number, number][] = [
    [50.8, 51.5],
    [60.2, 60.25],
    [70, 71],
  ]

  // Verses 1 and 2 timed into their first syllable, 3 further on mid-speech.
  it("moves a verse timed just into the voice to just before it", () => {
    assert.deepEqual(
      beforeVoice(
        [
          [1, 51.64],
          [2, 60.4],
          [3, 71.8],
        ],
        pauses,
      ),
      [
        [1, 51.4],
        // A pause shorter than the lead: from its start.
        [2, 60.2],
        [3, 71.8],
      ],
    )
  })

  it("leaves one already before the voice, or that would pass the verse before", () => {
    const early: [number, number][] = [
      [1, 70.95],
      [2, 71.2],
    ]
    assert.deepEqual(beforeVoice(early, pauses), early)
  })
})

describe("pastHeadingPause", () => {
  // Dia 161: «Marcos 16» unheard, then a pause, then «Passado o sábado».
  const pauses: [number, number][] = [
    [381.51, 382.66],
    [383.58, 383.91],
  ]

  it("moves verse 1 out of the heading, to the pause's end", () => {
    const verses: [number, number][] = [
      [1, 380.96],
      [2, 389.98],
    ]
    assert.deepEqual(pastHeadingPause(verses, 379.66, pauses), [
      [1, 382.56],
      [2, 389.98],
    ])
  })

  it("leaves verse 1 already after the pause", () => {
    const verses: [number, number][] = [
      [1, 382.6],
      [2, 389.98],
    ]
    assert.equal(pastHeadingPause(verses, 379.66, pauses), verses)
  })

  it("leaves it when the pause is too late to end a heading", () => {
    const verses: [number, number][] = [
      [1, 380.96],
      [2, 389.98],
    ]
    assert.equal(pastHeadingPause(verses, 377, pauses), verses)
  })

  // 1 Crónicas 1: «Adão, Set, Enós,», verses shorter than the pause's wait.
  it("never takes verse 1 past verse 2", () => {
    const verses: [number, number][] = [
      [1, 295.96],
      [2, 299.05],
    ]
    assert.equal(pastHeadingPause(verses, 295.96, [[298.4, 299.5]]), verses)
  })
})

describe("losesWords", () => {
  // Dia 154: Marcos 1:1-4 read in 24 s, heard as verse 4's 16 words.
  const lost =
    " João Batista apareceu no deserto a pregar um batismo de arrependimento para a remissão dos pecados."

  it("finds a long stretch heard as too few words", () => {
    assert.equal(
      losesWords([{ start: 52.84, end: 77.12, text: lost }], 49.76, 373.82),
      true,
    )
  })

  it("passes a stretch read at its pace", () => {
    const read = `${lost} ${lost} ${lost}`
    assert.equal(
      losesWords([{ start: 52.84, end: 77.12, text: read }], 49.76, 373.82),
      false,
    )
  })

  it("looks only within the reading", () => {
    assert.equal(
      losesWords([{ start: 52.84, end: 77.12, text: lost }], 100, 373.82),
      false,
    )
  })
})

describe("mergePlan", () => {
  const before = {
    chapters: {
      "mrk/1": [{ day: 154, start: 49.76 }],
      "mrk/3": [{ day: 155, start: 51.3 }],
      "pro/3": [
        { day: 14, start: 871.82 },
        { day: 15, start: 1021.24 },
      ],
    },
    days: [{ day: 14 }, { day: 15 }, { day: 154 }, { day: 155 }],
  }

  it("replaces the days run again and keeps the rest", () => {
    const run = {
      chapters: {
        "mrk/1": [{ day: 154, start: 50 }],
        "pro/3": [{ day: 14, start: 872 }],
      },
      days: [{ day: 14 }, { day: 154 }],
    }
    const merged = mergePlan(before, run)
    assert.deepEqual(merged.chapters["mrk/1"], [{ day: 154, start: 50 }])
    assert.deepEqual(merged.chapters["mrk/3"], [{ day: 155, start: 51.3 }])
    assert.deepEqual(
      merged.chapters["pro/3"].map((entry) => entry.day).sort(),
      [14, 15],
    )
    assert.deepEqual(
      merged.days.map((day) => day.day).sort((a, b) => a - b),
      [14, 15, 154, 155],
    )
  })

  it("keeps the chapters in their order", () => {
    const run = {
      chapters: { "mrk/1": [{ day: 154, start: 50 }] },
      days: [{ day: 154 }],
    }
    assert.deepEqual(Object.keys(mergePlan(before, run).chapters), [
      "mrk/1",
      "mrk/3",
      "pro/3",
    ])
  })

  // The full run merges into an empty plan: a day that failed partway
  // leaves no chapter listing it, as the day itself isn't written.
  it("leaves out a failed day's timings from a full run", () => {
    const merged = mergePlan(
      { chapters: {}, days: [] },
      {
        chapters: {
          "mrk/1": [{ day: 154, start: 50 }],
          "mrk/3": [{ day: 155, start: 60 }],
        },
        days: [{ day: 154 }],
      },
    )
    assert.deepEqual(merged.chapters, { "mrk/1": [{ day: 154, start: 50 }] })
    assert.deepEqual(merged.days, [{ day: 154 }])
  })

  it("keeps a day that failed partway as it was", () => {
    const run = {
      chapters: { "mrk/3": [{ day: 155, start: 60 }] },
      days: [],
    }
    assert.deepEqual(mergePlan(before, run).chapters["mrk/3"], [
      { day: 155, start: 51.3 },
    ])
  })

  it("drops a chapter a day no longer reads", () => {
    const merged = mergePlan(before, { chapters: {}, days: [{ day: 155 }] })
    assert.equal(merged.chapters["mrk/3"], undefined)
  })
})

describe("voiceOnset", () => {
  // Dia 269 in 20 ms frames from 486.06 s: the jingle's tail, «Zacarias 4»
  // from 486.34, the «c» a 40 ms dip at 486.60. Whisper put it at 486.78.
  const dia269 = [
    -40.2, -39.3, -37.9, -40.6, -42.0, -38.5, -40.8, -43.9, -40.0, -40.5, -43.4,
    -42.4, -40.6, -41.8, -20.9, -18.0, -17.2, -17.5, -18.4, -19.7, -21.3, -19.1,
    -15.6, -16.2, -16.2, -20.7, -31.7, -40.0, -42.6, -27.3, -27.1, -15.3, -15.6,
    -16.2, -16.1, -17.6, -17.6, -16.5,
  ]

  it("goes back past a word's own dip to where the voice comes in", () => {
    assert.equal(voiceOnset(dia269, 0.02, 486.06, 486.68), 486.34)
  })

  it("stays put without a gap within reach (the voice over the jingle)", () => {
    const steady = dia269.map(() => -18)
    assert.equal(voiceOnset(steady, 0.02, 486.06, 486.68), 486.68)
  })

  it("never goes back further than ONSET_REACH", () => {
    // Dia 191: silence 1 s back, before a short jingle, not the voice.
    const early = [...Array(10).fill(-60), ...Array(60).fill(-18)]
    assert.equal(voiceOnset(early, 0.02, 485.5, 486.68), 486.68)
  })

  it("never moves a start later", () => {
    // The gap ends 0.02 s past Whisper's time.
    const late = [-18, -18, -60, -60, -60, -60, -18, -18, -18]
    assert.equal(voiceOnset(late, 0.02, 486.6, 486.68), 486.68)
  })
})

describe("voiceAfterSilence", () => {
  // Dia 8 in 0.1 s frames from 62 s: silent until «Génesis 16» at 63.6.
  const dia8 = [...Array(16).fill(-99), -31.2, -20.4, -19.4, -18.9]

  it("goes on past silence to just before the voice", () => {
    assert.equal(voiceAfterSilence(dia8, 0.1, 62, 66.4), 63.55)
  })

  it("leaves a start on sound (the jingle, or the voice) alone", () => {
    assert.equal(voiceAfterSilence([-30, ...dia8], 0.1, 62, 66.4), 62)
  })

  it("stays put rather than go past the first word or verse 1", () => {
    assert.equal(voiceAfterSilence(dia8, 0.1, 62, 63), 62)
  })

  // Dia 38: «Êxodo 19», 3 s of silence, then verse 1: the heading is the
  // first word heard, and the start stays before it.
  it("keeps a heading said before a long pause", () => {
    const exodus = [-20, -19, -21, ...Array(30).fill(-99), -18, -17]
    assert.equal(voiceAfterSilence(exodus, 0.1, 53.66, 54.2), 53.66)
  })

  // Its real start, 56.96: the jingle's tail fading out, then the silence.
  const fading = [
    -38.7, -41.6, -44.2, -45.6, -48.5, -51.2, -53.6, -53.6, -56.5, -64.9,
  ]

  it("goes on past the jingle's tail and a long silence after it", () => {
    assert.equal(voiceAfterSilence([...fading, ...dia8], 0.2, 0, 10), 5.15)
  })

  it("keeps a heading followed by its own pause before verse 1", () => {
    // «Génesis 16», 1.5 s of silence, then «Sarai».
    const heading = [-20, -19, -21, -20, -22, ...Array(15).fill(-99), -20]
    assert.equal(voiceAfterSilence(heading, 0.1, 0, 3), 0)
  })
})

describe("headingBefore", () => {
  const zec: BookName = { id: "zec", shortName: "Zacarias", chapterCount: 14 }
  const reading = { bookId: "zec", chapter: 12 } as Reading
  // Dia 272: «Zacarias 12» ends a segment; the start was its first verse.
  const words = [
    { start: 392.1, text: " Senhor." },
    { start: 393.6, text: " Zacarias" },
    { start: 394.7, text: " 12" },
    { start: 395.9, text: " Oráculo" },
  ]

  it("finds the heading said as the last words before the start", () => {
    assert.equal(headingBefore(words, 395.75, reading, [zec]), 393.6)
  })

  it("finds a heading the start falls in the middle of: «Daniel ‖ 11»", () => {
    assert.equal(headingBefore(words, 394.2, reading, [zec]), 393.6)
  })

  it("leaves a heading whose words are seconds apart: a stray early syllable", () => {
    const gen: BookName = { id: "gen", shortName: "Génesis", chapterCount: 50 }
    // Dia 15: «G» timed at 347.5, «énesis 30» at 351.7.
    const stray = [
      { start: 347.5, text: " Génesis" },
      { start: 352.4, text: " 30" },
    ]
    assert.equal(
      headingBefore(stray, 352.8, { bookId: "gen", chapter: 30 } as Reading, [
        gen,
      ]),
      undefined,
    )
  })

  it("leaves it when other words follow the heading, or none was said", () => {
    assert.equal(headingBefore(words, 397, reading, [zec]), undefined)
    assert.equal(
      headingBefore(words, 395.75, { ...reading, chapter: 11 }, [zec]),
      undefined,
    )
  })
})

describe("arabicTail", () => {
  it("reads a heading's number written as a numeral or a word", () => {
    assert.equal(arabicTail("jo i"), "jo 1")
    assert.equal(arabicTail("ben sira xx"), "ben sira 20")
    assert.equal(arabicTail("ben sira xliv"), "ben sira 44")
    assert.equal(arabicTail("bene cera cinco"), "bene cera 5")
    assert.equal(arabicTail("marcos 4"), "marcos 4")
    assert.equal(arabicTail("ben sira"), "ben sira")
  })
})

describe("parseReadings across chapters read in part", () => {
  const luke: BookName = { id: "luk", shortName: "Lucas", chapterCount: 24 }
  it("keeps the verses at a range's ends: 20–22:38, 22:39–24:50", () => {
    assert.deepEqual(
      parseReadings("Hoje vamos ler Lucas 20–22:38.", [luke]).readings,
      [
        { bookId: "luk", chapter: 20 },
        { bookId: "luk", chapter: 21 },
        { bookId: "luk", chapter: 22, verses: [1, 38] },
      ],
    )
    assert.deepEqual(
      parseReadings("Hoje vamos ler Lucas 22:39–24:50.", [luke]).readings,
      [
        { bookId: "luk", chapter: 22, verses: [39, OPEN_END] },
        { bookId: "luk", chapter: 23 },
        { bookId: "luk", chapter: 24, verses: [1, 50] },
      ],
    )
  })
})

describe("headingAfter", () => {
  const deu: BookName = {
    id: "deu",
    shortName: "Deuteronómio",
    chapterCount: 34,
  }
  const reading = { bookId: "deu", chapter: 20 } as Reading
  // Dia 67: the segment «Deuteronómio» starts at 630.4, the name at 635.48.
  const words = [
    { start: 629.6, text: " pé." },
    { start: 635.48, text: " Deuteronómio" },
    { start: 636.8, text: " XX" },
    { start: 637.0, text: " Quando" },
  ]

  it("finds when the heading is heard, after its segment's start", () => {
    assert.equal(headingAfter(words, 630.4, reading, [deu]), 635.48)
  })

  it("finds nothing for another chapter, or past its reach", () => {
    assert.equal(
      headingAfter(words, 630.4, { ...reading, chapter: 21 }, [deu]),
      undefined,
    )
    assert.equal(headingAfter(words, 620, reading, [deu]), undefined)
  })
})

describe("stanzaLetterAt", () => {
  // Dia 43: «Salmo 119, 1 a 56», then «Aleph», then verse 1 at 1045.26.
  const words = [
    { start: 1039.72, text: " 1" },
    { start: 1040.82, text: " 56" },
    { start: 1043.38, text: " Aleph" },
    { start: 1045.26, text: " Felizes" },
  ]

  it("finds the stanza's letter said between the heading and verse 1", () => {
    assert.equal(stanzaLetterAt(words, "Alef", 1039.57, 1045.26), 1043.38)
    assert.equal(
      stanzaLetterAt(words, "\u200b Alef", 1039.57, 1045.26),
      1043.38,
    )
  })

  it("leaves a verse 0 that is no stanza letter, or one not said", () => {
    assert.equal(
      stanzaLetterAt(words, "Ao diretor do coro", 1039.57, 1045.26),
      undefined,
    )
    assert.equal(stanzaLetterAt(words, "Bet", 1039.57, 1045.26), undefined)
  })
})

describe("quietMiddle", () => {
  // Dia 6, from 769.83 in 0.05 s frames: «um» to 770.15, silence to 770.75,
  // then «um a sete».
  const dia6 = [
    -14, -15, -17, -20, -30, -50, -49, -51, -50, -51, -50, -51, -52, -54, -55,
    -56, -45, -15, -13,
  ]

  it("finds the middle of the pause between two words", () => {
    assert.equal(quietMiddle(dia6, 0.05, 769.83, 770.83), 770.38)
  })

  it("keeps the fallback where there's no pause", () => {
    assert.equal(
      quietMiddle([-14, -15, -16, -15], 0.05, 769.83, 770.83),
      770.83,
    )
    assert.equal(quietMiddle([], 0.05, 769.83, 770.83), 770.83)
  })
})

describe("prayerStart", () => {
  const at = (start: number, text: string) => ({ start, text })
  const tail = [
    at(1004, "Maria, Mãe da Igreja"),
    at(1011, "Amém."),
    at(1012, "Até ao próximo episódio."),
    at(1019.78, "A minha alma"),
    at(1020.72, "glorifica o Senhor"),
    at(1021.82, "e o meu espírito"),
    at(1023.5, "se alegra em Deus,"),
    at(1033.08, "O Todo-Poderoso"),
    at(1033.86, "fez em mim maravilhas,"),
    at(1065.8, "Glória ao Pai,"),
    at(1080.94, "Final do dia 191,"),
  ]

  it("finds the Magnificat's first line, split over two segments", () => {
    assert.equal(prayerStart(tail, 900), 1019.78)
  })

  it("starts at the first line heard when its opening isn't heard", () => {
    const misheard = tail.map((segment) =>
      segment.start === 1019.78 ? at(1019.78, "(música)") : segment,
    )
    assert.equal(prayerStart(misheard, 900), 1020.72)
  })

  it("finds none in a day without it, or before the reflection", () => {
    assert.equal(prayerStart(tail.slice(0, 3), 900), undefined)
    assert.equal(prayerStart(tail, 1030), undefined)
  })

  it("isn't fooled by a few of its lines quoted in the reflection", () => {
    const quoted = [
      at(900, "no Magnificat nós ouvimos"),
      at(901, "derrubou os poderosos"),
      at(902, "e exaltou os humildes"),
      at(903, "aos famintos encheu de bens"),
      at(904, "e aos ricos despediu de mãos vazias"),
      at(906, "essas palavras dão sentido"),
      ...tail,
    ]
    assert.equal(prayerStart(quoted, 800), 1019.78)
  })

  it("isn't fooled by one line of it quoted in the reflection", () => {
    const quoted = [
      at(950, "como diz Maria, a sua misericórdia se estende"),
      ...tail,
    ]
    assert.equal(prayerStart(quoted, 900), 1019.78)
  })

  it("finds its opening split over three segments", () => {
    const split = [
      at(100, "A minha"),
      at(101, "alma"),
      at(102, "glorifica o Senhor"),
      at(103, "e o meu espírito se alegra em Deus"),
      at(104, "fez em mim maravilhas"),
    ]
    assert.equal(prayerStart(split, 0), 100)
  })

  it("counts lines, not segments: three in one segment are enough", () => {
    const one = [
      at(
        100,
        "A minha alma glorifica o Senhor e o meu espírito se alegra em Deus, o Todo-Poderoso fez em mim maravilhas",
      ),
    ]
    assert.equal(prayerStart(one, 0), 100)
  })

  it("keeps the start when Whisper's repeats split the prayer (Dia 232)", () => {
    const split = [
      at(1023.96, "A minha alma glorifica o Senhor"),
      at(1035.2, "E o meu espírito"),
      at(1036.74, "Se alegra em Deus"),
      at(1038.3, "Porque pôs os olhos"),
      at(1040.34, "Na humildade"),
      ...Array.from({ length: 12 }, (_, i) => at(1043 + i, "E o meu espírito")),
      at(
        1059.06,
        "Aos famintos encheu de bens e aos ricos despediu de mãos vazias.",
      ),
      at(1070.56, "Acolheu a Israel seu servo"),
    ]
    assert.equal(prayerStart(split, 900), 1023.96)
  })

  it("counts a line once, however many of its phrases are heard", () => {
    const twice = [
      at(100, "A minha alma glorifica"),
      at(101, "glorifica o Senhor"),
      at(102, "o meu espírito se alegra em Deus"),
    ]
    assert.equal(prayerStart(twice, 0), undefined)
  })
})

describe("europeanTitle", () => {
  it("spells the feed's Brazilian forms as the Bible's text does", () => {
    assert.equal(
      europeanTitle("Dia 191 - O exílio Babilônico"),
      "Dia 191 - O exílio babilónico",
    )
    assert.equal(
      europeanTitle("Introdução ao tempo do Exilio"),
      "Introdução ao tempo do Exílio",
    )
    assert.equal(europeanTitle("O livro de Tobit"), "O livro de Tobite")
    assert.equal(
      europeanTitle("Egito, Assíria e Israel"),
      "Egipto, Assíria e Israel",
    )
    assert.equal(europeanTitle("No princípio"), "No princípio")
  })
})

describe("beforeJingle", () => {
  // 10 frames of 0.1 s from 10 s, voice in the first `spoken`; jingle at 11 s.
  const heard = (spoken: number) =>
    Array.from({ length: 10 }, (_, i) => (i < spoken ? -20 : -70))

  it("draws an end back to its clearance before the jingle", () => {
    assert.equal(beforeJingle(heard(3), 0.1, 10, 11.5, 11), 10.7)
  })

  it("stops short of the voice", () => {
    assert.equal(beforeJingle(heard(9), 0.1, 10, 10.97, 11), 10.97)
    assert.equal(beforeJingle(heard(8), 0.1, 10, 10.97, 11), 10.9)
  })

  it("leaves an end alone with no levels to judge the voice by", () => {
    assert.equal(beforeJingle([], 0.1, 10, 11.5, 11), 11.5)
  })

  it("never moves an end later, nor one under which the voice runs", () => {
    assert.equal(beforeJingle(heard(3), 0.1, 10, 10.5, 11), 10.5)
    assert.equal(beforeJingle(heard(10), 0.1, 10, 11.5, 11), 11.5)
  })
})

describe("beforeSibilant", () => {
  // 17 frames of 0.1 s from 8.8 s, quiet but for [first, last).
  const heard = (first: number, last: number) =>
    Array.from({ length: 17 }, (_, i) => (i >= first && i < last ? -30 : -85))

  it("draws a start on the vowel back before the «s»", () => {
    assert.equal(beforeSibilant(heard(10, 15), 0.1, 8.8, 10), 9.7)
  })

  it("never moves a start later, nor far, nor without a sound", () => {
    assert.equal(beforeSibilant(heard(13, 17), 0.1, 8.8, 10), 10)
    assert.equal(beforeSibilant(heard(8, 15), 0.1, 8.8, 10.2), 10.2)
    assert.equal(beforeSibilant(heard(0, 0), 0.1, 8.8, 10), 10)
  })
})

describe("speakersOf", () => {
  const day = (who: string) =>
    `<p>Bem-vindo ao dia 266 do Evangelho de São Mateus! Hoje vamos ler Mateus 27–28; Provérbios 19:25–29.</p> <p>${who} acompanha-nos no tema do dia — Filho do Pai — com explicação breve e oração.</p>`
  const heard = (...others: string[]) => ["Francisco Mendes", ...others]

  it("names the reader, then who accompanies the day", () => {
    for (const [said, name] of [
      ["O Padre João Moita", "Padre João Moita"],
      ["D. José Miguel Pereira", "D. José Miguel Pereira"],
      ["O D. Alexandre Palma", "D. Alexandre Palma"],
      ["O P. Bernardo Trocado", "Padre Bernardo Trocado"],
      ["O Bispo Rui Gouveia", "Bispo Rui Gouveia"],
      ["O Padre Duarte Andrade e Sousa", "Padre Duarte Andrade e Sousa"],
      [
        "O Padre Lourenço Abecasis de Carvalho",
        "Padre Lourenço Abecasis de Carvalho",
      ],
    ])
      assert.deepEqual(speakersOf(day(said)), heard(name))
  })

  it("writes António one way", () => {
    assert.deepEqual(
      speakersOf(
        "O Padre Antonio Ribeiro de Matos Acompanha-nos no tema do dia — Indiferença e apatia —",
      ),
      heard("Padre António Ribeiro de Matos"),
    )
  })

  it("names both guests of an introduction's conversation", () => {
    assert.deepEqual(
      speakersOf(
        "Neste episódio, o Francisco Mendes conversa com o Padre Miguel Vasconcelos e o Padre Duarte da Cunha, que nos ajudam a compreender",
      ),
      heard("Padre Miguel Vasconcelos", "Padre Duarte da Cunha"),
    )
    assert.deepEqual(
      speakersOf(
        "Neste episódio, o Francisco Mendes está à conversa com o P. Miguel Vasconcelos e com o P. Francisco Molho. Juntos, ajudam-nos",
      ),
      heard("Padre Miguel Vasconcelos", "Padre Francisco Molho"),
    )
    assert.deepEqual(
      speakersOf(
        "Neste episódio, o Francisco Mendes está à conversa com o P. Miguel Vasconcelos e o P. David Palatino , que nos ajudam",
      ),
      heard("Padre Miguel Vasconcelos", "Padre David Palatino"),
    )
  })

  it("starts the next name at its title, with or without an article", () => {
    for (const between of [" e ", " e o ", " "]) {
      const guests = `Padre Duarte Andrade e Sousa${between}Padre Daniel Nascimento`
      assert.deepEqual(
        speakersOf(`o Francisco Mendes conversa com o ${guests}, que`),
        heard("Padre Duarte Andrade e Sousa", "Padre Daniel Nascimento"),
      )
    }
  })

  it("names no one from a description that says nobody speaks", () => {
    assert.deepEqual(
      speakersOf("Hoje lemos a carta que o Padre António Vieira escreveu."),
      [],
    )
  })
})

describe("withHandles", () => {
  it("adds the handles it has, and no field for the others", () => {
    assert.deepEqual(withHandles(["A", "B", "C"], { A: "a_pt", B: "" }), [
      { name: "A", instagram: "a_pt" },
      { name: "B" },
      { name: "C" },
    ])
  })
})
