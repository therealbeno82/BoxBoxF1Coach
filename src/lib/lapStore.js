// ─── LAP STORE ──────────────────────────────────────────────────────────────
// Per-driver persistence of completed laps in IndexedDB, so a driver's history
// and stats survive closing the app (the in-memory recorder only kept the
// current session). Laps keep the exact shape the recorder froze — { id,
// lapNumber, recordedAt, lapTime, sectorTimes, source, meta, setup, samples } —
// with meta.driver naming the owner, so Compare / lapEvidence / lapHistory and
// the new dashboard all read the same records unchanged.
//
// IndexedDB (not localStorage) because a lap carries its full telemetry sample
// array (~tens of KB); a busy driver's history blows past localStorage's ~5 MB
// string quota but is comfortable in IndexedDB. Native API — no new deps.
//
// The same DB also holds driver avatars (the `avatars` store, keyed by driver
// name) — a downscaled photo data URL is a few KB, too bulky for the localStorage
// roster but trivial here, and it keeps a driver's picture beside their laps.

const DB_NAME = "f1coach";
const DB_VERSION = 5;
const CHANGES = "profileChanges";
const STORE = "laps";
const AVATAR_STORE = "avatars";
const TRACKMAP_STORE = "trackmaps";
const REFTRACE_STORE = "reftraces";

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    // Set once the open has been abandoned as blocked. The request stays live
    // after that rejection, so when the other connection finally closes it still
    // fires onsuccess — and resolve() is a no-op on a settled promise, which
    // would leave that IDBDatabase open with no owner, blocking the NEXT
    // version change. Close it instead.
    let abandoned = false;
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "id" });
        // Query laps by their owning driver (meta.driver).
        store.createIndex("driver", "meta.driver", { unique: false });
      }
      // v2: per-driver avatar photos, keyed by driver name.
      if (!db.objectStoreNames.contains(AVATAR_STORE)) {
        db.createObjectStore(AVATAR_STORE, { keyPath: "driver" });
      }
      // v3: per-driver, per-track saved circuit outlines, keyed by "<driver>::<slug>".
      if (!db.objectStoreNames.contains(TRACKMAP_STORE)) {
        db.createObjectStore(TRACKMAP_STORE, { keyPath: "key" });
      }
      const maps = req.transaction.objectStore(TRACKMAP_STORE);
      if (!maps.indexNames.contains("driver")) maps.createIndex("driver", "driver");
      if (!db.objectStoreNames.contains(CHANGES)) {
        db.createObjectStore(CHANGES, { keyPath: "id", autoIncrement: true });
      }
      // v4: reference traces downloaded from the online leaderboard, keyed by
      // "<driver>::<boardId>::<entryId>". Each version is a pure ADDITION — every
      // branch here is guarded by a contains() check, so upgrading from any
      // earlier version just creates whatever is missing and touches nothing
      // that already holds data. Don't rewrite this into an oldVersion ladder.
      if (!db.objectStoreNames.contains(REFTRACE_STORE)) {
        const store = db.createObjectStore(REFTRACE_STORE, { keyPath: "key" });
        store.createIndex("driver", "driver", { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      if (abandoned) { try { db.close(); } catch { /* already closed */ } return; }
      // Yield to a newer version rather than blocking it. Without this, this
      // connection holds the old version open forever and a second window (or an
      // Android WebView beside a dev server on the same origin) deadlocks across
      // a DB_VERSION bump: their open fires onblocked, ours never closes, and the
      // retry below just re-rejects.
      db.onversionchange = () => { try { db.close(); } catch { /* already closed */ } dbPromise = null; };
      // The browser can also close the connection out from under us (storage
      // pressure, the user clearing site data). Drop the cached promise so the
      // next call re-opens instead of every later write failing silently on a
      // dead handle.
      db.onclose = () => { dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    // Another connection holding an older version blocks the upgrade, and the
    // spec fires ONLY this event — neither success nor error — so without it the
    // promise never settles and every read/write in the app awaits forever.
    // Reject so the rejected-promise reset below lets a later call retry.
    req.onblocked = () => {
      abandoned = true;
      reject(new Error("IndexedDB upgrade blocked by another window"));
    };
  });
  // Don't cache a rejected promise — let a later call retry the open.
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

function tx(db, mode) {
  return db.transaction(STORE, mode).objectStore(STORE);
}

function avatarTx(db, mode) {
  return db.transaction(AVATAR_STORE, mode).objectStore(AVATAR_STORE);
}

function trackMapTx(db, mode) {
  return db.transaction(TRACKMAP_STORE, mode).objectStore(TRACKMAP_STORE);
}

function refTraceTx(db, mode) {
  return db.transaction(REFTRACE_STORE, mode).objectStore(REFTRACE_STORE);
}

// A failed read must never be reported as a driver with no history.
export async function getLaps(driver) {
  if (!driver) return [];
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, "readonly");
    const req = t.objectStore(STORE).index("driver").getAll(driver);
    t.oncomplete = () => resolve(req.result.sort(byDate));
    t.onabort = () => reject(t.error || new Error("Lap history read failed."));
  });
}

const byDate = (a, b) => (a.recordedAt || 0) - (b.recordedAt || 0);

// Persist (or overwrite) a single lap. meta.driver must already name the owner.
// Resolves true once the write has COMMITTED, false if it didn't — best-effort
// either way (the caller keeps the lap in memory), but a caller that reports
// what it saved can now tell.
export async function putLap(lap) {
  if (!lap?.id || !lap?.meta?.driver) return false;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, "readwrite");
      t.objectStore(STORE).put(lap);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function deleteLap(id) {
  if (!id) return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const req = tx(db, "readwrite").delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch { /* ignore */ }
}

// Delete every lap owned by `driver` (used when a driver is removed).
export async function clearLaps(driver) {
  if (!driver) return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const store = tx(db, "readwrite");
      const idxReq = store.index("driver").getAllKeys(driver);
      idxReq.onsuccess = () => {
        const keys = idxReq.result || [];
        for (const k of keys) store.delete(k);
      };
      idxReq.onerror = () => reject(idxReq.error);
      // Resolve on the transaction, not the getAllKeys callback — the deletes are
      // still in flight when onsuccess fires; oncomplete means every write landed.
      store.transaction.oncomplete = () => resolve();
      store.transaction.onerror = () => reject(store.transaction.error);
    });
  } catch { /* ignore */ }
}

// Mark every lap owned by `driver` as archived — this is what "Reset Session Laps"
// does. Archived laps are HIDDEN from the live Session-Laps / Analytics views but
// stay in the DB (and in every history, trends and dashboard query, which read all
// laps) so coaching insights still see them. Unlike the old reset — which only
// minted a fresh sessionId and so resurrected the laps on the next launch — this
// flag is persisted, so a cleared panel stays cleared across restarts.
export async function archiveLaps(driver) {
  if (!driver) return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const store = tx(db, "readwrite");
      const req = store.index("driver").openCursor(driver);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;                 // exhausted; the transaction settles below
        const rec = cursor.value;
        if (rec && !rec.archived) { rec.archived = true; cursor.update(rec); }
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
      // Resolve on the TRANSACTION, same as clearLaps above: the cursor being
      // exhausted only means every update was queued. Each update rewrites a
      // whole lap record including its sample array, so a quota failure here
      // aborts the transaction and rolls every archive back — resolving on the
      // cursor reported success for writes that then vanished, and the panel
      // repopulated on the next launch, which is the exact bug the persisted
      // flag was added to fix.
      store.transaction.oncomplete = () => resolve();
      store.transaction.onerror = () => reject(store.transaction.error);
      store.transaction.onabort = () => reject(store.transaction.error);
    });
  } catch { /* ignore */ }
}

// ─── AVATARS ──────────────────────────────────────────────────────────────
// A driver's profile photo as a downscaled data URL (see lib/avatarImage.js).
// Best-effort like the lap helpers: a storage hiccup degrades to "no photo",
// never a crash, so the UI falls back to the initials tile.

// Resolve the stored data URL for `driver`, or null if none / on failure.
export async function getAvatar(driver) {
  if (!driver) return null;
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const req = avatarTx(db, "readonly").get(driver);
      req.onsuccess = () => resolve(req.result?.dataUrl || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

// Save (or overwrite) `driver`'s avatar.
export async function putAvatar(driver, dataUrl) {
  if (!driver || !dataUrl) return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const req = avatarTx(db, "readwrite").put({ driver, dataUrl });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch { /* best-effort */ }
}

export async function deleteAvatar(driver) {
  if (!driver) return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const req = avatarTx(db, "readwrite").delete(driver);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch { /* ignore */ }
}

// ─── TRACK MAPS ─────────────────────────────────────────────────────────────
// A driver's saved circuit outline for one track — the live world-position path
// (an array of { dist, pct, x, z, y? } bins) captured the first time they drove a
// clean lap there, then refreshed on each later clean lap. Stored so the Live map
// can draw the full circuit the moment a known track loads, instead of redrawing
// it lap-by-lap. Keyed by "<driver>::<slug>" so each profile keeps its own map.
// Best-effort like the lap/avatar helpers: failures degrade to "no saved map".

function trackMapKey(driver, slug) {
  return `${driver}::${slug}`;
}

// Resolve the saved outline path for `driver` on `slug`, or null if none / on failure.
export async function getTrackMap(driver, slug) {
  if (!driver || !slug) return null;
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const req = trackMapTx(db, "readonly").get(trackMapKey(driver, slug));
      req.onsuccess = () => resolve(req.result?.path || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

// Save (or overwrite) the outline for `driver` on `slug`.
export async function putTrackMap(driver, slug, track, path) {
  if (!driver || !slug || !path?.length) return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const req = trackMapTx(db, "readwrite").put({
        key: trackMapKey(driver, slug), driver, slug, track, path, savedAt: Date.now(),
      });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch { /* best-effort */ }
}

// Delete a removed driver’s saved outlines.
export async function clearTrackMaps(driver) {
  if (!driver) return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const store = trackMapTx(db, "readwrite");
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return; // resolve on transaction complete, not here
        if (cursor.value?.driver === driver) cursor.delete();
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
      store.transaction.oncomplete = () => resolve();
      store.transaction.onerror = () => reject(store.transaction.error);
    });
  } catch { /* ignore */ }
}

// ─── REFERENCE TRACES ───────────────────────────────────────────────────────
// Reference laps pulled off the online leaderboard. These are persisted, unlike
// traces loaded from a file, for one reason: the app has to work with no network
// (see CLAUDE.md). A reference downloaded on Tuesday must still be there for
// Saturday's offline race weekend — and since the reference is what the corner
// calls and the whole debrief are measured against, losing it on relaunch would
// mean re-downloading before every session.
//
// A row is { key, driver, boardId, entryId, displayName, lapTime, trace, savedAt }
// where `trace` is the { meta, tyre, samples } object the reference pipeline
// already consumes. Keyed by "<driver>::<boardId>::<entryId>" so each profile
// keeps its own set, matching the trackmaps convention.
//
// Capped per driver — see MAX_REF_TRACES. A trace is ~80 KB, and a driver who
// browses a lot of boards would otherwise accumulate them without limit.

const MAX_REF_TRACES = 20;

function refTraceKey(driver, boardId, entryId) {
  return `${driver}::${boardId}::${entryId}`;
}

// Every saved reference trace owned by `driver`, newest first. Resolves to []
// on any failure, like the other readers.
export async function getRefTraces(driver) {
  if (!driver) return [];
  try {
    const db = await openDb();
    const rows = await new Promise((resolve, reject) => {
      const req = refTraceTx(db, "readonly").index("driver").getAll(driver);
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    return rows.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  } catch {
    return [];
  }
}

// Save (or overwrite) one downloaded reference, evicting the driver's oldest
// once they're over the cap.
export async function putRefTrace(driver, { boardId, entryId, displayName, lapTime, trace }) {
  if (!driver || !boardId || !entryId || !trace) return null;
  const key = refTraceKey(driver, boardId, entryId);
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const req = refTraceTx(db, "readwrite").put({
        key, driver, boardId, entryId, displayName, lapTime, trace, savedAt: Date.now(),
      });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
    const all = await getRefTraces(driver);          // already newest-first
    for (const stale of all.slice(MAX_REF_TRACES)) await deleteRefTrace(stale.key);
    return key;
  } catch {
    return null;
  }
}

export async function deleteRefTrace(key) {
  if (!key) return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const req = refTraceTx(db, "readwrite").delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch { /* ignore */ }
}

// Drop every saved reference owned by `driver` — used when a profile import
// replaces an existing driver, matching clearTrackMaps.
export async function clearRefTraces(driver) {
  if (!driver) return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const store = refTraceTx(db, "readwrite");
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return; // resolve on transaction complete, not here
        if (cursor.value?.driver === driver) cursor.delete();
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
      store.transaction.oncomplete = () => resolve();
      store.transaction.onerror = () => reject(store.transaction.error);
    });
  } catch { /* ignore */ }
}

// A profile read is one consistent snapshot. A replacement or rename reads
// and changes all four stores in the same transaction. Request success alone
// isn't a commit, and synchronous exceptions must explicitly abort queued work.
const PROFILE_STORES = [STORE, AVATAR_STORE, TRACKMAP_STORE, REFTRACE_STORE];
async function profileTransaction(owner, change) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = change ? db.transaction([...PROFILE_STORES, CHANGES], "readwrite")
                     : db.transaction(PROFILE_STORES, "readonly");
    const laps = t.objectStore(STORE), avatars = t.objectStore(AVATAR_STORE);
    const maps = t.objectStore(TRACKMAP_STORE), refs = t.objectStore(REFTRACE_STORE);
    const keysOnly = !!change?.replacement;
    const target = change?.driver.name;
    const incoming = change && { from: change.replacement ? null : owner, driver: change.driver };
    let result, failure;
    t.onabort = () => reject(failure || t.error || new Error("Profile transaction aborted."));
    t.oncomplete = () => resolve(result);
    const abort = error => {
      failure = error;
      try { t.abort(); } catch { /* transaction already aborted */ }
    };
    const rows = store => keysOnly ? store.index("driver").getAllKeys(owner) : store.index("driver").getAll(owner);
    try {
      const l = rows(laps), m = rows(maps), r = rows(refs), a = avatars.get(owner);
      const destination = change && target !== owner ? [
        laps.index("driver").count(target), maps.index("driver").count(target),
        refs.index("driver").count(target), avatars.count(target),
      ] : [];
      // Requests run in queue order. Issue every write synchronously in the
      // final read callback while the transaction is still active.
      (destination.at(-1) || a).onsuccess = () => {
        try {
          const existing = { laps: l.result, trackMaps: m.result, refTraces: r.result, avatar: a.result?.dataUrl ?? null };
          if (!change) {
            existing.laps.sort(byDate);
            existing.refTraces.sort((x,y) => (y.savedAt || 0) - (x.savedAt || 0));
            result = existing;
            return;
          }
          if (destination.some(req => req.result) || (keysOnly && !change.overwrite &&
              (l.result.length || m.result.length || r.result.length || a.result))) {
            throw new Error("That name already has saved data. Choose another name or explicitly overwrite it.");
          }
          const data = change.replacement || existing;
          const avatar = change.avatar === undefined ? data.avatar : change.avatar;
          if (keysOnly) for (const id of l.result) laps.delete(id);
          for (const row of m.result) maps.delete(keysOnly ? row : row.key);
          for (const row of r.result) refs.delete(keysOnly ? row : row.key);
          avatars.delete(owner);
          for (const lap of data.laps) laps.put({ ...lap, meta: { ...lap.meta, driver: target } });
          if (avatar) avatars.put({ driver: target, dataUrl: avatar });
          for (const row of data.trackMaps) maps.put({ ...row, driver: target,
            key: trackMapKey(target, row.slug), savedAt: row.savedAt ?? Date.now() });
          for (const row of data.refTraces) refs.put({ ...row, driver: target,
            key: refTraceKey(target, row.boardId, row.entryId), savedAt: row.savedAt ?? Date.now() });
          const journal = t.objectStore(CHANGES).put(incoming);
          journal.onsuccess = () => { result = journal.result; };
        } catch (error) { abort(error); }
      };
    } catch (error) { abort(error); }
  });
}

export function readProfile(name) {
  return profileTransaction(name);
}
export function replaceProfile(driver, replacement, overwrite) {
  return profileTransaction(driver.name, { driver, replacement, overwrite });
}
export function renameDriver(oldName, driver, avatar) {
  if (!oldName || !driver?.name || oldName === driver.name) throw new Error("Invalid driver rename.");
  return profileTransaction(oldName, { driver, avatar });
}

// localStorage and IndexedDB cannot share a transaction. Replay unacknowledged
// roster edits before selecting the driver, including after a crash or quota
// error. An acknowledgement cannot discard a newer, concurrent change.
export async function pendingChanges() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(CHANGES, "readonly");
    const rows = t.objectStore(CHANGES).getAll();
    t.oncomplete = () => resolve(rows.result);
    t.onabort = () => reject(t.error || new Error("Could not read pending profile updates."));
  });
}

export function applyChanges(drivers, activeDriver, changes) {
  for (const { from, driver } of changes) {
    const index = drivers.findIndex(d => d.name === (from || driver.name));
    drivers = drivers.filter(d => d.name !== driver.name && d.name !== from);
    drivers.splice(index < 0 ? drivers.length : index, 0, driver);
    if (!from || activeDriver === from) activeDriver = driver.name;
  }
  return { drivers, activeDriver };
}

export async function saveRoster(drivers, activeDriver, through, storage = localStorage) {
  storage.setItem("f1coach.drivers", JSON.stringify(drivers));
  if (activeDriver) storage.setItem("f1coach.activeDriver", activeDriver);
  if (!through) return;
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const t = db.transaction(CHANGES, "readwrite");
    t.objectStore(CHANGES).delete(IDBKeyRange.upperBound(through));
    t.oncomplete = () => resolve();
    t.onabort = () => reject(t.error || new Error("Could not acknowledge saved profile."));
  });
}
