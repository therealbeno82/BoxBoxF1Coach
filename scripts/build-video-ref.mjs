// ─── BUILD A VIDEO REFERENCE ──────────────────────────────────────────────────
// Readings taken off a hot-lap video by scripts/video-ref/frame-reader.js →
// a reference trace the app loads with "Load trace" (Analytics), like a Trace
// Calibrator export. The work is lib/videoRef.js; this only reads arguments,
// prints what the build found, and writes the file.
//
//   node scripts/build-video-ref.mjs <readings.json> --track Silverstone [options]
//
//   --track <name>      the circuit as the app names it (sets meta.track, and the
//                       length when --length is not given)
//   --length <m>        lap length in metres. Prefer the GAME's (the Live screen's
//                       track length); the default is the committed centerline's,
//                       which is within ~0.3% of it
//   --session <name>    default "Qualifying" — what refMatch classes the lap as
//   --tyres <name>      compound, when the video shows it; unset, refMatch lets
//                       any compound use the reference
//   --driver <name>     shown as the reference's driver
//   --lap-time <t>      the lap's time ("1:27.009" or "87.009") if the video shows
//                       it; otherwise it is estimated and the trace says so
//   --offset <s>        video time − lap clock, if the clock could not be read
//   --out <file>        default: next to the readings, ".trace.json"
//
// The readings file is { source: { url, title, lapTime? }, rows: [...], freezes? }
// — rows exactly as VideoRef.run() returns them, freezes as VideoRef.freezes()
// returns them for a clip that stops the picture under its captions — or a bare
// array of rows. A lap time
// read off the clip by eye (the clock freezes on it at the line for a frame or
// two, where the reader can miss it) goes in source.lapTime, so the readings
// file keeps it with the evidence; --lap-time overrides it.
//
// Derived from somebody else's video: keep both files out of the repo (video-refs/
// is gitignored) and out of the leaderboard — a video lap was never driven here.

import fs from "node:fs";
import path from "node:path";
import { buildVideoReference, readingsFromRows } from "../src/lib/videoRef.js";
import { getTrackByName } from "../src/lib/trackData.js";
import { TRACK_LENGTH_M } from "../src/lib/leaderboard/limits.js";

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) opts[a.slice(2)] = argv[++i];
    else opts._.push(a);
  }
  return opts;
}

function parseLapTime(s) {
  if (s == null) return undefined;
  const m = /^(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(String(s).trim());
  if (!m) throw new Error(`--lap-time: can't read "${s}"`);
  return (m[1] ? +m[1] * 60 : 0) + +m[2];
}

const fmt = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(3).padStart(6, "0")}`;

const args = parseArgs(process.argv.slice(2));
const file = args._[0];
if (!file) {
  console.error("usage: node scripts/build-video-ref.mjs <readings.json> --track <name> [--length m] [--lap-time t] [--out file]");
  process.exit(2);
}
const raw = JSON.parse(fs.readFileSync(file, "utf8"));
const rows = Array.isArray(raw) ? raw : raw.rows;
const source = Array.isArray(raw) ? {} : raw.source || {};
const freezes = Array.isArray(raw) ? undefined : raw.freezes;

const track = args.track ? getTrackByName(args.track) : null;
if (args.track && !track) console.warn(`! "${args.track}" is not a circuit the app knows; meta.track is set as given`);
const trackLengthM = args.length ? +args.length : track ? TRACK_LENGTH_M[track.slug] : undefined;
if (!trackLengthM) {
  console.error("Need the lap length: pass --track <a known circuit> or --length <m>.");
  process.exit(2);
}

const { meta, samples, report } = buildVideoReference(readingsFromRows(rows), {
  trackLengthM,
  lapTime: parseLapTime(args["lap-time"] ?? source.lapTime),
  offset: args.offset != null ? +args.offset : undefined,
  freezes,
  track: track?.name || args.track,
  session: args.session || "Qualifying",
  tyres: args.tyres,
  driver: args.driver || source.driver || "Video reference",
  url: source.url,
  title: source.title,
});

const out = args.out || file.replace(/(\.readings)?\.json$/i, "") + ".trace.json";
fs.writeFileSync(out, JSON.stringify({ meta, samples }));

const name = { 0: "None", 1: "Medium", 3: "Boost" };
console.log(`${meta.track} · ${meta.session} · ${meta.driver}`);
console.log(`  shot used     ${report.realTime ? "real time" : "video"} ${report.shot[0]}–${report.shot[1]} s (${report.lapFrames} of ${report.frames} frames in the lap)`);
if (report.realTime) console.log(`  real time     ${report.realTime.freezes} freezes cut (${report.realTime.frozenS} s), ${report.realTime.slowS} s of slowed video taken out by the lap clock`);
console.log(`  lap clock     video − ${report.clock.offsetS} s (${report.clock.agreeing} of ${report.clock.read} readings agree)`);
console.log(`  unread        speed ${report.nulls.speed}, gear ${report.nulls.gear}, battery ${report.nulls.batt}, mode ${report.nulls.mode} (${report.nulls.modeAfterDial} after the Boost dial)`);
console.log(`  rejected      speed ${report.rejected.speed}, battery ${report.rejected.batt} (faster than the car can change)`);
console.log(`  splits        ${report.splits.length ? report.splits.map(fmt).join(", ") : "none seen"}`);
console.log(report.lapTimeAtLeast
  ? `  lap           at least ${fmt(report.lapTime)} — the clip cuts before the line; pass --lap-time to pin it`
  : `  lap           ${fmt(report.lapTime)} (${report.lapTimeFrom === "estimate"
    ? "estimated — no lap time given or seen; check the clip's last frames for one"
    : report.lapTimeFrom === "sector light"
      ? `the S3 light marks the line, ±${report.lapTimeWithinS.toFixed(2)} s; a frozen clock on that frame would pin it — pass --lap-time`
      : report.lapTimeFrom})`);
console.log(`  seen          ${report.coveredM[0]}–${report.coveredM[1]} m of ${trackLengthM} m; distance scale ${report.distanceScale}`);

console.log(`  ERS plan:`);
for (const r of report.modeRuns) {
  const a = samples.find((s) => s.dist === r.fromM), b = samples.find((s) => s.dist === r.toM);
  const batt = a?.ersBattery != null ? `  battery ${a.ersBattery}% → ${b.ersBattery}%` : "";
  console.log(`    ${String(r.fromM).padStart(5)}–${String(r.toM).padEnd(5)} m  ${name[r.ersMode].padEnd(6)}  ${a.t.toFixed(1).padStart(5)}–${b.t.toFixed(1).padEnd(5)} s${batt}`);
}
console.log(`→ ${path.resolve(out)} (${samples.length} samples)`);
