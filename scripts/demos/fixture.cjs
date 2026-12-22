// A fixed pair of commits. Each source line belongs to both revisions unless
// its first character is + or -. Keep the example small enough to read inline.
// test/snapshots/retries.png is the fixed before.png or after.png beside this file.
const {execFileSync} = require('node:child_process');
const {readFileSync, writeFileSync, mkdirSync} = require('node:fs');
const {join} = require('node:path');

const files = {
  'src/client.js': `import { sleep } from "./clock.js";

-const MAX_TRIES = 2;
-const DELAY = 500;
+const MAX_TRIES = 4;
+const BASE_MS = 250;
+const MAX_MS = 2000;

export async function get(url) {
  for (let i = 1; ; i++) {
    const res = await request(url);
    if (res.ok) return res.json();

-    console.warn("Retrying", url);
-    if (i >= MAX_TRIES) {
+    if (!canRetry(res.status, i)) {
      throw Error(res.statusText);
    }
-    await sleep(DELAY);
+    await sleep(backoff(i));
  }
}

+function canRetry(status, i) {
+  if (i >= MAX_TRIES) return false;
+  return [429, 502, 503, 504]
+    .includes(status);
+}
+
+function backoff(i) {
+  const ms = BASE_MS * 2 ** (i - 1);
+  return Math.min(ms, MAX_MS);
+}
+
async function request(url) {
  const timeout = 5000;
  const signal =
    AbortSignal.timeout(timeout);

  return fetch(url, {
    method: "GET",
    cache: "default",
    signal,
    headers: {
      Accept: "application/json",
      "X-Client": "web",
    },
  });
}
`,
  'test/client.js': `import { get } from "../src/client.js";
import { mock } from "./http.js";

-test("retries once", async () => {
-  mock.reply(503, 200);
+test("retries twice", async () => {
+  mock.reply(503, 429, 200);

  await get("/news");
-  expect(mock.calls).toBe(2);
+  expect(mock.calls).toBe(3);
+  expect(mock.waits).toEqual([
+    250, 500,
+  ]);
});

-test("stops after two attempts", () => {
-  mock.reply(404, 404);
+test("skips missing pages", () => {
+  mock.reply(404);
  return expect(get("/missing"))
    .rejects.toThrow("Not Found");
});
`,
  'test/http.js': `export const mock = {
  calls: 0,
+  waits: [],
  reply(...codes) {
    this.calls = 0;
+    this.waits = [];
    this.codes = codes;
  },
+  async sleep(ms) {
+    this.waits.push(ms);
+  },
};
`,
};

module.exports = function report(dir) {
  const repo = join(dir, 'fetch-kit');
  const author = 'Example';
  const date = '2026-01-01T00:00:00Z';
  for (const name of ['fetch-kit/src', 'fetch-kit/test/snapshots', 'bin', 'home']) {
    mkdirSync(join(dir, name), {recursive: true});
  }
  // Suppress the desktop browser. Playwright opens the exact file printed by Git Ribbon.
  for (const name of ['open', 'xdg-open']) {
    writeFileSync(join(dir, 'bin', name), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  }
  const env = {
    PATH: join(dir, 'bin') + ':' + process.env.PATH, HOME: join(dir, 'home'), TMPDIR: dir,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: author, GIT_COMMITTER_NAME: author,
    GIT_AUTHOR_EMAIL: 'demo@example.com', GIT_COMMITTER_EMAIL: 'demo@example.com',
    GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
  };
  const git = (...args) => execFileSync('git', args, {cwd: repo, env, encoding: 'utf8'}).trim();
  git('init', '-q', '--object-format=sha1', '-b', 'main');
  for (const before of [true, false]) {
    for (const [file, text] of Object.entries(files)) {
      const body = text.split('\n').filter(line => !line.startsWith(before ? '+' : '-'))
        .map(line => line.replace(/^[+-]/, '')).join('\n');
      writeFileSync(join(repo, file), body);
    }
    writeFileSync(join(repo, 'test/snapshots/retries.png'),
      readFileSync(join(__dirname, (before ? 'before' : 'after') + '.png')));
    git('add', '.');
    git('commit', '-qm', before ? 'Add the HTTP client' : 'Back off before retrying failed requests');
  }
  return git('ribbon', 'HEAD^!');
};
