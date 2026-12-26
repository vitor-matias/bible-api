"""Where the data and the forced alignment differ, and a page to judge it by ear.

    review.py report          counts, and the endings that look cut or run on
    review.py pages           listening pages in .cache/mais365/sync/
    review.py apply FILE      a page's copied results into VERSE_FIXES
"""

import argparse
import base64
import json
import random
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from common import OUT, aligned, audio, data, episodes, ffmpeg, readings, verses

SCRIPT = Path("src/scripts/mais365.ts")
APART = 0.5
# Seconds a reading's end may fall short of, or run past, its last word.
CUT = 0.2
RUN_ON = 8
PER_PAGE = 52


def timed(plan):
    """The readings with both verses and an end: a re-run may take either from one aligned before."""
    return {k: t for k, t in readings(plan).items() if t.get("verses") and t.get("end") is not None}


def differences(plan, rows):
    timings = timed(plan)
    out = []
    for key, row in rows.items():
        if key not in timings:
            continue
        times = dict(timings[key]["verses"])
        for number, (at, score) in row["res"].items():
            if number != "end" and int(number) in times and abs(at - times[int(number)]) > APART:
                out.append((*key, int(number), times[int(number)], at, score))
    return sorted(out, key=lambda d: -abs(d[4] - d[3]))


def judge(guids, timings, difference):
    """Which time a pause in the audio backs: a verse starts where one ends."""
    day, key, _, ours, theirs, score = difference
    start = max(0, min(ours, theirs) - 2)
    log = ffmpeg(
        audio(guids, timings[(day, key)]["url"]),
        start,
        max(ours, theirs) + 2,
        "-af",
        "silencedetect=noise=-38dB:d=0.2",
        "-f",
        "null",
        "-",
    ).stderr.decode()
    onsets = [float(t) + start for t in re.findall(r"silence_end: ([\d.]+)", log)]

    def near(at):
        return min((abs(o - at) for o in onsets), default=99)

    if score >= 0.8 and near(theirs) <= 0.25 and near(ours) > 0.45:
        return "aligner"
    if near(ours) <= 0.25 and near(theirs) > 0.45:
        return "data"
    return "listen"


def judged():
    plan, rows, guids = data(), aligned(), episodes()
    found = differences(plan, rows)
    timings = readings(plan)
    # Missing episodes fetched one at a time first: two threads would write one file.
    for url in {timings[d[:2]]["url"] for d in found}:
        audio(guids, url)
    with ThreadPoolExecutor(8) as pool:
        verdicts = list(pool.map(lambda d: judge(guids, timings, d), found))
    return plan, rows, guids, list(zip(found, verdicts))


def report():
    plan, rows, _, found = judged()
    for verdict in ("aligner", "data", "listen"):
        print(verdict, sum(v == verdict for _, v in found))
    for key, timing in timed(plan).items():
        if key in rows:
            at, score = rows[key]["res"]["end"]
            if (at > timing["end"] + CUT and score >= 0.6) or timing["end"] - at > RUN_ON:
                print("ending", *key, "ends", timing["end"], "last word", at, score)


def page(name, plan, guids, items):
    timings = readings(plan)
    names = {r["bookId"]: r["bookName"] for d in plan["days"] for r in d["readings"]}
    flip = random.Random(len(items))
    cards = []
    for day, key, number, ours, theirs, _ in items:
        file = audio(guids, timings[(day, key)]["url"])
        book, chapter = key.split("/")
        text = verses(book, chapter)

        def cut(start, end):
            made = ffmpeg(file, start, end, "-ac", "1", "-ar", "22050", "-b:a", "32k", "-f", "mp3", "-")
            return base64.b64encode(made.stdout).decode()

        pair = [("data", ours), ("aligner", theirs)]
        flip.shuffle(pair)
        cards.append(
            {
                "day": day,
                "key": key,
                "v": number,
                "ref": f"{names.get(book, book)} {chapter},{number}",
                "text": " ".join(text[number].split()),
                "prev": " ".join(text.get(number - 1, "").split())[-60:],
                "A": pair[0],
                "B": pair[1],
                "diff": round(abs(theirs - ours), 2),
                "a": cut(pair[0][1], pair[0][1] + 6),
                "b": cut(pair[1][1], pair[1][1] + 6),
                "c": cut(min(ours, theirs) - 4, max(ours, theirs) + 7),
            }
        )
    template = (Path(__file__).parent / "page.html").read_text()
    made = template.replace("__PART__", name).replace(
        "__ITEMS__", json.dumps(cards, ensure_ascii=False).replace("</", "<\\/")
    )
    file = OUT / f"ouvir-{name}.html"
    file.write_text(made)
    print(file, len(cards), "verses")


def pages():
    plan, _, guids, found = judged()
    listen = [d for d, v in found if v == "listen"]
    backed = [d for d, v in found if v == "aligner"]
    if backed:
        page("amostra", plan, guids, random.Random(11).sample(backed, min(20, len(backed))))
    for i in range(0, len(listen), PER_PAGE):
        page(str(i // PER_PAGE + 1), plan, guids, listen[i : i + PER_PAGE])


def fixes(block):
    """VERSE_FIXES' entries, day -> reading -> verse -> seconds."""
    out = {}
    for day, body in re.findall(r"(?m)^  (\d+): \{((?:.|\n)*?)(?=^  \d+:|\Z)", block):
        for reading, times in re.findall(r'"(\w+ \d+)": \{([^}]*)\}', body):
            own = out.setdefault(int(day), {}).setdefault(reading, {})
            own.update({int(v): float(t) for v, t in re.findall(r"(\d+): ([\d.]+)", times)})
    return out


def apply(results):
    """Lines as a page copies them; «neither» ones are only listed, to time by hand."""
    source = SCRIPT.read_text()
    begin = source.index("{\n", source.index("const VERSE_FIXES")) + 2
    end = source.index("\n}\n", begin) + 1
    found = fixes(source[begin:end])
    days = set()
    for line in Path(results).read_text().split("\n"):
        match = re.match(r"(\d+) (\w+)/(\d+):(\d+) (data|aligner) ([\d.]+)$", line.strip())
        if not match:
            if line.strip():
                print("not applied:", line.strip())
            continue
        day, book, chapter, number, chosen, at = match.groups()
        if chosen == "data":
            continue
        found.setdefault(int(day), {}).setdefault(f"{book} {chapter}", {})[int(number)] = float(at)
        days.add(int(day))

    def entry(own):
        return ", ".join(f"{v}: {t:g}" for v, t in sorted(own.items()))

    body = "".join(
        "  %d: { %s },\n"
        % (day, ", ".join(f'"{r}": {{ {entry(own)} }}' for r, own in found[day].items()))
        for day in sorted(found)
    )
    SCRIPT.write_text(source[:begin] + body + source[end:])
    print("now: npm run biome && npx tsc && node dist/scripts/mais365.js --days", ",".join(map(str, sorted(days))))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["report", "pages", "apply"])
    parser.add_argument("file", nargs="?")
    args = parser.parse_args()
    if args.command == "apply":
        if not args.file:
            parser.error("apply needs FILE")
        apply(args.file)
    else:
        {"report": report, "pages": pages}[args.command]()
