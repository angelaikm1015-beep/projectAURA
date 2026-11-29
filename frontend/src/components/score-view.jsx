/*
 * The finished score.
 *
 * The API returns ABC notation — the full score as one multi-voice tune, plus a
 * standalone tune per player. abcjs engraves that into real SVG staves here in
 * the browser, so what the user sees is the sheet itself rather than a picture
 * of one: it reflows to the window, prints at full resolution, and can be
 * played back through the Web Audio API to check the piece before rehearsal.
 *
 * Once a score exists it takes over the screen. Everything the reader needs to
 * know about the piece — its name, who it is written for, what it is about —
 * sits in a rail down the side, and the whole remaining width is paper.
 *
 * Sheets are deliberately printed dark-on-white inside the dark UI. That is what
 * paper looks like, and it is what comes out of the printer.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import abcjs from "abcjs";

import { OPTIONS } from "../lib/options-data";
import { makeTiming, notesFrom, perform, prepare } from "../lib/orchestra";
import { fetchMusicXml } from "../lib/api";

const slug = (text) =>
  String(text || "score").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/*
 * How big the engraving is drawn.
 *
 * `responsive: "resize"` makes abcjs draw at `staffwidth` and then stretch the
 * finished SVG to fill its container, so the *smaller* the staff width the
 * larger everything lands on screen — notes, clefs, part names and all. Fewer
 * measures per line comes with it: a line of four bars blown up to full width
 * is what makes a sheet readable from a music stand instead of a cramped ribbon
 * of quavers.
 */
const SHEET_SIZES = [
  { id: "regular", label: "Regular", staffwidth: 1000, measuresPerLine: 6 },
  { id: "large", label: "Large", staffwidth: 800, measuresPerLine: 4 },
  { id: "huge", label: "Extra large", staffwidth: 600, measuresPerLine: 3 },
];

const DEFAULT_SIZE = "large";

// Vertical air. abcjs measures these in points; its own defaults (46pt between
// systems, 36pt between the staves inside one) pack a twelve-stave score tight
// enough that the lines run together on paper.
const SHEET_FORMAT = {
  titlefont: "serif 22",
  subtitlefont: "serif 15",
  composerfont: "serif 12",
  voicefont: "serif 13",
  partsfont: "serif 14",
  tempofont: "serif 13",
  annotationfont: "serif 12",
  gchordfont: "serif 13",
  measurefont: "italic 11",
  staffsep: 72,
  sysstaffsep: 46,
  musicspace: 14,
  titlespace: 8,
};

function saveFile(filename, href) {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

function downloadText(filename, text, type = "text/plain;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  saveFile(filename, url);
  URL.revokeObjectURL(url);
}

function downloadMidi(filename, abc) {
  // getMidiFile returns one entry per tune in the ABC — ours always holds
  // exactly one — and each entry is a data: URI. Older versions handed back a
  // byte array instead, so accept either rather than betting the button on one.
  const result = abcjs.synth.getMidiFile(abc, { midiOutputType: "encoded" });
  const midi = Array.isArray(result) ? result[0] : result;

  if (typeof midi === "string") return saveFile(filename, midi);

  const url = URL.createObjectURL(new Blob([new Uint8Array(midi)], { type: "audio/midi" }));
  saveFile(filename, url);
  URL.revokeObjectURL(url);
}

/** "Violin ×3, Cello" — the instruments this piece was actually written for. */
function writtenFor(score) {
  const counts = new Map();
  for (const part of score.parts) {
    counts.set(part.instrument, (counts.get(part.instrument) || 0) + 1);
  }
  return [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
}

/*
 * On a full score every system needs its instrument names down the left, or a
 * player cannot tell which line is theirs. On a single player's sheet there is
 * only one line, so repeating the name on every system is noise — it belongs
 * once, at the top left.
 *
 * abcjs would do this itself (full name first system, short name after), but
 * its line-wrapper rebuilds every system from the first one and carries the
 * name along with it. `afterParsing` runs on the wrapped tune just before it is
 * engraved, which is the place to take the repeats back off.
 */
function stripRepeatedNames(tune) {
  let seenStaff = false;
  for (const line of tune.lines || []) {
    if (!line.staff) continue;
    if (seenStaff) {
      for (const staff of line.staff) delete staff.title;
    }
    seenStaff = true;
  }
}

/*
 * Following the music on the page, two ways at once:
 *
 * - a playhead: a shaded column across the whole system, every staff, around
 *   the notes sounding now, stepping on to the next notes as they are played
 *   and down to the next system when the music moves there;
 * - the notes being heard light up, in every staff, for exactly as long as
 *   they sound.
 *
 * Both come from the notes themselves, not from bar numbers. abcjs records on
 * each note and rest it engraves the SVG it drew (abselem.elemset) and its real
 * length (abselem.duration, in whole notes); building the audio sequence stamps
 * its start (currentTrackWholeNotes). The position comes from the player's
 * audio clock on every animation frame, through the same timing the sound
 * uses, so both stay with what is heard and slow down with the ritardando.
 */
const PLAYING_CLASS = "is-playing";
const SVG_NS = "http://www.w3.org/2000/svg";
const PLAYHEAD_REACH = 10;        // how far above and below the staves the column reaches
const COLUMN_PADDING = 5;         // around the notes it covers
const COLUMN_MIN = 18;            // the narrowest it gets
// The app's olive accent, see-through, so the notes under it stay readable.
const COLUMN_LOOK = {
  fill: "#55632f", "fill-opacity": "0.18",
  stroke: "#55632f", "stroke-opacity": "0.35", "stroke-width": "1",
  "pointer-events": "none",
};
const NEAR = 24;                  // how far from the notes' middle a mark still counts

/**
 * { spans, onsets } for a played tune, in bars:
 * spans  — every sounding note, [{ start, end, elems }], for lighting up;
 * onsets — every moment something starts, notes and rests, [{ start, end, elems }],
 *          for placing the playhead.
 */
function timeline(tune) {
  const meter = tune?.getMeterFraction?.();
  const perBar = meter?.den ? meter.num / meter.den : 1;
  const spans = [];
  const onsets = new Map();
  for (const line of tune?.lines || []) {
    for (const staff of line.staff || []) {
      for (const voice of staff.voices || []) {
        for (const el of voice) {
          if (el.el_type !== "note") continue;
          const at = Array.isArray(el.currentTrackWholeNotes)
            ? el.currentTrackWholeNotes[0] : el.currentTrackWholeNotes;
          const elems = el.abselem?.elemset;
          const length = el.abselem?.duration;
          if (at == null || !elems?.length || !(length > 0)) continue;
          const start = at / perBar;
          const end = (at + length) / perBar;
          if (!el.rest) spans.push({ start, end, elems });
          const key = Math.round(start * 100000);
          const onset = onsets.get(key) || { start, end, elems: [], heads: [] };
          onset.end = Math.max(onset.end, end);
          onset.elems.push(...elems);
          onset.heads.push(...headsOf(el.abselem));
          onsets.set(key, onset);
        }
      }
    }
  }
  return {
    spans: spans.sort((x, y) => x.start - y.start),
    onsets: [...onsets.values()].sort((x, y) => x.start - y.start),
  };
}

/**
 * Where a note's heads (or a rest's glyph) were laid out: [{ x, w }] in the
 * page's coordinates. Only the heads — the group abcjs draws for a note also
 * holds its dynamics, text, accents and fermatas, and measuring those put the
 * column under the next note but one.
 */
function headsOf(abselem) {
  if (!abselem) return [];
  if (abselem.heads?.length) {
    return abselem.heads.filter((h) => Number.isFinite(h.x)).map((h) => ({ x: h.x, w: h.w || 0 }));
  }
  const rest = (abselem.children || []).find((c) => typeof c.c === "string" && c.c.startsWith("rests"));
  return rest && Number.isFinite(rest.x) ? [{ x: rest.x, w: rest.w || 0 }] : [];
}

/** Where an onset is drawn: its system's <svg>, and the column around its heads. */
function place(onset) {
  if (onset.svg !== undefined) return onset;
  const svg = onset.elems[0]?.ownerSVGElement || null;
  onset.svg = svg;
  // The vertical reach of the system, from what is drawn for these notes.
  onset.boxes = onset.elems
    .filter((el) => el.ownerSVGElement === svg && typeof el.getBBox === "function")
    .map((el) => el.getBBox())
    .filter((b) => b.width || b.height);
  const heads = onset.heads;
  if (heads.length) {
    // Heads of one moment line up down the system; a stray one (a grace note,
    // a displaced second) is kept out by staying near their median.
    const centres = heads.map((h) => h.x + h.w / 2).sort((p, q) => p - q);
    const middle = centres[Math.floor(centres.length / 2)];
    const near = heads.filter((h) => Math.abs(h.x + h.w / 2 - middle) <= NEAR);
    const left = Math.min(...near.map((h) => h.x)) - COLUMN_PADDING;
    const right = Math.max(...near.map((h) => h.x + h.w)) + COLUMN_PADDING;
    const width = Math.max(COLUMN_MIN, right - left);
    onset.left = (left + right) / 2 - width / 2;
    onset.width = width;
  }
  return onset;
}

/** The vertical reach and right edge of a system, from everything played in it. */
function systemOf(svg, onsets, cache) {
  if (cache.has(svg)) return cache.get(svg);
  let top = Infinity, bottom = -Infinity, right = -Infinity;
  for (const onset of onsets) {
    if (place(onset).svg !== svg) continue;
    for (const b of onset.boxes) {
      top = Math.min(top, b.y);
      bottom = Math.max(bottom, b.y + b.height);
      right = Math.max(right, b.x + b.width);
    }
  }
  const system = Number.isFinite(top) ? { top, bottom, right } : null;
  cache.set(svg, system);
  return system;
}

function usePlayhead(tuneRef, player, abc, size) {
  const state = player?.state;
  // The player hands out a fresh function each render; the animation reads the
  // latest one through a ref rather than restarting five times a second.
  const positionRef = useRef(null);
  positionRef.current = player?.position;
  useEffect(() => {
    if (state !== "playing" && state !== "paused") return undefined;
    let music = null;
    let next = 0;                 // the first note not yet lit
    let current = 0;              // the onset the playhead stands on
    let last = -1;                // where the music was a frame ago
    let svgShown = null;
    const systems = new Map();
    const lit = new Set();
    let frame = 0;

    const column = document.createElementNS(SVG_NS, "rect");
    column.setAttribute("class", "sheet-playhead__column");
    column.setAttribute("rx", "5");
    // Its look is set on the element itself, not only in the stylesheet: an
    // SVG shape with no fill is drawn solid black, and a column like that hides
    // the very notes it is pointing at.
    for (const [name, value] of Object.entries(COLUMN_LOOK)) column.setAttribute(name, value);

    const light = (span, on) => {
      for (const g of span.elems) g.classList?.toggle(PLAYING_CLASS, on);
    };
    const clear = () => { lit.forEach((span) => light(span, false)); lit.clear(); };

    const draw = () => {
      frame = requestAnimationFrame(draw);
      const at = positionRef.current?.();
      if (at == null) return;
      // The audio sequence stamps the notes' times when playback starts.
      if (!music) {
        music = timeline(tuneRef.current);
        if (!music.onsets.length) { music = null; return; }
      }
      const { spans, onsets } = music;
      if (at < last) {            // jumped back: start the bookkeeping again
        clear();
        next = 0;
        current = 0;
      }
      last = at;

      // The notes sounding now.
      while (next < spans.length && spans[next].start <= at) {
        const span = spans[next];
        next += 1;
        if (span.end > at) { lit.add(span); light(span, true); }
      }
      for (const span of lit) {
        if (span.end <= at) { lit.delete(span); light(span, false); }
      }

      // The playhead: a column around the notes that started last.
      while (current + 1 < onsets.length && onsets[current + 1].start <= at) current += 1;
      const here = place(onsets[current]);
      if (!here.svg || here.left == null) return;
      const system = systemOf(here.svg, onsets, systems);
      if (!system) return;
      if (column.ownerSVGElement !== here.svg) {
        here.svg.insertBefore(column, here.svg.firstChild);   // behind the notes
      }
      const top = system.top - PLAYHEAD_REACH;
      column.setAttribute("x", here.left);
      column.setAttribute("y", top);
      column.setAttribute("width", here.width);
      column.setAttribute("height", system.bottom - system.top + 2 * PLAYHEAD_REACH);

      // A new system: bring it into view if it isn't already.
      if (here.svg !== svgShown) {
        svgShown = here.svg;
        const rect = here.svg.getBoundingClientRect();
        if (rect.top < 80 || rect.bottom > window.innerHeight - 40) {
          here.svg.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      }
    };
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      clear();
      column.remove();
    };
  }, [tuneRef, state, abc, size]);
}

/** One engraved sheet. Re-renders whenever the ABC or the chosen size changes. */
function Sheet({ abc, size, nameEveryLine = true, onTune, player }) {
  const host = useRef(null);
  const tuneRef = useRef(null);
  usePlayhead(tuneRef, player, abc, size);

  useEffect(() => {
    const node = host.current;
    if (!node) return undefined;

    const options = {
      afterParsing: nameEveryLine ? undefined : stripRepeatedNames,
      responsive: "resize",
      add_classes: true,
      staffwidth: size.staffwidth,
      wrap: {
        preferredMeasuresPerLine: size.measuresPerLine,
        minSpacing: 1.5,
        maxSpacing: 2.7,
      },
      // Each system becomes its own <svg> in its own block. On screen that
      // changes nothing; on paper it is what lets a page break fall between two
      // systems instead of slicing one in half.
      oneSvgPerLine: true,
      paddingtop: 16,
      paddingbottom: 32,
      paddingleft: 12,
      paddingright: 12,
      format: SHEET_FORMAT,
    };

    let tune;
    try {
      [tune] = abcjs.renderAbc(node, abc, options);
    } catch (error) {
      // Line wrapping is the one part of this that has to guess at widths, and
      // a sheet with over-long lines beats no sheet at all.
      console.warn("Engraving without line wrapping —", error);
      const { wrap, ...plain } = options;
      [tune] = abcjs.renderAbc(node, abc, plain);
    }

    tuneRef.current = tune;
    onTune?.(tune);
    return () => { node.innerHTML = ""; };
  }, [abc, size, nameEveryLine, onTune]);

  return <div className="sheet" ref={host} />;
}

/*
 * Playback, and which players are sounding.
 *
 * abcjs reads the ABC into notes; lib/orchestra.js plays them from recordings
 * of real instruments, in a hall, with the piece's ending slowed into its
 * final chord. The first play of a piece downloads the recordings it needs,
 * which is what "Loading the orchestra…" is waiting for.
 *
 * Muting is applied when the notes are scheduled, so changing the mix
 * mid-piece re-schedules from the same point.
 *
 * The mix lives here rather than in the mixer component so that the buttons and
 * the sound can never disagree — one place decides who is playing.
 */
function usePlayer(tune, abc, parts) {
  const performanceRef = useRef(null);
  const contextRef = useRef(null);
  // Where the audio is: the AudioContext clock time at which bar 1 would have
  // started, how long the whole piece lasts, and how bars map to seconds once
  // the ending slows down. Position is read from the audio clock rather than
  // counted by a timer, so it cannot drift from what is actually sounding.
  const clockRef = useRef(null);
  const [state, setState] = useState("idle"); // idle | loading | playing | paused | error
  // Where the music was when it was paused, in seconds of the piece — the
  // place Resume picks up from — and the timing to turn it into bars.
  const pausedRef = useRef(null);
  const [muted, setMuted] = useState(() => new Set());
  const [elapsed, setElapsed] = useState(0);
  const supported = typeof window !== "undefined"
    && Boolean(window.AudioContext || window.webkitAudioContext);

  // The voices in the order abcjs numbers its tracks, and who plays each.
  const voiceParts = useMemo(() => {
    const header = String(abc || "").split(/^K:/m)[0];
    return [...header.matchAll(/^V:\s*(\S+)/gm)].map((m) => /^(.*?)[ab]?$/.exec(m[1])[1]);
  }, [abc]);
  const instrumentOf = useMemo(
    () => Object.fromEntries((parts || []).map((p) => [p.partId, p.instrument])),
    [parts],
  );

  function halt() {
    performanceRef.current?.stop();
    performanceRef.current = null;
  }

  // A different tune is a different mix; never let the old one keep playing.
  useEffect(() => halt, [tune]);

  useEffect(() => () => { contextRef.current?.close?.(); }, []);

  useEffect(() => {
    setState("idle");
    setMuted(new Set());
    setElapsed(0);
    clockRef.current = null;
    pausedRef.current = null;
  }, [tune]);

  // While it plays, follow the audio clock — and notice when the piece ends.
  useEffect(() => {
    if (state !== "playing") return undefined;
    const timer = setInterval(() => {
      const clock = clockRef.current;
      if (!clock) return;
      const at = clock.context.currentTime - clock.startedAt;
      if (clock.duration && at >= clock.duration) {
        halt();
        clockRef.current = null;
        pausedRef.current = null;
        setElapsed(0);
        setState("idle");
        return;
      }
      setElapsed(Math.max(0, at));
    }, 200);
    return () => clearInterval(timer);
  }, [state]);

  async function build(silenced, startAtSec) {
    // The AudioContext has to be created inside the click, or browsers will
    // refuse to start it.
    contextRef.current ||= new (window.AudioContext || window.webkitAudioContext)();
    const context = contextRef.current;
    await context.resume();

    // abcjs otherwise stresses every downbeat by its own rule, which turns a
    // marked pp into a pulse of louder and softer notes; the score's dynamics
    // (and its accents) are the only thing that should change the level.
    tune.formatting.midi = { ...(tune.formatting.midi || {}), nobeataccents: true };
    const sequence = tune.setUpAudio();
    const meter = tune.getMeterFraction();
    const meterSize = meter?.den ? meter.num / meter.den : 1;
    const timing = makeTiming(tune.millisecondsPerMeasure(sequence.tempo) / 1000,
                              Math.round(sequence.totalDuration / meterSize));
    const voices = voiceParts.map((partId) => {
      const instrument = instrumentOf[partId];
      return {
        instrument,
        transpose: OPTIONS.instrumentInfo?.[instrument]?.transpose || 0,
        muted: silenced.has(partId),
      };
    });
    const notes = notesFrom(sequence, voices, timing, meterSize, (parts || []).length);
    await prepare(context, notes);
    const performance = await perform(context, notes, startAtSec || 0);
    performanceRef.current = performance;
    clockRef.current = {
      context,
      startedAt: performance.startedAt,
      duration: performance.duration,
      timing,
    };
    setElapsed(startAtSec || 0);
  }

  async function start(silenced, seconds) {
    halt();
    pausedRef.current = null;
    setState("loading");
    try {
      await build(silenced, seconds);
      setState("playing");
    } catch (error) {
      console.warn("Playback failed:", error);
      setState("error");
    }
  }

  /** Start (or jump) to a point in the piece, in seconds. */
  const playFrom = (seconds) => start(muted, seconds);

  /** Seconds into the piece of what is being heard right now. */
  function heardSeconds(clock) {
    const latency = (clock.context.outputLatency || 0) || (clock.context.baseLatency || 0);
    return Math.max(0, clock.context.currentTime - latency - clock.startedAt);
  }

  /** Stop the sound but keep the place, so Resume carries on from it. */
  function pause() {
    const clock = clockRef.current;
    if (state !== "playing" || !clock) return;
    const seconds = Math.min(heardSeconds(clock), clock.duration || Infinity);
    halt();
    pausedRef.current = { seconds, timing: clock.timing };
    clockRef.current = null;
    setElapsed(seconds);
    setState("paused");
  }

  /** Stop and forget the place. */
  function stop() {
    halt();
    clockRef.current = null;
    pausedRef.current = null;
    setElapsed(0);
    setState("idle");
  }

  /** The play button: Play, then Pause, then Resume from where it paused. */
  async function toggle() {
    if (state === "playing") {
      pause();
      return;
    }
    if (state === "paused" && pausedRef.current) {
      await start(muted, pausedRef.current.seconds);
      return;
    }
    await start(muted, 0);
  }

  /** The whole piece again, from bar 1. */
  const restart = () => start(muted, 0);

  /** Change who is sounding. Takes effect immediately if it is already playing. */
  async function setMix(next) {
    setMuted(next);
    const clock = clockRef.current;
    if (state !== "playing" || !clock) return;    // paused: Resume uses the new mix
    // Keep the place.
    await start(next, heardSeconds(clock));
  }

  // Bars from the audio clock, through the same timing the notes were placed
  // with, so the counter slows with the music at the end.
  const msPerMeasure = tune?.millisecondsPerMeasure?.() || 0;
  const timing = clockRef.current?.timing || pausedRef.current?.timing;
  const measure = (state === "playing" || state === "paused") && (timing || msPerMeasure)
    ? Math.floor(timing ? timing.toBars(elapsed) : (elapsed * 1000) / msPerMeasure) + 1
    : 0;

  function playFromMeasure(number) {
    if (!msPerMeasure) return;
    playFrom(timing ? timing.toSeconds(number - 1) : ((number - 1) * msPerMeasure) / 1000);
  }

  /** Where the sound is now, in bars from the start (2.5 = halfway through bar 3),
   *  read straight from the audio clock; null when nothing is playing. */
  function position() {
    const paused = pausedRef.current;
    if (paused) return paused.timing.toBars(paused.seconds);
    const clock = clockRef.current;
    if (!clock) return null;
    // The audio clock runs ahead of the speakers by the output's latency —
    // tens of milliseconds built in, a few hundred over Bluetooth — so what
    // is heard now was scheduled that long ago.
    return clock.timing.toBars(Math.min(heardSeconds(clock), clock.duration));
  }

  return { state, supported, toggle, restart, stop, muted, setMix, measure, playFromMeasure,
           position };
}

/*
 * The form of the piece as a strip of blocks — one per section, as wide as it
 * is long — with the one being played lit up as the music reaches it. A long
 * piece is easy to lose your place in; this says where you are in its shape,
 * not just which bar. Clicking a block plays from there.
 */
function FormTimeline({ sections, measureCount, player }) {
  const total = measureCount || sections?.at(-1)?.toMeasure || 0;
  if (!total || !player.supported) return null;
  const blocks = sections?.length
    ? sections
    : [{ name: "Piece", fromMeasure: 1, toMeasure: total, description: "" }];

  const { measure } = player;
  const current = measure
    ? blocks.find((block) => measure >= block.fromMeasure && measure <= block.toMeasure)
    : null;

  return (
    <section className="form-timeline" aria-label="Form of the piece">
      <p className="form-timeline__now" aria-live="polite">
        {current ? (
          <>
            <span className="form-timeline__badge">
              {player.state === "paused" ? "Paused" : "Now playing"}
            </span>
            <strong>{current.name}</strong>
            {current.description && <span> — {current.description}</span>}
            <span className="form-timeline__bar"> · bar {Math.min(measure, total)} of {total}</span>
          </>
        ) : (
          <span>Form · {total} bars. Press Play, or pick a section to play from there.</span>
        )}
      </p>
      <div className="form-timeline__strip">
        {blocks.map((block) => {
          const length = block.toMeasure - block.fromMeasure + 1;
          const isNow = block === current;
          const progress = isNow ? ((measure - block.fromMeasure + 0.5) / length) * 100 : 0;
          return (
            <button
              key={`${block.name}-${block.fromMeasure}`}
              type="button"
              className={`form-timeline__block${isNow ? " is-now" : ""}`}
              style={{ flexGrow: length }}
              title={`${block.name}: bars ${block.fromMeasure}–${block.toMeasure}`
                + (block.description ? ` — ${block.description}` : "")}
              aria-current={isNow ? "step" : undefined}
              onClick={() => player.playFromMeasure(block.fromMeasure)}
              disabled={player.state === "loading"}
            >
              {isNow && <span className="form-timeline__fill" style={{ width: `${progress}%` }} />}
              <span className="form-timeline__label">{block.name}</span>
              <span className="form-timeline__range">{block.fromMeasure}–{block.toMeasure}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function PlayButton({ player, disabled }) {
  if (!player.supported) return null;
  const { state } = player;
  const going = state === "playing" || state === "paused";
  return (
    <>
      <button
        type="button"
        className="btn btn-ghost btn-small"
        onClick={player.toggle}
        disabled={disabled || state === "loading"}
        aria-label={state === "playing" ? "Pause" : state === "paused" ? "Resume" : "Play"}
      >
        {state === "loading" ? "Loading the orchestra…"
          : state === "playing" ? "❚❚ Pause"
          : state === "paused" ? "▶ Resume"
          : state === "error" ? "Playback unavailable"
          : "▶ Play"}
      </button>
      {going && (
        <>
          <button type="button" className="btn btn-ghost btn-small" onClick={player.restart}
                  title="Play the whole piece again from bar 1">
            ⟲ From the start
          </button>
          <button type="button" className="btn btn-ghost btn-small" onClick={player.stop}>
            ■ Stop
          </button>
        </>
      )}
    </>
  );
}

/*
 * A speaker per player, sitting on top of the score it belongs to.
 *
 * Listening to a full score as one wall of sound tells you very little. What
 * you actually want is to take the flute out and hear what is left, or start
 * from one line and stack the others back on. So every part gets a speaker you
 * can click, and "Only this" gets you to a single line in one press instead of
 * muting the other eleven by hand.
 */
/* Drawn rather than an emoji: 🔊 and 🔇 are nearly identical in some system
   fonts and absent in others, and this is the one control that has to read
   correctly at a glance. */
function SpeakerIcon({ off }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="mixer__icon">
      <path d="M4 9.5h3.2L12 5.4v13.2L7.2 14.5H4z" />
      {off ? (
        <path className="mixer__icon-mark" d="M15.5 9.5l5 5m0-5l-5 5" />
      ) : (
        <>
          <path className="mixer__icon-wave" d="M15.8 9.2a4 4 0 0 1 0 5.6" />
          <path className="mixer__icon-wave" d="M18.4 6.8a7.5 7.5 0 0 1 0 10.4" />
        </>
      )}
    </svg>
  );
}

function Mixer({ parts, player }) {
  if (!player.supported || parts.length < 2) return null;

  const { muted, setMix } = player;
  const on = parts.length - muted.size;

  const toggle = (partId) => {
    const next = new Set(muted);
    if (next.has(partId)) next.delete(partId); else next.add(partId);
    setMix(next);
  };

  const solo = (partId) => {
    const alone = muted.size === parts.length - 1 && !muted.has(partId);
    // Clicking "Only this" on the part that is already alone puts everyone back.
    setMix(alone ? new Set() : new Set(parts.filter((p) => p.partId !== partId).map((p) => p.partId)));
  };

  return (
    <section className="mixer" aria-label="Instruments you can hear">
      <div className="mixer__head">
        <h3 className="mixer__title">Who you're hearing</h3>
        <p className="mixer__count">{on} of {parts.length} playing</p>
        <div className="mixer__all">
          <button type="button" className="btn btn-ghost btn-small"
            onClick={() => setMix(new Set())} disabled={muted.size === 0}>
            All on
          </button>
          <button type="button" className="btn btn-ghost btn-small"
            onClick={() => setMix(new Set(parts.map((p) => p.partId)))}
            disabled={muted.size === parts.length}>
            All off
          </button>
        </div>
      </div>

      <ul className="mixer__list">
        {parts.map((part) => {
          const off = muted.has(part.partId);
          const alone = !off && muted.size === parts.length - 1;
          return (
            <li key={part.partId} className={`mixer__row${off ? " is-off" : ""}`}>
              <button
                type="button"
                className="mixer__speaker"
                aria-pressed={!off}
                aria-label={`${off ? "Turn on" : "Turn off"} ${part.label}`}
                title={off ? `Turn on ${part.label}` : `Mute ${part.label}`}
                onClick={() => toggle(part.partId)}
              >
                <SpeakerIcon off={off} />
              </button>

              <span className="mixer__label">{part.label}</span>

              <button
                type="button"
                className={`mixer__solo${alone ? " is-active" : ""}`}
                onClick={() => solo(part.partId)}
                title={alone ? "Bring everyone back" : `Hear only ${part.label}`}
              >
                {alone ? "All back" : "Only this"}
              </button>
            </li>
          );
        })}
      </ul>

      <p className="mixer__hint">
        {player.state === "playing" || player.state === "paused"
          ? "Changing the mix picks up from the same place."
          : "Set the mix, then press Play — or change it while it's playing."}
      </p>
    </section>
  );
}

/*
 * Share, or take it back.
 *
 * Every piece is saved private the moment it is generated, so this is the only
 * thing that ever makes one visible to anyone else — which is why it says
 * plainly which state it is in rather than relying on the look of a switch.
 */
function ShareControl({ visibility, caption = "", saving, onChange }) {
  const [copied, setCopied] = useState(false);
  const [draft, setDraft] = useState(caption);
  const [writing, setWriting] = useState(false);
  const isPublic = visibility === "public";

  // A caption edited elsewhere (or a different piece loaded into the same
  // reader) should replace whatever is sitting in the box.
  useEffect(() => { setDraft(caption); setWriting(false); }, [caption]);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (error) {
      console.warn("Clipboard unavailable:", error);
    }
  }

  return (
    <section className={`share${isPublic ? " is-public" : ""}`}>
      <p className="share__state">
        <span className="share__dot" aria-hidden="true" />
        {isPublic ? "Posted to the gallery" : "Private to you"}
      </p>
      <p className="share__hint">
        {isPublic
          ? "Anyone signed in can find this piece and read every part."
          : "Saved to your library. Nobody else can see it."}
      </p>

      {isPublic && caption && !writing && (
        <p className="share__caption">“{caption}”</p>
      )}

      {(writing || (!isPublic && draft)) && (
        <label className="share__write">
          <span className="sr-only">Say something about this piece</span>
          <textarea
            rows={3}
            maxLength={600}
            placeholder="Say something about it…"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
      )}

      <div className="share__actions">
        {!isPublic && !writing && !draft && (
          <button
            type="button"
            className="btn btn-ghost btn-small"
            onClick={() => setWriting(true)}
          >
            Share it
          </button>
        )}

        {!isPublic && (writing || draft) && (
          <button
            type="button"
            className="btn btn-ghost btn-small"
            onClick={() => onChange("public", draft.trim())}
            disabled={saving}
          >
            {saving ? "Posting…" : "Post it"}
          </button>
        )}

        {isPublic && !writing && (
          <>
            <button
              type="button"
              className="btn btn-ghost btn-small"
              onClick={() => onChange("private")}
              disabled={saving}
            >
              Make it private
            </button>
            <button type="button" className="btn btn-ghost btn-small" onClick={copyLink}>
              {copied ? "Link copied" : "Copy link"}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-small"
              onClick={() => setWriting(true)}
            >
              {caption ? "Edit caption" : "Add a caption"}
            </button>
          </>
        )}

        {isPublic && writing && (
          <>
            <button
              type="button"
              className="btn btn-ghost btn-small"
              onClick={() => onChange(undefined, draft.trim())}
              disabled={saving}
            >
              {saving ? "Saving…" : "Save caption"}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-small"
              onClick={() => { setDraft(caption); setWriting(false); }}
            >
              Cancel
            </button>
          </>
        )}
      </div>
    </section>
  );
}


/*
 * Asking for a change.
 *
 * Most of what is wrong with a generated piece is small and local — one part
 * sits badly, the tempo is off, an entry is awkward. Regenerating throws away
 * everything that was right in order to fix one thing that wasn't, so this
 * sends the request to the model along with the music it already wrote and
 * changes only the lines it needs to.
 */
const PART_ROLES = [
  { value: "auto", label: "Let GPT decide" },
  { value: "melody", label: "Double the melody" },
  { value: "countermelody", label: "Countermelody" },
  { value: "harmony", label: "Harmony" },
  { value: "bass", label: "Bass" },
];

/*
 * Adding an instrument: the new part is composed against the music already
 * there — the melody, the bass and every bar's harmony — in the role chosen,
 * and joins the score with its own sheet. It can be undone like any change.
 */
function AddPart({ revising, onAddPart }) {
  const [instrument, setInstrument] = useState("");
  const [role, setRole] = useState("auto");
  const [wish, setWish] = useState("");
  const [error, setError] = useState(null);
  const groups = OPTIONS.scoreInstruments || [];

  async function add(event) {
    event.preventDefault();
    if (!instrument) return;
    setError(null);
    try {
      await onAddPart({ instrument, role, wish: wish.trim() });
      setWish("");
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <form className="revise__add" onSubmit={add}>
      <h3 className="revise__subhead">Add an instrument</h3>
      <p className="revise__lede">
        A new part, written to go with the melody and harmony that are already there.
      </p>
      <select
        aria-label="Instrument to add"
        value={instrument}
        onChange={(event) => setInstrument(event.target.value)}
        disabled={revising}
      >
        <option value="">Choose an instrument…</option>
        {groups.map((group) => (
          <optgroup key={group.group} label={group.group}>
            {group.options.map((name) => <option key={name} value={name}>{name}</option>)}
          </optgroup>
        ))}
      </select>
      <div className="chips" role="radiogroup" aria-label="What the new part does">
        {PART_ROLES.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={role === option.value}
            className={`chip${role === option.value ? " is-selected" : ""}`}
            onClick={() => setRole(option.value)}
            disabled={revising}
          >
            {option.label}
          </button>
        ))}
      </div>
      <input
        type="text"
        maxLength={300}
        placeholder="Anything else? e.g. only in the second half, keep it soft"
        value={wish}
        onChange={(event) => setWish(event.target.value)}
        disabled={revising}
      />
      <button type="submit" className="btn btn-small" disabled={revising || !instrument}>
        {revising ? "Writing the new part…" : "Add the part"}
      </button>
      {error && <p className="form-message is-error" role="alert">{error}</p>}
    </form>
  );
}

function ReviseBox({ activeLabel, isPart, revising, summary, canUndo, onRevise, onUndo,
                     onAddPart }) {
  const [text, setText] = useState("");
  const [error, setError] = useState(null);

  const suggestions = isPart
    ? [`Make the ${activeLabel} part easier to play`,
       `Give the ${activeLabel} more of the melody`,
       `The ${activeLabel} part sounds awkward — rewrite it`]
    : ["Make it slower",
       "Make the ending stronger",
       "Give the inner parts more to do"];

  async function send(request) {
    const asked = (request || text).trim();
    if (!asked) return;
    setError(null);
    try {
      await onRevise(asked);
      setText("");
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <section className="revise">
      <h2 className="score-block__head">Ask for a change</h2>
      <p className="revise__lede">
        Describe what you'd like different. The rest of the piece stays as it is.
      </p>

      <form
        onSubmit={(event) => { event.preventDefault(); send(); }}
        className="revise__form"
      >
        <textarea
          rows={3}
          maxLength={400}
          placeholder={isPart
            ? `e.g. the ${activeLabel} sits too high — bring it down an octave`
            : "e.g. the second half repeats too much — develop it instead"}
          value={text}
          onChange={(event) => setText(event.target.value)}
          disabled={revising}
        />
        <button type="submit" className="btn btn-small" disabled={revising || !text.trim()}>
          {revising ? "Rewriting…" : "Send"}
        </button>
      </form>

      <ul className="revise__chips">
        {suggestions.map((suggestion) => (
          <li key={suggestion}>
            <button
              type="button"
              onClick={() => send(suggestion)}
              disabled={revising}
            >
              {suggestion}
            </button>
          </li>
        ))}
      </ul>

      {onAddPart && <AddPart revising={revising} onAddPart={onAddPart} />}

      {revising && (
        <p className="revise__working" aria-live="polite">
          Rewriting just what you asked about — this takes about as long as a
          short generation.
        </p>
      )}

      {error && <p className="form-message is-error" role="alert">{error}</p>}

      {summary && !revising && (
        <div className="revise__done">
          <p className="revise__summary">{summary}</p>
          {canUndo && (
            <button type="button" className="btn btn-ghost btn-small" onClick={onUndo}>
              Undo that change
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function ConductorNotes({ conductor }) {
  return (
    <div className="podium">
      <h3>On the podium</h3>
      <p>{conductor.overview}</p>

      <h4>Beat and gesture</h4>
      <p>{conductor.gestures}</p>

      {conductor.tempoMap?.length > 0 && (
        <>
          <h4>Tempo map</h4>
          <table className="podium__table">
            <thead>
              <tr><th>Measure</th><th>Marking</th><th>BPM</th></tr>
            </thead>
            <tbody>
              {conductor.tempoMap.map((row, i) => (
                <tr key={i}><td>{row.measure}</td><td>{row.marking}</td><td>{row.bpm}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {conductor.cues?.length > 0 && (
        <>
          <h4>Cues to give</h4>
          <ul className="podium__list">
            {conductor.cues.map((cue, i) => (
              <li key={i}>
                <span className="podium__bar">m.{cue.measure}</span>
                <strong>{cue.part}</strong> — {cue.text}
              </li>
            ))}
          </ul>
        </>
      )}

      {conductor.rehearsalMarks?.length > 0 && (
        <>
          <h4>Rehearsal marks</h4>
          <ul className="podium__list">
            {conductor.rehearsalMarks.map((mark, i) => (
              <li key={i}>
                <span className="podium__bar">{mark.label} (m.{mark.measure})</span> {mark.note}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

export function ScoreView({
  score,
  scoreId,
  brief,
  pending = false,
  pendingLabel = "Writing…",
  error,
  onRegenerate,
  onNewBrief,
  visibility,
  caption,
  onVisibilityChange,
  onRevise,
  onAddPart,
  onUndo,
  canUndo = false,
  revising = false,
  revisionSummary,
  owner,
  ownerUid,
  saving = false,
  nav,
  footer,
}) {
  const [activeId, setActiveId] = useState("full");
  // null, "loading", or a short message if the download failed.
  const [xmlState, setXmlState] = useState(null);
  const [tune, setTune] = useState(null);
  const [sizeId, setSizeId] = useState(DEFAULT_SIZE);

  // A regenerated piece is a different piece: start it at the full score again.
  useEffect(() => setActiveId("full"), [score]);

  const size = SHEET_SIZES.find((option) => option.id === sizeId) || SHEET_SIZES[1];

  const sheets = [
    { id: "full", label: "Full score", abc: score.scoreAbc, nameEveryLine: true },
    ...score.parts.map((part) => ({
      id: part.partId,
      label: part.label,
      abc: part.abc,
      note: part.performanceNote,
      badge: part.transposed ? "transposing" : null,
      nameEveryLine: false,
    })),
    ...(score.conductor
      ? [{ id: "conductor", label: "Conductor", abc: score.scoreAbc, nameEveryLine: true }]
      : []),
  ];

  const active = sheets.find((sheet) => sheet.id === activeId) || sheets[0];
  const player = usePlayer(tune, active.abc, score.parts);
  const base = slug(score.title);
  const fileBase = active.id === "full" || active.id === "conductor"
    ? `${base}-full-score`
    : `${base}-${slug(active.label)}`;

  async function downloadMusicXml() {
    setXmlState("loading");
    try {
      const text = await fetchMusicXml(scoreId);
      // Always the full score: MusicXML carries every part, and notation
      // programs split it into parts themselves.
      downloadText(`${base}-full-score.musicxml`, text, "application/vnd.recordare.musicxml+xml");
      setXmlState(null);
    } catch (error) {
      setXmlState(error.message || "Couldn't prepare the MusicXML.");
    }
  }

  const facts = [
    score.tempoText,
    `${score.tempoBpm} bpm`,
    score.timeSignature,
    score.concertKey,
    `${score.measureCount} bars`,
  ].filter(Boolean);

  const tags = [
    brief?.ensemble && { label: "Ensemble", value: brief.ensemble },
    brief?.level && { label: "Level", value: brief.level },
    brief?.mood && { label: "Mood", value: brief.mood },
    brief?.choices && { label: "You chose", value: brief.choices },
    brief?.instrumentsBy && { label: "Instruments", value: brief.instrumentsBy },
    brief && { label: "Conductor", value: brief.conductor ? "Yes" : "No" },
  ].filter(Boolean);

  return (
    <div className="score-shell">
      <aside className="score-aside">
        <div className="score-aside__scroll">
          <p className="score-aside__brand">AURA</p>

          <h1 className="score-title">{score.title}</h1>
          <p className="score-facts">{facts.join(" · ")}</p>
          {owner && (
            <p className="score-owner">
              by {ownerUid ? <Link className="link" to={`/u/${ownerUid}`}>{owner}</Link> : owner}
            </p>
          )}

          {onVisibilityChange && <ShareControl
            visibility={visibility}
            caption={caption}
            saving={saving}
            onChange={onVisibilityChange}
          />}

          {onRevise && (
            <ReviseBox
              activeLabel={active.label}
              isPart={!active.nameEveryLine}
              revising={revising}
              summary={revisionSummary}
              canUndo={canUndo}
              onRevise={onRevise}
              onAddPart={onAddPart}
              onUndo={onUndo}
            />
          )}

          <section className="score-block">
            <h2 className="score-block__head">Written for</h2>
            <ul className="score-forlist">
              {writtenFor(score).map((entry) => <li key={entry}>{entry}</li>)}
            </ul>
            <p className="score-block__sub">
              {score.parts.length} part{score.parts.length === 1 ? "" : "s"} in all
            </p>
          </section>

          {tags.length > 0 && (
            <section className="score-block">
              <h2 className="score-block__head">The brief</h2>
              <dl className="score-tags">
                {tags.map((tag) => (
                  <div className="score-tag" key={tag.label}>
                    <dt>{tag.label}</dt>
                    <dd>{tag.value}</dd>
                  </div>
                ))}
              </dl>
              {brief?.notes && <p className="score-block__sub">“{brief.notes}”</p>}
              {brief?.ensembleWhy && <p className="score-block__sub">{brief.ensembleWhy}</p>}
            </section>
          )}

          <section className="score-block">
            <h2 className="score-block__head">About this piece</h2>
            <p className="score-about">{score.programNote}</p>
          </section>


          {nav && <div className="score-aside__nav">{nav}</div>}
        </div>

        {onRegenerate ? (
          <div className="score-again">
            <button type="button" className="btn" onClick={onRegenerate} disabled={pending}>
              {pending ? pendingLabel : "Write another piece"}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-small"
              onClick={onNewBrief}
              disabled={pending}
            >
              Change the brief
            </button>
            <p className="score-again__hint">
              A new piece, written from the same brief. “Change the brief” takes you
              back to the questions.
            </p>
          </div>
        ) : footer ? (
          <div className="score-again">{footer}</div>
        ) : null}
      </aside>

      <main className="score-main">
        <div className="score-bar">
          {/* One tab per player. Reading your own part matters more than
              reading the full score, so the switch sits on top of the paper
              rather than tucked away in the rail. */}
          <div className="score-tabs" role="tablist" aria-label="Sheets">
            {sheets.map((sheet) => (
              <button
                key={sheet.id}
                type="button"
                role="tab"
                aria-selected={sheet.id === active.id}
                className={`score-tab${sheet.id === active.id ? " is-active" : ""}`}
                onClick={() => setActiveId(sheet.id)}
              >
                {sheet.label}
                {sheet.badge && <span className="score-tab__badge">{sheet.badge}</span>}
              </button>
            ))}
          </div>

          <div className="score-bar__tools">
            <div className="score-tools">
              <PlayButton player={player} disabled={!tune} />
              <button type="button" className="btn btn-ghost btn-small" onClick={() => window.print()}>
                Print / save PDF
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-small"
                onClick={() => downloadText(`${fileBase}.abc`, active.abc)}
              >
                Download .abc
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-small"
                onClick={() => downloadMidi(`${fileBase}.mid`, active.abc)}
              >
                Download MIDI
              </button>
              {score.compact && scoreId && (
                <button
                  type="button"
                  className="btn btn-ghost btn-small"
                  disabled={xmlState === "loading"}
                  onClick={downloadMusicXml}
                >
                  {xmlState === "loading" ? "Preparing MusicXML…" : "Download MusicXML"}
                </button>
              )}
              {xmlState && xmlState !== "loading" && (
                <span className="score-tools__note" role="status">{xmlState}</span>
              )}
            </div>

            <div className="sheet-size" role="group" aria-label="Sheet size">
              <span className="sheet-size__label">Size</span>
              {SHEET_SIZES.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={option.id === size.id}
                  className={`sheet-size__btn${option.id === size.id ? " is-active" : ""}`}
                  onClick={() => setSizeId(option.id)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {pending && (
          <p className="score-pending" aria-live="polite">
            {pendingLabel} — the sheet below stays put until the new piece arrives.
          </p>
        )}

        {error && !pending && (
          <p className="form-message is-error" role="alert">{error}</p>
        )}

        {score.warnings?.length > 0 && (
          <div className="score-warnings" role="alert">
            {score.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
          </div>
        )}

        {active.note && <p className="score-partnote">{active.note}</p>}

        {active.nameEveryLine && <Mixer parts={score.parts} player={player} />}

        {active.id !== "conductor" && (
          <FormTimeline sections={score.sections} measureCount={score.measureCount}
                        player={player} />
        )}

        <div className="printable">
          <Sheet
            abc={active.abc}
            size={size}
            nameEveryLine={active.nameEveryLine}
            onTune={setTune}
            player={player}
          />
        </div>

        {active.id === "conductor" && <ConductorNotes conductor={score.conductor} />}

        {active.id === "full" && score.rehearsalTips && (
          <div className="podium">
            <h3>Rehearsing this</h3>
            <p>{score.rehearsalTips}</p>
          </div>
        )}

        <p className="score-footnote">
          The .abc file opens in MuseScore, and MIDI imports into any notation or DAW
          software if you want to edit the piece further.
        </p>
        <p className="score-footnote">
          Playback uses recordings of real instruments: the Philharmonia Orchestra
          samples via tonejs-instruments (CC BY 3.0), VSCO 2 Community Edition by
          Versilian Studios (CC0), and MusyngKite for vibraphone, harpsichord,
          synthesizer and voices.
        </p>
      </main>
    </div>
  );
}
