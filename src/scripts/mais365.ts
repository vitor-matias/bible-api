// Builds data/mais365.json: for each chapter, the +365 episodes that read it
// and where the reading starts. Runs locally (it needs ffmpeg and whisper-cli)
// and re-runs cheaply, as transcripts are cached in .cache/mais365:
//   npx tsc && node dist/scripts/mais365.js [--days 1-181 | --days 3,19]
// Without --days it writes every day; with it, only those, keeping the rest.
import { execFile, execFileSync, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { promisify } from "node:util"
import {
  alignVerses,
  fillDropped,
  type TimedWord,
  type VerseText,
} from "../services/audio/alignVerses"
import { findTemplate } from "../services/audio/jingle"
import {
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
  ONSET_REACH,
  OPEN_END,
  parseReadings,
  pastHeadingPause,
  prayerStart,
  quietMiddle,
  type Reading,
  type Segment,
  type Speaker,
  speakersOf,
  stanzaLetterAt,
  voiceAfterSilence,
  voiceOnset,
  withHandles,
} from "../services/audio/mais365"
import { mapWithConcurrency } from "../util/concurrency"
import { PRAYER_FIXES } from "./mais365Prayers"

const FEED = "https://anchor.fm/s/fbcf8b30/podcast/rss"
const API = process.env.API_ORIGIN ?? "https://biblia.capuchinhos.org"
const MODEL =
  process.env.WHISPER_MODEL ??
  path.join(os.homedir(), ".cache/whisper/ggml-large-v3-turbo-q5_0.bin")
// Absolute paths, not a PATH lookup (Homebrew's on Apple silicon by default).
const FFMPEG = process.env.FFMPEG ?? "/opt/homebrew/bin/ffmpeg"
const WHISPER = process.env.WHISPER_CLI ?? "/opt/homebrew/bin/whisper-cli"
const CACHE = path.resolve(".cache/mais365")
const OUT = path.resolve("data/mais365.json")

// "1-181", "3,19", or both: "1-5,19".
const daysArg = process.argv.indexOf("--days")
const onlyDays =
  daysArg > 0
    ? new Set(
        process.argv[daysArg + 1].split(",").flatMap((part) => {
          const [from, to = from] = part.split("-").map(Number)
          return Array.from({ length: to - from + 1 }, (_, i) => from + i)
        }),
      )
    : null

// Days worked on at once (--jobs N). Whisper runs on the GPU with 4 threads of
// its own: two at a time keep it busy while the next episode downloads and
// converts, and more mostly queue on the one GPU.
const jobsArg = process.argv.indexOf("--jobs")
const JOBS =
  jobsArg > 0
    ? Math.max(1, Number(process.argv[jobsArg + 1]) || 1)
    : // availableParallelism is Node 18.14+; cpus() before it.
      Math.max(
        1,
        Math.floor((os.availableParallelism?.() ?? os.cpus().length) / 6),
      )

const execAsync = promisify(execFile)

// Where a reading starts, by day, when its heading is never said and its
// first verse can't be found in the transcript (numbers spoken as numerals).
const START_FIXES: Record<number, Record<string, number>> = {
  // Found on the day's announcement, which names the reading: its own
  // heading («Segundo Livro dos Reis 17», «Neemias 11») comes after it, and
  // Números 23 has none, read straight on with «Então Balaão…».
  71: { "num 23": 57.4 },
  183: { "2ki 17": 50.9 },
  279: { "neh 11": 49.3 },
  // «No 18º ano…», straight on from Judite 1.
  246: { "jdt 2": 655.6 },
  // «Lucas 7» said with no pause after Lucas 6's «E foi grande a sua ruína»
  // (ends 431.5 s): found 2 s early, it took that last sentence from Lucas 6.
  315: { "luk 7": 431.6 },
  // The same, with the day's next psalm or proverbs: Deuteronomy 22's last
  // sentence ends at 643.5 s, Esther 4's at 883.9 s.
  69: { "psa 102": 643.6 },
  277: { "pro 21": 884 },
  // Provérbios 25 found at Sabedoria 8,18, which cost Sabedoria its last
  // three verses (to «dizendo de todo o coração», 730.1 s).
  306: { "pro 25": 730.2 },
}

// Verses timed from the pauses in the audio, by day and reading, where
// Whisper's transcripts place them seconds off (Mateus 5's first beatitudes,
// a litany's refrains, a list of names).
const VERSE_FIXES: Record<number, Record<string, Record<number, number>>> = {
  1: { "gen 1": { 1: 64.04 }, "psa 19": { 1: 579.46 } },
  2: { "gen 4": { 24: 530.35, 25: 537.04 } },
  3: { "gen 5": { 6: 104.06, 12: 140.54, 15: 159.87, 24: 215.67 } },
  4: { "gen 9": { 23: 647.95 } },
  5: {
    "gen 11": { 11: 372.98, 27: 457.78, 28: 465.37 },
    "gen 10": { 15: 162.2, 24: 217.56, 29: 243.16 },
  },
  6: { "job 2": { 4: 670.74 }, "job 1": { 20: 601.13 } },
  7: { "gen 14": { 5: 102.21, 9: 145.3, 18: 234.5 }, "gen 15": { 20: 465.99 } },
  8: { "gen 17": { 16: 358.3 } },
  9: { "job 8": { 4: 873.07 }, "gen 19": { 14: 504.4 } },
  11: { "gen 22": { 22: 251.1 }, "gen 23": { 19: 432.25 } },
  13: {
    "gen 26": { 26: 569.24 },
    "job 15": { 1: 658.94 },
    "job 16": { 1: 849.82 },
    "gen 25": { 14: 159.77, 15: 163.16 },
  },
  14: { "gen 27": { 21: 216.95, 22: 225.29 } },
  16: { "gen 31": { 36: 345.94 }, "gen 32": { 9: 592.53 } },
  17: { "gen 34": { 30: 498.3 } },
  18: { "gen 36": { 3: 334.43, 21: 515.89, 36: 627.54 } },
  19: { "gen 37": { 33: 346.14 } },
  23: { "job 36": { 20: 888.53, 21: 889.42 } },
  24: { "gen 46": { 20: 494.16, 28: 556.99 } },
  25: { "gen 47": { 28: 350.18 } },
  26: {
    "gen 50": { 20: 533.64 },
    "job 42": { 17: 896.57 },
    "gen 49": { 29: 299.89 },
  },
  28: { "lev 3": { 8: 553.88 }, "exo 3": { 16: 233.13 } },
  29: { "lev 4": { 8: 673.7, 19: 776.83 } },
  33: { "psa 50": { 1: 844.84 }, "exo 10": { 25: 337.54, 26: 345.69 } },
  35: { "exo 14": { 6: 335.5 } },
  37: {
    "exo 18": { 1: 235.78, 2: 248.63, 5: 271.43, 12: 338.73 },
    "psa 73": { 1: 598.34 },
  },
  38: { "exo 19": { 16: 213.81 } },
  39: { "lev 14": { 13: 485.46 } },
  41: { "exo 23": { 15: 172.33 } },
  42: { "lev 17": { 8: 311.49 } },
  43: {
    "psa 119": { 1: 1045.09, 4: 1061.38 },
    "exo 25": { 23: 224.01, 37: 347.65 },
    "exo 26": { 10: 469.24 },
  },
  44: { "exo 28": { 1: 268.28 } },
  45: { "psa 119": { 169: 1019.59 } },
  46: { "psa 115": { 11: 944.68 }, "exo 30": { 24: 272.27 } },
  47: { "psa 79": { 1: 867.4 } },
  49: { "exo 36": { 1: 356.8 }, "lev 25": { 23: 861.87 } },
  50: {
    "psa 82": { 1: 1017.96 },
    "exo 38": { 22: 471.73 },
    "exo 37": { 1: 62.36 },
  },
  51: {
    "exo 39": { 8: 130.13, 33: 323.9 },
    "exo 40": { 31: 614.89 },
    "psa 83": { 8: 1041.55 },
  },
  54: { "num 3": { 27: 261.06 }, "deu 3": { 3: 508.34 } },
  55: { "deu 4": { 39: 923.9 }, "num 4": { 48: 493.84 } },
  56: { "num 5": { 6: 95.61, 23: 276.29 }, "deu 5": { 18: 509.73 } },
  58: { "psa 92": { 1: 1065.54 } },
  59: { "num 8": { 2: 69, 20: 243.87 }, "num 9": { 9: 394.6 } },
  60: { "deu 9": { 6: 432.13 } },
  61: { "num 11": { 35: 431.85 } },
  62: { "deu 11": { 8: 531.62, 26: 712.32 }, "num 13": { 29: 403.79 } },
  64: { "num 15": { 24: 231.12 } },
  65: { "deu 15": { 19: 594.05 } },
  66: { "num 17": { 20: 230.83 }, "psa 98": { 1: 769.17 } },
  67: { "deu 19": { 3: 441.82 }, "num 18": { 4: 98.29 } },
  68: { "psa 100": { 1: 828.4 } },
  71: { "num 23": { 11: 167.17, 27: 318.57 } },
  73: { "num 26": { 33: 313.83, 35: 335.95 }, "deu 27": { 24: 831.18 } },
  74: { "deu 28": { 20: 693.01 }, "num 27": { 14: 171.43, 15: 186.94 } },
  75: { "num 30": { 15: 507.84 } },
  76: { "num 31": { 17: 198.92 } },
  77: { "num 32": { 38: 380.33 } },
  79: { "deu 33": { 24: 478.23 } },
  80: { "num 36": { 11: 479.21 }, "num 35": { 14: 176.06 } },
  81: { "jos 2": { 1: 246.97 } },
  82: { "jos 6": { 6: 282.68 }, "psa 125": { 4: 905.72 } },
  84: {
    "jos 10": { 1: 54.32, 3: 82.36, 22: 279.1 },
    "jos 11": { 7: 567.96, 10: 598.07 },
  },
  85: {
    "jos 12": { 23: 224.01, 24: 229.93 },
    "jos 13": { 17: 398.71, 18: 405.09, 19: 408.22 },
  },
  86: {
    "jos 18": {
      23: 1036.83,
      24: 1039.57,
      25: 1046.43,
      26: 1049.09,
      27: 1052,
      28: 1055.27,
    },
    "jos 15": {
      22: 264.83,
      23: 268.37,
      26: 278.94,
      27: 282.24,
      28: 285.52,
      32: 300.29,
      34: 312.96,
      36: 321.58,
      37: 330.53,
      38: 333.99,
      41: 343.4,
      44: 357.23,
      51: 397.42,
      54: 409.86,
      56: 421.57,
      57: 424.97,
      59: 434.18,
      62: 451.31,
    },
    "jos 17": { 3: 600.54 },
  },
  87: {
    "jos 19": {
      3: 73.73,
      4: 77.88,
      5: 81.38,
      6: 85.71,
      7: 92.23,
      19: 189.93,
      20: 193.3,
      21: 196.58,
      26: 231.74,
      36: 310.51,
      37: 313.1,
      38: 316.04,
      42: 344.46,
      44: 351.27,
      46: 358.97,
    },
    "jos 21": { 22: 699.96 },
  },
  88: { "jos 22": { 20: 272.43 }, "jos 24": { 9: 746.97 } },
  89: {
    "jdg 1": { 6: 98.27, 7: 106.6 },
    "jdg 3": { 26: 885.05 },
    "rut 1": { 3: 976.63 },
  },
  90: {
    "jdg 4": { 13: 175.7 },
    "rut 2": { 11: 700.03 },
    "jdg 5": { 23: 510.21 },
  },
  91: { "jdg 8": { 29: 1105.97 }, "jdg 7": { 1: 483.12 } },
  92: { "rut 4": { 19: 1378.09, 20: 1381.76 }, "jdg 9": { 26: 296.68 } },
  93: {
    "jdg 14": { 3: 449.45 },
    "jdg 12": { 2: 64.35 },
    "psa 146": { 1: 883.64 },
  },
  94: { "jdg 17": { 10: 541.47 } },
  95: { "jdg 20": { 28: 680.62 } },
  96: { "1sa 2": { 1: 322.33, 26: 555.44 } },
  97: { "1sa 3": { 5: 84.22 } },
  99: { "jhn 1": { 17: 160.81 } },
  100: { "jhn 4": { 29: 257.63 } },
  105: { "jhn 19": { 36: 372, 37: 377.74, 38: 383.33 } },
  109: { "1sa 15": { 17: 208.05 } },
  114: { "1sa 23": { 22: 249.94 } },
  120: {
    "1ch 1": {
      10: 345.19,
      16: 370.21,
      18: 384.4,
      20: 397.09,
      21: 401.57,
      23: 408.09,
      30: 438.91,
      31: 443.08,
    },
  },
  121: {
    "2sa 2": { 10: 136.62, 32: 330.99 },
    "1ch 2": { 41: 575.5, 44: 593.77 },
  },
  122: {
    "1ch 4": { 2: 602.33, 34: 830.84, 35: 834.92, 36: 840.75, 37: 847.87 },
    "1ch 3": { 8: 467.31 },
  },
  123: {
    "1ch 5": { 39: 479.85, 41: 487.16 },
    "1ch 6": { 53: 814.28, 64: 881.9, 66: 892.55 },
  },
  124: {
    "1ch 7": { 7: 325.1, 32: 528.74, 37: 557.34 },
    "1ch 8": {
      4: 604.07,
      5: 606.77,
      8: 622.24,
      10: 634.53,
      11: 640.07,
      16: 662.81,
      17: 666.69,
      18: 670.11,
      19: 674.4,
      20: 676.22,
      21: 678.88,
      23: 685.66,
      24: 687.95,
      25: 690.95,
      26: 694.41,
      27: 697.67,
      32: 721.97,
      37: 751.31,
    },
    "2sa 5": { 15: 177.25, 16: 181.65 },
  },
  125: {
    "1ch 9": { 5: 575.6, 14: 645.04, 15: 653.47, 17: 671.44 },
    "2sa 6": { 21: 244.9 },
  },
  126: {
    "1ch 11": { 27: 600.37, 29: 608.15, 46: 683.76 },
    "2sa 8": { 13: 170.57, 17: 204.02 },
  },
  127: {
    "1ch 12": { 5: 234.59, 6: 239.31, 7: 244.77 },
    "2sa 9": { 6: 102.63, 8: 130.95 },
  },
  129: {
    "1ch 15": { 19: 587.33, 20: 592.36, 21: 601.65 },
    "psa 32": { 1: 693.53 },
    "1ch 14": { 5: 347.74 },
  },
  131: {
    "psa 35": { 6: 715.36, 7: 720.53, 13: 759.17, 16: 782.29, 17: 786.45 },
  },
  132: { "psa 14": { 1: 539.85, 6: 577.2 } },
  134: { "1ch 21": { 28: 553.45 }, "2sa 16": { 16: 220.8 } },
  135: { "2sa 17": { 1: 57.88, 15: 198.51 } },
  136: {
    "2sa 18": { 18: 229.94, 19: 246.97 },
    "1ch 23": { 7: 447.67, 8: 450.71, 9: 456.72 },
  },
  137: { "2sa 19": { 25: 306.25 } },
  139: { "2sa 21": { 4: 94.01, 22: 292.04 } },
  140: { "1ch 27": { 25: 544.1 } },
  141: { "2sa 23": { 26: 280.24, 27: 284.04, 29: 290.19, 34: 311.14 } },
  142: { "psa 30": { 1: 657.64 } },
  145: { "1ki 3": { 14: 202.05 } },
  146: { "1ki 4": { 9: 109.02, 12: 126.29, 15: 154.87 } },
  147: {
    "1ki 5": { 6: 107.84 },
    "2ch 7": { 15: 533.48 },
    "2ch 8": { 18: 795.14 },
  },
  149: { "ecc 1": { 1: 551.45, 12: 630.11 } },
  151: { "1ki 9": { 23: 271.47, 28: 316.68 } },
  153: { "1ki 11": { 3: 86.62, 26: 307.4 } },
  154: { "mrk 2": { 21: 555.8 }, "mrk 1": { 15: 152.83 } },
  158: { "mrk 10": { 5: 465.94, 21: 570.84, 34: 699.93, 36: 717.94 } },
  159: { "mrk 11": { 4: 80.32 } },
  160: { "mrk 13": { 23: 218.22 }, "mrk 14": { 15: 440.75 } },
  162: {
    "2ch 11": { 9: 640, 10: 643.22 },
    "1ki 12": { 12: 160.67, 25: 300.95, 31: 354.31 },
  },
  163: { "2ch 12": { 9: 499.11 } },
  164: { "1ki 14": { 2: 61.43, 21: 286.22 } },
  166: { "1ki 18": { 20: 462.26 }, "2ch 18": { 10: 883.23 } },
  167: { "2ch 20": { 37: 1173.94 } },
  168: { "1ki 21": { 3: 80.74, 20: 251.24 }, "2ch 22": { 8: 638.42 } },
  169: { "1ki 22": { 11: 161.73 } },
  170: { "2ki 1": { 2: 58.83 } },
  171: { "2ki 2": { 5: 108.7 } },
  172: { "2ch 26": { 19: 514.45 } },
  173: { "2ch 28": { 20: 727.57 } },
  174: { "2ki 5": { 1: 52.52, 11: 151.31 } },
  175: {
    "hos 5": { 8: 920.95 },
    "2ki 6": { 26: 303.45 },
    "hos 6": { 3: 1010.13, 8: 1053.66 },
  },
  176: { "2ki 8": { 12: 182.55 }, "psa 108": { 3: 827.89 } },
  177: { "2ki 9": { 29: 408.71 }, "psa 109": { 23: 1087.46 } },
  178: { "amo 1": { 13: 598.62 } },
  179: { "2ki 12": { 7: 329.04, 22: 478.46 }, "amo 5": { 24: 862.99 } },
  180: { "2ki 13": { 1: 57.12, 17: 218.73 } },
  181: {
    "2ki 15": {
      2: 64.01,
      14: 173.8,
      16: 190.95,
      20: 230.64,
      25: 278.45,
      30: 340.09,
    },
  },
  182: { "2ki 16": { 7: 128.23 } },
  183: { "2ki 17": { 3: 72.42 }, "mic 6": { 15: 737.02 } },
  184: { "2ki 18": { 26: 332.14, 37: 449.76 } },
  185: {
    "2ch 30": { 19: 645.8, 20: 653.86, 21: 657.7 },
    "2ki 19": { 36: 415.61 },
  },
  186: { "2ki 20": { 5: 95.17, 10: 153.63 } },
  187: { "2ch 32": { 17: 474.14 } },
  189: { "2ki 23": { 4: 101.15 }, "2ch 34": { 22: 740.04 } },
  190: {
    "2ki 24": { 5: 102.21, 8: 127.31, 12: 155.84, 15: 199.73 },
    "2ch 35": { 9: 363.81, 11: 387.73 },
  },
  191: { "2ch 36": { 9: 447.98 }, "2ki 25": { 11: 159.57, 24: 298.42 } },
  192: { "tob 1": { 3: 585.48 } },
  193: { "pro 9": { 13: 851.57 } },
  194: { "tob 5": { 9: 604.16 } },
  196: { "tob 12": { 20: 1125.57 } },
  197: { "tob 13": { 1: 458.64 } },
  200: { "isa 20": { 5: 414.4 } },
  201: { "isa 21": { 9: 125.02 } },
  202: { "isa 23": { 2: 61.19 } },
  204: { "isa 28": { 22: 259.19 } },
  206: { "bar 1": { 12: 516.57 }, "isa 33": { 11: 287.64, 20: 357.56 } },
  207: { "isa 36": { 11: 433.97, 22: 540.86 } },
  208: { "bar 5": { 1: 616.92 } },
  210: { "isa 42": { 17: 473.4 } },
  213: { "isa 48": { 1: 211.8 } },
  217: { "isa 55": { 10: 135.82 } },
  221: { "isa 63": { 18: 232.26 } },
  224: { "ezk 27": { 32: 473.21 } },
  227: { "ezk 32": { 19: 685.01, 26: 749.98 } },
  229: { "ezk 35": { 3: 648.98 } },
  236: { "ezk 45": { 1: 516, 12: 638.57 } },
  237: { "ezk 47": { 16: 573.34 } },
  239: {
    "dan 3": {
      16: 498.09,
      69: 867.92,
      78: 917.12,
      86: 963.52,
      87: 969.26,
      88: 976.08,
    },
  },
  240: { "dan 5": { 27: 1103.89, 28: 1109.21 }, "dan 4": { 6: 473.53 } },
  241: { "dan 7": { 13: 968.74 }, "jer 25": { 27: 389.93 } },
  245: { "dan 14": { 35: 734.27, 37: 747.44 } },
  246: { "jdt 2": { 14: 775.94, 22: 841.31 }, "jer 32": { 3: 73.42 } },
  247: { "jdt 5": { 1: 825.29, 5: 868.26 } },
  248: { "jdt 6": { 10: 688.16, 20: 788.31 } },
  249: { "jer 38": { 1: 253.96, 24: 499.98 } },
  250: { "jdt 10": { 21: 669.97 }, "jdt 11": { 1: 707.24 } },
  251: {
    "jdt 12": { 1: 462.52, 3: 481.43, 20: 644 },
    "jdt 14": { 14: 1026.25 },
  },
  252: { "jer 43": { 7: 118.89 } },
  254: { "lam 2": { 14: 678.71 }, "jer 48": { 23: 310.97, 24: 314.43 } },
  255: { "lam 3": { 18: 970.49 } },
  257: { "jer 52": { 16: 187.63 } },
  258: { "mat 1": { 16: 144, 24: 220.3 }, "mat 2": { 2: 247.56 } },
  259: { "mat 5": { 3: 66.31, 4: 71.27, 5: 74.55, 6: 77.59, 8: 86.82 } },
  260: { "mat 10": { 31: 801.44 } },
  261: { "mat 13": { 31: 902.71 } },
  262: { "mat 15": { 1: 299.2 }, "mat 16": { 20: 744.19 } },
  263: {
    "mat 21": { 11: 918.88, 12: 924.28, 13: 936.13, 16: 957.96, 18: 977.16 },
  },
  266: { "mat 28": { 19: 625.39 } },
  267: {
    "ezr 2": { 48: 361.92, 49: 365.65, 50: 369.48, 51: 373.41 },
    "hag 2": { 12: 757.12 },
  },
  268: { "ezr 4": { 4: 266.11 }, "zec 2": { 14: 780.63 } },
  269: { "ezr 5": { 16: 200.79 } },
  270: { "ezr 8": { 11: 381.22, 19: 458.27 } },
  271: {
    "ezr 10": {
      2: 278.17,
      36: 578.56,
      37: 580.46,
      39: 585.34,
      40: 587.88,
      41: 590.41,
      42: 593.19,
    },
  },
  272: { "zec 12": { 1: 395.82 } },
  273: { "neh 3": { 13: 152.11 } },
  275: { "neh 7": { 46: 436.62 } },
  277: { "est 4": { 5: 528.87 } },
  278: {
    "neh 10": {
      3: 63.65,
      4: 65.89,
      5: 68.6,
      6: 70.86,
      8: 76.6,
      23: 127.64,
      27: 136.34,
      28: 139.01,
    },
  },
  279: {
    "neh 11": {
      5: 102.14,
      16: 197.32,
      17: 203.87,
      24: 262.69,
      27: 282.96,
      30: 290.8,
      33: 309.64,
      34: 311.76,
    },
  },
  280: {
    "neh 12": {
      2: 54.55,
      3: 56.87,
      4: 59.57,
      5: 62.31,
      6: 65.12,
      7: 68.16,
      8: 76.18,
      9: 85.89,
      20: 134.74,
    },
    "est 9": { 9: 473.47 },
  },
  283: { "sir 6": { 3: 798.25 } },
  284: { "1ma 3": { 15: 144.35 } },
  285: { "1ma 4": { 22: 186.12 } },
  287: { "1ma 6": { 17: 178.22 } },
  288: { "1ma 7": { 7: 90.71, 8: 102.1, 28: 247.65 } },
  290: { "sir 25": { 22: 933.21 } },
  291: { "1ma 10": { 41: 350.72 } },
  292: { "sir 29": { 8: 889.74 } },
  296: { "1ma 15": { 1: 52.48, 32: 295.19, 41: 376.08 } },
  297: { "pro 23": { 29: 778.6 } },
  299: { "sir 42": { 15: 427.49 }, "sir 44": { 16: 809.27 } },
  300: { "sir 45": { 6: 470.41, 23: 624.83 }, "sir 46": { 6: 716.51 } },
  301: { "2ma 4": { 29: 307.88, 50: 504.87 } },
  303: { "2ma 6": { 18: 201.65 } },
  304: { "2ma 7": { 5: 89.88 } },
  305: { "wis 5": { 6: 451.52 }, "wis 6": { 12: 661.79 } },
  307: { "2ma 10": { 1: 48.27, 12: 148.36 } },
  308: { "2ma 11": { 9: 123.98, 35: 325.5, 36: 330.73 } },
  311: { "2ma 14": { 8: 121.18, 9: 131.14, 10: 142.38, 11: 147.3 } },
  314: { "luk 3": { 34: 288.7 } },
  316: { "luk 10": { 21: 675.21 } },
  317: { "luk 11": { 40: 348.22 }, "luk 12": { 1: 471.06 } },
  318: { "luk 15": { 28: 767.99 } },
  319: { "luk 19": { 30: 791.21 } },
}

// Readings whose detected start is wrong: after their heading had begun,
// cutting it («Isaías 24» whole), or on the day's announcement, which names
// every reading (Maccabees), in the jingle before it, or inside or past the
// heading («Trinômio 31»). Set just before the heading's voice, in the audio.
const HEADING_FIXES: Record<number, Record<string, number>> = {
  1: { "gen 1": 61.25 },
  6: { "pro 1": 769.03 },
  13: { "pro 2": 980.41 },
  25: { "job 40": 804.68 },
  56: { "num 5": 54.36 },
  70: { "deu 23": 456.85 },
  74: { "deu 28": 528.24 },
  75: { "deu 29": 540.93 },
  76: { "deu 30": 467.18 },
  77: { "deu 31": 419.84 },
  92: { "jdg 10": 610.62 },
  94: { "jdg 17": 440.49 },
  116: { "psa 63": 491.88 },
  149: { "ecc 2": 689.42 },
  150: { "1ki 8": 57.38 },
  151: { "ecc 5": 327.04, "ecc 7": 604.0 },
  152: { "ecc 8": 351.8, "ecc 9": 528.49 },
  153: { "ecc 11": 505.0, "ecc 12": 604.82 },
  155: { "mrk 4": 297.0 },
  177: { "hos 11": 486.77, "hos 14": 854.2 },
  188: { "pro 7": 533.5 },
  189: { "pro 8": 900.07 },
  190: { "pro 8": 593.0 },
  193: { "isa 4": 252.28 },
  194: { "isa 6": 348.01 },
  195: { "isa 7": 51.2, "isa 8": 277.05 },
  196: { "isa 10": 249.72 },
  198: { "pro 10": 875.57, "isa 15": 338.46 },
  199: { "pro 10": 377.6, "isa 16": 49.56 },
  200: { "isa 19": 135.26 },
  202: { "isa 24": 202.73 },
  204: { "zep 1": 549.44 },
  205: { "zep 3": 479.16, "isa 31": 368.38 },
  207: { "isa 36": 324.14 },
  213: { "ezk 9": 612.6 },
  215: { "isa 52": 300.82 },
  217: { "isa 55": 49.64 },
  220: { "pro 13": 777.97, "isa 62": 177.06, "ezk 20": 308.16 },
  221: { "isa 63": 51.58 },
  227: { "ezk 32": 530.03 },
  236: { "jer 16": 49.43 },
  246: { "jdt 2": 655.0 },
  247: { "jdt 3": 555.64, "jdt 5": 822.64 },
  255: { "jer 50": 438.4 },
  271: { "zec 10": 779.64, "zec 9": 612.46 },
  274: { "neh 5": 245.49 },
  281: { "mal 1": 356.67 },
  282: { "1ma 1": 47.15 },
  283: { "1ma 2": 46.52, "pro 22": 997.47 },
  284: { "1ma 3": 47.53 },
  286: { "1ma 5": 48.42 },
  287: { "1ma 6": 45.6 },
  288: { "1ma 7": 44.96 },
  290: { "1ma 9": 45.75 },
  292: { "sir 28": 646.66 },
  293: { "1ma 12": 47.06, "pro 23": 848.53 },
  294: { "1ma 13": 46.52 },
  296: { "1ma 15": 49.06 },
  297: { "1ma 16": 48.72 },
  298: { "2ma 1": 49.3, "pro 24": 776.43 },
  299: { "2ma 2": 46.8 },
  303: { "2ma 6": 47.62 },
  304: { "2ma 7": 47.19 },
  305: { "2ma 8": 50.25 },
  306: { "pro 25": 733.48, "2ma 9": 48.76 },
  307: { "2ma 10": 44.96 },
  308: { "2ma 11": 46.67 },
  309: { "2ma 12": 46.47 },
  310: { "wis 16": 494.76, "pro 25": 739.91 },
  319: { "luk 19": 600.96 },
  320: { "luk 21": 379.82, "luk 22": 636.52 },
  321: { "luk 23": 286.5 },
  // In the jingle before the heading, or past it («Apocalipse 22»).
  338: { "pro 28": 741.9 },
  340: { "pro 28": 727.1 },
  346: { "gal 5": 533.6 },
  351: { "col 2": 736.2 },
  360: { "tit 3": 906.9 },
  362: { "rev 14": 387.2 },
  365: { "rev 22": 332.2 },
}

// A part's spoken title whose end fell before its chapter's number was said
// («Provérbios 16» cut to «Provérbios»).
const TITLE_END_FIXES: Record<number, Record<string, number>> = {
  204: { "pro 11": 887.65 },
  245: { "pro 16": 806.75 },
}

// Readings whose end was found wrong, heard in the audio: cut inside their
// last word, or, the last four, just before the jingle they ran on past into
// the reflection (its closing words quoted again, or Whisper looping on the
// music), by up to six minutes.
const END_FIXES: Record<number, Record<string, number>> = {
  106: { "pro 6": 709.66 },
  180: { "psa 124": 1158.15 },
  196: { "pro 10": 1183.5 },
  269: { "pro 20": 870.02 },
  307: { "pro 25": 720.46 },
  9: { "job 8": 969.85 },
  26: { "job 42": 901.7 },
  73: { "deu 27": 854.95 },
  318: { "luk 14": 580.65, "luk 16": 1059.56 },
  // Cut just short of the reader's last word («Procurar-me»); 0.2 s early.
  175: { "hos 5": 986.56 },
  176: { "hos 9": 647.12 },
  // Its last hiss cut off, just before the jingle.
  200: { "nam 2": 692.12 },
  // These ran on through the whole jingle to the next heading.
  25: { "job 39": 800.48 },
  50: { "exo 37": 281.9 },
  85: { "jos 12": 234.42 },
  92: { "jdg 9": 606.02 },
  94: { "jdg 16": 436.86 },
  119: { "1sa 29": 179.65 },
  124: { "2sa 5": 257.59 },
  179: { "amo 6": 1033.18 },
  181: { "jon 3": 771.85 },
  227: { "ezk 31": 525.17 },
  246: { "jdt 1": 649.79 },
  275: { "neh 7": 588.69 },
  // Cut short of Tito 2's last sentence; run on through the jingle.
  360: { "tit 2": 902.95 },
  362: { "rev 13": 383.1 },
}

// A reading's name as printed, and the verse its link opens at, where its
// verses as stored would read wrongly (Ester 1,18 for Ester 1,1).
const READING_NAMES: Record<
  number,
  Record<string, { label: string; verseStart: string }>
> = {
  // Addition A is printed inside Ester 1, before its 1,1: A1-17.
  274: { "est 1": { label: "Ester 1,A1-17", verseStart: "A1" } },
  275: { "est 1": { label: "Ester 1,1-22", verseStart: "1" } },
}

// Descriptions that name a reading wrongly, by day: [as written, as read].
// Dia 144–156 and 173 name the psalms of other days; the episodes read the
// official plan's (ejns.pt/mais365, "Plano de leitura oficial").
const DESCRIPTION_FIXES: Record<number, [string, string][]> = {
  // Read: Provérbios 7 after 2 Crónicas 33, not the psalm named.
  188: [["Salmo 147", "Provérbios 7"]],
  // Read: Joel 4 after Obadias, which the description leaves out (the
  // other days never read it: Joel 1-3 are Dia 198 and 199).
  257: [["Obadias;", "Obadias; Joel 4;"]],
  // Read to Lucas 24's end (53), past the 50 the description gives.
  321: [["Lucas 22:39–24:50", "Lucas 22:39–24:53"]],
  // Ester's addition A is stored as Ester 1's first 17 verses, its 1,1 as
  // the 18th: the verses as stored (READING_NAMES names them as printed).
  274: [["Ester A", "Ester 1:1–17"]],
  275: [["Ester 1–2", "Ester 1:18–39; Ester 2"]],
  144: [["Salmo 44", "Salmo 62"]],
  145: [["Salmo 45", "Salmo 64"]],
  146: [
    ["2 Crónicas 6-7", "2 Crónicas 6"],
    ["Salmo 46", "Salmo 65"],
  ],
  147: [
    ["2 Crónicas 8", "2 Crónicas 7-8"],
    ["Salmo 47", "Salmo 66"],
  ],
  // Solomon's wealth, read with 1 Reis 6: 2 Crónicas 9 (the "2" is missing).
  148: [
    ["; Crónicas 9", "; 2 Crónicas 9"],
    ["Salmo 48", "Salmo 4"],
  ],
  149: [["Salmo 49", "Salmo 5"]],
  150: [["Salmo 50", "Salmo 6"]],
  151: [["Salmo 51", "Salmo 7"]],
  152: [["Salmo 52", "Salmo 8"]],
  153: [["Salmo 53", "Salmo 9"]],
  155: [["Salmo 21", "Salmo 20"]],
  156: [["Salmo 22", "Salmo 21"]],
  173: [["Salmo 77", "Salmo 127"]],
  // The book is «Filémon» here: the feed's spelling matches none.
  361: [["Filemom", "Filémon"]],
}

/** "00:22:24", "22:24" or "1344": seconds. */
const seconds = (duration: string): number =>
  duration
    .split(":")
    .map(Number)
    .reduce((total, part) => total * 60 + part, 0)

/** "Padre Miguel Vasconcelos", or both of an introduction's. */
const priestsOf = (description: string): string | undefined => {
  const text = description.replace(/<[^<>]*>/g, " ")
  const names: string[] = []
  for (const match of text.matchAll(
    /\b(?:Padre|P\.)\s+((?:[A-ZÀ-Ý][A-Za-zÀ-ÿ]+\s?){2,3})/g,
  )) {
    const name = `Padre ${match[1].trim()}`
    if (!names.includes(name)) names.push(name)
  }
  return names.length ? names.join(" e o ") : undefined
}

// shortcut: regexes over Anchor's fixed RSS layout instead of an XML parser;
// switch to a parser if the feed ever changes host.
const field = (item: string, tag: string) =>
  new RegExp(
    String.raw`<${tag}[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?</${tag}>`,
  )
    .exec(item)?.[1]
    .trim() ?? ""

/**
 * The end-of-reading jingle's first 0.8 s, 8 kHz mono float (data/), cut
 * 0.1 s after it starts: from Dia 6, where it comes in under Provérbios 1,7.
 */
const JINGLE_RATE = 8000
const JINGLE_LEAD = 0.1
const jingle = (() => {
  const bytes = fs.readFileSync(path.resolve("data/mais365-jingle.f32"))
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
})()

/**
 * The pauses in the `length` s from `from`, [start, end] each: by default the
 * 0.4 s or longer ones in 6 s, as after a heading.
 */
const pausesFrom = (
  guid: string,
  url: string,
  from: number,
  length = 6,
  quiet = "n=-35dB:d=0.4",
): [number, number][] => {
  // ffmpeg logs what it detects on stderr.
  const log = spawnSync(
    FFMPEG,
    ["-v", "info", "-ss", String(from), "-t", String(length)]
      .concat(["-i", cachedAudio(guid) ?? url])
      .concat(["-af", `silencedetect=${quiet}`, "-f", "null", "-"]),
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  ).stderr
  const starts = [...log.matchAll(/silence_start: (-?[\d.]+)/g)]
  const ends = [...log.matchAll(/silence_end: ([\d.]+)/g)]
  return ends.map((end, i) => [
    from + Number(starts[i]?.[1] ?? 0),
    from + Number(end[1]),
  ])
}

/** The level (dB) of each 20 ms of the audio from `from`, for `length` s. */
const ONSET_FRAME = 0.02
const levelsFrom = (
  guid: string,
  url: string,
  from: number,
  length: number,
  // Only what is above 4 kHz, where a sibilant is.
  high = false,
): number[] => {
  const rate = high ? 16000 : 8000
  const raw = spawnSync(
    FFMPEG,
    ["-v", "error", "-ss", String(from), "-t", String(length)]
      .concat(["-i", cachedAudio(guid) ?? url])
      .concat(high ? ["-af", "highpass=f=4000,highpass=f=4000"] : [])
      .concat(["-ac", "1", "-ar", String(rate), "-f", "f32le", "-"]),
    { maxBuffer: 1 << 24 },
  ).stdout
  const samples = new Float32Array(
    raw.buffer,
    raw.byteOffset,
    Math.floor(raw.byteLength / 4),
  )
  const size = Math.round(rate * ONSET_FRAME)
  const levels: number[] = []
  for (let i = 0; i + size <= samples.length; i += size) {
    let sum = 0
    for (let j = i; j < i + size; j++) sum += samples[j] * samples[j]
    levels.push(10 * Math.log10(sum / size + 1e-12))
  }
  return levels
}

/** An episode's audio, if an earlier run kept it. */
const cachedAudio = (guid: string): string | undefined => {
  const file = path.join(CACHE, "audio", `${guid}.m4a`)
  return fs.existsSync(file) ? file : undefined
}

/**
 * Where the end-of-reading jingle starts near `around`, from 1 s before to
 * 2 s after: the jingle can come in under a reading's last word, so a part
 * ends just before it, not at its words' end. Undefined without a match as
 * clear as `least` (speech alone scores 0.3 at most; the jingle 0.44 to 0.48
 * where it starts on its own, before a heading).
 */
const jingleNear = async (
  guid: string,
  url: string,
  around: number,
  least = 0.6,
): Promise<number | undefined> => {
  const from = Math.max(0, around - 1)
  const length = 3 + jingle.length / JINGLE_RATE
  const pcm = execFileSync(
    FFMPEG,
    ["-v", "error", "-ss", String(from), "-t", String(length)]
      // Read from the stream unless kept: ffmpeg seeks in it.
      .concat(["-i", cachedAudio(guid) ?? url])
      .concat(["-f", "f32le", "-ac", "1", "-ar", String(JINGLE_RATE), "-"]),
    { maxBuffer: 1 << 26 },
  )
  const signal = new Float32Array(
    pcm.buffer,
    pcm.byteOffset,
    pcm.byteLength / 4,
  )
  const { index, score } = findTemplate(signal, jingle)
  return score < least ? undefined : from + index / JINGLE_RATE - JINGLE_LEAD
}

/**
 * Runs whisper-cli on an episode once, caching its JSON as <guid><suffix>:
 * the audio is downloaded, converted and deleted again around the run.
 */
const whisper = async (
  guid: string,
  url: string,
  suffix: string,
  options: string[],
): Promise<string> => {
  const json = path.join(CACHE, `${guid}${suffix}`)
  if (!fs.existsSync(json)) {
    const audio = path.join(CACHE, `${guid}.m4a`)
    const wav = path.join(CACHE, `${guid}.wav`)
    const response = await fetch(url)
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
    fs.writeFileSync(audio, Buffer.from(await response.arrayBuffer()))
    // Async: other days' downloads and runs go on meanwhile (--jobs).
    await execAsync(FFMPEG, [
      "-v",
      "error",
      "-y",
      "-i",
      audio,
      "-ar",
      "16000",
      "-ac",
      "1",
      wav,
    ])
    await execAsync(
      WHISPER,
      [
        "-m",
        MODEL,
        "-l",
        "pt",
        "-np",
        ...options,
        "-of",
        json.slice(0, -5),
        "-f",
        wav,
      ],
      // Its progress on stderr, a lot of it over a whole episode.
      { maxBuffer: 64 * 1024 * 1024 },
    )
    fs.rmSync(audio)
    fs.rmSync(wav)
  }
  return fs.readFileSync(json, "utf8")
}

type WhisperSegment = {
  offsets: { from: number; to: number }
  text: string
  tokens?: { text: string; offsets: { from: number }; t_dtw: number }[]
}

/** Sentence-long segments: where each chapter's spoken heading is. */
const transcribe = async (guid: string, url: string): Promise<Segment[]> => {
  const { transcription } = JSON.parse(
    await whisper(guid, url, ".json", ["-oj"]),
  ) as { transcription: WhisperSegment[] }
  return transcription.map((s) => ({
    start: s.offsets.from / 1000,
    end: s.offsets.to / 1000,
    text: s.text,
  }))
}

/**
 * Every word and when it was said, from token-level (DTW) timestamps, in a
 * cache of its own: the segments above, whose chapter starts and ends were
 * checked against the audio, stay as they are. DTW needs flash attention
 * off; without it whisper leaves every t_dtw at -1, which fails the run.
 */
const transcribeWords = async (
  guid: string,
  url: string,
  // Without the text before as a prompt (-mc 0): a pass that fell into a
  // loop ("Deus abençoar o teu servo." a hundred times) is run again so.
  fresh = false,
): Promise<TimedWord[]> => {
  const { transcription } = JSON.parse(
    await whisper(guid, url, fresh ? ".words-fresh.json" : ".words.json", [
      "-nfa",
      "-dtw",
      "large.v3.turbo",
      "-ojf",
      ...(fresh ? ["-mc", "0"] : []),
    ]),
  ) as { transcription: WhisperSegment[] }
  const tokens = transcription
    .flatMap((s) => s.tokens ?? [])
    .filter((t) => !t.text.startsWith("[_"))
  if (tokens.filter((t) => t.t_dtw >= 0).length < tokens.length / 2) {
    throw new Error(`${guid}: whisper gave no DTW timestamps`)
  }
  // Sub-word tokens join the word before; a leading space starts a new one.
  const words: TimedWord[] = []
  for (const token of tokens) {
    const start =
      token.t_dtw >= 0 ? token.t_dtw / 100 : token.offsets.from / 1000
    if (token.text.startsWith(" ") || words.length === 0) {
      words.push({ start, text: token.text })
    } else {
      const last = words.at(-1)
      if (last) last.text += token.text
    }
  }
  return words
}

type ApiVerse = { number: number; text: { type: string; text: string }[] }

/**
 * A chapter's verses as the app shows them: number and plain text. Cached on
 * disk, and retried: an answer refused (rate limit, a blip) would otherwise
 * leave a chapter unaligned without a word.
 */
const chapterVerses = async (
  bookId: string,
  chapter: number,
): Promise<VerseText[]> => {
  const file = path.join(CACHE, "verses", `${bookId}-${chapter}.json`)
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"))
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`${API}/v1/${bookId}/${chapter}`)
    if (response.ok) {
      // Indexed by verse number, so a missing verse (often 0) is a null hole.
      const { verses } = (await response.json()) as {
        verses: (ApiVerse | null)[]
      }
      const texts = verses
        .filter((v) => v != null)
        .map((verse) => ({
          number: verse.number,
          text: verse.text
            .filter((t) => ["text", "quote", "paragraph"].includes(t.type))
            .map((t) => t.text)
            .join(" "),
        }))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(texts))
      return texts
    }
    if (attempt === 4) {
      throw new Error(`${bookId} ${chapter}: HTTP ${response.status}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 2000 * attempt))
  }
}

type Timing = {
  day: number
  title: string
  url: string
  start: number | null
  end: number | null
  /** [first, last] verse, when only part of the chapter is read. */
  range?: [number, number]
  /** Then, where the heading's chapter name starts and ends (before "1 a 4"). */
  titleStart?: number
  titleEnd?: number
  verses?: [number, number][]
  speakers?: Speaker[]
}

/** A day of the plan as the app plays it; an introduction has no readings. */
type PlanDay = {
  day: number
  title: string
  theme: string
  priest?: string
  speakers?: Speaker[]
  url: string
  duration: number
  readings: {
    bookId: string
    bookName: string
    chapter: number
    range?: [number, number]
    episode: Timing
  }[]
  /** Where the reflection starts (all of an introduction is). */
  reflection: number
  /** Where the closing prayer (the Magnificat) starts, after the reflection; none if not heard. */
  prayer?: number
}

/** What one episode is, to time a day of it. */
type Episode = {
  item: string
  day: number
  title: string
  theme: string
  priest?: string
  speakers?: Speaker[]
  url: string
  duration: number
  description: string
}

/** Where the day's whole run is gathered: its chapters, and what to check. */
type Run = {
  books: BookName[]
  chapters: Record<string, Timing[]>
  problems: string[]
}

const bookNameOf = (bookId: string, books: BookName[]) =>
  bookId === "psa"
    ? "Salmo"
    : (books.find((b) => b.id === bookId)?.shortName ?? bookId)

type Transcript = {
  segments: Segment[]
  words: TimedWord[]
  freshWords: () => Promise<TimedWord[]>
  jingleNear: (around: number, least?: number) => Promise<number | undefined>
  pausesFrom: (from: number) => [number, number][]
  breaths: (from: number, to: number) => [number, number][]
  /** dB per ONSET_FRAME from `from`, for `seconds`. */
  levels: (from: number, seconds: number) => number[]
}

/**
 * The end-of-reading jingle's length, from its onset to just before the next
 * heading: 4.6 s from Dia 2 (Génesis 4) and Dia 68 (Números 20), less a breath.
 */
const JINGLE_LENGTH = 4.3

/** From where jingleNear puts the jingle to just before it is first heard. */
const JINGLE_SILENCE = 0.19

/**
 * Where a reading starts, past the jingle before it: a start found from the
 * text (the heading unheard, or the reading before ending early) can fall on
 * it, and the chapter played from there opened with the music.
 */
const pastJingle = async (
  transcript: Transcript,
  start: number,
): Promise<number> => {
  const onset = await transcript.jingleNear(start, 0.4)
  return onset !== undefined && onset < start + 1.5
    ? Math.round((onset + JINGLE_LENGTH) * 100) / 100
    : start
}

/**
 * Seconds a reading may run on past its last verse's start before its end is
 * doubted: a minute, or longer for a long last verse (Zacarias 4,5 holds
 * 4,6-14 too, which the translation reorders under alternate numbers).
 */
const lateEnd = (lastVerse: string): number =>
  Math.max(60, lastVerse.split(/\s+/).length * 0.6 + 20)

/** Where a reading ends: in part, just before the jingle that follows it. */
const readingEnd = async (
  transcript: Transcript,
  start: number,
  nextStart: number | undefined,
  verses: VerseText[],
  nextFollows: boolean,
  range: [number, number] | undefined,
  report: (problem: string) => void,
): Promise<number | undefined> => {
  const end = findChapterEnd(
    transcript.segments,
    start,
    nextStart,
    verses.at(-1)?.text ?? "",
    nextFollows,
  )
  // Read in part, heard on into the next part: up to the jingle, not into it.
  if (!range || end === undefined) return end
  const onset = await transcript.jingleNear(end)
  if (onset === undefined) {
    report("no jingle after it")
    return end
  }
  return Math.round((onset - 0.1) * 100) / 100
}

/** Its verses' times, from a fresh pass of Whisper if the first lost words. */
const alignReading = async (
  transcript: Transcript,
  verses: VerseText[],
  start: number,
  end: number,
  chapter: number,
  heard: number,
  report: (problem: string) => void,
) => {
  // The heading's segment starts where it was heard, maybe on the jingle.
  const readFrom = Math.max(
    start,
    findReadingStart(transcript.segments, heard, chapter),
  )
  const align = (words: TimedWord[]) =>
    alignVerses(
      fillDropped(words, transcript.segments),
      verses,
      start,
      end,
      readFrom,
    )
  const first = align(transcript.words)
  // Words lost to a loop in Whisper's pass, or dropped from a stretch (Marcos
  // 1:1-3, the one word kept from it timed 4.5 s early): from a fresh one,
  // if it lines up more verses.
  if (first && !losesWords(transcript.segments, start, end)) return first
  // Without a first alignment its failure is the day's; with one, a note.
  const words = first
    ? await transcript.freshWords().catch((error: unknown) => {
        report(`fresh pass failed, ${String(error)}`)
        return undefined
      })
    : await transcript.freshWords()
  const fresh = words && align(words)
  return fresh && fresh.anchored > (first?.anchored ?? -1) ? fresh : first
}

/**
 * A reading's end, unless it came long after its last verse: its closing
 * words were found again in the commentary that follows (a psalm's last line,
 * quoted), and the day's reflection with it. Looked for again just after
 * that verse.
 */
const endNearLastVerse = async (
  transcript: Transcript,
  end: number | undefined,
  lastVerseAt: number | undefined,
  nextStart: number | undefined,
  verses: VerseText[],
  range: [number, number] | undefined,
  report: (problem: string) => void,
): Promise<number | undefined> => {
  const allowed = lateEnd(verses.at(-1)?.text ?? "")
  if (end === undefined || lastVerseAt === undefined) return end
  if (end - lastVerseAt <= allowed) return end
  const window = Math.min(
    nextStart ?? Number.POSITIVE_INFINITY,
    lastVerseAt + allowed,
  )
  const nearer = await readingEnd(
    transcript,
    lastVerseAt,
    window,
    verses,
    false,
    range,
    report,
  )
  return nearer !== undefined && nearer < window ? nearer : end
}

/** One reading of a day: where it starts and ends, and its verses' times. */
const timeReading = async (
  episode: Episode,
  reading: Reading,
  heard: number | undefined,
  nextStart: number | undefined,
  nextFollows: boolean,
  transcript: Transcript,
  run: Run,
): Promise<PlanDay["readings"][number]> => {
  const { day, title, url } = episode
  const { bookId, chapter } = reading
  const report = (problem: string) =>
    run.problems.push(`Dia ${day}: ${bookId} ${chapter}: ${problem}`)
  if (heard === undefined) report("no heading")
  const all = await chapterVerses(bookId, chapter)
  // Read to the chapter's end ("Lucas 22:39–24:50"): its last verse.
  const lastVerse = all.at(-1)?.number ?? OPEN_END
  const to = reading.verses && Math.min(reading.verses[1], lastVerse)
  // All of it ("24:1–53"): read whole, not as a part.
  const range: [number, number] | undefined =
    reading.verses &&
    to !== undefined &&
    (reading.verses[0] > 1 || to < lastVerse)
      ? [reading.verses[0], to]
      : undefined
  // Read in part (Provérbios 1:1-7): those verses only.
  const verses = all.filter(
    (verse) => !range || (verse.number >= range[0] && verse.number <= range[1]),
  )
  let end =
    heard === undefined
      ? undefined
      : await readingEnd(
          transcript,
          heard,
          nextStart,
          verses,
          nextFollows,
          range,
          report,
        )
  if (heard !== undefined && end === undefined) report("no end")
  const heardEnd = END_FIXES[day]?.[`${bookId} ${chapter}`]
  end = heardEnd ?? end
  const start =
    heard === undefined ? undefined : await pastJingle(transcript, heard)
  const aligned =
    start !== undefined && end !== undefined
      ? await alignReading(
          transcript,
          verses,
          start,
          end,
          chapter,
          heard ?? start,
          report,
        )
      : null
  end = await endNearLastVerse(
    transcript,
    end,
    aligned?.times.at(-1)?.[1],
    nextStart,
    verses,
    range,
    report,
  )
  const total = verses.filter((verse) => verse.number > 0).length
  if (!aligned) report("not aligned")
  else if (aligned.anchored < total * 0.6)
    report(`${aligned.anchored}/${total} anchored`)
  const firstVerse = aligned?.times[0]?.[1]
  let found: ReturnType<typeof findTitle>
  if (range && start !== undefined && firstVerse !== undefined) {
    // A heading the first pass dropped («Provérbios 9, 1 a 6», Dia 191) is in
    // a fresh one; without it the app skips past the chapter's name.
    found = findTitle(transcript.words, start, firstVerse, chapter)
    // As the verse times: a failed pass costs the title, not the day.
    found ??= await transcript
      .freshWords()
      .then((words) => findTitle(words, start, firstVerse, chapter))
      .catch((error: unknown) => {
        report(`fresh pass failed, ${String(error)}`)
        return undefined
      })
  }
  // Its end in the silence after the number, not by the next word's late
  // time: there the app's skip let «1 a 7»'s «um» through («Provérbios um um»).
  const named = found && {
    ...found,
    end: quietMiddle(
      transcript.levels(found.end - 1, 1.3),
      ONSET_FRAME,
      found.end - 1,
      found.end,
    ),
  }
  // Where the chapter is named: its heading, or a part's title.
  const heading = named?.start ?? start ?? 0
  // Salmo 119's «Alef», said before verse 1: timed as verse 0, so a part's
  // skip past "1 a 56" stops short of it.
  const zero = all.find((verse) => verse.number === 0)
  const withStanzaLetter = (times: [number, number][]): [number, number][] => {
    const one = times.find(([number]) => number === 1)?.[1]
    if (!zero || one === undefined || (range && range[0] > 1)) return times
    const at = stanzaLetterAt(
      transcript.words,
      zero.text,
      named?.end ?? start ?? 0,
      one,
    )
    return at === undefined
      ? times
      : [[0, Math.round((at - 0.1) * 100) / 100], ...times]
  }
  const timing: Timing = {
    day,
    title,
    url,
    start: start ?? null,
    end: heardEnd ?? end ?? null,
    ...(range && { range }),
    ...(named && {
      titleStart: named.start,
      titleEnd: TITLE_END_FIXES[day]?.[`${bookId} ${chapter}`] ?? named.end,
    }),
    ...(aligned && {
      verses: beforeVoice(
        withStanzaLetter(
          pastHeadingPause(
            aligned.times,
            heading,
            transcript.pausesFrom(heading),
          ),
        ).map(([number, time]): [number, number] => [
          number,
          VERSE_FIXES[day]?.[`${bookId} ${chapter}`]?.[number] ?? time,
        ]),
        transcript.breaths(
          Math.max(0, heading - 1),
          heardEnd ?? end ?? heading,
        ),
      ),
    }),
  }
  const key = `${bookId}/${chapter}`
  run.chapters[key] ??= []
  run.chapters[key].push(timing)
  return {
    bookId,
    bookName: bookNameOf(bookId, run.books),
    chapter,
    ...(range && { range }),
    episode: timing,
  }
}

/** The start of the last reading placed before the i-th, or 0. */
const lastStartBefore = (starts: (number | undefined)[], i: number): number => {
  for (let j = i - 1; j >= 0; j--) {
    const start = starts[j]
    if (start !== undefined) return start
  }
  return 0
}

/**
 * Chapters read without a heading (straight on from the one before): where
 * their first verse is said, between the readings around them.
 */
const placeUnheaded = async (
  day: number,
  readings: Reading[],
  starts: (number | undefined)[],
  segments: Segment[],
  run: Run,
): Promise<void> => {
  for (const [i, reading] of readings.entries()) {
    // The first may be placed after the announcement's sentence, which can
    // end after the reading began: its opening words, if said sooner.
    if (starts[i] !== undefined && i > 0) continue
    const from = lastStartBefore(starts, i)
    const to = starts.slice(i + 1).find((s) => s !== undefined)
    const opening = (await chapterVerses(reading.bookId, reading.chapter)).find(
      (verse) =>
        verse.number > 0 &&
        (!reading.verses || verse.number >= reading.verses[0]),
    )
    const found = findChapterOpening(segments, from, to, opening?.text ?? "")
    const before = starts[i]
    if (found === undefined || (before !== undefined && before <= found))
      continue
    starts[i] = found
    if (before === undefined)
      run.problems.push(
        `Dia ${day}: ${reading.bookId} ${reading.chapter} from its first verse`,
      )
  }
}

/** A day of the plan: its readings timed in its episode, then its reflection. */
const timeDay = async (
  episode: Episode,
  run: Run,
): Promise<PlanDay | undefined> => {
  const { item, day, theme, priest, speakers, url, duration } = episode
  let description = episode.description
  for (const [wrong, right] of DESCRIPTION_FIXES[day] ?? [])
    description = description.replace(wrong, right)
  const { readings, unparsed } = parseReadings(description, run.books)
  if (unparsed.length)
    run.problems.push(`Dia ${day}: unparsed ${JSON.stringify(unparsed)}`)
  if (!readings.length) {
    run.problems.push(`Dia ${day}: no readings`)
    return undefined
  }
  const guid = field(item, "guid")
  let fresh: Promise<TimedWord[]> | undefined
  const transcript = {
    segments: await transcribe(guid, url),
    words: await transcribeWords(guid, url),
    freshWords: () => {
      fresh ??= transcribeWords(guid, url, true)
      return fresh
    },
    jingleNear: (around: number, least?: number) =>
      jingleNear(guid, url, around, least),
    pausesFrom: (from: number) => pausesFrom(guid, url, from),
    // Every breath of a reading, for where its verses' voices come in.
    breaths: (from: number, to: number) =>
      pausesFrom(guid, url, from, to - from, "n=-38dB:d=0.2"),
    levels: (from: number, seconds: number) =>
      levelsFrom(guid, url, from, seconds),
  }
  const starts = findChapterStarts(transcript.segments, readings, run.books)
  for (const [i, { bookId, chapter }] of readings.entries()) {
    const fixed = START_FIXES[day]?.[`${bookId} ${chapter}`]
    if (fixed !== undefined) starts[i] = fixed
  }
  await placeUnheaded(day, readings, starts, transcript.segments, run)

  const planned: PlanDay["readings"] = []
  for (const [i, reading] of readings.entries()) {
    const nextStart = starts.slice(i + 1).find((s) => s !== undefined)
    // No heading (read straight on from the chapter before): where that one
    // ended.
    const start = starts[i] ?? planned.at(-1)?.episode.end ?? undefined
    if (starts[i] === undefined && start !== undefined)
      run.problems.push(
        `Dia ${day}: ${reading.bookId} ${reading.chapter} from the end before`,
      )
    planned.push({
      ...(await timeReading(
        episode,
        reading,
        start,
        nextStart,
        i + 1 >= readings.length || starts[i + 1] !== undefined,
        transcript,
        run,
      )),
      ...READING_NAMES[day]?.[`${reading.bookId} ${reading.chapter}`],
    })
    // Back to where the voice comes in: Whisper times the first word after
    // the jingle late. Its own heading only (not read on from the reading
    // before), and never before that reading's end.
    const timed = planned.at(-1)?.episode
    const before = planned.at(-2)?.episode.end ?? 0
    // Its heading, when said just before the start (placed from its first
    // verse): «Zacarias 12» at a segment's end. Never before the reading before.
    if (timed?.start != null && starts[i] !== undefined) {
      const heading = headingBefore(
        transcript.words,
        timed.start,
        reading,
        run.books,
      )
      if (heading !== undefined && heading > before) timed.start = heading
      // Or said well after it: a heading's segment can begin in the jingle,
      // before the name is said (Dia 67: 0.9 s of its tail). From where the
      // voice comes in before the name, if there's a gap before it; else
      // left as it is.
      const said = headingAfter(
        transcript.words,
        timed.start,
        reading,
        run.books,
      )
      const verseOne = timed.verses?.find(([number]) => number > 0)?.[1]
      if (
        said !== undefined &&
        said - timed.start > ONSET_REACH &&
        (verseOne == null || said < verseOne)
      ) {
        const from = timed.start
        const voice = voiceOnset(
          levelsFrom(guid, url, from, said - from + 0.3),
          ONSET_FRAME,
          from,
          said,
        )
        // A breath before it: a soft first sound («S…») starts under the bar.
        if (voice < said)
          timed.start = Math.round(Math.max(from, voice - 0.1) * 100) / 100
      }
    }
    // On past silence first: a heading's segment can start seconds before
    // the name is said.
    const firstVerse = timed?.verses?.find(([number]) => number > 0)?.[1]
    if (timed?.start != null && starts[i] !== undefined && firstVerse != null) {
      // Nor past the first word heard: a heading before a long pause.
      const start = timed.start
      const firstWord = transcript.words.find(
        (word) => word.start > start + 0.05,
      )?.start
      timed.start = voiceAfterSilence(
        levelsFrom(guid, url, start, firstVerse - start),
        ONSET_FRAME,
        start,
        Math.min(firstVerse - 0.3, firstWord ?? Number.POSITIVE_INFINITY),
      )
    }
    if (timed?.start != null && starts[i] !== undefined) {
      const from = timed.start - ONSET_REACH
      const onset = voiceOnset(
        levelsFrom(guid, url, from, ONSET_REACH + 0.3),
        ONSET_FRAME,
        from,
        timed.start,
      )
      timed.start = Math.max(Math.min(before, timed.start), onset)
    }
  }
  // The same objects the chapters list, so both endpoints carry them.
  for (const { episode: timed } of planned)
    Object.assign(timed, withSpeakers(speakers))
  for (const { bookId, chapter, episode: timed } of planned) {
    const fixed = HEADING_FIXES[day]?.[`${bookId} ${chapter}`]
    if (fixed === undefined) continue
    timed.start = fixed
    // A part's title is named no later than the voice there.
    if (timed.titleStart != null)
      timed.titleStart = Math.min(
        timed.titleStart,
        Math.round((fixed + 0.1) * 100) / 100,
      )
  }
  // Headings that open on an «s»: from before it, never into the reading before.
  for (const [i, { bookId, episode: timed }] of planned.entries()) {
    if (!/^(wis|psa|zep|2)/.test(bookId)) continue
    const before = planned[i - 1]?.episode.end ?? 0
    const earlier = (at: number) =>
      Math.max(
        Math.min(before, at),
        beforeSibilant(
          levelsFrom(guid, url, at - 1.2, 1.7, true),
          ONSET_FRAME,
          at - 1.2,
          at,
        ),
      )
    if (timed.start != null) timed.start = earlier(timed.start)
    if (timed.titleStart != null) timed.titleStart = earlier(timed.titleStart)
  }
  // Each end clear of the jingle that follows it, END_FIXES ones included.
  await Promise.all(
    planned.map(async ({ episode: timed }) => {
      if (timed.end == null) return
      const onset = await transcript.jingleNear(timed.end, 0.38)
      if (onset === undefined) return
      const jingle = onset + JINGLE_SILENCE
      const from = jingle - 1.2
      timed.end = beforeJingle(
        levelsFrom(guid, url, from, 1.2),
        ONSET_FRAME,
        from,
        timed.end,
        jingle,
      )
    }),
  )
  const lastEnd = planned.at(-1)?.episode.end
  if (lastEnd == null) run.problems.push(`Dia ${day}: no reflection start`)
  // The Magnificat that closes the day: where its voice comes in.
  const said = prayerStart(transcript.segments, lastEnd ?? duration)
  let prayer: number | undefined
  if (said === undefined) run.problems.push(`Dia ${day}: no Magnificat`)
  else {
    const from = said - ONSET_REACH
    prayer = voiceOnset(
      levelsFrom(guid, url, from, ONSET_REACH + 0.3),
      ONSET_FRAME,
      from,
      said,
    )
  }
  prayer = PRAYER_FIXES[day] ?? prayer
  console.log(`Dia ${day}: ${readings.length} readings`)
  return {
    day,
    title: theme,
    theme,
    priest,
    ...withSpeakers(speakers),
    url,
    duration,
    readings: planned,
    reflection: lastEnd ?? duration,
    ...(prayer !== undefined && { prayer }),
  }
}

/** Each speaker's Instagram handle, as the owner gave it. */
const INSTAGRAM = JSON.parse(
  fs.readFileSync(path.resolve("data/mais365-instagram.json"), "utf8"),
) as Record<string, string>

/** The field as it goes out: absent when no one was found. */
const withSpeakers = (speakers: Speaker[] | undefined) =>
  speakers?.length ? { speakers } : {}

/** An item of the feed, as far as its RSS fields go. */
const episodeOf = (item: string, rawTitle: string): Episode => {
  // Some titles end in a zero-width space (Dia 57, 127, 156…): unseen, but it
  // rode along into the app's titles.
  const title = europeanTitle(
    rawTitle.replace(/[\u200B-\u200D\uFEFF]/g, "").trim(),
  )
  const description = field(item, "description")
  const spoken = speakersOf(description)
  return {
    item,
    day: Number(/^\s*Dia (\d+)/.exec(title)?.[1]),
    title,
    theme: title.replace(/^\s*Dia \d+\s*[-–]\s*/, ""),
    // The priests as speakersOf has them, full names (priestsOf stops at «Duarte da Cunha»).
    priest:
      spoken.length > 1
        ? spoken.slice(1).join(" e o ")
        : priestsOf(description),
    ...withSpeakers(withHandles(spoken, INSTAGRAM)),
    url: /<enclosure url="([^"]+)"/.exec(item)?.[1] ?? "",
    duration: seconds(field(item, "itunes:duration")),
    description,
  }
}

/**
 * An introduction, placed after the day it came out with (Dia 0 before
 * Dia 1); undefined for any other special, or one outside --days.
 */
const introductionAfter = (
  lastDay: number,
  { title, priest, speakers, url, duration }: Episode,
): PlanDay | undefined => {
  const at = lastDay === 0 ? 0 : lastDay + 0.5
  const inRange = !onlyDays || onlyDays.has(Math.max(1, Math.ceil(at)))
  if (!title.startsWith("Introdução") || !inRange) return undefined
  return {
    day: at,
    title,
    theme: title,
    priest,
    ...withSpeakers(speakers),
    url,
    duration,
    readings: [],
    reflection: 0,
  }
}

/** The feed's items, oldest first: an introduction falls after its day. */
const feedItems = (feed: string) =>
  feed
    .split("<item>")
    .slice(1)
    .map((item) => ({
      item,
      title: field(item, "title"),
      published: Date.parse(field(item, "pubDate")),
    }))
    .sort((a, b) => a.published - b.published)

/** Writes the plan and the chapters' timings, and says what to check by ear. */
const writeOut = (ran: PlanDay[], run: Run) => {
  // A run over some days (--days 154) keeps the rest of the plan. Either
  // way only finished days' timings go out: a day that failed partway is
  // left out of `days`, and its chapters must not list it either.
  const { chapters, days } = mergePlan(
    onlyDays && fs.existsSync(OUT)
      ? JSON.parse(fs.readFileSync(OUT, "utf8"))
      : { chapters: {}, days: [] },
    { chapters: run.chapters, days: ran },
  )
  const { problems } = run
  for (const entries of Object.values(chapters))
    entries.sort((a, b) => a.day - b.day)
  days.sort((a, b) => a.day - b.day)
  fs.mkdirSync(path.dirname(OUT), { recursive: true })
  fs.writeFileSync(OUT, `${JSON.stringify({ source: FEED, chapters, days })}\n`)
  console.log(
    `${days.length} days, ${Object.keys(chapters).length} chapters written to ${OUT}`,
  )
  // No run is clip-checked day by day.
  console.log(`\n${problems.length} to check:`)
  for (const problem of problems) console.log(`  ${problem}`)
}

/** The feed's introductions, ready, and the days still to be timed. */
const splitFeed = (feed: string) => {
  const days: PlanDay[] = []
  let lastDay = 0
  const toTime: Episode[] = []
  // A special published again (Dia 0's, on 31 Dec 2026) stays out.
  const specials = new Set<string>()
  for (const { item, title } of feedItems(feed)) {
    const episode = episodeOf(item, title)
    if (!episode.day) {
      if (specials.has(episode.title)) continue
      specials.add(episode.title)
      const intro = introductionAfter(lastDay, episode)
      if (intro) days.push(intro)
      continue
    }
    lastDay = episode.day
    if (onlyDays && !onlyDays.has(episode.day)) continue
    toTime.push(episode)
  }
  return { days, toTime }
}

const main = async () => {
  fs.mkdirSync(CACHE, { recursive: true })
  const books = (await (await fetch(`${API}/v1/books`)).json()) as BookName[]
  const feed = await (await fetch(FEED)).text()
  const run: Run = { books, chapters: {}, problems: [] }
  const { days, toTime } = splitFeed(feed)
  // JOBS days at once, each with its own timings and problems, joined in
  // the feed's order: the output is the same whatever finishes first.
  console.log(`${toTime.length} days, ${JOBS} at a time`)
  const timed = await mapWithConcurrency(toTime, JOBS, async (episode) => {
    const own: Run = { books, chapters: {}, problems: [] }
    try {
      return { day: await timeDay(episode, own), own }
    } catch (error) {
      own.problems.push(`Dia ${episode.day}: failed, ${String(error)}`)
      return { day: undefined, own }
    }
  })
  for (const { day, own } of timed) {
    if (day) days.push(day)
    for (const [key, entries] of Object.entries(own.chapters)) {
      run.chapters[key] = [...(run.chapters[key] ?? []), ...entries]
    }
    run.problems.push(...own.problems)
  }
  writeOut(days, run)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
