// lib/videoRef.js — readings off a hot-lap video → a reference trace.
//
// The honest test is a lap whose truth is known. So a real demo lap is "filmed":
// sampled every 0.2 s of video the way scripts/video-ref/frame-reader.js reads
// one, with what a real clip does to it — the start hidden and the end cut, the
// lap clock read on only half the frames and sometimes misread, the HUD holding
// each sector split, speed now and then unreadable or misread, and the MFD
// flickering through Medium on the way to Boost. Then the reconstruction is held
// against the lap itself.

import test from "node:test";
import assert from "node:assert/strict";
import { demoSession } from "./helpers.mjs";
import {
  buildVideoReference, readingsFromRows, debounceRuns, clockOffset, heldSplits, VIDEO_ERS_MODE,
  ODOMETER_PER_SPEED, MODE_MIN_HOLD_S,
} from "../src/lib/videoRef.js";
import { deriveZonesFromTrace } from "../src/lib/coach/zones.js";

const NAME = { 0: "None", 1: "Medium", 3: "Boost" };
const OFFSET = 85.267;

// Deterministic noise, so a failure reproduces.
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

function at(samples, key, t) {
  let i = samples.findIndex((p) => p.t >= t);
  if (i <= 0) return samples[Math.max(0, i)][key];
  const a = samples[i - 1], b = samples[i];
  return a[key] + ((b[key] - a[key]) * (t - a.t)) / (b.t - a.t);
}
function stepAt(samples, key, t) {
  let v = samples[0][key];
  for (const p of samples) { if (p.t > t) break; v = p[key]; }
  return v;
}

// One frame of the lap at lap time tau, read the way the reader reads it.
function frameOf(lap, tau, r) {
  const ss = lap.samples;
  const s1 = lap.sectorTimes[0], s2 = s1 + lap.sectorTimes[1];
  let speed = Math.round(at(ss, "sp", tau));
  if (r() < 0.05) speed = null;
  else if (r() < 0.01) speed += 90;                       // a misread digit
  let mode = NAME[stepAt(ss, "em", tau)];
  // The frame or two of Medium a scroll from None to Boost passes through.
  if (mode === "Boost" && NAME[stepAt(ss, "em", tau - 0.25)] === "None") mode = "Medium";
  if (r() < 0.07) mode = null;
  // The HUD holds each split for ~3 s; otherwise the clock runs, read on half
  // the frames and now and then a digit off.
  let clock = tau >= s1 && tau < s1 + 3 ? s1 : tau >= s2 && tau < s2 + 3 ? s2 : +tau.toFixed(3);
  if (r() < 0.5) clock = null;
  else if (r() < 0.03) clock += 1;
  // The dial lights with Boost. Unread now and then like any field.
  const dial = r() < 0.05 ? null : stepAt(ss, "em", tau) === 3 ? 1 : 0;
  const gear = r() < 0.05 ? null : stepAt(ss, "g", tau);
  return [null, speed, gear, null, clock, mode, dial, 0];
}

function film(lap, { from = 2.1, cut = 0.5, seed = 7 } = {}) {
  const r = rng(seed), rows = [];
  for (let tau = from; tau < lap.lapTime - cut; tau += 0.2) {
    const row = frameOf(lap, tau, r);
    row[0] = +(tau + OFFSET).toFixed(3);
    rows.push(row);
  }
  return readingsFromRows(rows);
}

// GO Setups' Melbourne guide, as edited: under each caption the picture freezes
// for 1.1 s, plays 0.9 s at 0.8×, and freezes again for 1.13 s — and one caption
// falls while the HUD holds the first split. Sampled every 0.1 s like the real
// read; a frozen frame reads the same every time, noise included. The freezes
// come back as the reader reports them: from the first repeat of the frozen
// frame to the first new one.
function filmEdited(lap, { seed = 7 } = {}) {
  const r = rng(seed), F = 1 / 30;
  const captions = [12, lap.sectorTimes[0] + 1, 47, 66].filter((x) => x < lap.lapTime - 5);
  const pts = [[OFFSET, 0]], spans = [];
  let v = OFFSET, tau = 0;
  for (const c of captions) {
    v += c - tau; tau = c; pts.push([v, tau]);
    spans.push([v, v + 1.1]); v += 1.1; pts.push([v, tau]);
    v += 0.9; tau += 0.72; pts.push([v, tau]);
    spans.push([v, v + 1.133]); v += 1.133; pts.push([v, tau]);
  }
  pts.push([v + lap.lapTime - tau, lap.lapTime]);
  const tauAt = (x) => {
    const i = pts.findIndex(([pv]) => pv > x);
    const [v0, t0] = pts[i - 1], [v1, t1] = pts[i];
    return t0 + ((t1 - t0) * (x - v0)) / (v1 - v0);
  };
  const rows = [];
  let held = null;
  for (let k = 0; ; k++) {
    const x = +(OFFSET + 2.1 + k * 0.1).toFixed(3), t = tauAt(x);
    if (t >= lap.lapTime - 0.5) break;
    const span = spans.find(([s, e]) => x >= s && x < e);
    if (span && held?.span === span) { rows.push([x, ...held.row.slice(1)]); continue; }
    const row = frameOf(lap, t, r);
    row[0] = x;
    rows.push(row);
    held = span ? { span, row } : null;
  }
  const freezes = spans.map(([s, e]) => [+(s + F).toFixed(3), +(e + F).toFixed(3)]);
  return { readings: readingsFromRows(rows), freezes, frozenS: spans.reduce((a, [s, e]) => a + e - s, 0) };
}

function demoLaps() {
  const s = demoSession();
  // The dry, valid laps: what a hot-lap video would show.
  return s.laps.map((l, i) => ({ ...l, i })).filter((l) => !l.invalid && l.tyre?.visual === 17 && l.lapTime < 96);
}

test("the clock offset survives misreads and held splits", () => {
  const lap = demoLaps()[2];
  const rs = film(lap);
  const off = clockOffset(rs);
  assert.ok(Math.abs(off.offset - OFFSET) < 0.002, `offset ${off.offset}`);
  const splits = heldSplits(rs, off.offset);
  const s1 = lap.sectorTimes[0];
  assert.deepEqual(splits.map((x) => +x.toFixed(3)), [s1, +(s1 + lap.sectorTimes[1]).toFixed(3)]);
});

test("a scroll through the MFD is not a mode change", () => {
  const ts = Array.from({ length: 12 }, (_, i) => +(i * 0.2).toFixed(1));
  const vs = ["None", "None", "None", "None", "None", "Medium", "Boost", "Boost", "Boost", "Boost", "Boost", null];
  // The Medium frame belongs to the Boost it was on the way to; the unread last
  // frame takes the nearest reading, Boost.
  assert.deepEqual(debounceRuns(ts, vs, MODE_MIN_HOLD_S), [...Array(5).fill("None"), ...Array(7).fill("Boost")]);
});

test("distance from integrated speed lands within metres of the real lap", () => {
  for (const lap of demoLaps().slice(0, 6)) {
    const { samples, meta } = buildVideoReference(film(lap, { seed: lap.i }), {
      trackLengthM: demoSession().trackLength, lapTime: lap.lapTime,
    });
    // Where each version of the lap says the car was at the same lap time.
    let worst = 0;
    for (const p of lap.samples) {
      if (p.t < 2.1 || p.t > lap.lapTime - 0.5) continue;
      const i = samples.findIndex((s) => s.t >= p.t);
      if (i <= 0) continue;
      const a = samples[i - 1], b = samples[i];
      const d = a.dist + ((b.dist - a.dist) * (p.t - a.t)) / (b.t - a.t);
      worst = Math.max(worst, Math.abs(d - p.d));
    }
    // Measured over every dry demo lap × 3 seeds: p95 8.9 m, worst 15 m.
    assert.ok(worst < 30, `lap ${lap.i}: worst position error ${worst.toFixed(1)} m`);
    assert.ok(Math.abs(meta.video.distanceScale - ODOMETER_PER_SPEED) < 0.01, `lap ${lap.i}: scale ${meta.video.distanceScale}`);
  }
});

// Only as good as ODOMETER_PER_SPEED is for this lap: it spreads ±0.3% lap to
// lap, ±15 m over a lap, which the slow run to the line turns into tenths.
// Measured over every dry demo lap and three noise seeds: −0.40 to +0.11 s.
test("without the lap time, the estimate lands within half a second", () => {
  for (const lap of demoLaps().slice(0, 6)) {
    const { meta } = buildVideoReference(film(lap, { seed: lap.i }), { trackLengthM: demoSession().trackLength });
    assert.equal(meta.lapTimeEstimated, true);
    assert.ok(Math.abs(meta.lapTime - lap.lapTime) < 0.5, `lap ${lap.i}: ${meta.lapTime} vs ${lap.lapTime}`);
  }
});

test("every real mode change comes back in the right place, and nothing else does", () => {
  for (const lap of demoLaps().slice(0, 6)) {
    const { samples, meta } = buildVideoReference(film(lap, { seed: lap.i }), {
      trackLengthM: demoSession().trackLength, lapTime: lap.lapTime,
    });
    // The lap's own changes, with its scroll flickers debounced the same way.
    const ss = lap.samples.filter((p) => p.t >= 2.1 && p.t <= lap.lapTime - 0.5);
    const truth = debounceRuns(ss.map((p) => p.t), ss.map((p) => NAME[p.em]), MODE_MIN_HOLD_S);
    const changes = (dists, modes) => modes.flatMap((m, i) => (i && m !== modes[i - 1] ? [[dists[i], m]] : []));
    // Away from the clip's edges: a run the clip only half shows is as long as
    // the clip makes it, on either side, and is not what is being tested here.
    const [c0, c1] = meta.video.coveredM;
    const inside = ([d]) => d > c0 + 150 && d < c1 - 150;
    const want = changes(ss.map((p) => p.d), truth).filter(inside);
    const got = changes(samples.map((s) => s.dist), samples.map((s) => NAME[s.ersMode])).filter(inside);
    // Measured over every dry demo lap × 3 seeds: median 7 m, p95 18 m. The one
    // change ever missed was a real 0.84 s burst of Boost, which at 0.2 s a frame
    // cannot be told from a scroll through the MFD (MODE_MIN_HOLD_S).
    const near = (a, list) => list.some(([d, m]) => m === a[1] && Math.abs(d - a[0]) < 40);
    for (const w of want) assert.ok(near(w, got), `lap ${lap.i}: missed ${w[1]} at ${w[0]} m — got ${JSON.stringify(got)}`);
    for (const g of got) assert.ok(near(g, want), `lap ${lap.i}: invented ${g[1]} at ${g[0]} m — want ${JSON.stringify(want)}`);
  }
});

test("a clip that runs past the line gives the exact lap time", () => {
  const lap = demoLaps()[3];
  const rs = film(lap, { cut: 0 });
  // Two more seconds of video: the next lap's clock, read on most frames.
  const after = [];
  for (let c = 0.1; c < 2; c += 0.2) {
    after.push({ t: +(lap.lapTime + c + OFFSET).toFixed(3), speed: 250, gear: 6, batt: 50,
      clock: after.length % 3 === 2 ? null : +c.toFixed(3), mode: "Medium", boostDial: 0, sectors: 0 });
  }
  const { meta } = buildVideoReference([...rs, ...after], { trackLengthM: demoSession().trackLength });
  assert.equal(meta.video.lapTimeFrom, "clock restart");
  assert.ok(Math.abs(meta.lapTime - lap.lapTime) < 0.002, `${meta.lapTime} vs ${lap.lapTime}`);
  assert.equal(meta.lapTimeEstimated, false);
});

// The Silverstone guide's last frame: S3 lit, and the clock stopped on the lap
// time (confetti over it, so the reader missed it). A demo lap filmed a frame or
// so past the line the same way: the sector lights as the HUD shows them, and
// the clock past the line either unreadable or frozen on the lap time.
function filmPastLine(lap, { frozen = false, seed = 7 } = {}) {
  const s1 = lap.sectorTimes[0], s2 = s1 + lap.sectorTimes[1];
  let first = true;
  return film(lap, { cut: -0.21, seed }).map((r) => {
    const tau = r.t - OFFSET;
    const sectors = tau >= lap.lapTime ? 7 : tau >= s2 ? 3 : tau >= s1 ? 1 : 0;
    if (tau < lap.lapTime) return { ...r, sectors };
    const clock = frozen && first ? lap.lapTime : null;
    first = false;
    return { ...r, sectors, clock };
  });
}

test("the third sector lighting marks the line to within half a frame", () => {
  for (const lap of demoLaps().slice(0, 6)) {
    const { meta, report } = buildVideoReference(filmPastLine(lap, { seed: lap.i }), { trackLengthM: demoSession().trackLength });
    assert.equal(meta.video.lapTimeFrom, "sector light");
    assert.ok(meta.video.lapTimeWithinS <= 0.1, `±${meta.video.lapTimeWithinS}`);
    assert.ok(Math.abs(meta.lapTime - lap.lapTime) <= meta.video.lapTimeWithinS + 0.001, `lap ${lap.i}: ${meta.lapTime} vs ${lap.lapTime}`);
    // The frame past the line is not part of the lap, and no split was invented.
    assert.equal(report.splits.length, 2);
    assert.ok(meta.video.coveredM[1] <= demoSession().trackLength, `${meta.video.coveredM}`);
  }
});

test("a clock frozen on the lap time at the line gives it exactly", () => {
  const lap = demoLaps()[2];
  const { meta } = buildVideoReference(filmPastLine(lap, { frozen: true }), { trackLengthM: demoSession().trackLength });
  assert.equal(meta.video.lapTimeFrom, "frozen clock");
  assert.ok(Math.abs(meta.lapTime - lap.lapTime) < 0.002, `${meta.lapTime} vs ${lap.lapTime}`);
});

test("one misread third-sector light mid-sector does not end the lap", () => {
  const lap = demoLaps()[4];
  const rs = filmPastLine(lap, { seed: 3 });
  const s2 = lap.sectorTimes[0] + lap.sectorTimes[1];
  const k = rs.findIndex((r) => r.t - OFFSET > s2 + 8);
  rs[k] = { ...rs[k], sectors: 7 };
  const { meta } = buildVideoReference(rs, { trackLengthM: demoSession().trackLength });
  assert.equal(meta.video.lapTimeFrom, "sector light");
  assert.ok(Math.abs(meta.lapTime - lap.lapTime) <= 0.101, `${meta.lapTime} vs ${lap.lapTime}`);
  // And a clip that ends on a misread, with nothing past the line, falls back to the estimate.
  const short = film(lap, { seed: 3 });
  const j = short.findIndex((r) => r.t - OFFSET > s2 + 8);
  short[j] = { ...short[j], sectors: 7 };
  short[j + 1] = { ...short[j + 1], sectors: 3 };
  assert.equal(buildVideoReference(short, { trackLengthM: demoSession().trackLength }).meta.video.lapTimeFrom, "estimate");
});

test("only the shot the lap clock agrees with is used", () => {
  const lap = demoLaps()[1];
  const rs = film(lap);
  // Another chapter's last second cut in ahead of the lap, inside the lap
  // clock's window and showing the end of the same lap: slow, and in Boost.
  const before = [0.4, 0.6, 0.8, 1.0, 1.2].map((tau) => ({
    t: +(tau + OFFSET).toFixed(3), speed: 200, gear: 5, batt: 2, clock: null, mode: "Boost", boostDial: 1, sectors: 7,
  }));
  const cut = { t: +(1.6 + OFFSET).toFixed(3), speed: null, gear: null, batt: null, clock: null, mode: null, boostDial: 0, sectors: 0 };
  // And one frame mid-lap where nothing read: not a cut, the lap goes on.
  const mid = rs.findIndex((r) => r.t > OFFSET + 40);
  rs[mid] = { ...rs[mid], speed: null, gear: null, batt: null, clock: null, mode: null };
  const { samples, report } = buildVideoReference([...before, cut, ...rs], {
    trackLengthM: demoSession().trackLength, lapTime: lap.lapTime,
  });
  assert.equal(report.shot[0], rs[0].t);
  assert.equal(report.shot[1], rs[rs.length - 1].t);
  // The start is carried at the first real frame's speed, not 200 km/h.
  assert.ok(samples[0].speed > 230, `speed at the line ${samples[0].speed}`);
});

test("a clip that freezes under its captions comes back on the lap's own time", () => {
  for (const lap of demoLaps().slice(0, 6)) {
    const { readings, freezes, frozenS } = filmEdited(lap, { seed: lap.i });
    const { samples, meta } = buildVideoReference(readings, {
      trackLengthM: demoSession().trackLength, lapTime: lap.lapTime, freezes,
    });
    assert.ok(Math.abs(meta.video.realTime.frozenS - frozenS) < 0.001, `frozen ${meta.video.realTime.frozenS} vs ${frozenS}`);
    // Each slowed stretch: 0.9 s of video for 0.72 s of lap.
    assert.ok(Math.abs(meta.video.realTime.slowS - 0.18 * meta.video.realTime.freezes / 2) < 0.02, `slow ${meta.video.realTime.slowS}`);
    let worst = 0;
    for (const p of lap.samples) {
      if (p.t < 2.1 || p.t > lap.lapTime - 0.5) continue;
      const i = samples.findIndex((s) => s.t >= p.t);
      if (i <= 0) continue;
      const a = samples[i - 1], b = samples[i];
      worst = Math.max(worst, Math.abs(a.dist + ((b.dist - a.dist) * (p.t - a.t)) / (b.t - a.t) - p.d));
    }
    assert.ok(worst < 30, `lap ${lap.i}: worst position error ${worst.toFixed(1)} m`);
    // Both splits found, the one a caption froze over included.
    const s1 = lap.sectorTimes[0];
    assert.deepEqual(meta.sectorTimes.slice(0, 2), [s1, lap.sectorTimes[1]].map((x) => +x.toFixed(3)));
  }
});

test("a video reference gives the coach ERS calls and no pedal calls", () => {
  const lap = demoLaps()[0];
  const trace = buildVideoReference(film(lap), { trackLengthM: demoSession().trackLength, lapTime: lap.lapTime });
  const zones = deriveZonesFromTrace(trace);
  assert.ok(zones.length > 0, "no zones");
  assert.ok(zones.every((z) => z.type === "ers"), JSON.stringify(zones.map((z) => z.type)));
  const modes = new Set(zones.map((z) => z.ersMode));
  assert.ok(modes.has(VIDEO_ERS_MODE.Boost) && modes.has(VIDEO_ERS_MODE.None), [...modes].join(","));
});

test("a trace with neither throttle nor an ERS mode still gives no zones", () => {
  const samples = Array.from({ length: 50 }, (_, i) => ({ dist: i * 10, speed: 200 }));
  assert.deepEqual(deriveZonesFromTrace({ samples }), []);
});
