import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

test("disabled storage cannot swallow settings or a master disable", async () => {
  const commands = [];
  const writes = [];
  globalThis.window = {
    __TAURI_INTERNALS__: { invoke: async (name, args) => { commands.push([name, args]); } },
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: () => null,
    setItem(key) { writes.push(key); throw new Error("quota"); },
  }});
  try {
    const { useFfbEngine } = await import("../../src/hooks/useFfbEngine.js");
    let wheel;
    function Probe() {
      wheel = useFfbEngine();
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    wheel.setSetting("overallStrength", 0.35);
    wheel.setEnabled(false);
    assert.ok(writes.length >= 2);
    assert.equal(commands[0][0], "set_ffb_settings");
    assert.equal(commands[0][1].settings.overallStrength, 0.35);
    assert.ok(!("testForce" in commands[0][1].settings));
    assert.deepEqual(commands[1], ["set_ffb_enabled", { enabled: false }]);
  } finally {
    delete globalThis.window;
    delete globalThis.localStorage;
  }
});
