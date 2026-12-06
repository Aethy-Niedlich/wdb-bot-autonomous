/**
 * sim/bonk_init.mjs — load bonk.io's Box2D build in a plain Node process.
 *
 * The client is written for a browser: it expects `window`, `document`,
 * `PIXI`, `Howl` and friends to exist. None of them are needed for the
 * physics, so we stub the ones the module touches and load the file with a
 * tiny AMD shim.
 *
 * The stubs are deliberately inert — every one of them is a no-op — because
 * the engine never renders: we only ever read positions out of Box2D.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/** Install the browser globals the client file expects to find. */
export function ensureBonkGlobals() {
  const g = globalThis;
  if (!g.window) g.window = g;
  if (!g.self) g.self = g;
  if (!g.document) {
    g.document = {
      createElement: () => ({ getContext: () => null, style: {}, width: 0, height: 0 }),
      body: { appendChild() {} },
      getElementById: () => null
    };
  }
  const renderer = {
    width: 0, height: 0, resize() {}, render() {}, destroy() {},
    view: {}, stage: { children: [] }, forceRendererSize() {}, backgroundColor: 0
  };
  g.PIXI ??= {
    autoDetectRenderer: () => ({ ...renderer }),
    settings: {}, utils: {},
    Container: class { addChild() {} },
    Graphics: class { beginFill() {} lineStyle() {} drawRect() {} beginTextureFill() {} },
    Text: class {
      constructor() { this.resolution = 1; this.width = 100; this.height = 20; this.x = 0; this.y = 0; this.alpha = 1; this.visible = true; }
    },
    filters: { AdjustmentFilter: class {}, BlurFilter: class {}, FXAAFilter: class {} },
    resources: { SVGResource: class { load() { return Promise.resolve(); } } }
  };
  g.peerjs ??= { peerjs: { Peer: class {} } };
  g.AudioContext ??= class { constructor() { this.destination = {}; } createGain() { return { connect() {}, gain: { value: 0 } }; } };
  g.Howl ??= class { constructor() {} play() {} volume() { return this; } stereo() { return this; } on() {} };
  g.GameResources ??= {
    soundStrings: { capIncrease: '', capDecrease: '', discDisc: '', platBounce: '' },
    svgStrings: {}
  };
  g.dcodeIO ??= {
    PSON: {
      StaticPair: class {
        constructor(d) { this.dict = d; }
        encode() { return { toBase64: () => '' }; }
        decode() { return {}; }
      }
    }
  };

  if (!g.SafeTrig) {
    const src = readFileSync(join(HERE, 'vendor', 'SafeTrig.js'), 'utf8');
    (0, eval)(src + '\n;globalThis.SafeTrig = SafeTrig;');
  }
}

/**
 * Load the Box2D module out of bonk's AMD file.
 * Returns the Box2D namespace (with `.Dynamics`, `.Common`, ...).
 */
export function loadBox2d() {
  ensureBonkGlobals();

  let captured = null;
  const previousDefine = globalThis.define;
  globalThis.define = (...args) => {
    const factory = args[args.length - 1];
    captured = typeof factory === 'function' ? factory() : factory;
  };
  globalThis.define.amd = true;

  try {
    const file = join(HERE, 'vendor', 'Box2DModuleGlMod.js');
    const code = readFileSync(file, 'utf8');
    // eslint-disable-next-line no-new-func
    new Function('define', 'module', 'exports', code)(globalThis.define, { exports: {} }, {});
  } finally {
    if (previousDefine === undefined) delete globalThis.define;
    else globalThis.define = previousDefine;
  }

  const ns = captured || globalThis.Box2D || globalThis.box2d;
  if (!ns || !ns.Dynamics) {
    throw new Error('Box2D did not load from sim/vendor/Box2DModuleGlMod.js — run node sim/fetch_engine.mjs');
  }
  return ns;
}
