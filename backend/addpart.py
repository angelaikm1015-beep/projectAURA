"""Adding an instrument to a piece that already exists.

The new part is composed against the music that is already there: every
passage of the piece is one call that sees the full score of those bars — every
part, at sounding pitch, in the compact notation the piece is stored in — and
the harmony of every bar, and writes only the new line. Passages run side by
side. The line is then finished like every other part of a deep piece
(compact.py): repaired, kept to the instrument's range, its on-beat notes put
on the chord, too-fast notes merged, the ending's rit. and held chord, and
engraved in the player's key.

Only a piece stored in the compact form (made in deep mode, and not since
rewritten with "ask for a change") can take a new part: that form is what the
new line is written against, and what it is added to.
"""

import logging
import os
import re
from concurrent.futures import ThreadPoolExecutor
from fractions import Fraction

import abc_check
import compact
import composer
import deep
import form
import options
from composer import ComposerError, UNIT_NOTE_LENGTH, _obj

_log = logging.getLogger(__name__)

ROLES = {
    "auto": "whatever this instrument does best in this ensemble — choose for each "
            "section: doubling the tune, a countermelody, harmony, or the bass",
    "melody": "double the main melody wherever it sounds — in unison or an octave away, "
              "or a third or sixth below where that suits the instrument — and support "
              "the harmony quietly where there is no tune",
    "countermelody": "a countermelody: a second singing line that moves when the tune "
                     "holds and holds when it moves, beneath it and never doubling it",
    "harmony": "harmony: hold and voice the chords with the accompaniment — the third "
               "and the seventh where nobody has them — in the accompaniment's rhythm",
    "bass": "the bass: the chord's bass note on each chord, with the cellos and basses, "
            "an octave above or below them",
}
WISH_LIMIT = 300

_ADDING = r"\b(?:add|adding|include|bring\s+in|introduce|put\s+in)\s+(?:a|an|another|one\s+more|some|the)?\s*"


def asked_to_add(text: str):
    """The instrument a free-text request asks to add ("add a euphonium part"), or None.

    Only an instrument named right after the verb counts, so "add more notes to
    the violin" stays an ordinary edit of the violin.
    """
    for name in sorted(options.INSTRUMENT_SPECS, key=len, reverse=True):
        if re.search(_ADDING + re.escape(name) + r"s?\b", text or "", re.I):
            return name
    return None


def role_in(text: str) -> str:
    """The role a request describes, in the user's words; 'auto' if it names none."""
    low = (text or "").lower()
    if "counter" in low:
        return "countermelody"
    if re.search(r"\b(double|doubling|melody|tune)\b", low):
        return "melody"
    if re.search(r"\b(harmony|chords?|pads?|accompan\w*)\b", low):
        return "harmony"
    if re.search(r"\b(bass ?line|the bass|as (?:a|the) bass)\b", low):
        return "bass"
    return "auto"


def _instruments(score: dict, brief: dict) -> list:
    """The piece's instruments now — a piece that has had a part added keeps its own list."""
    return [dict(entry) for entry in (score.get("instruments") or brief["instruments"])]


def _with_instrument(instruments: list, name: str) -> list:
    spec = options.INSTRUMENT_SPECS.get(name)
    if spec is None:
        raise ComposerError("Choose one of the listed instruments.", status=400)
    out = [dict(entry) for entry in instruments]
    entry = next((e for e in out if e["name"] == name), None)
    if entry is None:
        out.append({"name": name, "parts": 1})
    elif int(entry.get("parts", 1)) >= spec["maxParts"]:
        raise ComposerError(f"{name} can't be divided into more than {spec['maxParts']} "
                            "parts.", status=400)
    else:
        entry["parts"] = int(entry.get("parts", 1)) + 1
    return out


def _renumbering(old: list, new: list) -> tuple:
    """({old partId: new partId}, the new part's id).

    Parts are numbered in list order, so a second part of an instrument the
    piece already has moves everyone after it along; each part keeps its place
    as the n-th part of its instrument.
    """
    def keys(roster):
        seen, out = {}, {}
        for part in roster:
            seen[part["instrument"]] = seen.get(part["instrument"], 0) + 1
            out[(part["instrument"], seen[part["instrument"]])] = part["partId"]
        return out
    before, after = keys(old), keys(new)
    mapping = {pid: after[key] for key, pid in before.items()}
    added = next(pid for key, pid in after.items() if key not in before)
    return mapping, added


def _sections(score: dict) -> list:
    """The form, with each section's chords, from what the piece stored."""
    stored = score["compact"]["sections"]
    harmony = {h["measure"]: h["chord"] for h in score.get("harmony") or []}
    out = []
    for s in stored:
        chords = [harmony.get(m, "") for m in range(s["start"], s["end"] + 1)]
        out.append({**s, "chords": chords, "label": s.get("label") or ""})
    return out


def _runs(sections: list) -> list:
    out, run, bars = [], [], 0
    for index, s in enumerate(sections):
        if run and bars + s["bars"] > deep.PASSAGE_BARS:
            out.append(run)
            run, bars = [], 0
        run.append(index)
        bars += s["bars"]
    if run:
        out.append(run)
    return out


def _schema() -> dict:
    return _obj({
        "sections": {"type": "array", "items": _obj({
            "section": {"type": "string", "description": "'s1', 's2' …"},
            "measures": {"type": "array", "items": {"type": "string"},
                         "description": "Exactly that section's measures."},
            "lower": {"type": "array", "items": {"type": "string"},
                      "description": "A grand staff's left hand, same count; otherwise []."},
        })},
        "summary": {"type": "string",
                    "description": "One sentence for the user: what the new part does."},
    })


def _prompt(score: dict, sections: list, run: list, old_roster: list, part: dict,
            role: str, wish: str) -> str:
    units = Fraction(score["compact"]["units"])
    stored = {p["partId"]: p for p in score["compact"]["parts"]}
    first, last = sections[run[0]], sections[run[-1]]
    low, high = compact.sounding_range(part) if part["pitched"] else (None, None)
    final = run[-1] == len(sections) - 1
    lines = [
        f"ADD A NEW PART — {part['label']} — to the score of \"{score.get('title')}\", "
        f"mm.{first['start']}-{last['end']}. Everything else stays exactly as it is.",
        f"{score.get('concertKey')} at home, {score.get('timeSignature')}, "
        f"{score.get('tempoText')} ({score.get('tempoBpm')} bpm).",
        f"ITS ROLE: {ROLES.get(role, ROLES['auto'])}.",
    ]
    if wish:
        lines.append(f"THE USER ASKED: {wish}")
    if part["pitched"]:
        most = compact.max_notes(part)
        lines.append(f"THE INSTRUMENT: sounding range {deep._note(low)}-{deep._note(high)}, "
                     + ("one note at a time" if most == 1 else f"up to {most} notes at once")
                     + ("; GRAND STAFF: right hand in measures, left hand in lower"
                        if part["staves"] == 2 else "") + ".")
    else:
        sounds = compact.PERCUSSION_SOUNDS.get(part["instrument"],
                                               ("the low sound", "the high sound"))
        lines.append(f"THE INSTRUMENT: unpitched — L = {sounds[0]}, H = {sounds[1]}.")
    lines += ["", "THE SCORE AS IT STANDS — every part, at sounding pitch:"]
    for index in run:
        s = sections[index]
        lines.append(f"SECTION s{index + 1} [{s['label']}] — mm.{s['start']}-{s['end']}, "
                     f"EXACTLY {s['bars']} measures, {s['key']}.")
        lines.append("  harmony: " + " | ".join(f"{s['start'] + i} {c}"
                                                for i, c in enumerate(s["chords"])))
        for other in old_roster:
            written = stored.get(other["partId"])
            if not written:
                continue
            bars = written["upper"][s["start"] - 1:s["end"]]
            if all(b == "R" for b in bars):
                lines.append(f"  [{other['partId']}] {other['label']}: rests")
                continue
            lines.append(f"  [{other['partId']}] {other['label']}: " + " | ".join(bars))
            if written.get("lower"):
                lines.append(f"  [{other['partId']}] left hand: "
                             + " | ".join(written["lower"][s["start"] - 1:s["end"]]))
        lines.append("")
    lines += [
        "HOW THE NEW PART FITS",
        "  * It joins the orchestra as one more voice of the same music: the same",
        "    harmony on every beat (its notes on the beat are tones of the chord",
        "    named), the same phrasing, the same dynamics as the parts it plays with.",
        "  * Find the melody in the score above and serve it: beneath it, or doubling",
        "    it when that is its role — never competing with it.",
        "  * Move with the layer it joins: the accompaniment's rhythm, or the tune's.",
        "  * Rest where the texture is thin or a solo is playing; enter with a dynamic.",
        "  * Mostly quarters, eighths and longer notes; no runs faster than sixteenths.",
    ]
    if final:
        lines.append("  * These bars end the piece: the final measure is one held chord tone.")
    lines += ["", compact.NOTATION, "HARD RULES",
              f"  1. Every measure adds up to exactly one bar: "
              f"{deep._bar_length(units, score.get('timeSignature') or '4/4')}.",
              "  2. Every section asked for, with exactly its number of measures; R where "
              "the part rests.",
              "  3. Inside the instrument's range; never more notes at once than listed.",
              "  4. lower is [] unless the instrument has a grand staff.",
              "  5. One entry per section (" + ", ".join(f"s{i + 1}" for i in run) + ")."]
    return "\n".join(lines)


def add_part(score: dict, brief: dict, instrument: str, role: str = "auto",
             wish: str = "") -> dict:
    """The piece with one more part, composed against what is there."""
    if not score.get("compact"):
        raise ComposerError("Adding an instrument works on pieces made in deep mode that "
                            "haven't been rewritten since. Generate the piece in deep mode "
                            "to add parts to it.", status=400)
    role = role if role in ROLES else "auto"
    wish = (wish or "").strip()[:WISH_LIMIT]
    old_instruments = _instruments(score, brief)
    new_instruments = _with_instrument(old_instruments, instrument)
    old_roster = composer.build_roster(old_instruments)
    new_roster = composer.build_roster(new_instruments)
    mapping, added = _renumbering(old_roster, new_roster)
    part = next(p for p in new_roster if p["partId"] == added)

    sections = _sections(score)
    runs = _runs(sections)
    model = os.environ.get("OPENAI_MODEL", composer.DEFAULT_MODEL)
    schema = _schema()

    def write(run):
        reply, error = deep._asked("add_part",
                                   _prompt(score, sections, run, old_roster, part, role, wish),
                                   schema, deep.WRITE_EFFORT, model)
        return run, reply, error

    with ThreadPoolExecutor(max_workers=max(1, len(runs))) as pool:
        replies = list(pool.map(write, runs))
    written, summary, errors = {}, "", []
    for run, reply, error in replies:
        if error:
            errors.append(error)
        summary = summary or str((reply or {}).get("summary") or "")
        for entry in (reply or {}).get("sections") or []:
            index = deep._section_index(entry.get("section"))
            if index in run:
                written[index] = entry
    if not written:
        raise errors[0] if errors else ComposerError("The new part couldn't be written. "
                                                     "Please try again.")

    # Finish the line the way every deep part is finished.
    units = Fraction(score["compact"]["units"])
    beat = form.beat_units(score.get("timeSignature") or "4/4")
    staves = {"upper": [], "lower": []}
    for index, s in enumerate(sections):
        entry = written.get(index) or {}
        upper, _ = compact.read_part(entry.get("measures") or [], s["bars"], part, units)
        staves["upper"] += upper
        if part["staves"] == 2:
            lower, _ = compact.read_part(entry.get("lower") or [], s["bars"], part, units)
            staves["lower"] += lower
    doubling = role == "melody"
    for name in ("upper", "lower"):
        bars = staves[name]
        if not bars:
            continue
        for s in sections:
            section_bars = bars[s["start"] - 1:s["end"]]
            if part["instrument"] == "Timpani":
                compact.tune_timpani(section_bars, s["chords"], s["key"], units, beat, part)
            for events in section_bars:
                compact.thin(events, Fraction(1, 2) if doubling else Fraction(1))
            if part["pitched"]:
                compact.land_on_chords(section_bars, s["chords"], s["key"], beat, units,
                                       min_length=2 * beat if doubling else Fraction(1, 4))
        compact.link([e for bar in bars for e in bar])
        if form.accompanies(part, new_roster):
            compact.balance(bars, added, [], soften=True)
        compact.finish(bars, units, rit=name == "upper")
    abc, home = compact.render_abc(staves["upper"], part, sections)
    lower_abc = compact.render_abc(staves["lower"], part, sections)[0] \
        if part["staves"] == 2 else None

    # The piece, renumbered, with the new part in its place in the score.
    note = summary or f"Added to the piece ({role})."
    renamed = [{**w, "partId": mapping.get(w["partId"], w["partId"])}
               for w in score.get("written") or []]
    renamed.append({"partId": added, "abcKey": home, "abc": abc, "abcLower": lower_abc,
                    "performanceNote": note})
    order = {p["partId"]: i for i, p in enumerate(new_roster)}
    renamed.sort(key=lambda w: order.get(w["partId"], 999))
    stored = [{**p, "partId": mapping.get(p["partId"], p["partId"])}
              for p in score["compact"]["parts"]]
    stored.append({"partId": added,
                   "upper": [compact.to_compact(b) for b in staves["upper"]],
                   "lower": [compact.to_compact(b) for b in staves["lower"]]})
    stored.sort(key=lambda p: order.get(p["partId"], 999))

    header = {key: score.get(key) for key in ("title", "tempoText", "tempoBpm", "beatUnit",
                                              "timeSignature", "concertKey", "measureCount",
                                              "programNote", "rehearsalTips")}
    header["beatUnit"] = header.get("beatUnit") or "1/4"
    assembled = {**header, "parts": renamed}
    return {
        **score,
        "instruments": new_instruments,
        "scoreAbc": composer.assemble_abc(assembled, new_roster),
        "parts": [
            {"partId": p["partId"], "label": p["label"], "instrument": p["instrument"],
             "clef": p["clef"], "transposed": p["transpose"] != 0,
             "performanceNote": next((w.get("performanceNote") for w in renamed
                                      if w["partId"] == p["partId"]), ""),
             "abc": composer.assemble_abc(assembled, new_roster, only_part_id=p["partId"])}
            for p in new_roster
        ],
        "written": renamed,
        "compact": {**score["compact"], "parts": stored},
        "revisionSummary": f"Added {part['label']}. {summary}".strip(),
        "changedPartIds": [added],
    }
