// Browser-side boot for bonk.io's own renderer.
//
// bonk-core.mjs takes its renderer from a module-scope PIXI.autoDetectRenderer()
// call, so globalThis.PIXI must exist *before* that module is imported. PIXI's
// module namespace is frozen, so we install a patchable facade that forwards
// everything to the real PIXI and only overrides autoDetectRenderer.
import * as PIXI_NS from "pixi.js-legacy";
import * as BOX2D_NS from "./vendor/box2d.esm.js";
import { installHeadlessStubs } from "./core/physics-loader.js";
import { installSafeTrig } from "./core/safe-trig.js";
import { createBonkCore } from "./vendor/bonk-core.mjs";
import { BonkArena, arenaFromMap, defaultSpawns, createState, ARENAS, input, NOOP,
         discMass, CONST, STAGE_W, STAGE_H, needsTeamMode, teamsFromZones } from "./bonk.mjs";

const PIXI = Object.create(null);
for (const k of Object.keys(PIXI_NS)) PIXI[k] = PIXI_NS[k];
let realRenderer = null;
PIXI.autoDetectRenderer = (opts) => (realRenderer = new PIXI_NS.CanvasRenderer({ ...opts, forceCanvas: false }));

// bonk uses five filter classes from the separate `pixi-filters` plugin / the
// `@pixi/filter-*` packages. `pixi.js-legacy` ships NONE of them, so in a plain
// browser page `PIXI.filters.DropShadowFilter` was undefined and the football
// arena died with "PIXI.filters.DropShadowFilter is not a constructor" the
// moment FootballCanvasHandler built its countdown / goal graphics. The Node
// harness never saw it because render_bonk.mjs installs stand-ins — do the same
// here, but only for classes the page does not already provide.
//
// Honest limitation: these are passthroughs, so the countdown panel has no drop
// shadow and the football handlers get no FXAA/blur. Everything structural is
// bonk's own drawing; the missing bit is the plugin's shader work.
class __NoopFilter {
  constructor() { this.enabled = false; this.padding = 0; this.autoFit = true; this.uniforms = {}; }
  apply() { /* passthrough */ }
}
const __filters = Object.create(PIXI_NS.filters ?? null);
for (const name of ["FXAAFilter", "DropShadowFilter", "KawaseBlurFilter",
                    "AdjustmentFilter", "BlurFilter"]) {
  if (!__filters[name]) __filters[name] = __NoopFilter;
}
PIXI.filters = __filters;
globalThis.PIXI = PIXI;

// bonk's UI helpers reference TWEEN. A no-op shim is enough for rendering, but it
// has to implement the whole surface bonk calls: FootballCanvasHandler drives its
// countdown with `new TWEEN.Group()` and `group.removeAll()`, and throws
// "f1263v18.removeAll is not a function" (→ the football arena switch failed)
// with a minimal add/remove stub. The Node harness never saw it because
// render_bonk.mjs ships a fuller stub.
if (!globalThis.TWEEN) {
  class Group {
    constructor() { this._tweens = []; }
    add(t) { if (t) this._tweens.push(t); return this; }
    remove(t) { const i = this._tweens.indexOf(t); if (i >= 0) this._tweens.splice(i, 1); return this; }
    removeAll() { this._tweens.length = 0; return this; }
    update() { return this; }
  }
  class Tween {
    constructor() {}
    start() { return this; } stop() { return this; } to() { return this; }
    from() { return this; } delay() { return this; } repeat() { return this; }
    chain() { return this; } easing() { return this; } pause() { return this; }
    resume() { return this; } onComplete() { return this; } onUpdate() { return this; }
    onStart() { return this; }
  }
  // bonk eases with TWEEN.Easing.<Curve>.InOut etc.; every curve has to exist.
  const id = (t) => t;
  const curve = () => ({ In: id, Out: id, InOut: id });
  const Easing = {};
  for (const k of ["Linear", "Quadratic", "Cubic", "Quartic", "Quintic", "Sinusoidal",
                   "Exponential", "Circular", "Elastic", "Back", "Bounce"]) {
    Easing[k] = k === "Linear" ? Object.assign(id, { None: id }) : curve();
  }
  globalThis.TWEEN = { Group, Tween, TweenGroup: Group, Easing, default: { Group, Tween, Easing } };
}

// bonk's module touches io()/peerjs/dcodeIO at load time.
installHeadlessStubs(globalThis);

const box2d = BOX2D_NS.default ?? BOX2D_NS;
export const core = createBonkCore(box2d);

// FootballCanvasHandler draws into its own root container and never exposes it as
// `stage`, so anything that wants to present a football frame has to find it.
// The Node harness worked that out for itself (render_bonk.mjs footballRoot) and
// the browser player duplicated the guess — meaning a *rebuilt* bundle lost
// football while the stale committed bundle happened to pass. Fix it once, here,
// in the boot path both of them share.
//
// The root is the container that has a background rect child, and the real one is
// the single-container parent that football attaches its pitch/goal graphics to.
function findStage(handler) {
  const isContainer = (v) => v && typeof v.addChild === "function" && Array.isArray(v.children);
  // 1. a direct child list on the handler (the common PIXI layout)
  for (const key of Object.keys(handler)) {
    const v = handler[key];
    if (!isContainer(v)) continue;
    if (key === "stage") return v;
  }
  // 2. the container shared by the most other containers — the scene root.
  const seen = new Map();
  for (const key of Object.keys(handler)) {
    const v = handler[key];
    if (!isContainer(v)) continue;
    for (const c of v.children ?? []) {
      if (isContainer(c)) seen.set(c, (seen.get(c) ?? 0) + 1);
    }
  }
  let best = null, bestN = 0;
  for (const [c, n] of seen) if (n > bestN) { best = c; bestN = n; }
  return best;
}

/** The PIXI container a handler draws into (works for FootballCanvasHandler). */
export function stageOf(handler) {
  if (!handler) return null;
  if (handler.stage) return handler.stage;
  if (handler.__root) return handler.__root;
  // FootballCanvasHandler is not a binding in this module (bonk-core returns it),
  // so a football handler is recognised by its own name rather than `instanceof`.
  const isFootball = handler.constructor?.name === "FootballCanvasHandler";
  const stage = findStage(handler);
  if (isFootball) handler.stage = stage;   // cache it like the arcade handler does
  return stage;
}
// Box2D (vendor/box2d.esm.js) calls SafeTrig as a bare global from inside its
// own module scope, so it must live on globalThis, not in a module we import.
installHeadlessStubs(globalThis);
installSafeTrig(globalThis);

// Skin layers are SVG strings from the game's resource pack. Without them
// Pixi's SVGResource receives `undefined` and throws on `.trim()`, so hand out a
// blank sprite for any layer id (we drive plain coloured discs).
// Everything bonk's renderer needs from the game shell that we can provide
// before the engine module is imported (it reads some of these at module scope).
const BLANK_LAYER_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="8"/></svg>';

// Arrow sprite bonk draws next to each player in ar/ard modes.
const BOW_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="12" viewBox="0 0 24 12">' +
  '<path d="M0 2h14v8H0z" fill="#fff"/><path d="M14 0l10 6-10 6z" fill="#fff"/></svg>';

export function __installBrowserStubs() {
  const GR = globalThis.GameResources = globalThis.GameResources ?? {};
  if (!GR.svgStrings) GR.svgStrings = new Proxy({}, { get: () => BLANK_LAYER_SVG });
  // PlayerRenderer builds the "arrow" indicator from this SVG in ar/ard modes.
  if (!GR.bowSVG) GR.bowSVG = BOW_SVG;
}
__installBrowserStubs();

globalThis.GameResources = globalThis.GameResources ?? {};
if (!globalThis.GameResources.svgStrings) {
  globalThis.GameResources.svgStrings = new Proxy({}, { get: () => BLANK_LAYER_SVG });
}

// The menu boot normally fills these in; the renderer reads them while sizing.
function setupGame({ width = innerWidth, height = innerHeight, quality = 1 } = {}) {
  __installBrowserStubs();   // the engine may have replaced GameResources while loading
  const g = core.game;
  g.getPageHeight = () => height;
  g.getPageWidth = () => width;
  g.mute = true;
  g.fullScreen = false;
  g.customControls = { quality, ...(g.customControls ?? {}) };
  g.soundManager = { playSound() {}, resetSumVols() {}, setVolume() {}, resume() {}, pause() {} };
  return g;
}
export { setupGame };

export const PIXIref = PIXI_NS;
// bonk creates three renderers at module scope (game, thumbnail, avatar), so
// keep every one it asked for and hand back the one it actually draws with.
export const getRenderer = () => core.GraphicsHandler?.gameRenderer ?? realRenderer;
export const getRenderers = () => realRenderer;
export { BonkArena, arenaFromMap, defaultSpawns, createState, ARENAS, input, NOOP,
         discMass, CONST, STAGE_W, STAGE_H, needsTeamMode, teamsFromZones };
