import test from "node:test";
import assert from "node:assert/strict";
import { createWheelTest } from "../src/lib/wheelTest.js";

test("a stalled IPC request cannot schedule renewals after release", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = [];
  let resume;
  const wheel = createWheelTest(async (action, id) => {
    sent.push([action, id]);
    if (action === "force") await new Promise(resolve => { resume = resolve; });
  }, assert.fail);
  wheel.start("force");
  t.mock.timers.tick(800);
  assert.equal(sent.length, 1);
  wheel.stop();
  resume();
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(800);
  assert.deepEqual(sent, [["force",1], ["stop",1]]);
});

test("a failed renewal stops output and reports once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = [], errors = [];
  const wheel = createWheelTest(async (action, id) => {
    sent.push([action,id]);
    if (action === "renew") throw new Error("Disconnected");
  }, e => errors.push(e.message));
  wheel.start("rumble");
  await Promise.resolve();
  t.mock.timers.tick(80);
  await Promise.resolve();
  t.mock.timers.tick(800);
  wheel.stop();
  assert.deepEqual(sent, [["rumble",1],["renew",1],["stop",1]]);
  assert.deepEqual(errors, ["Disconnected"]);
});
