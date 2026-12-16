import test from "node:test";
import assert from "node:assert/strict";
import { demoLap, demoSession } from "./helpers.mjs";
import { createLapBuffer, recordSample, nextLapNumber } from "../src/lib/lapCapture.js";

const demo = demoSession();
const meta = { driver: "Tester", trackName: demo.track, trackId: demo.trackId,
  sessionType: "Race", sessionId: "panel", demoMode: false };
function snapshot(l, s, extra = {}) {
  return { ...s, lapDistance: s.dist, lapPct: s.dist / demo.trackLength, lapNumber: l.lapNumber,
    lapTime: s.t, lastLapTime: 0, driverStatus: 1, pitStatus: 0, trackLength: demo.trackLength,
    trackId: demo.trackId, sessionUid: "15", demo: false, ...extra };
}
function drive(buf, lap, extra = {}, until = 1) {
  for (const s of lap.samples) {
    if (s.dist / demo.trackLength > until) break;
    assert.equal(recordSample(buf, snapshot(lap, s, extra), meta), null);
  }
}
const lap = demoLap(3);
const next = snapshot(demoLap(4), demoLap(4).samples[0], { lastLapTime: lap.lapTime });
test("restart, reset, track or source change discards the partial lap before checking wrap", () => {
  for (const change of [{sessionUid:"16"}, {trackId:2}, {demo:true}, {lapNumber:1},
                         {sessionUid:"0",trackLength:0,trackId:-1,lapNumber:0}]) {
    const buf = createLapBuffer();
    drive(buf,lap,{},0.91);
    assert.equal(recordSample(buf,{...next, ...change, lastLapTime:0},meta),null);
    assert.equal(buf.bins.size,1);
  }
});
test("a mid-lap join, late reset, grid start and pit exit cannot set a best", () => {
  for (const one of [0.25,0.95]) {
    const buf = createLapBuffer();
    drive(buf,{...lap,samples:lap.samples.filter(p=>p.dist>one*demo.trackLength)});
    assert.equal(recordSample(buf,next,meta),null);
  }
  const buf=createLapBuffer();
  drive(buf,lap,{},0.91);
  assert.equal(recordSample(buf,{...next,lapNumber:4,lastLapTime:0},meta),null);
  drive(buf,lap,{pitStatus:1});
  assert.equal(recordSample(buf,next,meta),null);
});
test("captures a genuine finish after a few missing frames and preserves flashback count", () => {
  const buf=createLapBuffer();
  drive(buf,lap,{flashbacks:2},0.994);
  const saved=recordSample(buf,{...next,flashbacks:3},meta);
  assert.equal(saved.lapTime,lap.lapTime);
  assert.equal(saved.flashbacks,1);
  assert.equal(saved.source,"live");
});
test("the demo loop captures every lap including the 25th without leaking into live", () => {
  const buf=createLapBuffer(), saved=[];
  for(let i=0;i<=demo.laps.length;i++){
    const l=demoLap(i%demo.laps.length);
    for(const s of l.samples){
      const result=recordSample(buf,snapshot(l,s,{demo:true,sessionUid:i===25?"16":"15",
        lastLapTime:demo.laps[i-1]?.lapTime||0}),{...meta,demoMode:true});
      if(result) saved.push(result);
    }
  }
  assert.deepEqual(saved.map(l=>l.lapTime),demo.laps.map(l=>l.lapTime));
  assert.ok(saved.every(l=>l.source==="demo"));
  assert.equal(recordSample(buf,next,meta),null);
});
test("live and saved numbering use the same track, panel and session type", () => {
  const laps=[{lapNumber:5,meta:{track:demo.track,sessionId:"panel",sessionType:"Qualifying"}}];
  assert.equal(nextLapNumber(laps,meta),1);
  assert.equal(nextLapNumber(laps,{...meta,sessionType:"Qualifying"}),6);
});

test("same-lap rewind cannot turn a stale official time into a finish", () => {
  const buf = createLapBuffer();
  drive(buf, lap, {lastLapTime:88});
  assert.equal(recordSample(buf, {...next, lapNumber:lap.lapNumber, lastLapTime:88}, meta), null);
  assert.equal(buf.bins.size, 1);
});

test("a flashback drops future bins but preserves a genuine first flying lap", () => {
  const buf = createLapBuffer();
  drive(buf,lap,{flashbacks:1},0.8);
  const rest = lap.samples.filter(s => s.dist > 0.48 * demo.trackLength);
  recordSample(buf, snapshot(lap, rest[0], {flashbacks:2}), meta);
  assert.ok([...buf.bins.values()].every(s => s.dist <= rest[0].dist));
  drive(buf, {...lap,samples:rest}, {flashbacks:2});
  const finished = recordSample(buf, {...next,lastLapTime:0,flashbacks:2}, meta);
  assert.equal(finished.flashbacks, 1);
  assert.equal(finished.lapTime, lap.samples.at(-1).t);
});
