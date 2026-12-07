# Building the ESM client from bonk.io's `alpha2s.js`

`engine/vendor/bonk-core.mjs` is generated locally from bonk.io's proprietary
client. Do not commit the source, generated wrapper, extracted physics dump, or
browser bundle. This document describes the existing build script; it does not
redistribute the client.

## Provenance and setup

The owner identifies the working reference as a pre-2026 client build. The
compatible source and the owner's generated engine were not available for this
audit, so neither the provenance nor rebuild equivalence was independently
verified. The owner reports the original `build-core.mjs` no longer exists;
`scripts/fetch_assets.mjs` is the current builder. With locally saved compatible
files, run:

```bash
node scripts/fetch_assets.mjs --from <dir>  # alpha2s.js + Box2DModuleGJMod.js
```

The Box2D file may be directly in the directory or under
`physics/box2dweb/`. The script reads `--from` files even if a raw cache exists.
A missing readable boot anchor causes a nonzero exit before vendor files are
written, including when `--force` is present. An anchor is not proof that the
result boots; run `npm test` with the compatible build.

## RequireJS to factory

The builder finds the RequireJS callback and rewrites its header as an exported
factory. Callback parameter names are used to construct its parameters, with
`box2d` first and other arguments defaulting to globals. The header matcher is
in `buildCore` in `scripts/fetch_assets.mjs`.

The existing wrapper uses default parameters. If a source includes a `use strict`
directive inside that callback, the resulting factory can have a syntax error
because JavaScript disallows that directive in a function with non-simple
parameters. A matching anchor alone does not guard against every incompatible
client layout.

## Boot anchors

The builder tries these readable anchors in order:

```js
/const f0v49 = new Howl\(/
/moment\.updateLocale/
/\$\(document\)\.ready\(function\(\)\s*\{\s*\n\s*game\.simpleFPS/
```

At the first match it injects a return of the physics, map, renderer, sound and
game objects before normal menu/lobby boot. The owner reports that the first
anchor matched their build; this was not checked here. If none matches, the
script fails without writing a `noboot` wrapper or replacing an existing engine.

## Box2D wrapper

The builder wraps `Box2DModuleGJMod.js`, capturing AMD `define` or
`module.exports`, with global Box2D fallback, then exports the result as ESM.
The owner reports raw Box2D SHA-256
`0f7645c88f53b51b731819c2f8ee3d9af5040c3c741371f8b1ff82c2074f3a83`;
this has not been verified here and does not establish the licensing status of
any third-party patches. A publication decision belongs to the owner.

## Renderer and sound adjustments

The builder exposes the football renderer's closure-local PIXI container as
`FootballCanvasHandler.__root`, so the headless renderer has a stage to draw.
It also disables camera shake for headless rendering, wraps sound source values
in arrays for Howler, and strips the closing RequireJS call. See the builder for
the exact transformations. Successful rendering has not been verified here.

## Why the 2026-era build fails

The public 2026-era mirror client examined in this audit has no readable boot
anchor, so the harness cannot boot it. The old builder wrote a factory that failed
to parse due to `use strict` and default parameters; the current builder rejects
it before writing vendor files. Its physics entry points are obfuscated. Do not
try to repair or deobfuscate it as part of this setup path.
