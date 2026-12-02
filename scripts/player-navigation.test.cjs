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
const renderer = path.resolve(__dirname, "../apps/desktop/src/renderer/src");
const translate = (key) => key;
const account = { id: "account-a", name: "Account A" };
const channels = [1, 2].map((id) => ({ id, kind: "live", name: `Arena ${id}`, icon: null }));
function Sidebar() {
  return null;
}
function Player() {
  return null;
}
function Preview() {
  return null;
}
function Empty() {
  return null;
}
const ui = {
  Button: "button",
  Input: "input",
  Tooltip: ({ children }) => children,
  useTheme: () => ({ theme: "dark", toggle() {} }),
};

function text(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(text).join("");
  return value?.props ? text(value.props.children) : "";
}

async function fixture(t) {
  const cache = new Map(),
    storage = new Map();
  const localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, value) => storage.set(key, value),
  };
  const requests = [];
  function load(name) {
    if (cache.has(name)) return cache.get(name).exports;
    const module = { exports: {} };
    cache.set(name, module);
    const compiled = ts.transpileModule(readFileSync(path.join(renderer, name), "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
    vm.runInNewContext(compiled, {
      module,
      exports: module.exports,
      localStorage,
      clearTimeout,
      window: {
        api: {
          accounts: { list: async () => [account] },
          xtream: { accountInfo: async () => ({}) },
        },
      },
      require: (id) => {
        if (id === "react" || id === "react/jsx-runtime") return desktopRequire(id);
        if (id === "react-i18next")
          return { useTranslation: () => ({ t: translate }), Trans: Empty };
        if (id === "@iptv/ui") return ui;
        if (id === "./useDownloads") return { useDownloads: () => ({ items: [] }) };
        if (id === "./useRecordings") return { useRecordings: () => ({ items: [] }) };
        if (id === "./useFavorites") return { useFavorites: () => ({ favorites: [] }) };
        if (id === "./favorites") return { loadFavorites: () => [] };
        if (id === "./components/Sidebar") return { default: Sidebar };
        if (id === "./components/PlayerHost") return { default: Player };
        if (id === "./components/LibraryView") return load("components/LibraryView.tsx");
        if (id === "./components/SearchView") return load("components/SearchView.tsx");
        if (id === "./Previews")
          return {
            Poster: Empty,
            LivePreview: Preview,
            MoviePreview: Preview,
            SeriesPreview: Preview,
          };
        if (id === "../format")
          return {
            smartTitleCase: (value) => value,
            normalizeSearch: (value) => value.toLowerCase(),
          };
        if (id === "../catalog")
          return {
            getCategories: async () => [
              { category_id: "news", category_name: "News" },
              { category_id: "sports", category_name: "Sports" },
            ],
            getStreams: async (_account, kind, category) => {
              requests.push({ kind, category });
              return kind === "live" ? channels : [];
            },
            normalize: (value) => value,
          };
        if (id.startsWith("./components/")) return { default: Empty };
        throw new Error(`Unexpected dependency ${id}`);
      },
    });
    return module.exports;
  }
  let root;
  await Renderer.act(async () => {
    root = Renderer.create(React.createElement(load("App.tsx").default));
  });
  t.after(async () => Renderer.act(async () => root.unmount()));
  return {
    root,
    requests,
    act: (action) => Renderer.act(async () => action()),
    player: () => root.root.findByType(Player).props,
    preview: () => root.root.findByType(Preview).props,
    navigate: async (view) =>
      Renderer.act(async () => root.root.findByType(Sidebar).props.onNavigate(view)),
    button: (label) =>
      root.root.findAllByType("button").find((node) => text(node.props.children).includes(label)),
    originWrapper: () =>
      root.root
        .findAllByType("div")
        .find((node) => ["hidden", "contents"].includes(node.props.className)),
  };
}

void test("closing full playback restores the actual live category and selected channel without reloading", async (t) => {
  const f = await fixture(t);
  await f.act(() => f.button("Sports").props.onClick());
  const rows = f.root.root.findAll((node) => typeof node.props.onDoubleClick === "function");
  await f.act(() => rows[1].props.onClick());
  assert.equal(f.preview().item.id, 2);
  const requests = f.requests.length;
  await f.act(() => f.preview().onPlay({ ...f.preview().item, type: "live", live: true }));
  assert.equal(f.player().mode, "full");
  assert.equal(f.originWrapper().props.className, "hidden");
  assert.equal(f.preview().item.id, 2);
  await f.act(() => f.player().onClose());
  assert.equal(f.player().item, null);
  assert.equal(f.root.root.findByType(Sidebar).props.view, "live");
  assert.equal(f.originWrapper().props.className, "contents");
  assert.equal(f.preview().item.id, 2);
  assert.match(f.button("Sports").props.className, /bg-primary/);
  assert.equal(f.requests.length, requests);
});

void test("search query, results and selection survive expanding and closing playback", async (t) => {
  const f = await fixture(t);
  const input = f.root.root.findByType("input");
  await f.act(() => input.props.onChange({ target: { value: "Arena" } }));
  await f.act(() => f.root.root.findByType("form").props.onSubmit({ preventDefault() {} }));
  const rows = f.root.root.findAll((node) => typeof node.props.onDoubleClick === "function");
  await f.act(() => rows[1].props.onClick());
  const requests = f.requests.length;
  await f.act(() => f.preview().onPlay({ ...f.preview().item, type: "live", live: true }));
  await f.act(() => f.player().onMinimize());
  assert.equal(f.player().mode, "mini");
  assert.equal(f.root.root.findByType(Sidebar).props.view, "search");
  assert.equal(f.preview().item.id, 2);
  await f.act(() => f.player().onExpand());
  await f.act(() => f.player().onClose());
  assert.equal(f.root.root.findByType(Sidebar).props.view, "search");
  assert.equal(f.root.root.findByType("input").props.value, "Arena");
  assert.equal(f.preview().item.id, 2);
  assert.equal(f.requests.length, requests);
});

void test("closing the mini player keeps the currently browsed view", async (t) => {
  const f = await fixture(t);
  await f.act(() => f.preview().onPlay({ ...f.preview().item, type: "live", live: true }));
  await f.navigate("accounts");
  assert.equal(f.player().mode, "mini");
  await f.act(() => f.player().onClose());
  assert.equal(f.root.root.findByType(Sidebar).props.view, "accounts");
  assert.equal(f.player().item, null);
});
