import test from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import { demoLap } from "../helpers.mjs";
import * as store from "../../src/lib/lapStore.js";
import { importProfile } from "../../src/lib/profileBackup.js";

test("upgrade from v4 preserves existing profiles and supports recovery on overwrite", async () => {
  const driver = "Tester";
  const lap = demoLap(), avatar = "data:image/png;base64,AAAA";
  const map = { key:"Tester::singapore", driver, slug:"singapore", path:[{x:1,z:2,dist:1}] };
  const ref = { key:"Tester::race::1", driver, entryId:"1", boardId:"race", trace:lap };
  // Populate the published schema, including a track map without a driver index.
  await new Promise((resolve,reject) => {
    const request = indexedDB.open("f1coach", 4);
    request.onupgradeneeded = () => {
      const db = request.result;
      const laps = db.createObjectStore("laps", { keyPath:"id" });
      laps.createIndex("driver", "meta.driver");
      laps.put(lap);
      const refs = db.createObjectStore("reftraces", { keyPath:"key" });
      refs.createIndex("driver", "driver");
      refs.put(ref);
      db.createObjectStore("avatars", { keyPath:"driver" }).put({driver, dataUrl:avatar});
      db.createObjectStore("trackmaps", { keyPath:"key" }).put(map);
    };
    request.onsuccess = () => { request.result.close(); resolve(); };
    request.onerror = () => reject(request.error);
  });
  const data = { laps:[lap], avatar, trackMaps:[map], refTraces:[ref] };
  assert.deepEqual(await store.readProfile(driver), data);
  assert.deepEqual(await store.pendingChanges(), []);

  const updated = { name:driver, number:"5", team:"Team", color:"#004488", prefs:{units:"mph",voicePrefs:{rate:1.2}} };
  const profile = { ...data, driver:updated, kind:"boxbox-profile", version:1 };
  await assert.rejects(importProfile(profile), /already has saved data/);
  await assert.rejects(importProfile({...profile, laps:[{...lap, samples:[null,{}]}]}, {overwrite:true}), /sample 1/);
  assert.deepEqual(await store.readProfile(driver), data);
  assert.deepEqual(await store.pendingChanges(), []);

  await importProfile(profile, {overwrite:true});
  const roster = [{name:driver, prefs:{units:"km/h"}}];
  const restored = store.applyChanges(roster, driver, await store.pendingChanges());
  assert.deepEqual(restored, {drivers:[updated], activeDriver:driver});
  assert.deepEqual(store.applyChanges(restored.drivers, driver, await store.pendingChanges()), restored);
});
