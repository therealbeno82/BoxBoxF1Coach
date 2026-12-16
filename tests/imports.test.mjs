import test from "node:test";
import assert from "node:assert/strict";
import { demoLap } from "./helpers.mjs";
import { parseTrace, parseSession, parseProfile } from "../src/lib/imports.js";

const lap = demoLap();
const profile = {kind:"boxbox-profile",version:1,driver:{name:"Tester"},laps:[lap],trackMaps:[],counts:{laps:1,trackMaps:0}};
const session = {kind:"f1coach-session",version:1,lapCount:1,laps:[lap]};
test("all file readers reject broken rows with a location before changing selection",()=>{
  for(const row of [null,{}, {dist:"10"},{dist:0,speed:100},{dist:lap.samples[3].dist,speed:100}]){
    const samples=lap.samples.slice();
    samples[4]=row;
    const bad={...lap,samples};
    assert.throws(()=>parseTrace(JSON.stringify(bad)),/sample 5/i);
    assert.throws(()=>parseSession(JSON.stringify({...session,laps:[bad]})),/lap 1.*sample 5/i);
    assert.throws(()=>parseProfile(JSON.stringify({...profile,laps:[bad]})),/lap 1.*sample 5/i);
  }
});
test("accept legacy profiles, sessions and pedal-free references",()=>{
  assert.equal(parseProfile(JSON.stringify(profile)).laps.length,1);
  assert.equal(parseSession(JSON.stringify({...session,version:undefined}))[0].lapTime,lap.lapTime);
  const samples=lap.samples.map(({dist,speed,ersMode})=>({dist,speed,ersMode}));
  assert.deepEqual(parseTrace(JSON.stringify({meta:{},samples})).samples,samples);
});
test("reject incomplete or unknown backups and mismatched session counts",()=>{
  for (const changed of [{version:20},{driver:{name:"  "}},{laps:undefined},{laps:[]},
      {driver:{name:"A",number:{} }},{trackMaps:[{}]},{refTraces:[{}]}]){
    assert.throws(()=>parseProfile(JSON.stringify({...profile,...changed})));
  }
  assert.throws(()=>parseSession(JSON.stringify({...session,lapCount:2})));
  assert.throws(()=>parseTrace(JSON.stringify({meta:{},samples:"bad"})));
});
