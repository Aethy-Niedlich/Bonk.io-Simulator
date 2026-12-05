/**
 * index.mjs — the surface a bot project imports.
 *
 *   import { createEngine, BonkVecEnv, ACTIONS } from "bonkio-sim";
 *
 * Everything here is a re-export of engine internals, so the internals stay free
 * to move. See docs/EMBEDDING.md for the whole story (Node, Python, other
 * languages over the JSON bridge).
 *
 * Note: the vendored bonk.io client files are NOT shipped. Install this project
 * from a local checkout that has been prepared with
 *     npm install && npm run fetch
 */

// ── simulation ────────────────────────────────────────────────────────────────
// createEngine() boots bonk.io's own client headlessly. It is async and heavy
// (~1 s, once per process): boot it once, share the handle across every env.
export {
  createEngine,
  BonkVecEnv,          // the env: { numEnvs, numPlayers, learners, mode, frameSkip, ... }
  ACTIONS,             // classic action table (7)
  N_ACTIONS,
  actionsFor,          // action table for a mode (13 for every non-classic mode)
  nActionsFor,
  actionToInput,       // action index -> the input object bonk's physics reads
  obsDim,              // observation vector length
} from "./engine/env_js.mjs";

// ── gamemodes ─────────────────────────────────────────────────────────────────
// MODES["f"] = { name, arena(), actions, extraDim } — "classic", "sp", "ard",
// "ar", "v" (VTOL), "f" (football).
export { MODES, MODE_KEYS, getMode } from "./engine/modes.mjs";

// ── maps ──────────────────────────────────────────────────────────────────────
// Runtime arenas ready to drop into an env (`cfg.arena` takes an arena object).
// To bring your own map, first normalise a live dump with the CLI:
//     node engine/maps/import_map.mjs <dump>.json <name>     (see docs/MAPS.md)
export {
  realArena,           // the real bonk.io Volleyball map
  wdbArena,            // "WeiRd DeAth BalL" (imported `sp` map)
  arenaFromFile,       // any engine/maps/*.json -> arena
  loadMapFile,
  VOLLEYBALL_PATH,
  WDB_PATH,
} from "./engine/maps/load.mjs";

import { MODES as __MODES } from "./engine/modes.mjs";

// ── discovery ─────────────────────────────────────────────────────────────────
// Every mode you can pass as `mode:` / BonkEnv(mode:...) / bonkio_sim.make(...).
// "classic" is not a registry entry — it is what you get with no mode at all
// (its own action table of 7, no observation extras) — so it is listed here by
// hand rather than read out of MODES.
export function modes() {
  return ["classic", ...Object.keys(__MODES)];
}
