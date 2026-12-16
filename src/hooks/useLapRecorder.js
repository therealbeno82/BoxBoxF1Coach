import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as lapStore from "../lib/lapStore.js";
import { createLapBuffer, recordSample, nextLapNumber } from "../lib/lapCapture.js";
import { createLapWrites, mergeLaps } from "../lib/lapWrites.js";
import { MINI_SECTORS } from "../lib/format.js";
import { subscribeTelemetry, getTelemetry } from "../lib/telemetryStore.js";

export function useLapRecorder(meta, revision) {
  const { driver, sessionId, trackName, sessionType } = meta;
  const metaRef = useRef(meta);
  metaRef.current = meta;
  const [storedLaps, setStoredLaps] = useState([]);
  const storedLapsRef = useRef(storedLaps);
  storedLapsRef.current = storedLaps;
  const [binVersion, setBinVersion] = useState(0);
  const bufRef = useRef(null);
  if (!bufRef.current) bufRef.current = createLapBuffer();
  const [readError, setReadError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [completedLap, setCompletedLap] = useState(null);
  const [, refresh] = useState(0);
  const [writes] = useState(() => createLapWrites(lapStore.putLap, () => refresh(n => n + 1)));
  const liveLapNumber = useMemo(() => nextLapNumber(storedLaps, { sessionId, trackName, sessionType }),
    [storedLaps, sessionId, trackName, sessionType]);

  // Forget only the previous view. A retry must keep laps recorded while the
  // database was unavailable, even if they have since finished saving.
  useLayoutEffect(() => {
    bufRef.current = createLapBuffer();
    setBinVersion(v => v + 1);
    setCompletedLap(null);
    setReadError(null);
    setStoredLaps(writes.unsaved().filter(l => l.meta.driver === driver));
  }, [driver, revision, writes]);

  useEffect(() => {
    if (!driver) return;
    let cancelled = false;
    lapStore.getLaps(driver).then(laps => {
      if (cancelled) return;
      setStoredLaps(prev => mergeLaps(laps, prev));
      setReadError(null);
    }).catch(() => {
      if (!cancelled) setReadError("Could not load lap history for " + driver + ". Results may be incomplete.");
    });
    return () => { cancelled = true; };
  }, [driver, revision, attempt]);

  useEffect(() => subscribeTelemetry(() => {
    if (!metaRef.current.driver) return;
    const buf = bufRef.current;
    const bins = buf.bins, size = bins.size;
    const lap = recordSample(buf, getTelemetry(), metaRef.current, storedLapsRef.current);
    if (bins !== buf.bins || size !== bins.size) setBinVersion(v => v + 1);
    if (!lap) return;
    setStoredLaps(prev => [...prev, lap]);
    setCompletedLap(lap);
    void writes.save(lap);
  }), [writes]);


  // Render-friendly snapshot of the in-progress lap, rebuilt only when the SET of
  // bins actually changes — the same distinction `pathVersion` makes for the track
  // outline, and for the same reason.
  //
  // This used to key on `tel.lapDistance`, which moves every telemetry tick, so a
  // Map of up to ~700 bins was spread and sorted 30x/s on every tab. The cost was
  // not the sort: the new array IDENTITY propagated into comparisonLap -> cs ->
  // TelemetryStudio's `compareSamples`, whose `scales`, `paths` and read-out memos
  // all key on it. That meant 18 buildPath calls (9 channels x main+ref), each
  // walking ~700 samples and concatenating a 10-20 kB path string, plus 18 fresh
  // SVG `d` attributes and a re-rasterise of six panels — 30 times a second, to
  // redraw a trace that gains a point roughly 5 times a second.
  //
  // Keyed on the bin count, the newest sample is up to one bin (10 m) stale in the
  // live view. That is the same trade recordedPath already makes.
  const currentLap = useMemo(() => ({
    samples: [...bufRef.current.bins.values()].sort((a, b) => a.dist - b.dist),
  }), [binVersion, storedLaps]);

  // Live mini-sector progress for the Live screen's S1/S2/S3 cards: each slice's
  // duration once the car has cleared it (null while ahead/un-driven), plus the slice
  // being driven now and the tyre worn — so the UI can colour past slices against the
  // per-mini PBs and pulse the current one.
  //
  // A function rather than a memo, because only the LIVE tab reads it: as a hub memo
  // keyed on lapPct/lapTime it put the hub back on the telemetry tick single-handed.
  // The Live tab's own telemetry boundary calls it once per tick instead (see
  // LiveTelemetry below), which is where that rate belongs. Stable identity, so it
  // can be handed out as a prop without defeating a memo downstream.
  const readLiveMini = useCallback(() => {
    const b = bufRef.current;
    const durations = [];
    for (let m = 0; m < MINI_SECTORS; m++) {
      const a = b.miniBound[m], c = b.miniBound[m + 1];
      durations.push((a != null && c != null && c > a) ? c - a : null);
    }
    const { lapTime } = getTelemetry();
    const driving = typeof lapTime === "number" && lapTime > 0;
    return { durations, current: driving ? b.miniIdx : -1, tyre: b.lastTyre };
  }, []);

  const deleteLap = useCallback(id => {
    writes.forget(id);
    setStoredLaps(prev => prev.filter(l => l.id !== id));
    lapStore.deleteLap(id);
  }, [writes]);

  const archiveSessionLaps = useCallback(() => {
    setStoredLaps(prev => prev.map(l => (l.archived ? l : { ...l, archived: true })));
    const d = metaRef.current.driver;
    writes.archive(d);
    if (d) lapStore.archiveLaps(d);
  }, [writes]);

  // Merge a loaded session's laps into memory so they show in the Session Laps
  // panel + Compare/Analytics. In-memory ONLY — not written to IndexedDB, so a
  // reviewed session never pollutes the driver's persisted history / PBs, and a
  // driver switch or restart clears it (the saved file is the durable copy). The
  // caller re-tags each lap with a fresh id + the active sessionId first.
  const loadSessionLaps = useCallback((laps) => {
    if (!Array.isArray(laps) || !laps.length) return;
    setStoredLaps(prev => [...prev, ...laps]);
  }, []);
  return { currentLap, readLiveMini, storedLaps, liveLapNumber, completedLap, deleteLap, archiveSessionLaps,
    loadSessionLaps, writes, readError, retryRead: () => setAttempt(n => n + 1) };
}
