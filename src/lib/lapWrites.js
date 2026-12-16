// Keep the lap itself until IndexedDB confirms the commit. This queue lives
// above the driver switch so a failed save can always be exported or retried.
export function createLapWrites(put, changed) {
  const queue = new Map();
  function save(lap) {
    const prior = queue.get(lap.id);
    if (prior?.pending) return prior.pending;
    const entry = { lap };
    queue.set(lap.id, entry);
    entry.pending = Promise.resolve().then(() => put(lap)).catch(() => false).then(ok => {
      if (queue.get(lap.id) !== entry) return;
      if (ok) queue.delete(lap.id);
      else entry.pending = null;
      changed();
    });
    changed();
    return entry.pending;
  }
  return {
    save,
    unsaved: () => Array.from(queue.values(), e => e.lap),
    entries: () => [...queue.values()],
    forget: id => { if (queue.delete(id)) changed(); },
    archive(driver) {
      for (const e of queue.values()) {
        if (e.lap.meta.driver === driver) e.lap = { ...e.lap, archived: true };
      }
      changed();
    },
    checkSaved(driver) {
      if ([...queue.values()].some(e => e.lap.meta.driver === driver)) {
        throw new Error("Save the outstanding laps for " + driver + " before changing or backing up this profile.");
      }
    },
  };
}

export function mergeLaps(saved, memory) {
  const byId = new Map(saved.map(lap => [lap.id, lap]));
  for (const lap of memory) byId.set(lap.id, lap);
  return [...byId.values()].sort((a,b) => (a.recordedAt || 0) - (b.recordedAt || 0));
}
