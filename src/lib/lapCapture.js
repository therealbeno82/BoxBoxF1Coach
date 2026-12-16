// Stateful per-driver recorder, independent of React and persistence.
import { MINI_SECTORS, MINI_PER_SECTOR } from "./format.js";
import { lapRunKey } from "./driverStats.js";

// Cumulative lap-time stamped at each mini-sector boundary: index k = the running
// lap time when the car entered mini-sector k. Slot 0 is the start line (time 0);
// slot MINI_SECTORS is closed at the finish line. mini-sector k's duration is the
// gap between consecutive stamps. Reset at every lap start / driver change.
const freshMiniBound = () => { const a = new Array(MINI_SECTORS + 1).fill(null); a[0] = 0; return a; };

// Average of a 4-wheel array (tyre temps); NaN when absent (old bridge / no data).
const avg4 = (a) => (Array.isArray(a) && a.length === 4) ? (a[0] + a[1] + a[2] + a[3]) / 4 : NaN;

// Map a lap fraction to a mini-sector index using the GAME's real sector boundaries
// (S2/S3 start fractions from the UDP Session packet). Each of the 3 sectors is split
// into MINI_PER_SECTOR equal-distance slices — so a card's slices sum to the game's
// own sector time. Falls back to equal thirds before the boundaries arrive / if bad.
const miniIndexFor = (lapPct, s2, s3) => {
  if (!(s2 > 0 && s2 < s3 && s3 < 1)) { s2 = 1 / 3; s3 = 2 / 3; }
  let sector, lo, hi;
  if (lapPct < s2)      { sector = 0; lo = 0;  hi = s2; }
  else if (lapPct < s3) { sector = 1; lo = s2; hi = s3; }
  else                  { sector = 2; lo = s3; hi = 1;  }
  const span = hi - lo > 1e-6 ? hi - lo : 1;
  const sub = Math.min(MINI_PER_SECTOR - 1, Math.max(0, Math.floor(((lapPct - lo) / span) * MINI_PER_SECTOR)));
  return sector * MINI_PER_SECTOR + sub;
};

// The run-key fields as a frozen lap's meta records them — same fallbacks as the
// lap `meta` built below, so a live key and a stored lap's key always agree.
const runMeta = (m) => ({
  sessionId: m.sessionId || null,
  sessionType: m.sessionType || null,
  track: m.trackName || "Live",
});

export function nextLapNumber(laps, meta) {
  const run = lapRunKey(runMeta(meta));
  let last = 0;
  for (const lap of laps) {
    if (!lap.archived && lapRunKey(lap.meta) === run) last = Math.max(last, lap.lapNumber || 0);
  }
  return last + 1;
}

export function createLapBuffer() {
  return {
    bins: new Map(), lastPct: null, lastLapNum: -1, lastDriverStatus: -1,
    lastLapTime: 0, lastS1: 0, lastS2: 0, lastSetup: null, lastTyre: null,
    fuelStart: null, lastFuel: null, lastFuelDelta: null, tainted: false, invalidated: false,
    miniBound: freshMiniBound(), miniIdx: 0, lapLenEst: 0, aids: null, fbStart: null, penStart: null,
  };
}

// Keep a known setup, tyre and length across ordinary laps only.
function resetLap(buf, sameRun) {
  const keep = sameRun ? { lastTyre: buf.lastTyre, lastSetup: buf.lastSetup,
    lapLenEst: buf.lapLenEst, lapLenTrack: buf.lapLenTrack } : {};
  Object.assign(buf, createLapBuffer(), keep);
}

function finishLap(buf, tel, m, laps) {
  const { lastLapTime, driverStatus, sector2Pct, sector3Pct, weather, trackTemp,
    airTemp, flashbacks, penalties } = tel;
  const samples = [...buf.bins.values()].sort((a,b) => a.dist - b.dist);
  const length = buf.lapLenEst;
  // Check both ends against the circuit, never against a partial lap's own end.
  // The first standing start in the demo begins 114 m beyond the timing line.
  if (buf.tainted || samples.length <= 5 || !(length > 0) ||
      samples[0].dist > 0.05 * length || samples[samples.length - 1].dist < 0.95 * length) return null;
  const official = Number.isFinite(lastLapTime) && lastLapTime > 0;
  // First flying laps can lack a published time. Only accept that fallback
  // on a real lap increment with a recent clock very close to the line.
  if (!official && (typeof driverStatus !== "number" || tel.lapNumber !== buf.lastLapNum + 1 ||
                    buf.lastPct < 0.99)) return null;
  const total = official ? lastLapTime : buf.lastLapTime;
  if (!Number.isFinite(total) || total < 30 || total + 0.1 < buf.lastLapTime) return null;
  // S1/S2 are the game's native splits captured just before the line; S3 is
  // the remainder of the total lap time. Null the trio if we never saw splits.
  const s1 = buf.lastS1, s2 = buf.lastS2;
  const sectorTimes = (s1 > 0 && s2 > 0)
    ? [s1, s2, Math.max(0, total - s1 - s2)] : null;
  // Close the final mini-sector at the line and freeze the lap's mini splits
  // (durations between boundary stamps). Null the lot if any slice is missing —
  // a coarse/partial lap shouldn't feed bogus times into the per-mini PBs.
  buf.miniBound[MINI_SECTORS] = total;
  let miniSectors = [];
  for (let k = 0; k < MINI_SECTORS; k++) {
    const a = buf.miniBound[k], c = buf.miniBound[k + 1];
    const d = (a != null && c != null) ? c - a : null;
    if (typeof d !== "number" || !(d > 0)) { miniSectors = null; break; }
    miniSectors.push(d);
  }
  // Sector boundary distances (metres) from the game's S2/S3 start fractions,
  // scaled by this lap's own length (last bin ≤10 m short — negligible). Same
  // shape as imported traces' meta.sectors, so the Telemetry tab's sector
  // lines + zoom get real boundaries for live-recorded laps too.
  const recLapLen = samples.length ? samples[samples.length - 1].dist : 0;
  const sectors = (recLapLen > 0 && sector2Pct > 0 && sector3Pct > sector2Pct && sector3Pct < 1)
    ? [sector2Pct * recLapLen, sector3Pct * recLapLen] : null;
  // True circuit length: the distance÷fraction estimate above when we got one,
  // else the last sample rounded up to the next bin. Stored on the lap so the
  // online validator can correct the head/tail of a reconstructed lap time
  // instead of guessing at it.
  const trackLengthM = buf.lapLenEst > 0
    ? Math.round(buf.lapLenEst)
    : (recLapLen > 0 ? Math.ceil(recLapLen / 10) * 10 : 0);
  // Fuel burned across the lap: the tank at the lap's start less the last reading
  // before the line. Dropped unless the start reading really is from the start of
  // this lap AND the tank went DOWN by a lap-sized amount — a mid-lap join, a
  // flashback, a session reset or a refuel (other categories) all move the level
  // in ways that would print a nonsense figure. The MFD delta is kept
  // independently: it's a single reading at the flag, not a diff.
  const burned = (buf.fuelStart != null && buf.fuelStart.pct < 0.15 && buf.lastFuel != null)
    ? buf.fuelStart.kg - buf.lastFuel : null;
  const fuelUsed = (burned != null && burned > 0 && burned < 20) ? Math.round(burned * 100) / 100 : null;
  const fuelDelta = (typeof buf.lastFuelDelta === "number") ? Math.round(buf.lastFuelDelta * 100) / 100 : null;
  return {
    id: `lap-${crypto.randomUUID()}`,
    lapNumber: nextLapNumber(laps, m),
    recordedAt: Date.now(),
    lapTime: total,
    invalid: buf.invalidated,     // true → track-limits/corner-cut deleted lap; shown but excluded from bests
    sectorTimes,
    miniSectors,                  // 18 live mini-sector splits → per-mini PBs (LiveScreen)
    // "demo" → replayed by Demo Mode, not driven. Kept out of every board
    // and out of the coach's comparison pool (isDemoLap, lib/driverStats.js).
    source: buf.demo ? "demo" : "live",
    meta: {
      driver: m.driver || "You",
      track: m.trackName || "Live",
      sessionType: m.sessionType || null, // coarse game mode: Time Trial / Qualifying / …
      sessionId: m.sessionId || null,     // the drive this lap belongs to
      // Circuit identity + true length. Older laps carry neither and resolve
      // from the display name instead (see trackSlugForLap) — these just make
      // the answer exact rather than inferred, and give the online leaderboard
      // validator a real lap length to reconstruct against.
      ...(typeof m.trackId === "number" && m.trackId >= 0 ? { trackId: m.trackId } : {}),
      ...(m.trackSlug ? { trackSlug: m.trackSlug } : {}),
      ...(trackLengthM > 0 ? { trackLengthM } : {}),
      // Conditions the lap was run in → the Live lap log's per-session header.
      ...(typeof weather === "number" ? { weather } : {}),
      ...(typeof trackTemp === "number" && trackTemp > 0 ? { trackTemp } : {}),
      ...(typeof airTemp === "number" && airTemp > 0 ? { airTemp } : {}),
      ...(sectors ? { sectors } : {}),    // S2/S3 start distances (m) for sector lines/zoom
    },
    setup: buf.lastSetup || null, // the garage setup active while this lap was driven
    tyre: buf.lastTyre || null,   // compound worn on this lap → dry/wet PB split (lib/tyres.js)
    // kg burned on this lap + laps of fuel in hand at the flag (lib/fuel.js).
    fuel: (fuelUsed != null || fuelDelta != null) ? { used: fuelUsed, delta: fuelDelta } : null,
    // Driver aids in use (the most-assisted value seen across the lap) and
    // the Event packet's count of flashbacks / penalties DURING the lap —
    // the game's own word on both, where the leaderboard validator could
    // only infer a flashback from holes in the trace.
    ...(buf.aids ? { assists: buf.aids } : {}),
    flashbacks: Math.max(0, (flashbacks ?? 0) - (buf.fbStart ?? flashbacks ?? 0)),
    penalties: Math.max(0, (penalties ?? 0) - (buf.penStart ?? penalties ?? 0)),
    samples,
  };
}

export function recordSample(buf, tel, meta, laps = []) {
  const { lapDistance, lapPct, lapNumber, throttle, brake, steer, speed, gear, ersMode, ersDeploy, lapTime,
          sector1Time, sector2Time, driverStatus, pitStatus, lapInvalid,
          setup, tyreVisual, tyreActual, tyreAge, tyreWear, fuelInTank, fuelRemainingLaps,
          worldX, worldY, worldZ,
          sector2Pct, sector3Pct, overtakeActive, activeAeroMode, trackLength,
          tcAssist, absAssist, steeringAssist, brakingAssist, gearboxAssist, racingLineAssist,
          flashbacks, penalties,
          tyreSurfaceTemps, tyreInnerTemps, frontLimit } = tel;
  if (!Number.isFinite(lapPct)) return null;
  const demo = tel.demo ?? meta.demoMode;
  const { trackName } = meta;
  const wrapped = buf.lastPct > 0.85 && lapPct < 0.15;
  const changed = buf.lastPct != null && (demo !== buf.demo || tel.trackId !== buf.trackId ||
    tel.sessionUid !== buf.uid || meta.driver !== buf.driver || meta.sessionId !== buf.panel);
  // Only the demo's known end-to-start transition is a real finish across UIDs.
  const replayEnd = demo && buf.demo && tel.trackId === buf.trackId && tel.sessionUid !== buf.uid &&
    buf.driver === meta.driver && buf.panel === meta.sessionId && lapNumber === 1 &&
    buf.lastLapNum > 1 && tel.lastLapTime > 0;
  const advanced = lapNumber === buf.lastLapNum + 1;
  const cleanNow = driverStatus === 1 || driverStatus === 4;
  const wasDirty = [0, 2, 3, -1].includes(buf.lastDriverStatus);
  const restarted = lapNumber < buf.lastLapNum || lapNumber > buf.lastLapNum + 1;
  let completed = null;
  // A flashback or reset can wrap the distance while lastLapTime still
  // describes the previous lap. The game sends the lap number with distance.
  const legacyFinish = lapNumber == null && tel.lastLapTime > 0;
  if (wrapped && (replayEnd || (!changed && (advanced || legacyFinish)))) {
    completed = finishLap(buf, tel, meta, laps);
  }
  if (changed || wrapped || restarted || advanced || (cleanNow && wasDirty && lapPct < 0.15)) {
    resetLap(buf, !changed && !restarted);
  } else if (lapPct < buf.lastPct && lapTime > 0 && lapTime < buf.lastLapTime - 0.5) {
    // A rewind within the same lap invalidates all future samples and
    // split times. Keep the start and flashback baseline for the new pass.
    for (const [key, sample] of buf.bins) {
      if (sample.dist > lapDistance) buf.bins.delete(key);
    }
    buf.miniIdx = miniIndexFor(lapPct, sector2Pct, sector3Pct);
    buf.miniBound.fill(null, buf.miniIdx + 1);
    buf.lastS1 = buf.lastS2 = 0;
  }
  buf.uid = tel.sessionUid;
  buf.trackId = tel.trackId;
  buf.demo = demo;
  buf.driver = meta.driver;
  buf.panel = meta.sessionId;
  if (typeof lapNumber === "number") buf.lastLapNum = lapNumber;
  if (typeof driverStatus === "number") buf.lastDriverStatus = driverStatus;
  // Driver aids + flashback/penalty baselines for the lap in progress. The aids
  // keep the MOST-assisted value seen (every scale here rises with assistance),
  // so a lap that switched traction control off halfway still reads as assisted.
  // The tallies are cumulative in the core; the lap's own count is the rise
  // from its first tick.
  {
    const now = { tc: tcAssist, abs: absAssist, steering: steeringAssist, braking: brakingAssist,
      gearbox: gearboxAssist, racingLine: racingLineAssist };
    if (Object.values(now).some((v) => typeof v === "number")) {
      if (!buf.aids) buf.aids = {};
      for (const k in now) {
        const v = now[k];
        if (typeof v === "number" && !(v <= (buf.aids[k] ?? -1))) buf.aids[k] = v;
      }
    }
    if (buf.fbStart == null && typeof flashbacks === "number") buf.fbStart = flashbacks;
    if (buf.penStart == null && typeof penalties === "number") buf.penStart = penalties;
  }

  // Taint the in-progress lap the moment the game tells us it isn't a real timed
  // lap — out-lap (3) / in-lap (2) / in garage (0) or any pit-lane activity. These
  // are dropped entirely. Sticky for the whole lap; cleared when the lap freezes.
  if (driverStatus === 0 || driverStatus === 2 || driverStatus === 3 ||
      (typeof pitStatus === "number" && pitStatus !== 0)) {
    buf.tainted = true;
  }
  // A game-invalidated flying lap (track limits / corner cut) is still fully timed —
  // keep it, but flag it so the UI can label it and the bests can exclude it. Sticky
  // for the whole lap; cleared alongside taint when the lap freezes.
  if (lapInvalid) buf.invalidated = true;

  buf.lastPct = lapPct;
  if (typeof lapTime === "number" && lapTime > 0) buf.lastLapTime = lapTime;
  // Stamp the running lap time as the car crosses each mini-sector boundary. The
  // index comes from the game's real sector boundaries (S2/S3 start fractions), each
  // sector split into MINI_PER_SECTOR equal slices. Stamp every boundary newly
  // passed this tick (≥2 only on a coarse stream).
  if (typeof lapTime === "number" && lapTime > 0) {
    const cur = miniIndexFor(lapPct, sector2Pct, sector3Pct);
    for (let k = buf.miniIdx + 1; k <= cur; k++) {
      if (buf.miniBound[k] == null) buf.miniBound[k] = lapTime;
    }
    if (cur > buf.miniIdx) buf.miniIdx = cur;
  }
  if (typeof sector1Time === "number" && sector1Time > 0) buf.lastS1 = sector1Time;
  if (typeof sector2Time === "number" && sector2Time > 0) buf.lastS2 = sector2Time;
  if (setup) buf.lastSetup = setup;
  // Tyre compound worn during the lap — captured live so the frozen lap records
  // the rubber it was actually set on (a wet/inter lap stays out of the dry PB).
  // Wear rides along on the same tag: it's the wear at the END of the lap (the
  // last tick before the line), which is what a stint review wants to read.
  if (typeof tyreVisual === "number" && tyreVisual >= 0) {
    const wear = (Array.isArray(tyreWear) && tyreWear.length === 4 && tyreWear.some(v => v > 0))
      ? tyreWear.map(v => Math.round(v * 10) / 10) : (buf.lastTyre?.wear ?? null);
    buf.lastTyre = { visual: tyreVisual, actual: tyreActual ?? -1, age: tyreAge ?? 0, ...(wear ? { wear } : {}) };
  }
  // Fuel. The tank level is a running total, so what a LAP burned is the level at
  // its first sample less the level at its last — fuelStart is cleared at every lap
  // boundary and re-armed here on the first tick of the new lap. Its lap fraction is
  // kept too: connecting (or switching to demo mode) mid-lap arms it halfway round,
  // and half a lap's burn reported as a lap's is worse than no figure at all.
  // The delta rides along as the game's own MFD figure (laps in hand vs what's left
  // to run), read at the flag like the tyre wear above.
  if (typeof fuelInTank === "number" && isFinite(fuelInTank) && fuelInTank > 0) {
    if (buf.fuelStart == null) buf.fuelStart = { kg: fuelInTank, pct: lapPct };
    buf.lastFuel = fuelInTank;
  }
  if (typeof fuelRemainingLaps === "number" && isFinite(fuelRemainingLaps)) {
    buf.lastFuelDelta = fuelRemainingLaps;
  }
  // The circuit's true length, stamped on each lap (the last sample is up to
  // 10 m short of the line, which matters when the online validator rebuilds a
  // lap time from the trace). The snapshot carries the game's own value
  // (`trackLength`, from the Session packet), so that is taken as-is. Only a
  // snapshot without it falls back to estimating distance ÷ lap fraction,
  // sampled in the back half of a lap where a small pct can't blow it up, and
  // accumulated across laps. Scoped to one circuit either way, so a value is
  // dropped the moment the track changes rather than stamped onto the next.
  if (buf.lapLenTrack !== trackName) { buf.lapLenTrack = trackName; buf.lapLenEst = 0; }
  if (trackLength > 0) buf.lapLenEst = trackLength;
  else if (typeof lapDistance === "number" && isFinite(lapDistance) && lapPct > 0.5) {
    const est = lapDistance / lapPct;
    if (isFinite(est) && est > buf.lapLenEst) buf.lapLenEst = est;
  }
  if (typeof lapDistance === "number" && isFinite(lapDistance)) {
    // x/z (world position) let a lap draw its OWN track-map outline on the Compare
    // screen; absent for laps recorded before motion data arrived → map falls back
    // to the shared session outline. Keys match buildTrackMapGeometry's expectation.
    const bin = { dist: lapDistance, throttle, brake, steer, speed, gear, ersMode, ersSpent: ersDeploy,
      boost: overtakeActive ? 1 : 0, aeroMode: activeAeroMode ?? 0 }; // 2026: boost deploy + active-aero wing mode per sample
    // The game's own lap clock at this sample. Costs one number a bin and removes
    // an entire class of error downstream: without it the Driving Lines view has to
    // RECONSTRUCT when the car was where, by integrating Δdistance ÷ speed across
    // 10 m bins. That integral runs ~1.9% long and — the part that shows — carries
    // roughly 10 ms of local noise, which is what makes the pace-sync ghost surge:
    // at Spa's 66 m/s, 10 ms is two thirds of a metre of phantom movement. Recorded
    // time has none of it. Laps without the field keep the derived curve, so this
    // only improves laps from here on (see buildLines in DrivingLinesView).
    if (typeof lapTime === "number" && isFinite(lapTime) && lapTime > 0) bin.t = lapTime;
    // Averaged tyre temps (°C) — surface + carcass worms on the Telemetry tab.
    // >0 guards both a missing field (NaN) and the all-zeros no-data case.
    const tSurf = avg4(tyreSurfaceTemps), tCarc = avg4(tyreInnerTemps);
    if (tSurf > 0) bin.tyreSurf = Math.round(tSurf);
    if (tCarc > 0) bin.tyreCarc = Math.round(tCarc);
    if (typeof worldX === "number" && typeof worldZ === "number" && isFinite(worldX) && isFinite(worldZ)) {
      bin.x = worldX; bin.z = worldZ;
      // Elevation, draped onto the track model for the T-cam (trackGeometry's
      // drapeElevation). Separately guarded because x/z come from the Motion
      // packet's position and y is the only one a lap can do without — a lap
      // recorded before this existed simply renders flat.
      if (typeof worldY === "number" && isFinite(worldY)) bin.y = worldY;
    }
    const binKey = Math.round(lapDistance / 10);
    // Front limit (front slip angle ÷ the angle at peak grip; 1 = at the limit),
    // the core's live read of the learned tyre curve. Kept as the bin's MAX, not
    // its last tick: the car sits in a 10 m bin for several ticks and the moment
    // the fronts went furthest past their grip is the one the coaching is about.
    // Null until the core's tyre learner is confident, and always on Android.
    // Not recorded in demo mode — the replay's tyre forces are synthesised from
    // g, so the index there describes nothing a driver did. A tick with no value
    // still carries the bin's earlier peak over, or overwriting the bin would
    // drop it.
    const lim = !demo && typeof frontLimit === "number" && isFinite(frontLimit)
      ? frontLimit : null;
    const prevLim = buf.bins.get(binKey)?.frontLimit;
    if (lim != null || typeof prevLim === "number") {
      bin.frontLimit = Math.round(Math.max(lim ?? -Infinity, prevLim ?? -Infinity) * 100) / 100;
    }
    buf.bins.set(binKey, bin);
  }
  return completed;
}
