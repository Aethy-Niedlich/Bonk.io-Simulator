// Render frames with bonk.io's *own* renderer (CanvasHandler + PlayerRenderer +
// RoundGraphics) running headlessly on Pixi 5's Canvas backend.
//
// This is the "same way bonk.io / bonkverse does it" path: no re-implementation
// of drawing maths. We feed bonk's own `CanvasHandler.render(prev, cur, t, ...)`
// the same step objects its client uses, so map panels, discs, skins, shadows,
// trails and the gradient background are all drawn by bonk's code.
//
// Boot order matters: `bonk-core.mjs` grabs a renderer at module scope via
// PIXI.autoDetectRenderer(), so the DOM shim + PIXI global must exist *before*
// the engine module is imported. Hence everything here is dynamic import.
import { installDomShim, decorateCanvas } from "./dom_shim.mjs";

const W = 730, H = 500;

// TWEEN is referenced by bonk's UI bits; a no-op log keeps the render loop alive.
function tweenStub() {
  // FootballCanvasHandler drives its countdown and goal flashes with TWEEN and
  // calls `removeAll()` on the group; a group that only implements add/remove
  // makes the first football frame throw.
  const g = class Group {
    constructor() { this._t = []; }
    add(t) { if (t) this._t.push(t); return this; }
    remove(t) { const i = this._t.indexOf(t); if (i >= 0) this._t.splice(i, 1); return this; }
    removeAll() { this._t.length = 0; return this; }
    update() { return this; }
  };
  const T = class Tween {
    constructor() {}
    start() { return this; } stop() { return this; } to() { return this; }
    onComplete() { return this; } onUpdate() { return this; } delay() { return this; }
    easing() { return this; } repeat() { return this; } chain() { return this; }
    pause() { return this; } resume() { return this; }
  };
  // FootballCanvasHandler eases with quartic/cubic in-out curves and chains
  // tweens, so the easing table has to exist in full even though nothing ticks.
  const id = (t) => t, named = () => id;
  const curve = () => ({ In: id, Out: id, InOut: id });
  const Easing = {};
  for (const k of ["Linear", "Quadratic", "Cubic", "Quartic", "Quintic", "Sinusoidal",
                   "Exponential", "Circular", "Elastic", "Back", "Bounce"]) {
    Easing[k] = k === "Linear" ? id : curve();
  }
  Easing.Linear = Object.assign(id, { None: id });
  return { Group: g, Tween: T, TweenGroup: g, Easing, default: { Group: g, Tween: T } };
}

/**
 * Install the browser surface and start the Pixi Canvas renderer.
 * Returns the bonk core (engine) plus the pieces needed to draw.
 */
let BOOT = null;

export async function bootHeadless({ width = W, height = H, quiet = true } = {}) {
  // bonk creates its renderers at module scope, so one process gets one pair of
  // (core, renderer). A second call would hand back a renderer bonk never uses.
  if (BOOT) return BOOT;

  const shim = installDomShim({ width, height });
  const { createCanvas } = await import("@napi-rs/canvas");
  const ns = await import("pixi.js-legacy");
  const PIXI_NS = ns.default ?? ns;

  const view = decorateCanvas(createCanvas(width, height));
  // FootballCanvasHandler renders through a *WebGL* path (FXAA shaders and a
  // filter stack), so PIXI's WebGL detection has to succeed even though frames
  // are ultimately produced on the Canvas backend. A duck-typed context is
  // enough: detection only reads a handful of constants.
  if (!view.getContext.__patched) {
    const real = view.getContext.bind(view);
    const fakeGL = new Proxy({
      getParameter: () => "WebGL", getExtension: () => null,
      getShaderPrecisionFormat: () => ({ precision: 23, rangeMin: 127, rangeMax: 127 }),
      createShader: () => ({}), shaderSource() {}, compileShader() {},
      getShaderParameter: () => true, createProgram: () => ({}), linkProgram() {},
      getProgramParameter: () => true, useProgram() {}, createBuffer: () => ({}),
      bindBuffer() {}, bufferData() {}, enable() {}, disable() {}, clearColor() {},
      viewport() {}, drawArrays() {},
    }, { get(t, k) { return k in t ? t[k] : (() => null); } });
    const patched = (kind, ...rest) => (kind === "webgl2" || kind === "webgl") ? fakeGL : real(kind, ...rest);
    patched.__patched = true;
    view.getContext = patched;
  }
  const renderer = new PIXI_NS.CanvasRenderer({
    width, height, view, forceCanvas: true, antialias: true,
  });

  // PIXI's ESM namespace is frozen, so hand bonk's module a patchable copy.
  // FootballCanvasHandler builds a `PIXI.filters.FXAAFilter` at construction
  // time; FXAA is a WebGL shader and the headless backend is Canvas, so the
  // constructor throws "webgl2 is not supported" before drawing a single frame.
  // The filter is never added to anything, so a no-op stands in for it.
  // Only FXAA is replaced: spreading `PIXI.filters` into a plain object loses the
  // other filter classes (they live on the namespace, not as own enumerable
  // properties), and the football handler also uses DropShadowFilter.
  // DropShadowFilter comes from `@pixi/filter-drop-shadow`, which bonk's page
  // loads separately; pixi.js-legacy does not ship it. Headlessly it only styles
  // the countdown text, so a passthrough filter is enough.
  // Even PIXI.Filter's constructor builds a WebGL Program, so this cannot extend
  // it either: a plain object with the fields a filter needs to be skipped.
  class NoopFilter {
    constructor() { this.enabled = false; this.padding = 0; this.autoFit = true; }
    apply() { /* no-op */ }
  }
  const filters = Object.create(PIXI_NS.filters ?? {});
  filters.FXAAFilter = NoopFilter;
  if (!filters.DropShadowFilter) filters.DropShadowFilter = NoopFilter;
  globalThis.PIXI = { ...PIXI_NS, filters, autoDetectRenderer: () => renderer };
  globalThis.TWEEN = globalThis.TWEEN ?? tweenStub();
  // Skin layers / indicator art come from the game's resource pack; without them
  // Pixi's SVGResource gets `undefined` and throws on `.trim()`.
  globalThis.GameResources = globalThis.GameResources ?? {};
  globalThis.GameResources.svgStrings ??= new Proxy({}, { get: () => BLANK_SVG });
  globalThis.GameResources.bowSVG ??= BOW_SVG;
  // SoundHandler reads GameResources.soundStrings at module scope and the
  // headless stub only creates it if absent, so fill in what it indexes.
  globalThis.GameResources.soundStrings ??= new Proxy({}, { get: () => "" });

  const { createEngine } = await import("./env_js.mjs");
  const core = await createEngine();

  // The menu boot normally supplies these; headlessly we supply them ourselves.
  const g = core.game;
  Object.assign(g, {
    getPageHeight: () => height,
    getPageWidth: () => width,
    mute: true,
    fullScreen: false,
    customControls: { quality: 1, ...(g.customControls ?? {}) },
  });
  g.soundManager = { playSound() {}, resetSumVols() {}, setVolume() {}, resume() {}, pause() {} };

  BOOT = { core, renderer, view, PIXI: globalThis.PIXI, shim, width, height };
  return BOOT;
}

const BLANK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="8"/></svg>';
const BOW_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="12"><path d="M0 2h14v8H0z" fill="#fff"/><path d="M14 0l10 6-10 6z" fill="#fff"/></svg>';

const PALETTE = [0x0776fe, 0x2ecc71, 0xe74c3c, 0x9b59b6, 0xf1c40f, 0x1abc9c, 0xe67e22, 0x34495e];

export function makePlayers(n, teams = null) {
  return Array.from({ length: n }, (_, i) => ({
    userName: `bot ${i}`,
    guest: false,
    team: teams ? teams[i] : (i % 2 === 0 ? 3 : 2),
    level: 1, ping: 20, ready: true, tabbed: false, id: i,
    avatar: { bc: PALETTE[i % PALETTE.length], layered: false, layers: [] },
  }));
}

/**
 * A drawing surface bound to one bonk `CanvasHandler`.
 */
// Find the container FootballCanvasHandler keeps its arena in: the first
// PIXI.Container that has a background rect child. Falls back to any container.
function footballRoot(ch) {
  for (const k of Object.keys(ch)) {
    const v = ch[k];
    if (v && v.children && v.children.length >= 1 && typeof v.addChild === "function") return v;
  }
  return null;
}

export function makeHandler(boot, { isReplay = true, players = null, container = null, football = false } = {}) {
  const { core, renderer, view, shim } = boot;
  const dom = container ?? shim.container;
  // Football has its own renderer: `FootballCanvasHandler` draws the pitch, the
  // ball and the goal mouths. The arcade CanvasHandler iterates `state.physics.bro`
  // and throws on a football state, which has no `physics` blob at all.
  const Handler = football ? (core.FootballCanvasHandler ?? core.CanvasHandler) : core.CanvasHandler;
  if (football && !core.FootballCanvasHandler) {
    throw new Error("core is missing FootballCanvasHandler (re-export it in bonk-core.mjs)");
  }
  const ch = new Handler(dom, isReplay);
  const EMPTY_STAGE = new boot.PIXI.Container();
  if (players) ch.setPlayerArray(players);
  // FootballCanvasHandler draws into its own root container and never exposes
  // it, so `renderer.render(ch.stage)` had nothing to render (undefined ->
  // "reading 'enableTempParent'"). The arcade handler's stage is the container
  // it already exposes; for football we hand back the root graphics container.
  if (football && !ch.stage) ch.stage = ch.__root ?? footballRoot(ch);

  const api = {
    handler: ch,
    view,
    renderer,

    /**
     * Draw one step. `state` is a live engine state (see engine/bonk.mjs);
     * pass `prev` as well for interpolated motion between ticks.
     */
    draw(state, { prev = null, t = 1, gameSettings = {}, inputs = [], stepIndex = 0 } = {}) {
      ch.render(prev ?? state, state, t, gameSettings, inputs, stepIndex);
      // The replay path calls anime()-driven replayFadeIn(); anime.js never ticks
      // headlessly, so the fader would stay opaque and hide the arena forever.
      if (ch.foregroundFader) ch.foregroundFader.visible = false;
      renderer.render(ch.stage);
      return view;
    },

    // The renderer bonk actually draws with (it creates several at load time).
    renderer: boot.core.GraphicsHandler?.gameRenderer ?? renderer,
    toPNG() { return view.toBuffer("image/png"); },
    setPlayers(arr) { ch.setPlayerArray(arr); },
    destroy() { try { ch.destroyChildren?.(); } catch { /* ignore */ } },
  };
  return api;
}
