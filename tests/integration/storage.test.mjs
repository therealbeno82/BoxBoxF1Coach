import test from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import { IDBObjectStore } from "fake-indexeddb";
import { demoLap } from "../helpers.mjs";
import * as store from "../../src/lib/lapStore.js";
import { importProfile } from "../../src/lib/profileBackup.js";
import { createLapWrites } from "../../src/lib/lapWrites.js";

const payload={kind:"boxbox-profile",version:1,driver:{name:"Tester",prefs:{units:"mph"}},
  laps:[demoLap()],avatar:"data:image/png;base64,AAAA",
  trackMaps:[{slug:"singapore",track:"Singapore",path:[{x:1,z:2,dist:1}]}],
  refTraces:[{boardId:"board",entryId:"ref",trace:demoLap()}]};
async function abortStore(name, operation) {
  const original=IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put=function(...args){
    if(this.name===name){this.transaction.abort();throw new Error("Simulated quota failure");}
    return original.apply(this,args);
  };
  try{ await assert.rejects(operation); }finally{ IDBObjectStore.prototype.put=original; }
}
test("abort at any store leaves the original profile intact, including a rename",async()=>{
  const entry=await importProfile(payload);
  const original=await store.readProfile("Tester");
  assert.equal(original.laps.length,1);
  assert.notEqual(original.laps[0].id,payload.laps[0].id);
  assert.equal(original.avatar,payload.avatar);
  assert.equal(original.refTraces.length,1);
  assert.equal(original.trackMaps.length,1);
  assert.equal(entry.prefs.units,"mph");
  for(const name of ["laps","avatars","trackmaps","reftraces","profileChanges"]){
    await abortStore(name,()=>importProfile({...payload,laps:[demoLap(4)]},{overwrite:true}));
    assert.deepEqual(await store.readProfile("Tester"),original);
  }
  await abortStore("reftraces",()=>store.renameDriver("Tester",{name:"Other"}));
  assert.deepEqual(await store.readProfile("Tester"),original);
  await store.renameDriver("Tester",{name:"Other"});
  const moved=await store.readProfile("Other");
  assert.equal(moved.laps[0].meta.driver,"Other");
  assert.equal(moved.laps[0].id,original.laps[0].id);
  assert.equal(moved.trackMaps.length,1);
  assert.equal(moved.refTraces.length,1);
  assert.equal(moved.avatar,original.avatar);
  assert.equal((await store.readProfile("Tester")).laps.length,0);
  await importProfile({...payload,laps:[],trackMaps:[],refTraces:[],avatar:null},{name:"Other",overwrite:true});
  assert.deepEqual(await store.readProfile("Other"),{laps:[],trackMaps:[],refTraces:[],avatar:null});
});
test("failed lap writes survive a driver switch and retry with the original ID",async()=>{
  let fail=true;
  const writes=createLapWrites(lap=>fail?Promise.resolve(false):store.putLap(lap),()=>{});
  const lap=demoLap(6);
  await writes.save(lap);
  assert.deepEqual(writes.unsaved(),[lap]);
  fail=false;
  await writes.save(lap);
  assert.deepEqual(writes.unsaved(),[]);
  assert.deepEqual(await store.getLaps("Tester"),[lap]);
});

test("quota failure after commit leaves roster and preferences recoverable", async () => {
  const {changeId} = await importProfile(payload, {name: "Copy"});
  const data = await store.readProfile("Copy");
  assert.equal(data.laps[0].meta.driver, "Copy");
  assert.equal(data.refTraces[0].trace.meta.driver, "Tester");
  assert.equal(data.trackMaps[0].driver, "Copy");
  assert.equal(data.avatar, payload.avatar);
  const broken = {setItem() { throw new Error("quota"); }};
  await assert.rejects(store.saveRoster([], "Copy", changeId, broken), /quota/);
  const pending = await store.pendingChanges();
  const recovered = store.applyChanges([{name:"Existing"}], "Existing", pending);
  assert.equal(recovered.activeDriver, "Copy");
  assert.equal(recovered.drivers.find(d => d.name === "Copy").prefs.units, "mph");
  const nextId = await store.renameDriver("Copy", {name:"Renamed",prefs:payload.driver.prefs}, null);
  const mock = new Map();
  const storage = {setItem:(key, value) => mock.set(key, value)};
  await store.saveRoster(recovered.drivers, "Copy", changeId, storage);
  const later = await store.pendingChanges();
  assert.deepEqual(later.map(c => c.id), [nextId]);
  const again = store.applyChanges(JSON.parse(mock.get("f1coach.drivers")), "Copy", later);
  assert.equal(again.activeDriver, "Renamed");
  assert.equal((await store.readProfile("Renamed")).avatar, null);
  await store.saveRoster(again.drivers, again.activeDriver, nextId, storage);
  assert.deepEqual(await store.pendingChanges(), []);
});

test("history and backup reads reject on abort, while the retry commits only one lap", async () => {
  const original = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function(...args) {
    if (this.name === "avatars") this.transaction.abort();
    return original.apply(this, args);
  };
  try { await assert.rejects(store.readProfile("Tester")); }
  finally { IDBObjectStore.prototype.get = original; }
  const originalIndex = IDBObjectStore.prototype.index;
  IDBObjectStore.prototype.index = function(...args) {
    if (this.name === "laps") this.transaction.abort();
    return originalIndex.apply(this, args);
  };
  try { await assert.rejects(store.getLaps("Tester")); }
  finally { IDBObjectStore.prototype.index = originalIndex; }
  const lap = demoLap(8);
  const writes = createLapWrites(store.putLap, () => {});
  await abortStore("laps", async () => {
    await writes.save(lap);
    writes.checkSaved("Tester");
  });
  assert.deepEqual(writes.unsaved(), [lap]);
  await Promise.all([writes.save(lap), writes.save(lap)]);
  assert.deepEqual(writes.unsaved(), []);
  assert.equal((await store.getLaps("Tester")).filter(l => l.id === lap.id).length, 1);
});
