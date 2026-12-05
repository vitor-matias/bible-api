# Checking the +365 verse times

A second opinion on `data/mais365.json`, independent of the Whisper transcripts
`src/scripts/mais365.ts` times verses from: each reading's text is forced onto
its audio, and what differs is judged by the pauses there, or by ear.

## Setup

Needs `ffmpeg`, and the data script's caches in `.cache/mais365` (verses and
audio; missing episodes are downloaded).

```bash
uv venv --python 3.12 ~/.cache/mais365-align
```

```bash
VIRTUAL_ENV=~/.cache/mais365-align uv pip install torch torchaudio soundfile
```

The first run downloads the alignment model (Meta's `MMS_FA`, about 1.2 GB).
**It is licensed CC-BY-NC 4.0: non-commercial use only.**

## Use, from the repository's root

```bash
~/.cache/mais365-align/bin/python tools/mais365-sync/align.py
```

About an hour for the whole plan; readings whose bounds haven't changed are
skipped, so run it again after the data changes.

```bash
python3 tools/mais365-sync/review.py report
```

```bash
python3 tools/mais365-sync/review.py pages
```

Open a page from `.cache/mais365/sync/`, judge each verse, press «Copiar
resultados», save the text, and:

```bash
python3 tools/mais365-sync/review.py apply results.txt
```

Then build and re-run the days it names. A «neither» is timed by hand.

## Limits

The aligner is not ground truth: it can be wrong in refrains, lists of names
and where the reader leaves the text. Times fixed by hand (`VERSE_FIXES`,
`END_FIXES`, `START_FIXES`) go stale if an episode's audio changes.
