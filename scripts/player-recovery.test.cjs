const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");
const desktopRequire = createRequire(path.resolve(__dirname, "../apps/desktop/package.json"));
const React = desktopRequire("react");
const Renderer = desktopRequire("react-test-renderer");
global.IS_REACT_ACT_ENVIRONMENT = true;
const source = path.resolve(__dirname, "../apps/desktop/src/renderer/src/usePlayerEngine.ts");
const compiled = ts.transpileModule(readFileSync(source, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

async function fixture(t, initial = { type: "live", id: 1, account: {} }) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const engines = [],
    opened = [],
    closed = [];
  const failures = new Map();
  const listeners = new Map();
  const video = {
    buffered: { length: 0 },
    currentTime: 0,
    play: () => Promise.resolve(),
    pause() {},
    load() {},
    removeAttribute() {},
    addEventListener: (name, fn) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener: (name, fn) => listeners.get(name)?.delete(fn),
  };
  const mpegts = {
    isSupported: () => true,
    Events: { ERROR: "error", STATISTICS_INFO: "stats" },
    createPlayer: (data, config) => {
      const callbacks = new Map();
      const engine = {
        config,
        data,
        destroyed: false,
        on: (name, fn) => callbacks.set(name, fn),
        attachMediaElement() {},
        load() {},
        destroy() {
          engine.destroyed = true;
        },
        fail: (code = -1) =>
          callbacks.get("error")("NetworkError", "Exception", {
            code,
            msg: "Maximum call stack size exceeded",
          }),
      };
      engines.push(engine);
      return engine;
    },
  };
  const module = { exports: {} };
  const translate = (key) => key;
  const localStorage = { getItem: () => null, setItem() {} };
  vm.runInNewContext(compiled, {
    module,
    exports: module.exports,
    Error,
    DOMException,
    Date,
    localStorage,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    window: {
      api: {
        live: {
          open: async (_account, id) => {
            const sid = `session-${opened.length}`;
            opened.push({ id, sid });
            return { sessionId: sid, url: `http://127.0.0.1/${sid}` };
          },
          close: async (sid) => {
            closed.push(sid);
          },
          failure: async (sid) => failures.get(sid) || null,
        },
        xtream: { streamUrl: async () => "http://vod.test/movie.mp4" },
      },
    },
    require: (name) =>
      name === "react"
        ? React
        : name === "react-i18next"
          ? { useTranslation: () => ({ t: translate }) }
          : { default: mpegts },
  });
  let state,
    current = initial,
    root;
  function Harness({ item }) {
    state = module.exports.usePlayerEngine(item);
    state.videoRef.current = video;
    return null;
  }
  await Renderer.act(async () => {
    root = Renderer.create(React.createElement(Harness, { item: current }));
  });
  t.after(async () => {
    await Renderer.act(async () => root.unmount());
  });
  return {
    engines,
    opened,
    closed,
    failures,
    video,
    state: () => state,
    fail: async (code) => Renderer.act(async () => engines.at(-1).fail(code)),
    tick: async (ms) => Renderer.act(async () => t.mock.timers.tick(ms)),
    event: async (name) =>
      Renderer.act(async () => {
        for (const fn of listeners.get(name) || []) fn();
      }),
    select: async (item) =>
      Renderer.act(async () => {
        current = item;
        root.update(React.createElement(Harness, { item }));
      }),
  };
}

void test("live stack overflow rebuilds automatically while preserving the provider session", async (t) => {
  const f = await fixture(t);
  assert.equal(f.engines[0].config.fixAudioTimestampGap, false);
  assert.equal(f.state().status, "loading");
  await f.event("playing");
  assert.equal(f.state().status, "playing");
  await f.fail();
  assert.equal(f.state().status, "reconnecting");
  await f.tick(1500);
  assert.equal(f.engines.length, 2);
  assert.equal(f.engines[0].destroyed, true);
  assert.equal(f.opened.length, 1);
  assert.equal(f.closed.length, 0);
  await f.event("playing");
  assert.equal(f.state().status, "playing");
  assert.equal(f.state().error, null);
});

void test("an upstream failure upgrades recovery to a new session and closes the old one", async (t) => {
  const f = await fixture(t);
  await f.fail();
  f.failures.set(f.opened[0].sid, { code: "timeout" });
  await f.tick(1000);
  await f.tick(500);
  assert.equal(f.opened.length, 2);
  assert.deepEqual(f.closed, ["session-0"]);
  assert.equal(f.engines.length, 2);
});

void test("persistent failures use bounded backoff and manual retry resets the budget", async (t) => {
  const f = await fixture(t);
  for (const delay of [1500, 3000, 6000, 12000, 15000]) {
    const count = f.engines.length;
    await f.fail();
    await f.tick(delay - 1);
    assert.equal(f.engines.length, count);
    await f.tick(1);
    assert.equal(f.engines.length, count + 1);
  }
  await f.fail();
  assert.equal(f.state().status, "error");
  const count = f.engines.length;
  await f.tick(60000);
  assert.equal(f.engines.length, count);
  await Renderer.act(async () => f.state().retry());
  await f.fail();
  assert.equal(f.state().status, "reconnecting");
});

void test("authorization failures stop automatic recovery, including a late upstream 403", async (t) => {
  const f = await fixture(t);
  await f.fail();
  f.failures.set(f.opened[0].sid, { code: "http", detail: "HTTP 403" });
  await f.tick(1000);
  assert.equal(f.state().status, "error");
  await f.tick(30000);
  assert.equal(f.engines.length, 1);
  assert.equal(f.opened.length, 1);
});

void test("changing or closing the channel cancels a pending reconnect", async (t) => {
  const f = await fixture(t);
  await f.fail();
  await f.select({ type: "live", id: 2, account: {} });
  const count = f.engines.length;
  await f.tick(30000);
  assert.equal(f.engines.length, count);
  assert.equal(f.opened.length, 2);
  await f.fail();
  await f.select(null);
  await f.tick(30000);
  assert.equal(f.opened.length, 2);
  assert.equal(f.closed.length, 2);
});

void test("stable playback restores the automatic retry budget", async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 5; i++) {
    await f.fail();
    await f.tick(15000);
  }
  await f.event("playing");
  await f.tick(30000);
  await f.fail();
  assert.equal(f.state().status, "reconnecting");
  const count = f.engines.length;
  await f.tick(1500);
  assert.equal(f.engines.length, count + 1);
});

void test("a large audio timestamp discontinuity reproduces the library stack overflow and live configuration avoids it", async (t) => {
  const f = await fixture(t);
  const library = path.dirname(desktopRequire.resolve("mpegts.js/package.json"));
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const compiled = ts.transpileModule(readFileSync(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    vm.runInNewContext(compiled, {
      module,
      exports: module.exports,
      Uint8Array,
      ArrayBuffer,
      DataView,
      console,
      require: (name) => {
        if (name.includes("browser.js")) return { default: {} };
        if (name.includes("logger.js")) return { default: { w() {}, v() {}, e() {} } };
        return load(path.resolve(path.dirname(file), name));
      },
    });
    return module.exports;
  }
  const Remuxer = load(path.join(library, "src/remux/mp4-remuxer.js")).default;
  function remux(config) {
    const remuxer = new Remuxer({ isLive: true, ...config });
    remuxer._audioMeta = {
      codec: "mp4a.40.2",
      originalCodec: "mp4a.40.2",
      channelCount: 2,
      refSampleDuration: 1024 / 48,
    };
    remuxer._dtsBase = 0;
    remuxer._audioNextDts = 1000;
    let segment;
    remuxer.onMediaSegment = (_type, value) => {
      segment = value;
    };
    remuxer._remuxAudio({
      type: "audio",
      id: 2,
      sequenceNumber: 0,
      length: 4,
      samples: [0, 22].map((offset) => ({
        dts: 5000000 + offset,
        pts: 5000000 + offset,
        unit: new Uint8Array([1, 2]),
        length: 2,
      })),
    });
    return segment;
  }
  assert.throws(() => remux({ fixAudioTimestampGap: true }), /Maximum call stack size exceeded/);
  assert.equal(remux(f.engines[0].config).sampleCount, 1);
});
