// ─── VIDEO REFERENCE ──────────────────────────────────────────────────────────
// Turns what scripts/video-ref/frame-reader.js read off a hot-lap video — speed,
// gear, battery %, the lap clock and the MFD's ERS Deploy mode, frame by frame —
// into a reference trace the app loads exactly like a Trace Calibrator export:
// `{ meta, samples }`, samples binned every 10 m by lap distance. What a video
// gives is an ERS plan, not a full reference: there are no pedal inputs and no
// positions, so the samples carry speed, gear, ersMode and ersBattery, and the
// coach calls the mode changes (lib/coach/zones.js).
//
// Pure, so it is tested against real laps: a demo lap is "filmed" by sampling it
// the way the reader does, glitches included, and what comes back is compared
// with the lap itself (tests/videoRef.test.mjs).
//
// Three things about the input that shape everything here:
//  • TIME comes from the lap clock on the HUD. It runs in step with the video
//    (measured over a whole lap: video time − clock was constant to ±15 ms), so
//    one offset maps every frame to lap time — except while the HUD holds a
//    sector split, when the clock stops. Those held values are the splits.
//  • DISTANCE has to be built: the video shows no odometer, so it is the speed
//    readout integrated over lap time, scaled to the circuit's length. A clip
//    rarely shows the whole lap (a title card over the start, a cut before the
//    line), so the uncovered ends are extrapolated at the nearest speed and the
//    trace says which stretch was actually seen (meta.video.coveredM).
//  • The MODE flickers through the one between when the driver scrolls the MFD
//    (None → Medium → Boost shows Medium for a frame or two). The coach calls
//    every mode change however brief, so those are debounced away here. Where
//    the MFD text is unreadable, the battery dial still says Boost: it lights
//    for exactly the frames that read Boost (see the frame reader).
//  • A clip is not one shot. The guide this was built on cuts in from another
//    chapter that ends on the SAME lap's last second, inside the lap clock's
//    window. A cut shows as a frame where nothing on the wheel display reads,
//    and only the shot the lap clock agrees with is used.
//  • A clip need not run in real time either: some guides freeze the picture
//    under each caption. Given where (the reader finds the freezes), the
//    readings are first put back on a real-time axis — see realTimeReadings.

// The F1 26 MFD's three ERS Deploy settings, as the game's UDP reports them. The
// recorded demo session (a real F1 26 race) only ever carries 0, 1 and 3, so
// "Boost" is 3 — the app's own ERS_MODES label for 3.
export const VIDEO_ERS_MODE = { None: 0, Medium: 1, Boost: 3 };

// Column order of the reader's compact rows. `still` (the picture is exactly the
// previous row's) is what the reader finds freezes from; older readings files
// have no such column.
export const READING_COLUMNS = ["t", "speed", "gear", "batt", "clock", "mode", "boostDial", "sectors", "still"];

// The game's lap distance runs ahead of its own speed integrated over time: at
// Singapore, over the 25 laps of the recorded demo session, odometer ÷ ∫speed·dt
// has a median of 1.0204 (1.017–1.023 bar the out-lap) — the gap
// lib/leaderboard/limits.js corrects for in the other direction. It depends on
// the CIRCUIT: on the Silverstone guide, whose last frame shows the lap time
// (1:26.501), it is 1.0137 against the committed 5883 m. So it is only the
// scale of last resort, when no lap time was given or seen on the HUD — worth
// up to ~0.5 s of lap time and ~40 m at the end of the lap — and when it
// overshoots, the lap time comes out as a lower bound and the trace says so.
//
// Measuring it from the circuit instead was tried and rejected (2026-12-09):
// pairing the video's slow points with a speed model of the centerline and
// fitting the slope came within ±0.002 at Singapore's 90° corners, but missed
// Silverstone by 0.006 — a fast corner's slowest point (Stowe, Becketts) sits up
// to ±23 m from where a model puts it, as bad as this constant. A racing line
// fitted inside the track width doesn't explain it either: it is ~1.026 at
// both. A lap the game recorded at the same circuit would measure it exactly.
export const ODOMETER_PER_SPEED = 1.0204;

// Shorter than this is the MFD being scrolled through. On the Silverstone lap
// a scroll showed the mode between for 0.4-0.6 s; the shortest real setting was
// held for 2.4 s.
export const MODE_MIN_HOLD_S = 0.8;
const SPEED_MAX_RATE = 250;    // km/h per second, ~7 g: faster than any real change
const BATT_MAX_RATE = 15;      // % per second; the Silverstone lap never passed 10
const OFFSET_TOL_S = 0.08;     // readings this close to the median offset agree
const RUN_TOL_S = 0.05;        // consecutive clock readings on one offset (a frame is 0.033)
const HOLD_MIN_S = 0.3;        // a clock value seen this long apart was held, not running
const BIN_M = 10;

export function readingsFromRows(rows) {
  return rows.map((r) => Object.fromEntries(READING_COLUMNS.map((k, i) => [k, r[i] ?? null])));
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
};

// Video time − lap clock, agreed by most frames. A misread digit or a held split
// disagrees by far more than OFFSET_TOL_S, so a median and a second median over
// the frames near it ignores both.
export function clockOffset(rs) {
  const all = rs.filter((r) => typeof r.clock === "number").map((r) => r.t - r.clock);
  if (all.length < 3) return null;
  const m0 = median(all);
  const near = all.filter((x) => Math.abs(x - m0) <= OFFSET_TOL_S);
  return { offset: median(near), n: near.length, of: all.length };
}

// Clock values that stood still for several frames while the video ran on: the
// HUD holding a sector split. Returns the split times in lap seconds, ascending.
export function heldSplits(rs, offset) {
  const held = rs.filter((r) => typeof r.clock === "number" && r.t - r.clock - offset > 0.3);
  const groups = new Map();
  for (const r of held) {
    const key = r.clock.toFixed(3);
    const g = groups.get(key) || { clock: r.clock, first: r.t, last: r.t, n: 0 };
    g.first = Math.min(g.first, r.t); g.last = Math.max(g.last, r.t); g.n++;
    groups.set(key, g);
  }
  return [...groups.values()]
    .filter((g) => g.n >= 2 && g.last - g.first >= 0.3)
    .map((g) => g.clock)
    .sort((a, b) => a - b);
}

// A reading that disagrees with BOTH its neighbours by more than the channel can
// physically change in the time between is a misread; it is dropped. One
// neighbour is not enough — the frame either side of a real step disagrees
// with one of them.
function rejectImplausible(ts, vs, maxRate, slack) {
  const out = vs.slice();
  let rejected = 0;
  const valid = vs.map((v, i) => (typeof v === "number" ? i : -1)).filter((i) => i >= 0);
  for (let k = 0; k < valid.length; k++) {
    const i = valid[k], p = valid[k - 1], n = valid[k + 1];
    const far = (j) => j != null && Math.abs(vs[i] - vs[j]) > maxRate * Math.abs(ts[i] - ts[j]) + slack;
    if (far(p) && far(n)) { out[i] = null; rejected++; }
  }
  return { vs: out, rejected };
}

// Fill gaps: linear in time between readings, held past the ends.
function fillLinear(ts, vs) {
  const out = vs.slice();
  const valid = vs.map((v, i) => (typeof v === "number" ? i : -1)).filter((i) => i >= 0);
  if (!valid.length) return out;
  for (let i = 0; i < out.length; i++) {
    if (typeof out[i] === "number") continue;
    const k = valid.findIndex((j) => j > i);
    const a = k > 0 ? valid[k - 1] : k === -1 ? valid[valid.length - 1] : null;
    const b = k >= 0 ? valid[k] : null;
    if (a == null) out[i] = vs[b];
    else if (b == null) out[i] = vs[a];
    else out[i] = vs[a] + ((vs[b] - vs[a]) * (ts[i] - ts[a])) / (ts[b] - ts[a]);
  }
  return out;
}

// Gaps in a discrete channel take the NEAREST reading in time: a change hidden
// by unread frames happened somewhere in the gap, and its middle is the best
// guess — holding the reading before would put every such change late.
function fillNearest(ts, vs) {
  const valid = vs.map((v, i) => (v != null ? i : -1)).filter((i) => i >= 0);
  if (!valid.length) return vs.slice();
  let k = 0;
  return vs.map((v, i) => {
    if (v != null) return v;
    while (k + 1 < valid.length && valid[k + 1] < i) k++;
    const a = valid[k] < i ? valid[k] : null, b = valid.find((j) => j > i) ?? null;
    if (a == null) return vs[b];
    if (b == null) return vs[a];
    return ts[i] - ts[a] <= ts[b] - ts[i] ? vs[a] : vs[b];
  });
}

// A discrete channel's runs, with every run shorter than `minHold` folded into
// the run AFTER it — a scroll through the MFD lands on the mode the driver was
// going for, so the brief one belongs to it — and the last run into the one
// before. Repeats until no short run is left.
export function debounceRuns(ts, vs, minHold) {
  const filled = fillNearest(ts, vs);
  let runs = [];
  for (let i = 0; i < filled.length; i++) {
    const last = runs[runs.length - 1];
    if (last && last.v === filled[i]) last.end = i;
    else runs.push({ v: filled[i], start: i, end: i });
  }
  const dur = (k) => (k + 1 < runs.length ? ts[runs[k + 1].start] : ts[runs[k].end]) - ts[runs[k].start];
  for (let guard = 0; guard < 1000 && runs.length > 1; guard++) {
    const k = runs.findIndex((_, j) => dur(j) < minHold);
    if (k < 0) break;
    if (k + 1 < runs.length) runs[k + 1].start = runs[k].start;
    else runs[k - 1].end = runs[k].end;
    runs.splice(k, 1);
    // Neighbours that now hold the same value are one run.
    runs = runs.reduce((acc, r) => {
      const p = acc[acc.length - 1];
      if (p && p.v === r.v) p.end = r.end; else acc.push(r);
      return acc;
    }, []);
  }
  const out = new Array(filled.length);
  for (const r of runs) for (let i = r.start; i <= r.end; i++) out[i] = r.v;
  return out;
}

// Linear interpolation of `ys` over ascending `xs` at x (held past the ends).
function interp(xs, ys, x) {
  if (x <= xs[0]) return ys[0];
  if (x >= xs[xs.length - 1]) return ys[ys.length - 1];
  let lo = 0, hi = xs.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (xs[mid] <= x) lo = mid; else hi = mid; }
  const f = (x - xs[lo]) / (xs[hi] - xs[lo] || 1);
  return ys[lo] + (ys[hi] - ys[lo]) * f;
}
// A discrete channel at x: the reading of the NEAREST frame. A change was seen
// first on one frame and had not happened on the one before, so it falls
// between them; the midpoint is unbiased where "the last frame before x" puts
// every change half a frame (~8 m at 150 km/h) late.
function nearestAt(xs, ys, x) {
  if (x <= xs[0]) return ys[0];
  let lo = 0, hi = xs.length - 1;
  if (x >= xs[hi]) return ys[hi];
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (xs[mid] <= x) lo = mid; else hi = mid; }
  return x - xs[lo] <= xs[hi] - x ? ys[lo] : ys[hi];
}

// Some guides FREEZE the picture while a caption is up — GO Setups' Melbourne
// lap does it on every caption, ~1.1 s at a time and often twice — and play the
// stretch between two freezes slow (0.8× measured). Lap time stands still or
// crawls while video time runs on, so no single offset maps one to the other.
// The reader finds each freeze to the frame (VideoRef.freezes); the lap clock
// says how far lap time moved across the rest. So:
//   1. frozen video time is cut out, and the repeats of a frozen frame dropped;
//   2. what is left is matched to the clock. Its offset (video − lap time) is
//      constant wherever the video ran in real time and steps up where it did
//      not, so runs of clock readings that agree on an offset are found and
//      chained, and the offset is carried linearly between two runs;
//   3. each reading's t becomes its lap time + the first run's offset, so the
//      rest of the build sees a clip that ran in real time.
// A held clock (a split) is not running time and is left out of the runs. The
// offset can never fall — video cannot run ahead of the game — nor rise faster
// than video time passes, so a run that would break either is a misread or the
// next lap's clock, and is left out too.
// → { readings, offset, freezes, frozenS, slowS } or null when the clock was
// not read on enough frames to say.
export function realTimeReadings(readings, freezes = []) {
  const fz = freezes.filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
  const frozenBefore = (t) => fz.reduce((acc, [s, e]) => acc + Math.max(0, Math.min(t, e) - s), 0);
  const rs = [...readings]
    .sort((a, b) => a.t - b.t)
    .filter((r) => !fz.some(([s, e]) => r.t >= s && r.t < e))
    .map((r) => ({ r, m: r.t - frozenBefore(r.t) }));

  const seen = new Map();
  for (const { r, m } of rs) {
    if (typeof r.clock !== "number") continue;
    const k = r.clock.toFixed(3), g = seen.get(k);
    seen.set(k, g ? [Math.min(g[0], m), Math.max(g[1], m)] : [m, m]);
  }
  const running = rs
    .filter(({ r }) => typeof r.clock === "number" && (([a, b]) => b - a < HOLD_MIN_S)(seen.get(r.clock.toFixed(3))))
    .map(({ r, m }) => ({ m, o: m - r.clock }));
  // A misread disagrees with the readings around it.
  const good = running.filter((c, i) =>
    Math.abs(c.o - median(running.slice(Math.max(0, i - 3), i + 4).map((x) => x.o))) <= RUN_TOL_S);

  // A reading joins a run only within tolerance of the run's own median: slowed
  // video drifts the offset a little per frame, and a run that only compared
  // each reading with the last one walked straight across the step.
  let runs = [];
  for (const c of good) {
    const run = runs[runs.length - 1];
    if (run && Math.abs(c.o - median(run.os)) <= RUN_TOL_S) { run.os.push(c.o); run.m1 = c.m; }
    else runs.push({ m0: c.m, m1: c.m, os: [c.o] });
  }
  runs = runs.filter((r) => r.os.length >= 2).map((r) => ({ ...r, o: median(r.os) }));
  if (!runs.length) return null;
  // Chained outward from the run most readings agree on.
  const k0 = runs.reduce((b, r, i) => (r.os.length > runs[b].os.length ? i : b), 0);
  const fits = (a, b) => b.o >= a.o - RUN_TOL_S && b.o - a.o <= b.m0 - a.m1 + RUN_TOL_S;
  const kept = [runs[k0]];
  for (let i = k0 + 1; i < runs.length; i++) if (fits(kept[kept.length - 1], runs[i])) kept.push(runs[i]);
  for (let i = k0 - 1; i >= 0; i--) if (fits(runs[i], kept[0])) kept.unshift(runs[i]);

  const ms = kept.flatMap((r) => [r.m0, r.m1]), os = kept.flatMap((r) => [r.o, r.o]);
  const offset = kept[0].o;
  const out = [];
  for (const { r, m } of rs) {
    const t = +(m - interp(ms, os, m) + offset).toFixed(3);
    // A step a little steeper than the video allows would run time backwards.
    if (!out.length || t > out[out.length - 1].t) out.push({ ...r, t });
  }
  return {
    readings: out, offset, freezes: fz.length,
    frozenS: +frozenBefore(Infinity).toFixed(3),
    // Lap time the freezes do not account for: slow motion, mostly.
    slowS: +(kept[kept.length - 1].o - offset).toFixed(3),
  };
}

// When the clip runs on past the line, the lap clock restarts: a reading c at
// video time t then says the lap took t − offset − c. Readings well into the lap
// that sit seconds BEHIND the running clock and agree with each other on that
// lap time are a restart; anything else lagging (a held split, a misread) is not.
export function lapTimeFromRestart(rs, offset) {
  const cands = rs
    .filter((r) => typeof r.clock === "number" && r.t - offset > 30 && r.clock < 10)
    .map((r) => r.t - offset - r.clock);
  if (cands.length < 2) return undefined;
  const m = median(cands);
  const near = cands.filter((x) => Math.abs(x - m) <= OFFSET_TOL_S);
  return near.length >= 2 ? +median(near).toFixed(3) : undefined;
}

// At the line the HUD lights the third sector and, for a moment, freezes the
// clock on the lap time (the Silverstone guide's last frame: S3 lit and the
// clock stopped at 1:26.501, where the running clock would have read 1:26.535).
// So the first frame after the second split with S3 lit is past the line, and
// the line was crossed since the frame before. Its clock, when it was read and
// falls in that gap, IS the lap time; otherwise the middle of the gap is the
// best guess, good to half a frame. S3 cannot light anywhere else, but one
// misread frame could, so the light has to stay lit to the end of the shot.
export function lapTimeFromSectorLight(rs, offset, splits) {
  if (!(splits?.length >= 2)) return undefined;
  const lit = (r) => typeof r.sectors === "number" && (r.sectors & 4) !== 0;
  // The first frame of the run of lit frames that lasts to the end; a lit frame
  // followed by an unlit one was a misread.
  let cross = -1;
  for (let i = 1; i < rs.length; i++) {
    if (rs[i].t - offset <= splits[1]) continue;
    if (lit(rs[i])) { if (cross < 0) cross = i; }
    else if (rs[i].sectors != null) cross = -1;
  }
  if (cross < 0) return undefined;
  const r = rs[cross], lapT = r.t - offset, before = rs[cross - 1].t - offset;
  if (typeof r.clock === "number" && r.clock > before && r.clock <= lapT + OFFSET_TOL_S) {
    return { lapTime: +r.clock.toFixed(3), from: "frozen clock", withinS: 0 };
  }
  return { lapTime: +((before + lapT) / 2).toFixed(3), from: "sector light", withinS: +((lapT - before) / 2).toFixed(3) };
}

// Split at cuts — frames where nothing on the wheel display read — and keep
// every shot from the first to the last that holds a clock reading agreeing
// with the offset. Another shot's clock (if it shows one at all) runs on a
// different offset, so the shots either side of the lap drop out, while a frame
// that merely failed to read mid-lap has agreeing shots on both sides of it.
export function pickShot(rs, offset) {
  const cut = (r) => r.speed == null && r.gear == null && r.batt == null;
  const shots = [];
  let cur = [];
  for (const r of rs) {
    if (cut(r)) { if (cur.length) shots.push(cur); cur = []; } else cur.push(r);
  }
  if (cur.length) shots.push(cur);
  const agrees = shots.map((s) => s.some((r) => typeof r.clock === "number" && Math.abs(r.t - r.clock - offset) <= OFFSET_TOL_S));
  const first = agrees.indexOf(true), last = agrees.lastIndexOf(true);
  return first < 0 ? [] : shots.slice(first, last + 1).flat();
}

/**
 * readings → { meta, samples, report }.
 *
 * opts.trackLengthM  REQUIRED — the circuit's length; the distance axis is scaled to it.
 * opts.lapTime       the lap's time in seconds, when known. Without it the time of the
 *                    uncovered end is extrapolated at the last speed seen and
 *                    meta.lapTimeEstimated says so.
 * opts.offset        video time − lap clock, when the clock could not be read.
 * opts.freezes       [[start, end], …] video spans where the picture froze (the
 *                    reader's VideoRef.freezes); the readings are then mapped
 *                    back to real time first (realTimeReadings).
 * opts.track / session / tyres / driver / url / title   → meta, for refMatch and the UI.
 */
export function buildVideoReference(readings, opts = {}) {
  const L = opts.trackLengthM;
  if (!(L > 0)) throw new Error("buildVideoReference: trackLengthM is required");

  const timing = opts.freezes?.length ? realTimeReadings(readings, opts.freezes) : null;
  if (opts.freezes?.length && !timing) throw new Error("buildVideoReference: the clip freezes, and the lap clock was not read on enough frames to put it back in real time");
  const rs = [...(timing ? timing.readings : readings)].sort((a, b) => a.t - b.t);
  const off = opts.offset != null ? { offset: opts.offset, n: 0, of: 0 } : clockOffset(rs);
  if (!off) throw new Error("buildVideoReference: the lap clock was not read on enough frames — pass opts.offset");

  // The shot the lap clock agrees with, and of it the frames inside this lap.
  const shot = pickShot(rs, off.offset);
  if (!shot.length) throw new Error("buildVideoReference: no shot agrees with the lap clock");
  const restart = lapTimeFromRestart(shot, off.offset);
  // Sector splits: from the clock where it was seen holding them, else none.
  const splits = opts.splits ?? heldSplits(rs, off.offset);
  const atLine = opts.lapTime || restart ? undefined : lapTimeFromSectorLight(shot, off.offset, splits);
  const givenLapTime = opts.lapTime ?? restart ?? atLine?.lapTime;
  const lapEnd = givenLapTime ?? Infinity;
  const fr = shot
    .map((r) => ({ ...r, lapT: r.t - off.offset }))
    .filter((r) => r.lapT > 0 && r.lapT < lapEnd);
  const ts = fr.map((r) => r.lapT);
  const spd = rejectImplausible(ts, fr.map((r) => r.speed), SPEED_MAX_RATE, 3);
  const bat = rejectImplausible(ts, fr.map((r) => r.batt), BATT_MAX_RATE, 2);
  const speed = fillLinear(ts, spd.vs);
  if (!speed.some((v) => v > 0)) throw new Error("buildVideoReference: no speed readings");
  const batt = fr.some((r) => typeof r.batt === "number") ? fillLinear(ts, bat.vs) : null;
  const gear = fillNearest(ts, fr.map((r) => r.gear));
  const modeRead = (r) => (r.mode in VIDEO_ERS_MODE ? r.mode : r.boostDial === 1 ? "Boost" : null);
  const mode = debounceRuns(ts, fr.map(modeRead), MODE_MIN_HOLD_S);

  // Distance by integrating speed over lap time, the first frame's distance from
  // the line taken at its own speed.
  const ms = speed.map((v) => v / 3.6);
  const D = new Array(ts.length);
  D[0] = ms[0] * ts[0];
  for (let i = 1; i < ts.length; i++) D[i] = D[i - 1] + 0.5 * (ms[i - 1] + ms[i]) * (ts[i] - ts[i - 1]);
  const lastT = ts[ts.length - 1], lastV = ms[ms.length - 1];
  let lapTime, lapTimeEstimated, lapTimeAtLeast = false, scale;
  if (givenLapTime) {
    lapTime = givenLapTime; lapTimeEstimated = false;
    scale = L / (D[D.length - 1] + lastV * (lapTime - lastT));
  } else {
    // The car cannot have reached the line before the last frame that still
    // shows it on the lap, so the scale is capped there — and if the cap is what
    // binds, all that is known of the lap time is that it is longer.
    scale = Math.min(ODOMETER_PER_SPEED, L / D[D.length - 1]);
    lapTimeAtLeast = scale < ODOMETER_PER_SPEED;
    lapTime = lastT + Math.max(0, L - D[D.length - 1] * scale) / (lastV * scale);
    lapTimeEstimated = true;
  }
  const dist = D.map((d) => d * scale);

  // The line and the flag, so every bin from 0 to L has a time.
  const tAxis = [0, ...ts, lapTime];
  const dAxis = [0, ...dist, L];
  const timeAtDist = (d) => interp(dAxis, tAxis, d);

  const samples = [];
  for (let d = 0; d <= L; d += BIN_M) {
    const t = timeAtDist(d);
    const s = {
      dist: d,
      t: +t.toFixed(3),
      speed: Math.round(interp(ts, speed, t)),
      gear: nearestAt(ts, gear, t),
      ersMode: VIDEO_ERS_MODE[nearestAt(ts, mode, t)] ?? 0,
    };
    if (batt) s.ersBattery = Math.round(interp(ts, batt, t));
    samples.push(s);
  }

  // A lap time the HUD held at the line is not a split.
  const sectorSplits = splits.filter((t) => t < lapTime - 0.5);
  const sectors = sectorSplits.map((t) => Math.round(interp(tAxis, dAxis, t)));
  const sectorTimes = sectorSplits.length === 2
    ? [sectorSplits[0], sectorSplits[1] - sectorSplits[0], lapTime - sectorSplits[1]].map((x) => +x.toFixed(3))
    : [];

  const runs = [];
  for (let i = 0; i < samples.length; i++) {
    const p = runs[runs.length - 1];
    if (p && p.ersMode === samples[i].ersMode) p.toM = samples[i].dist;
    else runs.push({ fromM: samples[i].dist, toM: samples[i].dist, ersMode: samples[i].ersMode });
  }

  const coveredM = [Math.round(dist[0]), Math.round(dist[dist.length - 1])];
  const meta = {
    driver: opts.driver || "Video reference",
    track: opts.track || "Unknown Track",
    session: opts.session || null,
    tyres: opts.tyres || null,
    lapTime: +lapTime.toFixed(3),
    lapTimeEstimated,
    sectors,
    sectorTimes,
    trackLengthM: L,
    source: "video",
    video: {
      url: opts.url || null,
      title: opts.title || null,
      clockOffsetS: +off.offset.toFixed(3),
      // The clip ended before the line and the fallback scale overshot: the lap
      // took at least lapTime, by an unknown margin (likely under a second).
      lapTimeAtLeast,
      lapTimeFrom: opts.lapTime ? "given" : restart ? "clock restart" : atLine ? atLine.from : "estimate",
      // ± on the lap time when only the sector light marked the line.
      lapTimeWithinS: atLine?.withinS ?? 0,
      // A clip that froze or slowed: how much video time was not lap time.
      ...(timing ? { realTime: { freezes: timing.freezes, frozenS: timing.frozenS, slowS: timing.slowS } } : {}),
      coveredM,
      // The circuit's length ÷ the integrated distance. Near ODOMETER_PER_SPEED
      // says the speed readout and the clock were read consistently; far from it
      // says they were not. Exactly that constant when the lap time was unknown.
      distanceScale: +scale.toFixed(4),
    },
    exportedAt: opts.exportedAt || new Date().toISOString(),
    sampleCount: samples.length,
    channels: [
      { id: "speed", label: "Speed", unit: "km/h" },
      { id: "gear", label: "Gear", unit: "" },
      { id: "ersMode", label: "ERS Mode", unit: "" },
      ...(batt ? [{ id: "ersBattery", label: "Battery", unit: "%" }] : []),
    ],
  };

  const report = {
    frames: rs.length,
    shot: [shot[0].t, shot[shot.length - 1].t],
    lapFrames: fr.length,
    clock: { offsetS: +off.offset.toFixed(3), agreeing: off.n, read: off.of },
    realTime: timing ? { freezes: timing.freezes, frozenS: timing.frozenS, slowS: timing.slowS, framesKept: timing.readings.length } : null,
    nulls: {
      speed: fr.filter((r) => r.speed == null).length,
      gear: fr.filter((r) => r.gear == null).length,
      batt: fr.filter((r) => r.batt == null).length,
      mode: fr.filter((r) => !(r.mode in VIDEO_ERS_MODE)).length,
      modeAfterDial: fr.filter((r) => modeRead(r) == null).length,
    },
    rejected: { speed: spd.rejected, batt: bat.rejected },
    splits: sectorSplits,
    coveredM,
    distanceScale: meta.video.distanceScale,
    lapTime: meta.lapTime,
    lapTimeEstimated,
    lapTimeAtLeast,
    lapTimeFrom: meta.video.lapTimeFrom,
    lapTimeWithinS: meta.video.lapTimeWithinS,
    modeRuns: runs.map((r) => ({ ...r, mode: Object.keys(VIDEO_ERS_MODE).find((k) => VIDEO_ERS_MODE[k] === r.ersMode) })),
  };
  return { meta, samples, report };
}
