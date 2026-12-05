// Node-only map loading (kept out of engine/bonk.mjs so that file stays
// bundlable for the browser).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { arenaFromMap } from "../bonk.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

export const VOLLEYBALL_PATH = join(HERE, "volleyball.json");
// Imported from a live bonk.io dump with engine/maps/import_map.mjs. `sp` is the
// "sp" (grapple / death-ball) gamemode; only the map + its win zones are here.
export const WDB_PATH = join(HERE, "weird_death_ball.json");

export function loadMapFile(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** The real bonk.io Volleyball map (Time G, dbid 137184), as an arena. */
export function realArena(path = VOLLEYBALL_PATH) {
  const m = loadMapFile(path);
  return arenaFromMap(m, m.name ?? "Volleyball");
}

/**
 * Any map file under engine/maps/ as an arena — this is what makes other maps
 * playable without touching the engine. A live dump must first go through
 * `node engine/maps/import_map.mjs <dump>.json <name>` (see docs/MAPS.md).
 */
export function arenaFromFile(path, name = null) {
  const m = loadMapFile(path);
  return arenaFromMap(m, name ?? m.name ?? "map");
}

/** "WeiRd DeAth BalL" (jin0412, dbid 80622) — the imported `sp` map. */
export function wdbArena() {
  return arenaFromFile(WDB_PATH, "WeiRd DeAth BalL");
}
