// Offline analysis of an FFB output trace exported from the app's Force Feedback
// tab (TELEMETRY panel → Export trace). Each trace is the output the wheel
// actually received while driving: the reconstructed input force, steer, and the
// final torque at the engine's output rate.
//
// The point is to make "grain" measurable. A slope kink at every 60 Hz frame
// boundary shows up as excess energy above ~25 Hz for the same driving; comparing
// a Linear trace against a Cubic one, or one smoothing setting against another,
// shows which frequencies the change actually moved.
//
// Only the stretches where the wheel was being DRIVEN are analysed: traces from
// 4.2.1-ffb.7 on record nothing while it is released (a pause, a menu, the AI),
// and older ones recorded that as runs of zero torque, which are dropped here —
// a dry trace exported after a pause was 35 s of zeros to 14 s of driving, and
// averaging the zeros in halved its torque spread. See `liveStretches`.
//
// From 4.2.1-ffb.7 a trace also says which FFB settings it was driven with, and
// when they last changed; the script prints them first, so an A/B (or a dry vs
// wet) comparison shows whether anything besides the conditions differed.
//
// Newer traces also carry `base` (the smoothed force) and `fx` (the software
// rumble mixed in after the smoother) — the two parts of `torque`. Their bands
// are printed apart, because the software rumble is MEANT to put energy above
// 25 Hz, where energy from the base would be grain. Older traces have neither
// column and print as before.
//
// Traces from 4.2.1-ffb.4 on also carry `tyre`: the front tyres once per GAME
// frame (slip angle, cornering force, load, ...), recorded with or without a
// wheel open, plus what the Auto collapse-angle learner made of them. For those,
// the script also prints the game's tyre curve — grip (cornering force ÷ load)
// by slip angle — drawn from exactly the samples the learner used. Two traces
// (say one dry, one wet) print side by side, which is how to see whether the
// angle the tyres let go at really moves. A STEERING FORCE vs SLIP section then
// shows what the wheel does around that limit — with the trace's own trail
// settings, and with the Limit Cue — so whether a driver can feel the limit is
// a number, not an impression.
//
// Traces from 4.2.1-ffb.9 on add the inputs the newer effects read — the car's
// g, brake, ABS, front tyre damage — and the game's own session clock beside
// the arrival time. A CALIBRATION section prints what those effects would have
// done over the log: the front slip while braking with ABS on, the damage seen,
// and the network's jitter.
//
//   node scripts/analyze-ffb-trace.mjs trace-linear.json trace-cubic.json
import { readFileSync } from "node:fs";

const files = process.argv.slice(2).filter((a) => !a.startsWith("-"));
if (files.length === 0) {
  console.log("Usage: node scripts/analyze-ffb-trace.mjs <trace.json> [trace2.json ...]");
  process.exit(1);
}

const WINDOW_MAX = 2048;

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < len / 2; j++) {
        const a = i + j;
        const b = a + len / 2;
        const vRe = re[b] * curRe - im[b] * curIm;
        const vIm = re[b] * curIm + im[b] * curRe;
        re[b] = re[a] - vRe;
        im[b] = im[a] - vIm;
        re[a] += vRe;
        im[a] += vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

// Welch PSD over Hann-windowed blocks, averaged across every live stretch (a
// block never spans two of them — the join would be a step that isn't in the
// force). Returns { freqs, psd } with psd in torque^2 per Hz (window-length
// normalised, so absolute levels are comparable between traces at the same rate).
function psd(segments, hz) {
  const longest = Math.max(0, ...segments.map((s) => s.length));
  let win = 2 ** Math.floor(Math.log2(Math.max(1, Math.min(WINDOW_MAX, longest))));
  if (win < 64) return { freqs: [], psd: [] };
  const hop = win >> 1;
  const bins = win / 2 + 1;
  const acc = new Float64Array(bins);
  let blocks = 0;
  const w = new Float64Array(win);
  let wsum = 0;
  for (let i = 0; i < win; i++) {
    w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (win - 1));
    wsum += w[i] * w[i];
  }
  for (const samples of segments) {
    for (let start = 0; start + win <= samples.length; start += hop) {
      const re = new Float64Array(win);
      const im = new Float64Array(win);
      let mean = 0;
      for (let i = 0; i < win; i++) mean += samples[start + i];
      mean /= win;
      for (let i = 0; i < win; i++) re[i] = (samples[start + i] - mean) * w[i];
      fft(re, im);
      for (let k = 0; k < bins; k++) acc[k] += (re[k] * re[k] + im[k] * im[k]) / (hz * wsum);
      blocks++;
    }
  }
  const freqs = Array.from({ length: bins }, (_, k) => (k * hz) / win);
  const out = Array.from(acc, (v) => v / Math.max(1, blocks));
  return { freqs, psd: out };
}

// The stretches of a trace where the wheel was actually being driven. Traces from
// 4.2.1-ffb.7 on record nothing while the wheel is released (a pause, a menu, the
// AI), so a stretch ends at a gap in time; older ones recorded the release as a
// run of exact zeros, which is dropped here — it is not force, and averaged in it
// both dilutes every statistic and puts a step into the spectrum. The rate is the
// MEDIAN step, which a gap cannot drag down.
const ZERO_RUN_S = 0.25;
function liveStretches(samples) {
  const steps = [];
  for (let i = 1; i < samples.length; i++) {
    const d = samples[i].t - samples[i - 1].t;
    if (d > 0) steps.push(d);
  }
  steps.sort((a, b) => a - b);
  const step = steps.length ? steps[steps.length >> 1] : 1 / 200;
  const hz = 1 / step;
  const minZeros = Math.max(2, Math.round(ZERO_RUN_S * hz));
  // Mark the long exact-zero runs.
  const zero = new Uint8Array(samples.length);
  for (let i = 0; i < samples.length; ) {
    if (samples[i].torque !== 0) { i++; continue; }
    let j = i;
    while (j < samples.length && samples[j].torque === 0) j++;
    if (j - i >= minZeros) zero.fill(1, i, j);
    i = j;
  }
  const segs = [];
  let start = -1;
  for (let i = 0; i <= samples.length; i++) {
    const gap = i > 0 && i < samples.length && samples[i].t - samples[i - 1].t > 5 * step;
    const live = i < samples.length && !zero[i];
    if (start >= 0 && (!live || gap)) {
      segs.push(samples.slice(start, i));
      start = -1;
    }
    if (live && start < 0) start = i;
  }
  const liveS = segs.reduce((a, s) => a + s.length, 0) / hz;
  const spanS = samples.length > 1 ? samples[samples.length - 1].t - samples[0].t : 0;
  return { segs: segs.filter((s) => s.length >= 2), hz, liveS, skippedS: Math.max(0, spanS - liveS) };
}

const BANDS = [
  ["0-10 Hz", 0, 10],
  ["10-25 Hz", 10, 25],
  ["25-45 Hz", 25, 45],
  ["45-90 Hz", 45, 90],
  ["90+ Hz", 90, Infinity],
];

function bandPowers({ freqs, psd }, nyq) {
  const out = BANDS.map(() => 0);
  for (let k = 0; k < freqs.length; k++) {
    for (let b = 0; b < BANDS.length; b++) {
      if (freqs[k] >= BANDS[b][1] && freqs[k] < BANDS[b][2]) {
        out[b] += psd[k];
        break;
      }
    }
  }
  const total = out.reduce((a, b) => a + b, 0) || 1;
  const db = out.map((v, b) => {
    const width = Math.max(1, Math.min(BANDS[b][2], nyq) - BANDS[b][1]);
    return 10 * Math.log10(v / width + 1e-30);
  });
  return { abs: out, pct: out.map((v) => (100 * v) / total), db };
}

/// RMS second difference within each stretch (never across a join).
function roughness(segments) {
  let s = 0;
  let n = 0;
  for (const x of segments) {
    for (let i = 1; i < x.length - 1; i++) {
      const d = x[i + 1] - 2 * x[i] + x[i - 1];
      s += d * d;
      n++;
    }
  }
  return Math.sqrt(s / Math.max(1, n));
}

function stats(x) {
  let mean = 0;
  for (const v of x) mean += v;
  mean /= x.length;
  let varr = 0;
  let maxAbs = 0;
  for (const v of x) {
    varr += (v - mean) * (v - mean);
    maxAbs = Math.max(maxAbs, Math.abs(v));
  }
  return { mean, std: Math.sqrt(varr / x.length), maxAbs };
}

// ── The settings a trace was driven with (4.2.1-ffb.7 on) ──
const pctStr = (v) => `${Math.round(v * 100)}%`;
// [setting, name, default when the trace predates it]
const EFFECT_KEYS = [
  ["lockupOn", "lockup", true], ["rearLockupOn", "rear lock", true], ["wheelspinOn", "wheelspin", true], ["scrubOn", "scrub", true],
  ["kerbOn", "kerbs", false], ["surfaceOn", "off-track", false],
  ["shiftOn", "shifts", false],
  ["absOn", "ABS", false], ["tyreDamageOn", "tyre damage", false], ["brakeTickOn", "brake marker", false],
  ["lowSpeedOn", "low-speed weight", false], ["speedDampingOn", "speed damping", false], ["brakeDamperOn", "braking on base", false],
];
const COLLAPSE = { fixed: "Fixed", auto: "Auto", perTyre: "Per Tyre" };
function describeSettings(s) {
  const model = s.tyreModel === "aligning"
    ? `Aligning · collapse ${COLLAPSE[s.trailCollapseMode] || s.trailCollapseMode}${s.trailCollapseMode === "fixed" ? ` ${Number(s.trailCollapseDeg).toFixed(1)}°` : ` (fallback ${Number(s.trailCollapseDeg).toFixed(1)}°)`} · full slide ${pctStr(s.fullSlideWeight)}`
    : "Classic";
  // Limit Cue and Scrub Trigger arrived after ffb.9; an older trace had neither.
  const cue = s.limitCueOn ? `Limit Cue ${pctStr(s.limitCueDepth)} from ${pctStr(s.limitCueOnset)}` : "Limit Cue off";
  return [
    `  ${model} · ${cue} · scrub trigger ${s.scrubTrigger === "limit" ? "tyre limit" : "fixed"}`,
    `  Full-Scale ${Math.round(s.maxForceN)} N · strength ${pctStr(s.overallStrength)} · max output ${pctStr(s.maxOutput)} · Invert ${s.invertForce ? "on" : "off"}`,
    `  ${s.ffbUpdateHz} Hz${s.interpolation === "linear" ? " · linear" : ""}${s.interpDelayFrac > 0.5 ? ` · delay ${s.interpDelayFrac} frame` : ""} · smoothing ${pctStr(s.smoothing)} (${s.smootherShape === "bessel" ? "Bessel" : "two-pole"})${s.slewLimit > 0 ? ` · slew ${s.slewLimit}/s` : ""} · soft clip ${pctStr(s.softClip)} · rumble ${s.rumbleRenderer}`,
    `  effects on: ${EFFECT_KEYS.filter(([k, , dflt]) => (s[k] ?? dflt)).map(([, n]) => n).join(", ") || "none"}`,
  ];
}
const settingsSeen = [];

const results = [];
const tyres = [];
for (const file of files) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const samples = Array.isArray(raw.samples) ? raw.samples : [];
  const tyre = Array.isArray(raw.tyre) ? raw.tyre : [];
  if (tyre.length > 0) tyres.push({ file, tyre });
  settingsSeen.push({ file, s: raw.settings || null, changedT: raw.settingsChangedT ?? null, outT0: samples[0]?.t, tyreT0: tyre[0]?.t });
  const { segs, hz, liveS, skippedS } = liveStretches(samples);
  const live = segs.flat();
  if (live.length < 128) {
    console.log(`${file}: not enough driven output (${live.length} samples) for the force analysis — drive with a wheel open first.`);
    continue;
  }
  const col = (c) => segs.map((s) => s.map((x) => x[c]));
  const torque = col("torque");
  const gain = stats(torque.flat());
  const bands = bandPowers(psd(torque, hz), hz / 2);
  // The base/fx split, when the trace has it and the software rumble played.
  const parts = {};
  for (const c of ["base", "fx"]) {
    if (typeof live[0][c] !== "number") continue;
    const x = col(c);
    if (c === "fx" && x.every((s) => s.every((v) => v === 0))) continue;
    parts[c] = { gain: stats(x.flat()), bands: bandPowers(psd(x, hz), hz / 2), rough: roughness(x) };
  }
  results.push({ file, raw, live, torque, segs, liveS, skippedS, hz, gain, bands, parts });
}

const F = (v, d = 2) => v.toFixed(d).padStart(8);

console.log("\nSettings driven with\n");
settingsSeen.forEach((x, i) => {
  const tag = settingsSeen.length > 1 ? `${"AB"[i] || i + 1}: ` : "";
  console.log(`${tag}${x.file}`);
  if (!x.s) {
    console.log("  (not in this trace — exported before 4.2.1-ffb.7)");
    return;
  }
  for (const line of describeSettings(x.s)) console.log(line);
  // A change after a log began means the start of that log ran on other settings.
  if (x.changedT != null) {
    const parts = [];
    if (x.outT0 != null && x.changedT > x.outT0) parts.push(`the wheel output's first ${(x.changedT - x.outT0).toFixed(0)} s`);
    if (x.tyreT0 != null && x.changedT > x.tyreT0) parts.push(`the tyre log's first ${(x.changedT - x.tyreT0).toFixed(0)} s`);
    if (parts.length) console.log(`  ! settings changed at ${x.changedT.toFixed(1)} s: ${parts.join(" and ")} ran on earlier ones`);
  }
});
const withSettings = settingsSeen.filter((x) => x.s);
if (withSettings.length === 2) {
  const [a, b] = withSettings;
  const diff = Object.keys({ ...a.s, ...b.s })
    .filter((k) => k !== "testForce" && k !== "testRumble" && JSON.stringify(a.s[k]) !== JSON.stringify(b.s[k]))
    .map((k) => `${k} ${JSON.stringify(a.s[k])} → ${JSON.stringify(b.s[k])}`);
  console.log(diff.length ? `\n  Differ between the two: ${diff.join(" · ")}` : "\n  Same settings in both.");
}

if (results.length > 0) console.log("\nFFB trace analysis  (torque = what the wheel received)\n");
for (const r of results) {
  console.log(`${r.file}`);
  console.log(`  driven ${r.liveS.toFixed(1)} s in ${r.segs.length} stretch${r.segs.length === 1 ? "" : "es"} · ${r.live.length} samples · measured ${r.hz.toFixed(1)} Hz (nominal ${Number(r.raw.hz).toFixed(1)})`);
  if (r.skippedS > 0.5) console.log(`  (${r.skippedS.toFixed(1)} s with the wheel released — paused, a menu, the AI — left out)`);
  console.log(`  torque mean ${F(r.gain.mean, 3)} · std ${F(r.gain.std, 3)} · peak |t| ${F(r.gain.maxAbs, 3)}`);
  console.log(`  roughness (RMS 2nd difference) ${F(roughness(r.torque), 5)}`);
  console.log(`  input |lat force| mean ${F(r.live.reduce((a, s) => a + Math.abs(s.lat), 0) / r.live.length, 1)} N`);
  console.log("  band            " + BANDS.map(([n]) => n.padStart(9)).join(" "));
  console.log("  power %         " + r.bands.pct.map((v) => F(v, 1)).join(" "));
  console.log("  mean PSD dB     " + r.bands.db.map((v) => F(v, 1)).join(" "));
  for (const [col, p] of Object.entries(r.parts)) {
    const what = col === "base" ? "base (smoothed force)" : "fx (added after the smoother: software rumble, kerbs, shifts)";
    console.log(`  ${what}: std ${F(p.gain.std, 3)} · peak ${F(p.gain.maxAbs, 3)} · roughness ${F(p.rough, 5)}`);
    console.log(`    mean PSD dB   ` + p.bands.db.map((v) => F(v, 1)).join(" "));
  }
  console.log("");
}

if (results.length === 2) {
  const [a, b] = results;
  console.log("B relative to A (an A/B of one setting on the same corners; different driving moves every band):");
  for (let i = 0; i < BANDS.length; i++) {
    const pa = a.bands.pct[i];
    const pb = b.bands.pct[i];
    const d = b.bands.db[i] - a.bands.db[i];
    console.log(
      `  ${BANDS[i][0].padEnd(9)} A ${F(pa, 1)}%  B ${F(pb, 1)}%  ${d >= 0 ? "+" : ""}${d.toFixed(1)} dB`,
    );
  }
  console.log("  (a cubic/linear switch should move the >25 Hz bands down, not the <10 Hz weight)");
  if (a.parts.base && b.parts.base) {
    console.log("Base force alone (B relative to A) — the comparison to read when one trace has software rumble in it:");
    for (let i = 0; i < BANDS.length; i++) {
      const d = b.parts.base.bands.db[i] - a.parts.base.bands.db[i];
      console.log(`  ${BANDS[i][0].padEnd(9)} ${d >= 0 ? "+" : ""}${d.toFixed(1)} dB`);
    }
  }
}

// ── The front tyre curve ──

const BIN_DEG = 0.5;
const MAX_DEG = 14;

/// Grip (|Fy| / Fz) by slip-angle bin, over the samples the learner took.
function tyreCurve(tyre) {
  const bins = Array.from({ length: MAX_DEG / BIN_DEG }, () => []);
  let used = 0;
  for (const s of tyre) {
    for (const w of [0, 1]) {
      if (!(s.used & (1 << w))) continue;
      used++;
      const b = Math.floor(s.alpha[w] / BIN_DEG);
      if (b < bins.length && s.fz[w] > 0) bins[b].push(Math.abs(s.fy[w]) / s.fz[w]);
    }
  }
  const summary = bins.map((v) => {
    if (v.length < 5) return null;
    v.sort((a, b) => a - b);
    return { n: v.length, mean: v.reduce((a, x) => a + x, 0) / v.length, p90: v[Math.floor(v.length * 0.9)] };
  });
  let peak = -1;
  summary.forEach((b, i) => { if (b && (peak < 0 || b.mean > summary[peak].mean)) peak = i; });
  return { used, bins: summary, peak };
}

function learnerAt(tyre, frac) {
  const s = tyre[Math.min(tyre.length - 1, Math.floor(frac * (tyre.length - 1)))];
  return s && s.learned > 0 ? `${s.learned.toFixed(1)}° (${Math.round(s.conf * 100)}%)` : "--";
}

if (tyres.length > 0) {
  const curves = tyres.map((t) => ({ ...t, curve: tyreCurve(t.tyre) }));
  console.log("\nFront tyre curve — grip (cornering force ÷ load) by slip angle,");
  console.log("from the samples the Auto collapse angle learns from (tarmac, at speed, off the brakes)\n");
  curves.forEach((c, i) => {
    const tag = curves.length > 1 ? `${"AB"[i] || i + 1}: ` : "";
    const span = c.tyre.length > 1 ? c.tyre[c.tyre.length - 1].t - c.tyre[0].t : 0;
    const last = c.tyre[c.tyre.length - 1];
    console.log(`${tag}${c.file}`);
    console.log(`  ${c.tyre.length} frames over ${span.toFixed(0)} s · ${c.curve.used} tyre samples learned from`);
    console.log(`  Auto learned: ${last.learned > 0 ? `${last.learned.toFixed(1)}° · ${Math.round(last.conf * 100)}% sure · grip ${last.grip.toFixed(2)}` : "nothing yet"} at the end`);
    console.log(`    over the log: 25% ${learnerAt(c.tyre, 0.25)} · 50% ${learnerAt(c.tyre, 0.5)} · 75% ${learnerAt(c.tyre, 0.75)}`);
    // 4.2.1-ffb.8 on: which tyre, and what grip compensation would apply at 100%.
    if (c.tyre.some((s) => typeof s.comp === "number")) {
      const names = ["unknown", "slicks", "inters", "wets"];
      const counts = [0, 0, 0, 0];
      for (const s of c.tyre) counts[s.tyre ?? 0]++;
      const fitted = names.filter((_, i) => counts[i] > 0).map((n, _, a) => (a.length > 1 ? `${n} ${Math.round((100 * counts[names.indexOf(n)]) / c.tyre.length)}%` : n)).join(", ");
      const comp = c.tyre.slice(Math.floor(c.tyre.length / 2)).map((s) => s.comp).sort((a, b) => a - b);
      console.log(`  tyres: ${fitted} · grip compensation at 100%: ×${comp[comp.length >> 1].toFixed(2)} (median, second half)`);
    }
  });
  console.log("");
  const head = curves.map((c, i) => `${(curves.length > 1 ? `${"AB"[i] || i + 1} ` : "") + "n".padStart(6)}   grip   p90`).join("   ");
  console.log(`  slip°       ${head}`);
  for (let b = 0; b < MAX_DEG / BIN_DEG; b++) {
    if (!curves.some((c) => c.curve.bins[b])) continue;
    const cols = curves.map((c) => {
      const x = c.curve.bins[b];
      const cell = x ? `${String(x.n).padStart(curves.length > 1 ? 8 : 6)} ${x.mean.toFixed(2).padStart(6)} ${x.p90.toFixed(2).padStart(5)}` : " ".repeat(curves.length > 1 ? 21 : 19);
      return cell + (c.curve.peak === b ? " <" : "  ");
    });
    const lo = (b * BIN_DEG).toFixed(1);
    const hi = ((b + 1) * BIN_DEG).toFixed(1);
    console.log(`  ${`${lo}-${hi}`.padEnd(10)} ${cols.join(" ")}`);
  }
  console.log("\n  < = the bin with the most grip. Where the grip stops rising is where the tyre lets go;");
  console.log("  Auto's angle is a brush-tyre fit to this curve and lands at or a little before that point.");

  // Per Tyre: the angle each tyre would get at its load, over the last half of
  // the log (once the bands have had time to learn). Traces from before
  // Per Tyre existed carry no `angle` and are skipped.
  const LOAD_BINS = [[0, 2000], [2000, 3000], [3000, 4000], [4000, 5000], [5000, 6000], [6000, Infinity]];
  const byLoad = curves.map((c) => {
    if (!c.tyre.some((s) => Array.isArray(s.angle))) return null;
    const bins = LOAD_BINS.map(() => []);
    for (const s of c.tyre.slice(Math.floor(c.tyre.length / 2))) {
      for (const w of [0, 1]) {
        if (!(s.used & (1 << w)) || !Array.isArray(s.angle)) continue;
        const b = LOAD_BINS.findIndex(([lo, hi]) => s.fz[w] >= lo && s.fz[w] < hi);
        if (b >= 0) bins[b].push(s.angle[w]);
      }
    }
    return bins.map((v) => (v.length >= 20 ? v.reduce((a, x) => a + x, 0) / v.length : null));
  });
  if (byLoad.some(Boolean)) {
    console.log("\nPer Tyre — the collapse angle a tyre gets at its load (mean over the log's second half)\n");
    console.log(`  load N        ${curves.map((c, i) => (curves.length > 1 ? `${"AB"[i] || i + 1}` : "angle").padStart(6)).join("  ")}`);
    LOAD_BINS.forEach(([lo, hi], b) => {
      const label = hi === Infinity ? `${lo}+` : `${lo}-${hi}`;
      const cols = byLoad.map((v) => (v && v[b] != null ? `${v[b].toFixed(1)}°` : "--").padStart(6));
      console.log(`  ${label.padEnd(12)}  ${cols.join("  ")}`);
    });
  }
}

// ── Steering force against slip: can the driver FEEL the limit? ──
// The tyre curve above says where the grip peaks; this says what the wheel does
// there. For the loaded front tyre it takes grip × the trail the trace's own
// settings leave at that slip (steering force per unit load, so corners at
// different loads can share a bin), and the same with the Limit Cue, each scaled
// to its own peak. Measured this way on four ffb.7 race-sim logs, the trail
// alone at Weight at Full Slide 70% never gets lighter past the grip peak — the
// reason the Limit Cue exists. Mirrors of the engine's maths, kept in step by
// hand: PEAK_FRAC (slide_angle.rs), trail_factor, limit_drop and LIMIT_SPAN
// (effects.rs).
const PEAK_FRAC = 0.6316, LIMIT_SPAN = 0.4;
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const smoothstep = (lo, hi, x) => { const t = clamp01((x - lo) / (hi - lo)); return t * t * (3 - 2 * t); };
const trailFactor = (alpha, collapse, w) => {
  if (!(collapse > 1e-4)) return 1;
  const psi = clamp01(alpha / collapse);
  return w + (1 - w) * ((1 - psi) ** 3 / (1 - psi + (psi * psi) / 3));
};
const limitDrop = (ratio, onset, depth) => 1 - clamp01(depth) * smoothstep(onset, onset + LIMIT_SPAN, ratio);
const LOADED_MIN_N = 2500;
if (tyres.length > 0) {
  console.log("\nSteering force vs slip — the loaded front tyre (> 2500 N), samples the learner took");
  console.log("grip = cornering force ÷ load; trail = grip × the trail the trace's settings leave; + cue = that with");
  console.log("the Limit Cue. Each force column is scaled to its own peak (1.00).\n");
  for (const c of tyres) {
    const s = settingsSeen.find((x) => x.file === c.file)?.s || null;
    const aligning = s ? s.tyreModel === "aligning" : false;
    const fallback = Number(s?.trailCollapseDeg ?? 10);
    const fsw = Number(s?.fullSlideWeight ?? 0.5);
    const mode = s?.trailCollapseMode ?? "fixed";
    const cueOn = !!s?.limitCueOn;
    const depth = cueOn ? Number(s.limitCueDepth) : 0.25;
    const onset = cueOn ? Number(s.limitCueOnset) : 0.9;
    const believed = (x) => (x.learned > 0 && x.conf >= 0.5 ? x.learned : fallback);
    const bins = Array.from({ length: MAX_DEG / BIN_DEG }, () => ({ n: 0, grip: 0, trail: 0, cue: 0 }));
    for (const x of c.tyre) {
      const w = x.fz[0] >= x.fz[1] ? 0 : 1;
      if (!(x.used & (1 << w)) || !(x.fz[w] > LOADED_MIN_N)) continue;
      const b = Math.floor(x.alpha[w] / BIN_DEG);
      if (b >= bins.length) continue;
      // The limit is always the learned per-load angle (what the engine's
      // limit_degs uses); the trail's angle follows the trace's Collapse mode.
      const limitDeg = Array.isArray(x.angle) && x.angle[w] > 0 ? x.angle[w] : believed(x);
      const collapse = mode === "perTyre" ? limitDeg : mode === "auto" ? believed(x) : fallback;
      const grip = Math.abs(x.fy[w]) / x.fz[w];
      const trail = aligning ? grip * trailFactor(x.alpha[w], collapse, fsw) : grip;
      const bin = bins[b];
      bin.n++;
      bin.grip += grip;
      bin.trail += trail;
      bin.cue += trail * limitDrop(x.alpha[w] / (PEAK_FRAC * limitDeg), onset, depth);
    }
    const rows = bins.map((b, i) => (b.n >= 20 ? { i, deg: (i + 0.5) * BIN_DEG, grip: b.grip / b.n, trail: b.trail / b.n, cue: b.cue / b.n } : null)).filter(Boolean);
    console.log(`${c.file}`);
    if (rows.length < 4) {
      console.log("  not enough loaded cornering in this log\n");
      continue;
    }
    console.log(`  ${aligning ? `Aligning · trail ${COLLAPSE[mode] || mode}${mode === "fixed" ? ` ${fallback.toFixed(1)}°` : ""} · full slide ${pctStr(fsw)}` : "Classic (no trail)"}`
      + ` · cue ${cueOn ? "ON" : "as it would be at the defaults"}: depth ${pctStr(depth)}, onset ${pctStr(onset)}${s ? "" : " · (no settings in this trace: assumed)"}`);
    // The plateau from well-filled bins only: in the wet the last few bins hold
    // a few dozen samples from light, slow corners (whose grip reads higher),
    // and letting them set the peak pushed "95%" from ~8° out to ~12°.
    const solid = rows.filter((r) => bins[r.i].n >= 100);
    const maxGrip = Math.max(...(solid.length >= 4 ? solid : rows).map((r) => r.grip));
    const maxTrail = Math.max(...rows.map((r) => r.trail));
    const maxCue = Math.max(...rows.map((r) => r.cue));
    const g95 = rows.find((r) => r.grip >= 0.95 * maxGrip);
    console.log("  slip°        n    grip   trail   + cue");
    for (const r of rows) {
      const lo = (r.i * BIN_DEG).toFixed(1), hi = ((r.i + 1) * BIN_DEG).toFixed(1);
      console.log(`  ${`${lo}-${hi}`.padEnd(10)} ${String(bins[r.i].n).padStart(5)}  ${r.grip.toFixed(2).padStart(5)}  ${(r.trail / maxTrail).toFixed(2).padStart(6)}  ${(r.cue / maxCue).toFixed(2).padStart(6)}${r === g95 ? "   < grip 95% here" : ""}`);
    }
    // What a driver would feel: where each force peaks, how much of the grip is
    // in use there, and how much lighter the wheel is once well past the peak.
    const past = rows.filter((r) => g95 && r.deg >= g95.deg + 1.5);
    const describe = (key, max) => {
      const pk = rows.reduce((a, r) => (r[key] > a[key] ? r : a));
      const after = past.length ? past.reduce((a, r) => a + r[key], 0) / past.length / max : null;
      return `peaks at ${pk.deg.toFixed(2)}° with ${Math.min(100, Math.round((100 * pk.grip) / maxGrip))}% of the grip in use`
        + (after == null ? "" : `; ${Math.round(100 * (1 - after))}% lighter than that past the grip peak (${(g95.deg + 1.5).toFixed(1)}°+)`);
    };
    console.log(`  grip reaches 95% at ~${g95 ? g95.deg.toFixed(2) : "--"}° (all loads together — see the limit-ratio table)`);
    console.log(`  trail: ${describe("trail", maxTrail)}`);
    console.log(`  + cue: ${describe("cue", maxCue)}`);

    // By limit ratio: slip ÷ the learned peak-grip angle at that tyre's load,
    // with grip as a share of the plateau of its OWN load band (1.5 kN bands;
    // the mean over ratio 1.2-2.0). The slip table above mixes loads — heavy,
    // fast corners grip harder and peak later — which can make the cue look
    // early when it is not. This is the check that the limit the cue acts on IS
    // the tyre's: on the four ffb.7 logs (dry and wet, two circuits) the grip
    // share was 94-95% at 1.0 and 99-100% by 1.3, which is the span the default
    // onset covers. Needs the per-tyre `angle` (ffb.6 on).
    if (c.tyre.some((x) => Array.isArray(x.angle))) {
      const byBand = new Map();
      for (const x of c.tyre) {
        const w = x.fz[0] >= x.fz[1] ? 0 : 1;
        if (!(x.used & (1 << w)) || !(x.fz[w] > LOADED_MIN_N) || !Array.isArray(x.angle) || !(x.angle[w] > 0)) continue;
        const band = Math.floor(x.fz[w] / 1500);
        if (!byBand.has(band)) byBand.set(band, []);
        byBand.get(band).push([x.alpha[w] / (PEAK_FRAC * x.angle[w]), Math.abs(x.fy[w]) / x.fz[w]]);
      }
      const RB = 0.1, NR = 20;
      const acc = Array.from({ length: NR }, () => ({ n: 0, share: 0 }));
      for (const v of byBand.values()) {
        const pl = v.filter(([r]) => r >= 1.2 && r < 2.0);
        if (pl.length < 30) continue;
        const plateau = pl.reduce((a, [, g]) => a + g, 0) / pl.length;
        for (const [r, g] of v) {
          const b = Math.floor(r / RB);
          if (b < NR) { acc[b].n++; acc[b].share += g / plateau; }
        }
      }
      const cells = acc.map((a, i) => (a.n >= 30 ? { r: i * RB, share: a.share / a.n } : null)).filter((x) => x && x.r >= 0.5);
      if (cells.length) {
        console.log("  by limit ratio (slip ÷ learned peak angle at that load) — grip as a share of its load's plateau, and the cue:");
        console.log("    ratio " + cells.map((x) => x.r.toFixed(1).padStart(6)).join(""));
        console.log("    grip  " + cells.map((x) => `${Math.round(100 * x.share)}%`.padStart(6)).join(""));
        console.log("    cue   " + cells.map((x) => `×${limitDrop(x.r + RB / 2, onset, depth).toFixed(2)}`.padStart(6)).join(""));
      }
    }
    console.log("");
  }
}

// ── Calibration for the newer effects (4.2.1-ffb.9 on) ──
// The ABS cue's slip (effects.rs) is a first guess; this is what a real drive
// says.
const ABS_SLIP_ON = 0.04;
const MAX_GAP_S = 0.1;
const quant = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : NaN);
const calib = tyres.filter((c) => c.tyre.some((s) => Array.isArray(s.g)));
if (calib.length > 0) console.log("\nCALIBRATION — what the newer effects read\n");
for (const c of calib) {
  const t = c.tyre;
  if (calib.length > 1) console.log(`  ${c.file}`);
  // ABS: the worse front tyre's braking slip while ABS is working.
  const absBraking = t.filter((s) => s.abs && s.brake > 0.25 && s.speed > 30);
  if (absBraking.length > 0) {
    const slip = absBraking.map((s) => Math.max(-s.slip[0], -s.slip[1])).sort((a, b) => a - b);
    const over = slip.filter((x) => x >= ABS_SLIP_ON).length;
    console.log(`  ABS on, braking: ${absBraking.length} frames · worse front slip p50 ${quant(slip, 0.5).toFixed(3)} · p90 ${quant(slip, 0.9).toFixed(3)} · p99 ${quant(slip, 0.99).toFixed(3)} · ${Math.round((100 * over) / slip.length)}% ≥ ${ABS_SLIP_ON} (where the pulse plays)`);
  } else {
    console.log(`  ABS: ${t.some((s) => s.abs) ? "on, but no hard braking in the log" : "off for the whole log"}`);
  }

  // Front tyre damage.
  const dmgMax = [0, 1].map((w) => Math.max(0, ...t.map((s) => s.dmg?.[w] ?? 0)));
  const damaged = t.filter((s) => s.dmg && Math.max(s.dmg[0], s.dmg[1]) >= 5).length;
  console.log(`  front tyre damage: max FL ${dmgMax[0]}% · FR ${dmgMax[1]}% · ${damaged} frames at 5% or more`);

  // Network jitter: how far each frame's arrival spacing strays from the game's
  // own spacing (consecutive frames on one session clock only).
  const jit = [], frame = [];
  for (let i = 1; i < t.length; i++) {
    if (t[i].st == null || t[i - 1].st == null) continue;
    const dg = t[i].st - t[i - 1].st, da = t[i].t - t[i - 1].t;
    if (!(dg > 0 && dg < 0.05 && da > 0 && da < MAX_GAP_S)) continue;
    jit.push((da - dg) * 1000);
    frame.push(dg * 1000);
  }
  if (jit.length > 10) {
    const m = jit.reduce((a, x) => a + x, 0) / jit.length;
    const sd = Math.sqrt(jit.reduce((a, x) => a + (x - m) ** 2, 0) / jit.length);
    const sj = jit.map(Math.abs).sort((a, b) => a - b), sf = [...frame].sort((a, b) => a - b);
    console.log(`  arrival jitter vs the game clock: sd ${sd.toFixed(2)} ms · p99 ${quant(sj, 0.99).toFixed(2)} ms · game frame ${quant(sf, 0.5).toFixed(2)} ms (${(1000 / quant(sf, 0.5)).toFixed(1)} Hz)`);
  }
  if (calib.length > 1) console.log("");
}
