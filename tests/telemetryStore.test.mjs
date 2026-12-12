// The telemetry store is the one module every per-tick consumer goes through, and
// it holds two things that are easy to break without noticing: the fan-out's
// error isolation, and the identity slice's object identity. Neither shows up in
// the UI until a session is already going wrong, so both are pinned here.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EMPTY_TEL,
  publishTelemetry,
  publishCarSetup,
  subscribeTelemetry,
  getTelemetry,
  getTelemetryIdentity,
} from "../src/lib/telemetryStore.js";

// A frame carrying the session facts the identity slice watches. Spread over to
// vary only what a test is about.
const frame = (over = {}) => ({
  ...EMPTY_TEL,
  trackId: 7, sessionType: 9, tyreVisual: 16, sessionUid: "uid-1", trackLength: 5278,
  ...over,
});

// Collect console.error calls for the span of `fn` rather than letting them print
// — the suppression behaviour below is exactly what is being asserted.
function captureErrors(fn) {
  const seen = [];
  const original = console.error;
  console.error = (...args) => seen.push(args);
  try { fn(); } finally { console.error = original; }
  return seen;
}

test("one failing subscriber does not starve the others", () => {
  // The lap recorder, the track-path accumulator and the real-time call engine
  // all hang off this one loop. Before the try/catch, a throw in the first meant
  // the coach went quiet for the rest of the session.
  const ran = [];
  const offs = [
    subscribeTelemetry(() => { ran.push("a"); throw new Error("bad bin"); }),
    subscribeTelemetry(() => { ran.push("b"); }),
    subscribeTelemetry(() => { ran.push("c"); }),
  ];
  try {
    const errs = captureErrors(() => publishTelemetry(frame({ speed: 280 })));
    assert.deepEqual(ran, ["a", "b", "c"], "every subscriber still ran");
    assert.equal(errs.length, 1, "the throw was reported, not swallowed");
    assert.equal(getTelemetry().speed, 280, "and the frame still landed");
  } finally {
    for (const off of offs) off();
  }
});

test("a subscriber that throws on every frame is reported once, not thirty times a second", () => {
  const off = subscribeTelemetry(() => { throw new Error("always"); });
  try {
    const errs = captureErrors(() => {
      for (let i = 0; i < 30; i++) publishTelemetry(frame({ lapDistance: i * 10 }));
    });
    assert.equal(errs.length, 1, "a second of failing frames logs once");
  } finally {
    off();
  }
});

test("the identity slice keeps its object identity while nothing in it moves", () => {
  // This is the whole mechanism that stopped the hub re-rendering at 30 Hz:
  // useSyncExternalStore compares successive getSnapshot() results with Object.is,
  // so an unchanged slice is not a re-render.
  publishTelemetry(frame());
  const first = getTelemetryIdentity();

  publishTelemetry(frame({ speed: 280, lapDistance: 1234, throttle: 100 }));
  assert.equal(getTelemetryIdentity(), first, "per-tick channels must not mint a new slice");

  publishTelemetry(frame({ trackId: 8, trackLength: 4318 }));
  assert.notEqual(getTelemetryIdentity(), first, "a real session fact must");
  assert.equal(getTelemetryIdentity().trackId, 8);
});

test("track length prefers the game's own figure, then latches past the ratio noise", () => {
  publishTelemetry(frame({ trackLength: 5278 }));
  assert.equal(getTelemetryIdentity().trackLenM, 5278, "taken from the channel when present");

  // No channel: recovered from lapDistance / lapPct. The snapshot rounds
  // lapDistance to the metre, so dividing by a small lapPct amplifies it — hence
  // the 1% hysteresis, without which the slice would flip several times a lap.
  publishTelemetry(frame({ trackLength: 0, lapPct: 0.5, lapDistance: 2652 }));
  assert.equal(getTelemetryIdentity().trackLenM, 5278, "a 0.5% wobble is held, not taken");

  publishTelemetry(frame({ trackLength: 0, lapPct: 0.5, lapDistance: 2159 }));
  assert.equal(getTelemetryIdentity().trackLenM, 4318, "a real circuit change re-latches");

  // Below the gate the latched value is HELD rather than dropping back to zero.
  publishTelemetry(frame({ trackLength: 0, lapPct: 0, lapDistance: 0 }));
  assert.equal(getTelemetryIdentity().trackLenM, 4318, "held at the start of a lap");
});

test("the car setup rides on the snapshot although it arrives on its own event", () => {
  // It used to be 35% of every telemetry emit. Readers — the lap recorder — still
  // see it as `setup` on the frame, so nothing downstream had to change.
  publishCarSetup({ frontWing: 3 });
  publishTelemetry(frame());
  assert.deepEqual(getTelemetry().setup, { frontWing: 3 });

  // An explicit setup on the payload wins; only an absent one is tagged.
  publishTelemetry(frame({ setup: null }));
  assert.equal(getTelemetry().setup, null);

  publishCarSetup(null);
});
