"""What align.py and review.py share. Run them from the repository's root."""

import html
import json
import re
import subprocess
import urllib.request
from pathlib import Path

FEED = "https://anchor.fm/s/fbcf8b30/podcast/rss"
CACHE = Path(".cache/mais365")
OUT = CACHE / "sync"
DATA = Path("data/mais365.json")
ALIGNED = OUT / "aligned.jsonl"


def data():
    return json.loads(DATA.read_text())


def readings(plan):
    """(day, "book/chapter") -> the reading's timing."""
    return {(e["day"], k): e for k, l in plan["chapters"].items() for e in l}


def verses(book, chapter):
    """Verse number -> text, as the data script cached it."""
    file = CACHE / "verses" / f"{book}-{chapter}.json"
    return {v["number"]: v["text"] for v in json.loads(file.read_text())}


def episodes():
    """Episode URL -> guid, the name its cached files go by."""
    OUT.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(FEED, timeout=60) as response:
        feed = response.read().decode()
    found = {}
    for item in re.findall(r"<item>.*?</item>", feed, re.S):
        url = re.search(r'<enclosure url="([^"]+)"', item)
        guid = re.search(r"<guid[^>]*>(?:<!\[CDATA\[)?([^<\]]+)", item)
        if url and guid:
            found[html.unescape(url.group(1))] = guid.group(1).strip()
    return found


def audio(guids, url):
    """The episode's cached audio, downloaded if missing."""
    file = CACHE / "audio" / f"{guids[url]}.m4a"
    if not file.exists():
        file.parent.mkdir(parents=True, exist_ok=True)
        part = file.with_suffix(".part")
        urllib.request.urlretrieve(url, part)
        part.rename(file)
    return str(file)


def ffmpeg(file, start, end, *output):
    start = max(0, start)
    return subprocess.run(
        ["ffmpeg", "-nostats", "-ss", str(start), "-t", str(end - start), "-i", file, *output],
        capture_output=True,
        check=True,
    )


def aligned():
    if not ALIGNED.exists():
        return {}
    rows = map(json.loads, ALIGNED.read_text().splitlines())
    return {(r["day"], r["key"]): r for r in rows}
