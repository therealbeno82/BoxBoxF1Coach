// ─── PROFILE BACKUP ───────────────────────────────────────────────────────────
// Export ONE driver's whole profile to a single .json file, and import it back —
// on this PC, a fresh install, or someone else's copy of the app. A "profile" is
// everything that makes a driver theirs:
//   • the roster entry — name, number, team, livery colour and per-driver prefs
//     (speed/temp units, coach voice, team skin)  [lives in localStorage]
//   • their profile photo (avatar)                [IndexedDB, keyed by name]
//   • every recorded lap, with its full telemetry samples  [IndexedDB]
//   • every saved circuit outline (track map)      [IndexedDB]
//   • every reference downloaded off a leaderboard  [IndexedDB]
//     — those are what make a race weekend work offline, so moving to a new PC
//     without them meant re-downloading before the first session.
//
// The OpenRouter API key is deliberately NOT included — it's a global app secret,
// not a per-driver value, and a profile file is meant to be portable/shareable.
//
// Lap ids are re-minted on import so bringing a profile in never clobbers an
// unrelated lap that happens to share an id (same trick parseSessionLaps relies
// on). Import supports two collision modes decided by the caller: bring the
// profile in under a new name (a copy), or overwrite an existing driver's data —
// the database replaces all four data sets in one transaction.

import * as lapStore from "./lapStore.js";
import { saveJson, fileSafe } from "./lapExport.js";
import { validateProfile, cleanTrace } from "./imports.js";
export { parseProfile as parseProfileFile } from "./imports.js";

const PROFILE_KIND = "boxbox-profile";
const PROFILE_VERSION = 1;

// Gather everything the driver `d` (a roster object { name, number, team, color,
// prefs }) owns into one payload and save it through the native Save dialog.
// Returns { laps, trackMaps } counts so the UI can report what was saved, or
// null if the user cancelled the dialog (nothing written).
export async function exportProfile(d) {
  const name = (d?.name || "").trim();
  if (!name) throw new Error("No active driver to export.");

  const { laps, avatar, trackMaps: maps, refTraces: refRows } = await lapStore.readProfile(name);
  const trackMaps = maps.map(({ slug, track, path, savedAt }) => ({ slug, track, path, savedAt }));
  const refTraces = refRows.map(({ boardId, entryId, displayName, lapTime, trace, savedAt }) =>
    ({ boardId, entryId, displayName, lapTime, trace, savedAt }));

  const payload = {
    kind: PROFILE_KIND,
    version: PROFILE_VERSION,
    exportedAt: new Date().toISOString(),
    // Roster identity + preferences (never the app's API key).
    driver: {
      name,
      number: d.number || "",
      team: d.team || "",
      color: d.color || null,
      prefs: d.prefs || null,
    },
    avatar: avatar || null, // downscaled data URL, or null
    laps,                   // full stored shape incl. samples
    trackMaps,              // [{ slug, track, path, savedAt }]
    refTraces,              // [{ boardId, entryId, displayName, lapTime, trace, savedAt }]
    counts: { laps: laps.length, trackMaps: trackMaps.length, refTraces: refTraces.length },
  };

  const dateTag = new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, filename-safe
  const fileName = `${fileSafe(name, "Driver")} - profile - ${dateTag}.json`;
  const saved = await saveJson(payload, fileName);
  return saved ? payload.counts : null;
}

// Also validate direct callers that did not go through the file picker.
export async function importProfile(payload, { name, overwrite = false, fallbackColor = null } = {}) {
  const { driver: src, laps, trackMaps, refTraces, avatar = null } = validateProfile(payload);
  const target = (name ?? src.name).trim();
  if (!target) throw new Error("No driver name to import under.");
  const driver = {
    name: target, number: (src.number || "").trim(), team: (src.team || "").trim(),
    color: src.color || fallbackColor, prefs: src.prefs || null,
  };
  const data = {
    avatar, trackMaps,
    laps: laps.map(lap => ({ ...cleanTrace(lap), id: "lap-" + crypto.randomUUID() })),
    refTraces: refTraces.map(row => ({ ...row, trace: cleanTrace(row.trace) })),
  };
  const changeId = await lapStore.replaceProfile(driver, data, overwrite);
  return { ...driver, avatar, changeId,
    counts: { laps: laps.length, trackMaps: trackMaps.length, refTraces: refTraces.length } };
}
