import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { gitReaderFile, reportBinary, startReport } from "../../internal/report/page.js";
import { mountFiles } from "../ribbon-reader.js";
import { createReview } from "../../internal/report/comments.js";
import { mount } from "../viewer.js";
import { reportMarkdown } from "../ribbon-markdown.js";
import { fakeDom } from "./fake-dom.js";

const summary = { kind: "summary", changes: 0, reason: "binary content", binary: { old: { size: 2 }, new: { size: 3 } } };
const pixel = { size: 1, format: "png", width: 1, height: 1 };
const image = { kind: "image", binary: { old: pixel, new: pixel } };

test("the read-only Files mount follows a bounded viewport and releases distant readers", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const { doc, win } = env;
  const panel = env.container();
  panel.clientTop = 0;
  panel.clientHeight = 240;
  panel.scrollHeight = 1800;
  panel.scrollTop = 0;
  const root = env.container();
  panel.append(root);
  const files = Array.from({ length: 10 }, (_, ordinal) => ({
    ordinal, oldName: "dir/file-" + ordinal, newName: "dir/file-" + ordinal,
    status: "M", oldMode: "100644", newMode: "100644", changes: 1, kind: "full",
  }));
  const reads = [];
  const disposed = [];
  doc.rectOf = (node) => {
    const section = node.getAttribute("data-index");
    const top = section === null ? 120 : 160 + Number(section) * 180 - panel.scrollTop;
    const height = node === panel ? 240 : node.hasClass("ribbon-header") ? 40 : section === null ? 0 : 180;
    return { top, bottom: top + height, width: 750, height };
  };
  const filesView = mountFiles(root, {
    files: files.map(gitReaderFile), binary: reportBinary, scroller: panel, filesOpen: true,
    read(ordinal) { reads.push(ordinal); return ordinal; },
    async inflate(ordinal) {
      return { oldName: files[ordinal].oldName, newName: files[ordinal].newName, original: "one\n", edits: [[0, 1, "two\n"]] };
    },
    mount(area, record, options) {
      assert.equal(options.scroller, panel);
      assert.equal(options.stickyInset(), 160);
      assert.equal(options.onLineAction, undefined);
      const handle = mount(area, record, options);
      const dispose = handle.dispose;
      handle.dispose = () => { disposed.push(record.newName); dispose(); };
      return handle;
    },
  });
  t.after(filesView.dispose);
  await filesView.ready;
  env.flush();
  const leaves = root.byClass("ribbon-leaf");
  assert.equal(leaves[0].getAttribute("aria-current"), "true");
  leaves[7].click();
  await filesView.ready;
  env.flush();
  assert.equal(leaves[7].getAttribute("aria-current"), "true");
  assert.equal(panel.scrollTop, 7 * 180);
  assert.equal(win.scrollY, 0);
  assert.ok(disposed.includes(files[0].newName));
  assert.ok(!reads.includes(4));
  panel.scrollTop = 8 * 180;
  panel.fire("scroll");
  env.flush();
  assert.equal(leaves[8].getAttribute("aria-current"), "true");
  root.clientWidth = 390;
  env.resize(panel, 390);
  env.flush();
  assert.ok(root.byClass("ribbon-workspace")[0].hasClass("ribbon-stacked"));
  filesView.dispose();
  assert.equal(panel.listenerCount(), 0);
  assert.equal(root.children.length, 0);
  assert.equal(root.hasClass("ribbon-bounded"), false);
  assert.equal(root.style["--ribbon-viewport-height"], "");
});

test("hiding the navigator leaves continuous section and fold state in place", async (t) => {
  const { page, all, get } = await setup(t, [{ lines: 90 }, { lines: 90 }]);
  const viewer = await page.ready;
  const section = all("section")[0];
  viewer.reveal("new", 40);
  const folds = viewer.folds;
  assert.ok(folds.some((fold) => fold.expanded));
  page.showPanel("commits");
  assert.equal(get("tree").hidden, true);
  assert.equal(all("section")[0], section);
  assert.equal(await page.ready, viewer);
  assert.deepEqual(viewer.folds, folds);
  page.showPanel("files");
  assert.equal(get("tree").hidden, false);
  assert.equal(await page.ready, viewer);
});

test("a narrower image section keeps the same file when changing navigators", async (t) => {
  const { page, env, heights, selected } = await setup(t, [image, summary], {
    inflate: async () => ({}),
    mount: async () => ({ changes: 1, attach() {}, dispose() {} }),
  });
  heights[0] = 900;
  env.win.scrollBy(0, 600);
  env.flush();
  assert.equal(page.position().offset, 600);
  page.showPanel("commits", () => { heights[0] = 250; });
  env.flush();
  env.flush();
  env.flush();
  assert.equal(selected(), 0);
  assert.equal(page.position().offset, 248);
});

test("the merged history header keeps the current image's tools with its file", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const root = env.container(850);
  const files = [0, 1].map((ordinal) => ({
    ordinal, ...image, changes: 1, status: "M",
    oldName: "folder/image-" + ordinal + ".png", newName: "folder/image-" + ordinal + ".png",
  }));
  const tools = new Map();
  const view = mountFiles(root, {
    files: files.map(gitReaderFile), binary: reportBinary, filesOpen: true, mergedHeader: true,
    read: (ordinal) => ordinal, mount,
    images: {
      inflate: async (ordinal) => ordinal,
      async mount(ordinal) {
        return {
          changes: 1,
          attach(container, host) {
            const button = env.doc.createElement("button");
            tools.set(ordinal, button);
            host.append(button);
          },
          dispose() {},
        };
      },
    },
  });
  t.after(view.dispose);
  await view.ready;
  const header = root.byClass("ribbon-header")[0];
  assert.equal(header.contains(tools.get(0)), true);
  assert.equal(header.byClass("ribbon-path")[0].textContent, files[0].newName);
  env.flush();
  await new Promise((resolve) => setImmediate(resolve));
  const second = tools.get(1);
  const area = root.byClass("ribbon-comparison")[0];
  area.fire("pointerdown", { target: second });
  env.doc.activeElement = second;
  area.fire("focusin", { target: second });
  assert.equal(header.contains(second), false);
  area.fire("click", { target: second, detail: 1 });
  await view.ready;
  assert.equal(header.contains(tools.get(0)), false);
  assert.equal(header.contains(tools.get(1)), true);
  assert.equal(env.doc.activeElement, second);
  assert.equal(header.byClass("ribbon-path")[0].textContent, files[1].newName);
  view.showPanel("commits");
  assert.equal(header.contains(tools.get(1)), true);
});

test("the merged header measures its wrapped file before compensating scroll", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const panel = env.container(390);
  const root = env.container(390);
  panel.append(root);
  Object.assign(panel, { clientTop: 0, clientHeight: 400, scrollHeight: 1600, scrollTop: 0 });
  const names = ["first", "second long path"];
  const files = names.map((name, ordinal) => ({
    ordinal, oldName: name, newName: name, status: "M", kind: "summary", changes: 0, reason: "binary content",
  }));
  const path = () => root.byClass("ribbon-header")[0]?.byClass("ribbon-path")[0]?.textContent;
  const headHeight = () => path() === names[1] ? 65 : 43;
  env.doc.rectOf = (node) => {
    const index = Number(node.getAttribute("data-index"));
    const top = node.hasClass("ribbon-section") ? headHeight() + index * 450 - panel.scrollTop : 0;
    const height = node.hasClass("ribbon-header") ? headHeight() : node.hasClass("ribbon-section-head") ? 34
      : node.hasClass("ribbon-section") ? 450 : 0;
    return { top, bottom: top + height, height, width: 390 };
  };
  const view = mountFiles(root, { files: files.map(gitReaderFile), mount, mergedHeader: true, filesOpen: true, scroller: panel });
  t.after(view.dispose);
  await view.ready;
  env.flush();
  await Promise.resolve();
  env.flush();
  panel.scrollTop = 485;
  panel.fire("scroll");
  env.flush();
  assert.equal(path(), names[1]);
  assert.equal(root.byClass("ribbon-workspace")[0].style["--ribbon-inset"], "65px");
  env.resize(root.byClass("ribbon-header")[0], 390);
  env.flush();
  panel.scrollTop++;
  panel.fire("scroll");
  env.flush();
  assert.equal(path(), names[1]);
});

// Place short sections one after another. Keep the viewport small enough to exercise eviction.
async function setup(t, extra, images, options) {
  const env = fakeDom();
  const { win, doc } = env;
  win.innerHeight = 300;
  const root = env.container();
  const get = (name, node = root) => node.byClass("ribbon-" + name)[0];
  const all = (name) => root.byClass("ribbon-" + name);
  const selected = () => Number(get("picker").value);
  const key = (key, target) => doc.fire("keydown", { key, target: target || doc }).defaultPrevented;
  const loaded = extra.map(() => Promise.withResolvers());
  const reads = [];
  const mounted = new Map();
  const jumps = [];
  const heights = extra.map(() => 180);
  const top = (i) => 50 + heights.slice(0, i).reduce((a, b) => a + b, 0) - win.scrollY;
  const rect = (top, height) => ({ top, bottom: top + height, height, width: 750 });
  doc.rectOf = (node) => {
    if (node.hasClass("ribbon-header")) return rect(0, 50);
    if (node.hasClass("ribbon-section-head")) return rect(50, 30);
    if (node.hasClass("ribbon-section")) {
      const i = all("section").indexOf(node);
      return rect(top(i), heights[i]);
    }
    if (node.hasClass("gr-line") || node.hasClass("gr-urow")) {
      const i = all("section").indexOf(node.closest(".ribbon-section"));
      return rect((i < 0 ? 50 - win.scrollY : top(i) + 30) + node.parent.children.indexOf(node) * 20, 20);
    }
  };
  const files = extra.map((overrides, ordinal) => {
    const name = overrides.newName || "dir/file-" + ordinal;
    return { ordinal, oldName: name, newName: name, status: "M", oldMode: "100644", newMode: "100644",
      changes: 1, kind: "full", ...overrides };
  });
  const index = Buffer.from(JSON.stringify({ scope: { title: "Test" }, files })).toString("base64");
  doc.getElementById = (id) => {
    if (id === "ribbon") return root;
    if (id === "ribbon-index") return { textContent: index };
    const i = Number(id.slice("ribbon-file-".length));
    reads.push(i);
    const { oldName, newName, changes } = files[i];
    const edits = Array.from({ length: changes }, (_, k) => [k ? files[i].gap ?? 2 : files[i].firstEdit ?? 10, 1, files[i].insert ?? "changed\n"]);
    const record = { oldName, newName, original: ("line " + i + "\n").repeat(files[i].lines ?? 26), edits };
    return { textContent: gzipSync(JSON.stringify(record)).toString("base64") };
  };
  const review = createReview();
  const page = startReport(doc, mountFiles, (area, record, options) => {
    area.clientWidth = 750;
    const viewer = mount(area, record, { ...options, formatter: reportMarkdown });
    const i = files.findIndex((f) => f.newName === record.newName);
    const { goTo, dispose } = viewer;
    viewer.goTo = (change) => { jumps.push([i, change]); return goTo(change); };
    viewer.dispose = () => { mounted.delete(i); dispose(); };
    mounted.set(i, { area, viewer, options });
    setImmediate(loaded[i].resolve);
    return viewer;
  }, review, images, options);
  t.after(() => {
    page.dispose();
    env.restore();
  });
  await page.ready;
  async function toggle() {
    assert.ok(get("files"), "the header has a Files button");
    get("files").click();
    await page.ready;
    env.flush();
  }
  const waitFor = (index) => loaded[index].promise;
  return { env, page, root, get, all, key, reads, review, mounted, selected, toggle, jumps, heights, waitFor };
}

test("closing and reopening Files restores a summary relative to its own section", async (t) => {
  const { env, page, all, get, toggle, heights } = await setup(t, [{}, summary, {}]);
  all("leaf")[1].click();
  await page.ready;
  env.win.scrollBy(0, 35);
  env.flush();
  assert.equal(get("picker").value, "1");
  assert.equal(page.position().offset, 35);
  await toggle();
  assert.equal(env.win.scrollY, 35);
  heights[0] += 92;
  await toggle();
  assert.equal(get("picker").value, "1");
  assert.equal(page.position().offset, 35);
  assert.equal(env.win.scrollY, heights[0] + 35);
});

test("retrying a damaged comparison starts at its first change", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const root = env.container(600);
  const name = "retry.txt";
  const file = { ordinal: 0, oldName: name, newName: name, status: "M", kind: "full", changes: 2 };
  let fetches = 0;
  const view = mountFiles(root, {
    files: [gitReaderFile(file)], mount, filesOpen: false,
    fetchRecord: async (info) => ({ info, encoded: ++fetches }),
    async inflate(record) {
      if (record === 1) throw new Error("Damaged record");
      return { oldName: name, newName: name, original: "one\ntwo\nthree\n", edits: [[0, 1, "first\n"], [1, 1, "last\n"]] };
    },
  });
  t.after(view.dispose);
  assert.equal(await view.ready, null);
  const handle = await view.retry();
  assert.equal(handle.active, 0);
  assert.equal(root.byClass("ribbon-counter")[0].textContent, "1 / 2");
  root.byClass("ribbon-next")[0].click();
  assert.equal(handle.active, 1);
  const saved = view.position();
  view.dispose();
  const other = { ...file, oldName: "summary.bin", newName: "summary.bin", kind: "summary", changes: 0, reason: "binary content" };
  const restored = mountFiles(root, {
    filesOpen: false, initialPosition: saved,
    files: [other, { ...file, ordinal: 1 }].map(gitReaderFile), mount,
    read: () => undefined,
    inflate: async () => ({ oldName: name, newName: name, original: "one\ntwo\nthree\n", edits: [[0, 1, "first\n"], [1, 1, "last\n"]] }),
  });
  t.after(restored.dispose);
  assert.equal((await restored.ready).active, 1);
  assert.equal(restored.position().id, saved.id);
});

test("Rendered follows late neighbors, Files switches and a markup button in a different section", async (t) => {
  const { get, page, env, mounted, toggle, selected, waitFor } = await setup(t, [
    { newName: "first.md" }, { newName: "other.markdown", changes: 2, insert: "**line 1**\n" },
  ]);
  const button = get("rendered");
  assert.ok((await page.ready).rendered);
  env.flush();
  button.click();
  await waitFor(1);
  assert.equal(mounted.get(1).viewer.rendered, false, "the later mount uses the current preference");
  button.click();
  assert.ok(mounted.get(0).viewer.rendered);
  const neighbor = mounted.get(1).viewer;
  assert.ok(neighbor.rendered);
  assert.equal(selected(), 0);
  neighbor.lineAt("new", 14).byClass("gr-markup")[0].click();
  assert.equal(await page.ready, neighbor);
  assert.equal(selected(), 1);
  assert.equal(neighbor.active, 1);
  assert.equal(get("counter").textContent, "3 / 3");
  assert.equal(button.getAttribute("aria-pressed"), "false");
  assert.ok([...mounted.values()].every(({ viewer }) => !viewer.rendered));
  for (let i = 0; i < 2; i++) {
    await toggle();
    assert.equal((await page.ready).rendered, false);
    assert.equal((await page.ready).active, 1);
  }
});

test("a delayed scroll after reformatting two sections keeps the selected Unified change", async (t) => {
  const { env, page, get, all, waitFor, heights } = await setup(t, [
    { newName: "guide.md" }, { newName: "other.md", changes: 3, firstEdit: 1, gap: 1, lines: 12 },
  ]);
  env.flush();
  await waitFor(1);
  env.flush();
  get("unified").click();
  env.flush();
  all("leaf")[1].click();
  const viewer = await page.ready;
  env.flush();
  const rect = env.doc.rectOf;
  env.doc.rectOf = (node) => {
    // Switching to source shortens the preceding file but wraps lines in the current one.
    heights[0] = all("section")[0].byClass("gr-rendered").length ? 180 : 130;
    if (node.hasClass("gr-unified")) return { ...rect(node.closest(".ribbon-section")), bottom: 500 };
    const box = rect(node);
    if (!node.hasClass("gr-urow")) return box;
    const top = box.top + (node.byClass("gr-rendered").length ? 0 : 8 * node.parent.children.indexOf(node));
    return { ...box, top, bottom: top + 20 };
  };
  env.win.scrollBy(0, 200 - env.win.scrollY);
  env.flush();
  viewer.activate(0);
  assert.equal(get("counter").textContent, "2 / 4");
  get("rendered").click();
  env.flush();
  env.flush();
  assert.equal(get("counter").textContent, "2 / 4");
  assert.equal(viewer.active, 0);
});

test("a short Markdown section at the sticky inset stays there when formatting grows taller", async (t) => {
  const { env, page, get, all } = await setup(t, [
    summary, { newName: "guide.md", firstEdit: 1, lines: 6 }, summary,
  ]);
  all("leaf")[1].click();
  await page.ready;
  get("unified").click();
  env.flush();
  const rect = env.doc.rectOf;
  env.doc.rectOf = (node) => {
    const box = rect(node);
    if (!node.hasClass("gr-urow") || !node.byClass("gr-rendered").length) return box;
    const top = box.top + node.parent.children.indexOf(node) * 10;
    return { ...box, top, bottom: top + 30 };
  };
  const top = () => all("section")[1].getBoundingClientRect().top;
  env.win.scrollBy(0, top() - 50);
  env.flush();
  assert.equal(top(), 50);
  for (let i = 0; i < 2; i++) {
    get("rendered").click();
    env.flush();
    assert.equal(top(), 50);
  }
});

test("View markup supersedes the reading line captured by a pending resize", async (t) => {
  const { env, page, get } = await setup(t, [
    { newName: "guide.md", changes: 2, insert: "**line 0**\n" },
  ], null, { filesOpen: false });
  const viewer = await page.ready;
  env.flush();
  get("workspace").clientWidth = 950;
  env.win.fire("resize");
  viewer.lineAt("new", 14).byClass("gr-markup")[0].click();
  env.flush();
  env.flush();
  assert.equal(viewer.rendered, false);
  assert.equal(viewer.active, 1);
  assert.equal(get("counter").textContent, "2 / 2");
});

test("single-file Markdown keeps the reading line across a narrower layout and back", async (t) => {
  const { page, get, env } = await setup(t, [{ newName: "guide.md", changes: 2 }], null, { filesOpen: false });
  const viewer = await page.ready;
  const workspace = get("workspace");
  const rect = env.doc.rectOf;
  env.doc.rectOf = (node) => {
    const box = rect(node);
    // The page has already narrowed before the viewer selects Unified.
    if (node.hasClass("gr-line") && (parseFloat(workspace.style.width) || workspace.clientWidth) === 562) {
      return { ...box, top: box.top + 80, bottom: box.bottom + 80 };
    }
    return box;
  };
  viewer.activate(1);
  assert.ok(viewer.restore({ side: "new", line: 14, offset: 0 }));
  const anchor = viewer.anchor();
  for (const width of [562, 1000]) {
    workspace.clientWidth = width;
    env.win.fire("resize");
    env.resize(get("comparison"), width);
    env.flush();
    env.flush();
    env.flush();
    assert.equal(viewer.view, width === 562 ? "unified" : "split");
    assert.equal(viewer.active, 1);
    assert.deepEqual(viewer.anchor(), anchor);
  }
});

test("a single file opens directly in Files with the first change active and both edges folded", async (t) => {
  const { page, get, reads, toggle } = await setup(t, [{ changes: 2 }]);
  assert.equal(get("files").getAttribute("aria-expanded"), "true");
  assert.equal(get("leaf").getAttribute("aria-current"), "true");
  assert.deepEqual(reads, [0]);
  assert.equal(get("counter").textContent, "1 / 2");
  const viewer = await page.ready;
  assert.equal(viewer.active, 0);
  assert.deepEqual(viewer.folds.map((f) => f.expanded), [false, false]);
  await toggle();
  assert.equal(get("picker").hidden, false);
  assert.equal((await page.ready).folds.length, 0);
});

test("Files starts with a compact tree in review order and Escape keeps the current file", async (t) => {
  const { get, all, root, page, key, reads } = await setup(t, [
    { newName: "__proto__/a/b/first", status: "A" },
    { newName: "__proto__/a/b/<img>", oldName: "old/file", status: "R", counts: { additions: 2, removals: 1 } },
    summary,
  ]);
  assert.deepEqual(reads, [0]);
  assert.match(get("files").textContent, /Files.*3/);
  assert.equal(get("files").getAttribute("aria-expanded"), "true");
  assert.equal(get("files").getAttribute("aria-controls"), get("tree").getAttribute("id"));
  assert.equal(get("picker").hidden, true);
  assert.equal(get("folder").textContent, "__proto__/a/b");
  assert.deepEqual(all("leaf").map((node) => node.textContent), ["firstA", "<img>R", "file-2M"]);
  assert.match(all("leaf")[1].getAttribute("title"), /<img>.*old\/file/);
  assert.equal(root.byTag("img").length, 0);
  get("folder").click();
  assert.equal(get("folder").getAttribute("aria-expanded"), "false");
  key("ArrowRight");
  await page.ready;
  assert.equal(get("folder").getAttribute("aria-expanded"), "true");
  assert.equal(all("leaf")[1].getAttribute("aria-current"), "true");
  assert.match(all("section-head")[1].textContent, /<img>.*old\/file.*Renamed.*\+2.*−1/);
  assert.ok(key("Escape", all("leaf")[1]));
  await page.ready;
  assert.equal(get("picker").hidden, false);
  assert.equal(get("picker").value, "1");
  assert.equal(root.byClass("gr-viewer").length, 1);
});

test("the tree marks folders, sources, tests, JSON, Markdown and unknown files without changing labels or order", async (t) => {
  const files = [
    { newName: "src/http/client.ts", status: "A" },
    { newName: "src/http/client.spec.js" },
    { newName: "src/http/client_test.go", status: "D" },
    { newName: "src/http/settings.JSON" },
    { newName: "src/http/README.md", status: "R", oldName: "guide.md" },
    { newName: "src/http/<img>.unknown" },
    { newName: "src/http/main.go" },
    { newName: "test/client.js" },
  ];
  const { get, all, root } = await setup(t, files);
  const leaves = all("leaf");
  assert.equal(get("folder").textContent, "src/http");
  assert.equal(get("folder").byTag("svg").length, 2);
  assert.ok(get("folder").byTag("svg").every((svg) => svg.getAttribute("aria-hidden") === "true"));
  assert.deepEqual(leaves.map((leaf) => leaf.getAttribute("data-type")),
    ["source", "test", "test", "json", "markdown", "file", "source", "test"]);
  const shapes = leaves.map((leaf) => leaf.byTag("path")[0].getAttribute("d"));
  assert.equal(new Set(shapes.slice(0, 6)).size, 5);
  assert.deepEqual(all("code").map((node) => node.textContent), ["A", "M", "D", "M", "R", "M", "M", "M"]);
  for (const [i, leaf] of leaves.entries()) {
    assert.equal(leaf.byTag("svg")[0].getAttribute("aria-hidden"), "true");
    assert.equal(get("basename", leaf).textContent, files[i].newName.split("/").at(-1));
    assert.equal(leaf.getAttribute("aria-label"), leaf.getAttribute("title"));
    assert.ok(leaf.getAttribute("title").startsWith(files[i].newName));
  }
  assert.equal(leaves[4].getAttribute("title"), "src/http/README.md (was guide.md) · Renamed");
  assert.equal(root.byTag("img").length, 0);
});

test("the tree classifies quoted paths and keeps combining marks with their letters", async (t) => {
  const quoted = '"dir/file\\tname.test.ts"';
  const { get, all } = await setup(t, [{ newName: quoted }, { newName: "caffe\u0301file.js" }]);
  const [testFile, source] = all("leaf");
  assert.equal(testFile.getAttribute("data-type"), "test");
  assert.equal(testFile.getAttribute("title"), quoted + " · Modified");
  assert.equal(get("basename", source).textContent, "caffe\u0301file.js");
  assert.ok(get("stem", source).textContent.includes("e\u0301"));
});

test("a 225px tree keeps the distinguishing prefix when a long common suffix would crowd it out", async (t) => {
  const names = ["client-A-long-shared-component.test.ts", "client-B-long-shared-component.test.ts",
    "client_initialization.integration.spec.ts", "client_processing.integration.spec.ts"];
  const { get, all } = await setup(t, names.map((name) => ({ newName: "test/" + name })));
  // One folder indent, padding, icon, gaps and status leave about 21 monospaced characters.
  const available = Math.floor((225 - 71) / 7.25);
  const shown = all("leaf").map((leaf) => {
    const end = get("ending", leaf).textContent.slice(4 - available);
    return get("stem", leaf).textContent.slice(0, available - end.length - 1) + "…" + end;
  });
  assert.equal(new Set(shown).size, names.length);
  assert.ok(shown.every((label, i) => label.startsWith(names[i].slice(0, 8)) && label.endsWith(names[i].slice(-8))));
});

test("middle truncation preserves distinct endings for similar test files", async (t) => {
  const names = ["retry-policy.integration.test.ts", "retry-policy.test.ts",
    "retry-policy.fast.browser.test.ts", "retry-policy.slow.browser.test.ts"];
  const { get, all } = await setup(t, names.map((name) => ({ newName: "test/http/" + name })));
  const endings = all("leaf").map((leaf, i) => {
    const start = get("stem", leaf).textContent;
    const end = get("ending", leaf).textContent;
    assert.equal(start + end, names[i]);
    assert.ok(start.startsWith("retry"));
    assert.ok(end.endsWith(".test.ts"));
    return end;
  });
  assert.equal(new Set(endings).size, names.length);
});

test("the Files separator adjusts by keyboard, clamps to the workspace and remembers the chosen width", async (t) => {
  const { get, toggle, env, selected } = await setup(t, [{}, {}]);
  const divider = get("divider");
  const workspace = get("workspace");
  const key = (key, shiftKey = false) => divider.fire("keydown", { key, shiftKey }).defaultPrevented;
  const width = (pixels) => {
    assert.equal(divider.getAttribute("aria-valuenow"), String(pixels));
    assert.equal(divider.getAttribute("aria-valuetext"), pixels + " pixels");
    assert.equal(workspace.style["--ribbon-tree-width"], pixels + "px");
  };
  assert.equal(divider.getAttribute("role"), "separator");
  assert.equal(divider.getAttribute("tabindex"), "0");
  assert.equal(divider.getAttribute("aria-orientation"), "vertical");
  assert.equal(divider.getAttribute("aria-controls"), get("tree").getAttribute("id"));
  assert.equal(divider.getAttribute("aria-valuemin"), "164");
  assert.equal(divider.getAttribute("aria-valuemax"), "460");
  width(225);
  assert.ok(key("ArrowRight"));
  width(233);
  assert.ok(key("ArrowLeft", true));
  width(201);
  assert.ok(!key("ArrowUp"));
  key("Home");
  key("ArrowLeft");
  width(164);
  workspace.clientWidth = 1600;
  env.win.fire("resize");
  key("End");
  width(520);
  workspace.clientWidth = 800;
  env.win.fire("resize");
  width(368);
  assert.equal(divider.getAttribute("aria-valuemax"), "368");
  workspace.clientWidth = 390;
  env.win.fire("resize");
  assert.ok(divider.hidden);
  workspace.clientWidth = 1600;
  env.win.fire("resize");
  width(520);
  await toggle();
  assert.ok(divider.hidden);
  await toggle();
  assert.equal(divider.hidden, false);
  width(520);
  assert.equal(selected(), 0);
});

test("stacking and unstacking Files retains the current file and keeps its row in the shorter tree", async (t) => {
  const { get, all, env, page, selected } = await setup(t, [{}, {}, {}, {}]);
  const tree = get("tree");
  tree.scrollTop = 0;
  const leaf = all("leaf")[2];
  leaf.click();
  await page.ready;
  env.flush();
  const layout = env.doc.rectOf;
  env.doc.rectOf = (node) => {
    const above = get("workspace").hasClass("ribbon-stacked");
    if (node === tree) return { top: 50, height: above ? 56 : 250, bottom: above ? 106 : 300 };
    if (node === leaf) return { top: 106 - tree.scrollTop, bottom: 134 - tree.scrollTop, height: 28 };
    const box = layout(node);
    if (above && box && node.closest(".ribbon-section")) return { ...box, top: box.top + 56, bottom: box.bottom + 56 };
    return box;
  };
  get("workspace").clientWidth = 390;
  env.win.fire("resize");
  env.resize(tree, 390);
  env.flush();
  env.flush();
  assert.equal(leaf.getBoundingClientRect().bottom, tree.getBoundingClientRect().bottom);
  get("workspace").clientWidth = 1000;
  env.win.fire("resize");
  env.resize(tree, 225);
  env.win.scrollBy(0, -3); // Reflow can round several section heights.
  env.flush();
  env.flush();
  env.flush();
  assert.equal(selected(), 2);
  assert.equal(all("section")[2].getBoundingClientRect().top, 50);
});

test("resizing the tree leaves the names under inspection in place until its height changes", async (t) => {
  const { get, env } = await setup(t, [{}]);
  const tree = get("tree");
  const layout = env.doc.rectOf;
  let height = 250;
  env.doc.rectOf = (node) => {
    if (node === tree) return { top: 50, height, bottom: 50 + height };
    if (node.hasClass("ribbon-leaf")) return { top: 50 - tree.scrollTop, bottom: 78 - tree.scrollTop, height: 28 };
    return layout(node);
  };
  tree.scrollTop = 0;
  env.resize(tree, 225);
  tree.scrollTop = 510;
  get("divider").fire("keydown", { key: "ArrowRight" });
  env.resize(tree, 233);
  env.flush();
  env.flush();
  assert.equal(tree.scrollTop, 510);
  height = 80;
  env.resize(tree, 233);
  assert.equal(tree.scrollTop, 0);
});

test("stacking and unstacking Files restores the source line after the preceding lines wrap", async (t) => {
  const { get, env, mounted, heights } = await setup(t, [{ changes: 4 }]);
  const { area, viewer } = mounted.get(0);
  const workspace = get("workspace");
  let stacked = false;
  heights[0] = 2200;
  env.flush();
  const layout = env.doc.rectOf;
  env.doc.rectOf = (node) => {
    const box = layout(node);
    if (!node.hasClass("gr-line") && !node.hasClass("gr-urow")) return box;
    const height = workspace.hasClass("ribbon-stacked") ? 60 : 20;
    const top = 80 - env.win.scrollY + node.parent.children.indexOf(node) * height;
    return { top, bottom: top + height, height };
  };
  viewer.activate(2);
  const point = { side: "new", line: 17, offset: 0 };
  assert.ok(viewer.restore(point));
  for (const width of [680, 1230]) {
    stacked = width === 680;
    workspace.clientWidth = width;
    env.win.fire("resize");
    env.resize(area, stacked ? width : width - 225);
    env.flush();
    env.flush();
    env.flush();
    assert.equal(viewer.view, stacked ? "unified" : "split");
    assert.deepEqual(viewer.anchor(), point);
  }
});

test("a height-only resize while scrolling the stacked view still follows the next file", async (t) => {
  const { env, get, selected } = await setup(t, [{}, {}, {}]);
  get("workspace").clientWidth = 390;
  env.win.fire("resize");
  env.flush();
  env.flush();
  env.win.innerHeight += 40;
  env.win.fire("resize");
  env.win.scrollBy(0, 185 - env.win.scrollY);
  env.flush();
  assert.equal(selected(), 1);
});

test("double-click and Enter fit visible names, then restore the manual width", async (t) => {
  const { get, env, toggle } = await setup(t, [{ newName: "short.ts" }, { newName: "dir/long-name.test.ts" }]);
  const divider = get("divider");
  const width = () => Number(divider.getAttribute("aria-valuenow"));
  const layout = env.doc.rectOf;
  env.doc.rectOf = (node) => {
    if (node.hasClass("ribbon-tree")) return { width: width(), top: 0, bottom: 300 };
    if (node.hasClass("ribbon-paths")) {
      if (!node.hasClass("ribbon-measure")) return { width: width() - 13 };
      return { width: get("branch").hidden ? 90 : 300.5 };
    }
    return layout(node);
  };
  divider.fire("keydown", { key: "ArrowRight" });
  divider.fire("dblclick");
  assert.equal(width(), 314);
  get("folder").click();
  assert.equal(width(), 164);
  get("folder").click();
  assert.equal(width(), 314);
  await toggle();
  await toggle();
  assert.equal(width(), 314);
  assert.ok(divider.fire("keydown", { key: "Enter" }).defaultPrevented);
  assert.equal(width(), 233);
  divider.fire("keydown", { key: " " });
  assert.equal(width(), 314);
  divider.fire("dblclick");
  assert.equal(width(), 233);
});

test("dragging captures only the primary pointer and releases it on cancel, loss and disposal", async (t) => {
  const { get, env, page } = await setup(t, [{}]);
  const divider = get("divider");
  let captured;
  divider.setPointerCapture = (id) => { captured = id; };
  divider.releasePointerCapture = (id) => { assert.equal(id, captured); captured = undefined; };
  divider.hasPointerCapture = (id) => id === captured;
  const pointer = (type, x, id = 1, button = 0) => divider.fire(type, { pointerId: id, clientX: x, button });
  const width = () => Number(divider.getAttribute("aria-valuenow"));
  pointer("pointerdown", 225, 1, 2);
  assert.equal(captured, undefined);
  pointer("pointerdown", 227);
  assert.equal(captured, 1);
  pointer("pointermove", 300, 2);
  pointer("pointermove", 228);
  assert.equal(width(), 225);
  pointer("pointermove", 310);
  assert.equal(width(), 308);
  pointer("pointermove", 1000);
  assert.equal(width(), 460);
  pointer("pointercancel", 1000);
  assert.equal(captured, undefined);
  pointer("pointermove", 150);
  assert.equal(width(), 460);
  pointer("pointerdown", 460);
  pointer("pointermove", 100);
  assert.equal(width(), 164);
  captured = undefined;
  pointer("lostpointercapture", 100);
  pointer("pointermove", 450);
  assert.equal(width(), 164);
  pointer("pointerdown", 164);
  page.dispose();
  assert.equal(captured, undefined);
  assert.deepEqual([divider.listenerCount(), env.win.listenerCount(), env.frames.size, env.live().length], [0, 0, 0, 0]);
});

test("resizing Files preserves a wrapped line through reflow and automatic view switches", async (t) => {
  const { env, get, mounted, selected, heights } = await setup(t, [{ changes: 4 }]);
  const { area, viewer } = mounted.get(0);
  const divider = get("divider");
  heights[0] = 1200;
  env.flush();
  const layout = env.doc.rectOf;
  env.doc.rectOf = (node) => {
    const box = layout(node);
    if (!node.hasClass("gr-line") && !node.hasClass("gr-urow")) return box;
    const extra = Number(divider.getAttribute("aria-valuenow")) - 225;
    return { ...box, top: box.top + extra, bottom: box.bottom + extra };
  };
  viewer.activate(2);
  assert.ok(viewer.restore({ side: "new", line: 17, offset: 0 }));
  const point = viewer.anchor();
  for (const [key, width, view] of [["ArrowRight", 742, "split"], ["End", 515, "unified"], ["Home", 811, "split"]]) {
    divider.fire("keydown", { key });
    env.resize(area, width);
    env.flush();
    env.flush();
    env.flush();
    assert.equal(viewer.view, view);
    assert.deepEqual(viewer.anchor(), point);
    assert.equal(viewer.active, 2);
    assert.equal(selected(), 0);
  }
});

test("scroll selects the top section without jumping, mounts neighbors and releases distant files", async (t) => {
  const { env, page, selected, mounted, all, get, reads, jumps, key, waitFor } =
    await setup(t, [...Array(24).fill({ changes: 2 }), summary]);
  assert.deepEqual(reads, [0]);
  env.flush();
  await t.test("the adjacent viewer mounts without a jump", async () => {
    await waitFor(1);
    assert.ok(mounted.has(1));
    assert.ok(jumps.every(([i]) => i === 0));
    assert.ok(reads.length < 10);
    assert.equal(mounted.get(0).options.stickyInset(), 80);
    assert.equal(mounted.get(1).options.ownsScroll(), false);
    assert.equal(mounted.get(0).options.ownsScroll(), true);
    for (const { area } of mounted.values()) env.resize(area, 719);
    assert.equal(get("split").disabled, true);
    for (const { area } of mounted.values()) env.resize(area, 720);
    assert.equal(get("split").disabled, false);
  });
  env.win.scrollBy(0, 180 - env.win.scrollY);
  env.flush();
  assert.equal(selected(), 1);
  assert.equal(mounted.get(1).viewer.active, 0, "a short section acquires an outline without a jump");
  assert.equal(env.win.scrollY, 180);
  env.win.scrollBy(0, -20);
  env.flush();
  assert.equal(selected(), 0);
  env.win.scrollBy(0, 8 * 180 - env.win.scrollY);
  env.flush();
  assert.equal((await page.ready).active, 0, "the current section can finish loading after the scroll");
  assert.equal(env.win.scrollY, 8 * 180);
  env.win.scrollBy(0, 16 * 180 - env.win.scrollY);
  env.flush();
  assert.equal(selected(), 16);
  key("ArrowDown");
  assert.equal((await page.ready).active, 1, "an arrow can target a file still loading after a scroll");
  all("leaf")[21].click();
  const stale = page.ready;
  all("leaf")[23].click();
  key("ArrowDown");
  await page.ready;
  env.flush();
  assert.equal(await stale, null);
  assert.equal(selected(), 23);
  assert.equal(get("counter").textContent, "48 / 48");
  assert.ok(!mounted.has(0));
  assert.ok(mounted.size < 10);
  all("leaf")[24].click();
  await page.ready;
  env.win.fire("scroll");
  env.flush();
  assert.equal(selected(), 24);
  assert.equal(env.win.scrollY, 24 * 180);
  assert.ok(get("next").disabled);
  key("ArrowUp");
  await page.ready;
  assert.equal(get("counter").textContent, "48 / 48");
  page.dispose();
  assert.deepEqual([env.win.listenerCount(), env.doc.listenerCount(), env.frames.size, env.live().length], [0, 0, 0, 0]);
});

test("mode switches restore the reading line and revisits open both hidden ends of a range", async (t) => {
  const { page, get, toggle, review, env } = await setup(t, [{}], null, { filesOpen: false });
  const full = await page.ready;
  const line = full.anchor().line;
  assert.ok(line < 8);
  await toggle();
  const folded = await page.ready;
  assert.equal(folded.anchor().line, line);
  assert.ok(folded.folds[0].expanded);
  assert.equal(folded.folds[1].expanded, false);
  await toggle();
  assert.equal((await page.ready).anchor().line, line);
  const start = { ordinal: 0, side: "new", line: 2, order: 2 };
  review.begin(start, { ...start, line: 24 }, (side, first, last) => "example\n".repeat(last - first + 1));
  review.write("check the whole range");
  review.save();
  await toggle();
  get("comparison").byClass("gr-fold-button")[0].click();
  get("comments").click();
  get("list").fire("click", { target: get("revisit") });
  env.flush();
  const shown = await page.ready;
  assert.ok(shown.folds.every((f) => f.expanded));
  assert.ok(get("range", shown.lineAt("new", 24)));
  assert.ok(get("marker", shown.lineAt("new", 2)));
});

test("revisiting a comment opens the folds between its two visible endpoints", async (t) => {
  const { page, get, review, all, toggle } = await setup(t, [{ changes: 3, firstEdit: 0, gap: 26, lines: 55 }]);
  await toggle();
  const full = await page.ready;
  assert.deepEqual(full.folds, []);
  const start = { ordinal: 0, side: "new", line: 4, order: 4 };
  review.begin(start, { ...start, line: 52 }, full.rangeText);
  review.write("check the whole range");
  review.save();
  await toggle();
  const folded = await page.ready;
  assert.deepEqual(folded.folds.map((f) => f.expanded), [false, false]);
  assert.ok(folded.lineAt("new", 4));
  assert.ok(folded.lineAt("new", 52));
  get("comments").click();
  get("list").fire("click", { target: get("revisit") });
  assert.deepEqual(folded.folds.map((f) => f.expanded), [true, true]);
  assert.equal(all("range").length, 49);
  assert.ok(get("marker", folded.lineAt("new", 4)));
});

test("a visible neighbor owns its line draft, and a binary summary takes its own file comment", async (t) => {
  const { env, page, review, get, all, key, toggle, selected, mounted, waitFor } = await setup(t, [{}, {}, summary]);
  env.flush();
  await waitFor(1);
  const { viewer, area } = mounted.get(1);
  const row = viewer.lineAt("new", 11);
  area.byClass("gr-viewer")[0].fire("pointerover", { target: row });
  row.byClass("gr-action")[0].click();
  assert.equal(review.draft.ordinal, 1);
  assert.equal(get("files").disabled, true);
  all("leaf")[0].click();
  env.win.scrollBy(0, 360);
  env.flush();
  assert.equal(selected(), 1);
  get("draft").value = "neighbor";
  get("draft").fire("input");
  get("save").click();
  assert.equal(review.list()[0].ordinal, 1);
  all("leaf")[2].click();
  await page.ready;
  assert.ok(get("marker", row));
  get("file-comment", all("section")[2]).click();
  assert.equal(review.draft.file, true);
  assert.equal(review.draft.ordinal, 2);
  assert.ok(key("Escape"));
  assert.equal(get("files").getAttribute("aria-expanded"), "true");
  await toggle();
  assert.equal(review.count, 1);
});

test("adjacent images keep separate tools and a late image cannot change the active file", async (t) => {
  const tools = new Map();
  const paused = [];
  const delayed = Promise.withResolvers();
  const images = {
    inflate: async () => ({}),
    async mount(record, { ordinal }) {
      if (ordinal === 2) await delayed.promise;
      return {
        changes: 1,
        attach(container, host) {
          tools.set(ordinal, host);
          host.append(container.ownerDocument.createElement("button"));
        },
        pause() { paused.push(ordinal); },
        dispose() { tools.delete(ordinal); },
      };
    },
  };
  const { page, toggle, all, selected, env, heights, get } = await setup(t, [image, image, image, summary], images);
  all("leaf")[1].click();
  await page.ready;
  assert.equal(tools.size, 2);
  assert.notEqual(tools.get(0), tools.get(1));
  assert.ok(paused.includes(0));
  const area = get("comparison");
  const target = tools.get(0).byTag("button")[0];
  const before = area.focused;
  area.fire("click", { target, detail: 0 });
  assert.equal(area.focused, before);
  env.doc.activeElement = { type: "range" };
  area.fire("click", { target, detail: 1 });
  assert.equal(area.focused, before);
  env.doc.activeElement = target;
  area.fire("click", { target, detail: 1 });
  assert.equal(area.focused, before + 1, "a pointer click returns focus to the comparison");
  assert.equal(selected(), 0, "activating an adjacent toolbar changes the owner");
  assert.ok(paused.includes(1));
  all("leaf")[2].click();
  const late = page.ready;
  all("leaf")[3].click();
  await page.ready;
  heights[2] += 100;
  delayed.resolve();
  assert.equal(await late, null);
  env.flush();
  assert.equal(selected(), 3);
  assert.equal(env.win.scrollY, 640, "the current header stays put when a file above grows");
  // The browser already clamps to the new end before the resize callback.
  heights[2] -= 120;
  env.win.scrollY = 520;
  env.doc.documentElement = { scrollHeight: 820 };
  env.win.fire("scroll");
  env.flush();
  assert.equal(selected(), 3);
  assert.equal(env.win.scrollY, 520);
  await toggle();
  assert.equal(tools.size, 0);
});

test("opening at the first line keeps the trailing context folded until the reader reaches it", async (t) => {
  const { page, toggle, env } = await setup(t, [{ firstEdit: 3 }], null, { filesOpen: false });
  env.win.innerHeight = 450;
  assert.ok((await page.ready).anchor().line > 7);
  await toggle();
  assert.equal((await page.ready).folds[0].expanded, false);
  await toggle();
  env.win.scrollY = 160;
  const anchor = (await page.ready).anchor();
  await toggle();
  const viewer = await page.ready;
  assert.equal(viewer.folds[0].expanded, true);
  assert.equal(viewer.anchor().line, anchor.line);
});

test("closing a short folded section keeps its source line in the full file", async (t) => {
  const { env, page, get, all, root } = await setup(t, [summary, {}]);
  all("leaf")[1].click();
  const folded = await page.ready;
  const line = folded.anchor().line;
  const layout = env.doc.rectOf;
  env.doc.rectOf = (e) => e.hasClass("ribbon-body") ? { bottom: 230, height: 150 } : layout(e);
  root.scrollIntoView = () => { env.win.scrollY = 0; };
  get("files").click();
  const full = await page.ready;
  assert.equal(full.anchor().line, line);
  assert.ok(env.win.scrollY > 0);
});

test("a clamped Unified jump keeps the requested change in a short section", async (t) => {
  const { env, page, get, key, all } = await setup(t, [summary, { changes: 2 }, summary]);
  env.win.innerHeight = 700;
  all("leaf")[1].click();
  const viewer = await page.ready;
  get("unified").click();
  env.flush();
  const layout = env.doc.rectOf;
  env.doc.rectOf = (e) => {
    if (!e.hasClass("gr-unified")) return layout(e);
    const top = layout(all("section")[1]).top + 30;
    return { top, bottom: top + 200, height: 200 };
  };
  // Centering a line normally moves the document back into the previous file.
  for (const row of all("section")[1].byClass("gr-urow")) {
    row.scrollIntoView = () => env.win.scrollBy(0, -120);
  }
  key("ArrowDown");
  env.flush();
  assert.equal(get("counter").textContent, "2 / 2");
  assert.equal(viewer.active, 1);
  assert.equal(all("section").filter((e) => e.hasClass("ribbon-current")).length, 1);
  assert.ok(all("section")[1].hasClass("ribbon-current"));
  env.win.fire("resize");
  env.win.scrollBy(0, -2);
  env.flush();
  assert.ok(all("section")[1].hasClass("ribbon-current"), "rounding after a resize keeps the same file");
});

test("a section growing above a clamped Split jump preserves the requested change", async (t) => {
  const { env, page, get, all, heights, key } = await setup(t, [summary, { changes: 4 }, summary]);
  env.win.innerHeight = 360;
  heights[1] = 400;
  const layout = env.doc.rectOf;
  env.doc.rectOf = (e) => {
    if (!["gr-body", "gr-bands", "gr-gap", "gr-side"].some((c) => e.hasClass(c))) return layout(e);
    const top = layout(all("section")[1]).top + 30;
    return { top, bottom: top + 320, height: 320, width: 750, left: 0, right: 750 };
  };
  env.flush();
  all("leaf")[1].click();
  const viewer = await page.ready;
  key("ArrowDown");
  env.flush();
  assert.equal(viewer.active, 1);
  const y = env.win.scrollY;
  heights[0] += 90;
  env.resize(all("section")[0], 750);
  env.flush();
  assert.equal(env.win.scrollY, y + 90);
  assert.equal(viewer.active, 1);
  assert.equal(get("counter").textContent, "2 / 4");
});

test("Unified jumps and comment visits center below the stacked tree and headers", async (t) => {
  const { env, page, get, toggle, key, review } = await setup(t, [{ changes: 4 }], null, { filesOpen: false });
  get("workspace").clientWidth = 390;
  const layout = env.doc.rectOf;
  env.doc.rectOf = (e) => {
    if (e.hasClass("ribbon-tree")) return { top: 50, bottom: 150, height: 100 };
    const rect = layout(e);
    if (!rect || !(e.hasClass("ribbon-section") || e.hasClass("gr-urow"))) return rect;
    return { ...rect, top: rect.top + 100, bottom: rect.bottom + 100 };
  };
  await toggle();
  get("unified").click();
  const viewer = await page.ready;
  const row = viewer.lineAt("old", 14);
  const center = () => row.getBoundingClientRect().top + 10;
  row.scrollIntoView = () => env.win.scrollBy(0, center() - 150);
  key("ArrowDown");
  assert.equal(center(), 240, "the sticky controls cover the first 180 pixels");
  const start = { ordinal: 0, side: "old", line: 14, order: 14 };
  review.begin(start, start, viewer.rangeText);
  review.write("check this line");
  review.save();
  get("comments").click();
  get("list").fire("click", { target: get("revisit") });
  assert.equal(center(), 240);
});

test("Git Ribbon hides pane headers in the single-file and continuous modes", async (t) => {
  const { toggle, mounted, all } = await setup(t, [{ oldName: "a/old.js", newName: "a/new.js", status: "R" }]);
  const check = () => {
    assert.equal(mounted.get(0).options.paneHeaders, false);
    assert.equal(mounted.get(0).area.byClass("gr-head").length, 0);
    assert.match(all("path").map((n) => n.textContent).join(), /a\/old\.js/);
  };
  check();
  await toggle();
  check();
});

test("bounded readers keep independent controls and restore opaque IDs across reordered paths", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const items = [
    { id: "doc,0", path: "notes", statusText: "Moved", previousPath: "archive/notes", note: "<held>" },
    { id: "doc:1", path: "notes/guide", statusText: "Revised" },
    { id: "<doc:2>", path: "notes/guide", statusText: "Held" },
  ].map((item) => ({ ...item, kind: "summary", changes: 0, reason: "Parent unavailable" }));
  function open(items, options) {
    const panel = env.container(1100);
    const root = env.container(1100);
    panel.append(root);
    Object.assign(panel, { clientTop: 0, clientHeight: 450, scrollTop: 0, scrollHeight: 900 });
    const files = items.map((item, ordinal) => ({ ...item, ordinal }));
    const reader = mountFiles(root, { files, mount, scroller: panel, ...options });
    const get = (name) => root.byClass("ribbon-" + name)[0];
    return { reader, get, root, panel };
  }

  const a = open(items, { terms: { item: "document", items: "documents" } });
  const b = open(items);
  t.after(() => { a.reader.dispose(); b.reader.dispose(); });
  await Promise.all([a.reader.ready, b.reader.ready]);
  assert.equal(a.get("picker").getAttribute("aria-label"), "Choose a changed document");
  assert.equal(b.get("picker").getAttribute("aria-label"), "Choose a changed file");
  assert.notEqual(a.get("tree").getAttribute("id"), b.get("tree").getAttribute("id"));
  assert.equal(a.get("divider").getAttribute("aria-controls"), a.get("tree").getAttribute("id"));
  assert.equal(a.get("files").getAttribute("aria-controls"), a.get("tree").getAttribute("id"));
  assert.match(a.get("section-head").textContent, /notes.*was archive\/notes.*Moved.*<held>/);
  assert.equal(a.root.byClass("ribbon-folder")[0].textContent, "notes");
  const leaves = a.root.byClass("ribbon-leaf");
  leaves[2].click();
  await a.reader.ready;
  assert.equal(leaves[2].getAttribute("aria-current"), "true");
  assert.equal(leaves[1].getAttribute("aria-current"), null);
  assert.equal(a.reader.position().id, "<doc:2>");
  assert.equal(b.reader.position().id, "doc,0");
  assert.equal(b.panel.fire("keydown", { key: "Escape", target: leaves[2] }).defaultPrevented, false);

  env.resize(a.root, 390);
  assert.ok(a.get("workspace").hasClass("ribbon-stacked"));
  assert.ok(!b.get("workspace").hasClass("ribbon-stacked"));
  assert.equal(a.panel.fire("keydown", { key: "Escape", target: leaves[2] }).defaultPrevented, true);
  assert.equal(a.get("files").focused, 1);
  assert.equal(b.get("files").getAttribute("aria-expanded"), "true");
  assert.equal(a.panel.fire("keydown", { key: "ArrowLeft" }).defaultPrevented, true);
  await a.reader.ready;
  assert.equal(a.reader.position().id, "doc:1");

  const saved = a.reader.position();
  a.reader.dispose();
  assert.equal(a.panel.listenerCount(), 0);
  assert.ok(!a.root.hasClass("ribbon-reader"));
  assert.equal(b.root.children.length, 2);
  const restored = open([items[2], items[0], items[1]], { initialPosition: saved });
  t.after(restored.reader.dispose);
  await restored.reader.ready;
  assert.equal(restored.reader.position().id, "doc:1");
  assert.equal(restored.get("picker").value, "2");
  await restored.reader.select("doc,0");
  assert.equal(restored.reader.position().id, "doc,0");
});

test("an unbounded reader uses its own width and skips IDs already in the document", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const taken = [];
  env.doc.querySelector = (selector) => {
    taken.push(selector);
    return taken.length === 1 ? env.container() : null;
  };
  const root = env.container(390);
  const files = [{ id: "doc", path: "guide", ordinal: 0, kind: "summary", changes: 0, reason: "Parent unavailable" }];
  const reader = mountFiles(root, { files, mount });
  t.after(reader.dispose);
  await reader.ready;
  const [workspace] = root.byClass("ribbon-workspace");
  assert.ok(workspace.hasClass("ribbon-stacked"));
  const [tree] = root.byClass("ribbon-tree");
  assert.equal(taken.at(-1), "#" + tree.getAttribute("id"));
  assert.notEqual(taken[0], "#" + tree.getAttribute("id"));
  env.resize(root, 1100);
  assert.ok(!workspace.hasClass("ribbon-stacked"));
});
