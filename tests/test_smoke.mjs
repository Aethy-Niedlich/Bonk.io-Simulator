// Fast setup check, before importing the full test suite.
import { test } from "node:test";
import assert from "node:assert/strict";

test("engine boots and steps 10 physics ticks", async () => {
  let engine, core;
  try {
    engine = await import("../engine/bonk.mjs");
    core = await engine.createEngine();
  } catch (error) {
    assert.fail(`engine did not boot: ${error.message}`);
  }
  const arena = new engine.BonkArena(core, { arena: engine.ARENAS.island(), n: 2 });
  for (let i = 0; i < 10; i++) {
    assert.equal(arena.ended, false, "round ended before all smoke-test ticks");
    arena.step([engine.NOOP, engine.NOOP]);
  }
  assert.equal(arena.tick, 10);
  assert.equal(arena.ended, false, "engine stopped stepping");
});
