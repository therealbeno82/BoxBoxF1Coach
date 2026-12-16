// File boundaries share the same row contract. Validate the whole input
// before changing the selection, opening a write transaction or clamping values.
import { sanitizeTraceSamples } from "./traceSamples.js";

function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}
const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const named = v => typeof v === "string" && v.trim().length > 0;
function read(text) {
  try { return JSON.parse(text); }
  catch { throw new Error("The file is not valid JSON."); }
}
function version(data, label) {
  requireValid(object(data) && (data.version === undefined || data.version === 1),
    label + " has an unsupported format or version.");
}
function fields(row, names, type, who) {
  for (const key of names) {
    const value = row[key];
    requireValid(value == null || (type === "number" ? Number.isFinite(value) : typeof value === type),
      who + " has an invalid " + key + " field.");
  }
}
function count(declared, actual, label) {
  requireValid(declared === undefined || declared === actual, label + " count does not match the file.");
}
function numbers(values, label) {
  requireValid(values == null || (Array.isArray(values) && values.every(v => v == null || Number.isFinite(v))),
    label + " must be a list of numbers.");
}

const channels = ["speed", "gear", "throttle", "brake", "steer", "ersMode", "ersSpent", "t",
  "x", "y", "z", "boost", "aeroMode", "frontLimit", "tyreSurf", "tyreCarc"];
function checkTrace(trace, label, stored = false) {
  requireValid(object(trace) && (object(trace.meta) || (stored && trace.meta == null)), label + " has invalid metadata.");
  const { samples, meta = {} } = trace;
  requireValid(Array.isArray(samples) && samples.length >= 2, label + " needs at least two samples.");
  if (meta) {
    fields(meta, ["driver", "track", "trackSlug", "sessionType", "tyres"], "string", label);
    fields(meta, ["lapTime", "trackLengthM", "trackId"], "number", label);
    numbers(meta.sectors, label + " sectors");
    numbers(meta.sectorTimes, label + " sector times");
    count(meta.sampleCount, samples.length, label + " sample");
  }
  let last = -Infinity;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i], where = label + ", sample " + (i + 1);
    requireValid(object(s) && Number.isFinite(s.dist) && s.dist > last,
      where + " needs a finite distance greater than the previous distance.");
    last = s.dist;
    fields(s, channels, "number", where);
    requireValid(channels.some(key => Number.isFinite(s[key])), where + " has no telemetry readings.");
  }
}
function checkLap(lap, i) {
  const label = "Lap " + (i + 1);
  checkTrace(lap, label, true);
  requireValid(Number.isFinite(lap.lapTime) && lap.lapTime > 0, label + " has an invalid time.");
  fields(lap, ["lapNumber", "recordedAt"], "number", label);
  numbers(lap.sectorTimes, label + " sector times");
  numbers(lap.miniSectors, label + " mini sectors");
}
export function cleanTrace(trace) {
  return { ...trace, samples: sanitizeTraceSamples(trace.samples) };
}
export function parseTrace(text) {
  const data = read(text);
  version(data, "Trace");
  checkTrace(data, "Trace");
  return cleanTrace(data);
}
export function parseSession(text) {
  const data = read(text);
  version(data, "Session");
  requireValid(data.kind === "f1coach-session" && Array.isArray(data.laps) && data.laps.length,
    "Choose an F1 Coach session file containing laps.");
  count(data.lapCount, data.laps.length, "Lap");
  data.laps.forEach(checkLap);
  return data.laps.map(cleanTrace);
}

export function validateProfile(data) {
  version(data, "Profile");
  requireValid(data.kind === "boxbox-profile" && object(data.driver) && named(data.driver.name),
    "Choose an F1 Coach profile backup with a driver name.");
  const { driver, laps, trackMaps, refTraces = [], counts = {}, avatar } = data;
  fields(driver, ["number", "team", "color"], "string", "Driver");
  if (driver.prefs != null) {
    const p = driver.prefs;
    requireValid(object(p), "Invalid driver preferences.");
    fields(p, ["units", "tempUnits", "skin"], "string", "Driver");
    if (p.voicePrefs != null) {
      requireValid(object(p.voicePrefs), "Invalid voice preferences.");
      fields(p.voicePrefs, ["engine", "nativeVoice", "kokoroVoice", "voiceName"], "string", "Voice");
      fields(p.voicePrefs, ["rate", "pitch", "volume"], "number", "Voice");
    }
  }
  requireValid(avatar == null || (named(avatar) && avatar.startsWith("data:image/")), "Invalid driver photo.");
  requireValid(object(counts), "Invalid backup counts.");
  for (const [key, rows] of Object.entries({ laps, trackMaps, refTraces })) {
    requireValid(Array.isArray(rows), "Missing or invalid " + key + " list.");
    count(counts[key], rows.length, key);
  }
  laps.forEach(checkLap);
  const slugs = new Set();
  trackMaps.forEach((m, i) => {
    const label = "Track map " + (i + 1);
    requireValid(object(m) && named(m.slug) && !slugs.has(m.slug) && Array.isArray(m.path) && m.path.length,
      label + " is missing its circuit or path, or repeats a circuit.");
    slugs.add(m.slug);
    fields(m, ["track"], "string", label);
    m.path.forEach((p,j) => requireValid(object(p) && Number.isFinite(p.x) && Number.isFinite(p.z)
      && Number.isFinite(p.dist), label + ", point " + (j + 1) + " has invalid coordinates."));
  });
  const keys = new Set();
  refTraces.forEach((r, i) => {
    const label = "Reference " + (i + 1);
    requireValid(object(r) && named(r.boardId) && named(r.entryId), label + " is missing an ID.");
    const key = r.boardId + "::" + r.entryId;
    requireValid(!keys.has(key), label + " is duplicated.");
    keys.add(key);
    fields(r, ["lapTime", "savedAt"], "number", label);
    fields(r, ["displayName"], "string", label);
    version(r.trace, label);
    checkTrace(r.trace, label);
  });
  return { ...data, driver: { ...driver, name: driver.name.trim() }, refTraces };
}
export function parseProfile(text) {
  return validateProfile(read(text));
}
