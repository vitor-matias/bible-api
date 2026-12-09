"""Forced alignment of every +365 reading's text with its audio (see README).

Writes .cache/mais365/sync/aligned.jsonl: for each reading, each verse's start
and the alignment's score, and where its last word ends. Readings already
aligned with the same bounds are skipped.
"""

import argparse
import json
import re
import unicodedata

import torch
from torchaudio.pipelines import MMS_FA

from common import ALIGNED, aligned, audio, data, episodes, ffmpeg, readings, verses

RATE = 16000
CHUNK = RATE * 30
PAD = RATE
# Audio past the reading's end, so an end cut inside its last word shows.
TAIL = 6

device = "mps" if torch.backends.mps.is_available() else "cpu"
model = MMS_FA.get_model().to(device).eval()
tokenize = MMS_FA.get_tokenizer()
align = MMS_FA.get_aligner()


def words(text):
    text = unicodedata.normalize("NFD", text.lower())
    text = "".join(c for c in text if unicodedata.category(c) != "Mn")
    return [w for w in re.findall(r"[a-z']+", text) if w.strip("'")]


def emissions(wave):
    out = []
    for i in range(0, len(wave), CHUNK):
        start = max(0, i - PAD)
        end = min(len(wave), i + CHUNK + PAD)
        with torch.inference_mode():
            frames, _ = model(wave[start:end].unsqueeze(0).to(device))
        frames = frames[0].cpu()
        per = (end - start) / frames.shape[0]
        out.append(frames[round((i - start) / per) : round((min(len(wave), i + CHUNK) - start) / per)])
    return torch.cat(out)


def one(file, key, timing):
    start = max(0, timing["start"] - 0.3)
    raw = ffmpeg(file, start, timing["end"] + TAIL, "-ac", "1", "-ar", str(RATE), "-f", "f32le", "-").stdout
    wave = torch.frombuffer(bytearray(raw), dtype=torch.float32)
    frames = emissions(wave)
    second = len(wave) / frames.shape[0] / RATE
    texts = verses(*key.split("/"))
    # "*" takes up what isn't the text: the heading before, the jingle after.
    said, first = ["*"], {}
    for number, _ in timing["verses"]:
        if number > 0 and number in texts and (own := words(texts[number])):
            first[number] = (len(said), len(own))
            said += own
    said.append("*")
    spans = align(frames, tokenize(said))

    def score(found):
        return round(sum(s.score for s in found) / len(found), 2)

    result = {}
    for number, (i, n) in first.items():
        head = [s for j in range(i, i + min(n, 4)) for s in spans[j]]
        result[number] = [round(start + spans[i][0].start * second, 2), score(head)]
    last = spans[len(said) - 2]
    result["end"] = [round(start + last[-1].end * second, 2), score(last)]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--days", help="only these days, e.g. 1,5,306")
    only = parser.parse_args().days
    only = {float(d) for d in only.split(",")} if only else None
    guids, plan, done = episodes(), data(), aligned()
    for (day, key), timing in sorted(readings(plan).items()):
        if only and day not in only:
            continue
        if not timing.get("verses") or timing.get("start") is None or timing.get("end") is None:
            continue
        bounds = [timing["start"], timing["end"]]
        if done.get((day, key), {}).get("bounds") == bounds:
            continue
        result = one(audio(guids, timing["url"]), key, timing)
        done[(day, key)] = {"day": day, "key": key, "bounds": bounds, "res": result}
        with ALIGNED.open("a") as out:
            out.write(json.dumps(done[(day, key)]) + "\n")
        print(day, key, flush=True)


if __name__ == "__main__":
    main()
