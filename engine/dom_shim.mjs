// engine/dom_shim.mjs
//
// The smallest browser surface bonk.io's renderer needs, backed by
// @napi-rs/canvas, so bonk's OWN Pixi drawing code can run under Node.
//
// This is deliberately not a DOM implementation: it provides exactly what
// GraphicsHandler / CanvasHandler / PlayerRenderer touch — createElement("canvas"),
// getElementById for the handful of UI nodes they resize, addEventListener
// stubs, a ticker that never fires, and the globals Pixi 5 legacy probes.
//
// Must be imported (and installed) BEFORE bonk-core.mjs is loaded.

import { createCanvas } from "@napi-rs/canvas";

/** Give a @napi-rs/canvas canvas the handful of DOM members Pixi probes. */
export function decorateCanvas(c) {
  if (c.__decorated) return c;
  c.__decorated = true;
  const noop = () => {};
  c.addEventListener = noop;
  c.removeEventListener = noop;
  c.style = c.style ?? {};
  c.dataset = c.dataset ?? {};
  c.setAttribute = noop;
  c.getAttribute = () => null;
  c.appendChild = () => {};
  c.removeChild = () => {};
  c.parentNode = null;
  c.classList = { add: noop, remove: noop, toggle: noop, contains: () => false };
  c.getBoundingClientRect = () => ({
    left: 0, top: 0, right: c.width, bottom: c.height,
    width: c.width, height: c.height, x: 0, y: 0,
  });
  c.focus = noop;
  c.blur = noop;
  c.toDataURL = (type = "image/png") => `data:${type};base64,${c.toBuffer(type).toString("base64")}`;
  return c;
}

function makeNode(tag = "div", w = 300, h = 150) {
  if (tag === "canvas") return decorateCanvas(createCanvas(w, h));
  const style = new Proxy({}, { get: () => "", set: () => true });
  return {
    tagName: tag.toUpperCase(),
    style,
    dataset: {},
    children: [],
    className: "",
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild() {}, removeChild() {}, insertBefore() {},
    setAttribute() {}, getAttribute: () => null,
    addEventListener() {}, removeEventListener() {},
    focus() {}, blur() {}, click() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0 }),
    offsetWidth: w, offsetHeight: h, clientWidth: w, clientHeight: h,
    scrollWidth: w, scrollHeight: h,
    innerHTML: "", textContent: "",
  };
}

/**
 * Install the shim. Returns a handle so callers can grab the renderer canvas.
 * @param {{ width?: number, height?: number }} opts
 */
export function installDomShim(opts = {}) {
  const W = opts.width ?? 730;
  const H = opts.height ?? 500;
  const container = makeNode("div", W, H);

  // every id bonk asks for gets a live node, so .style writes don't throw
  const nodes = new Map();
  const getNode = (id) => {
    if (id === "maingameframe" || id === "gameframe" || id === "ingamecontainer") return container;
    if (!nodes.has(id)) nodes.set(id, makeNode("div", W, H));
    return nodes.get(id);
  };

  const documentShim = {
    createElement: (tag, o) => (tag === "canvas" ? makeNode("canvas", o?.width ?? 300, o?.height ?? 150) : makeNode(tag, W, H)),
    createElementNS: (_ns, tag) => makeNode(tag, W, H),
    createTextNode: (t) => ({ nodeValue: t, textContent: t }),
    getElementById: getNode,
    querySelector: () => makeNode(),
    querySelectorAll: () => [],
    getElementsByTagName: () => [],
    addEventListener() {}, removeEventListener() {},
    readyState: "complete",
    body: makeNode("body", W, H),
    documentElement: makeNode("html", W, H),
    head: makeNode("head"),
    hidden: false,
    visibilityState: "visible",
    hasFocus: () => true,
    exitFullscreen() {}, fullscreenElement: null,
    fonts: { ready: Promise.resolve(), load: () => Promise.resolve(), add() {} },
  };

  const win = {
    document: documentShim,
    devicePixelRatio: opts.pixelRatio ?? 1,
    innerWidth: W, innerHeight: H,
    addEventListener() {}, removeEventListener() {},
    setTimeout: (f, t) => setTimeout(f, t), clearTimeout,
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 16),
    cancelAnimationFrame: clearTimeout,
    location: { href: "http://localhost/", protocol: "http:", search: "", hash: "" },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {} },
    matchMedia: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    navigator: { userAgent: "node", language: "en", platform: "node", maxTouchPoints: 0 },
    performance: globalThis.performance ?? { now: () => Date.now() },
    screen: { width: W, height: H },
    URL, URLSearchParams, TextDecoder, TextEncoder,
    Image: class Image { constructor() { return makeNode("canvas", 1, 1); } },
    HTMLElement: class {}, HTMLCanvasElement: class {}, HTMLImageElement: class {},
    HTMLVideoElement: class {},
    SVGElement: class {}, SVGImageElement: class {},
    CanvasRenderingContext2D: class {},
    Audio: class { play() {} pause() {} },
    XMLHttpRequest: class { open() {} send() {} addEventListener() {} },
    alert() {}, prompt: () => null, confirm: () => false,
    console,
    fs: undefined,
  };
  // let window.X fall through to globalThis
  win.window = win;
  win.self = win;
  win.globalThis = win;

  globalThis.window = win;
  globalThis.document = documentShim;
  // Pixi's CanvasResource.test() does `source instanceof HTMLCanvasElement`, so the
  // class has to actually match what createCanvas() returns or texture creation
  // fails with "Unrecognized source type".
  const canvasProto = Object.getPrototypeOf(createCanvas(1, 1));
  const HTMLCanvasElementShim = function () {};
  HTMLCanvasElementShim.prototype = canvasProto;
  win.HTMLCanvasElement = HTMLCanvasElementShim;
  globalThis.HTMLCanvasElement = HTMLCanvasElementShim;
  for (const k of ["navigator", "performance", "screen", "Image", "HTMLElement",
                   "HTMLCanvasElement", "HTMLImageElement", "HTMLVideoElement",
                   "SVGElement", "SVGImageElement", "CanvasRenderingContext2D", "Audio",
                   "XMLHttpRequest",
                   "matchMedia", "getComputedStyle", "requestAnimationFrame",
                   "cancelAnimationFrame", "devicePixelRatio", "location",
                   "localStorage", "documentElement", "innerWidth", "innerHeight"]) {
    if (win[k] !== undefined && globalThis[k] === undefined) globalThis[k] = win[k];
  }

  return { container, document: documentShim, window: win, getNode, makeNode };
}
