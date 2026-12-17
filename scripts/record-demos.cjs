// Run from the repo root with git-ribbon on PATH. See DEVELOPMENT.md.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {execFileSync} = require('node:child_process');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require('playwright');
const ffmpeg = require('@ffmpeg-installer/ffmpeg').path;
const makeReport = require('./demos/fixture.cjs');

// Advance by frames instead of elapsed time. Each frame lasts 50 ms.
function camera(page, dir) {
  let index = 0;
  const file = n => join(dir, String(n).padStart(3, '0') + '.png');
  fs.mkdirSync(dir);
  return {
    async capture(frames = 1) {
      const first = file(index++);
      await page.screenshot({path: first, caret: 'hide'});
      for (let i = 1; i < frames; i++) fs.linkSync(first, file(index++));
    },
    encode() {
      const run = (...args) => execFileSync(ffmpeg, ['-loglevel', 'error', '-y',
        '-framerate', '20', '-i', join(dir, '%03d.png'), ...args], {stdio: 'inherit'});
      const palette = join(dir, 'palette.png');
      run('-vf', 'palettegen', palette);
      run('-i', palette, '-lavfi', 'paletteuse=dither=none:diff_mode=rectangle',
        '-loop', '0', dir + '.gif');
      console.log(dir + '.gif', index / 20 + ' s', fs.statSync(dir + '.gif').size + ' bytes');
    },
  };
}

async function scene(browser, report) {
  const page = await browser.newPage({
    viewport: {width: 920, height: 498}, deviceScaleFactor: 1, colorScheme: 'light',
  });
  page.setDefaultTimeout(5000);
  // Capture the exact text sent to Copy review without touching the system clipboard.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {async writeText(text) { window.copiedReview = text; }},
    });
  });
  await page.goto(pathToFileURL(join(__dirname, 'demos', 'stage.html')).href);
  await page.locator('iframe').evaluate((node, url) => { node.src = url; }, pathToFileURL(report).href);
  const view = await (await page.locator('iframe').elementHandle()).contentFrame();
  // Both demos use the full width of the frame for Split.
  await view.locator('.ribbon-files').click();
  await view.locator('.gr-band').first().waitFor();
  await view.evaluate(async () => { await document.fonts.ready; });
  await page.evaluate(async () => { await document.fonts.ready; });
  return {page, view};
}

function settle(view) {
  // A scroll event schedules the viewer's next paint.
  return view.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function review(browser, report, dir) {
  const {page, view} = await scene(browser, report);
  const {capture, encode} = camera(page, dir);
  const terminal = page.locator('#terminal');
  const input = terminal.locator('pre');
  const windowFade = value => page.evaluate(t => {
    document.querySelector('iframe').style.opacity = t;
    document.querySelector('#terminal').style.opacity = 1 - t;
  }, value);
  await windowFade(0);
  await capture(5);
  for (const char of 'git ribbon HEAD') {
    await input.evaluate((node, c) => { node.textContent += c; }, char);
    await capture(2);
  }
  await capture(7);
  await windowFade(1);
  await view.locator('.ribbon-title').click();
  await page.mouse.move(0, 0);
  await capture(15);

  const left = view.locator('.gr-old-side .gr-text').filter({hasText: 'function request('});
  const right = view.locator('.gr-new-side .gr-text').filter({hasText: 'function request('});
  const start = await view.evaluate(() => scrollY);
  const distance = (await right.boundingBox()).y - 305;
  let paused;
  for (let i = 1; i <= 80; i++) {
    const fraction = (1 - Math.cos(Math.PI * i / 80)) / 2;
    await view.evaluate(y => scrollTo(0, y), start + Math.round(fraction * distance));
    await settle(view);
    if (i === 50) paused = [(await left.boundingBox()).y, (await right.boundingBox()).y];
    if (i === 62) {
      assert.ok(Math.abs((await left.boundingBox()).y - paused[0]) < 2, 'left pane moved');
      assert.ok(paused[1] - (await right.boundingBox()).y > 40, 'right pane stopped');
    }
    await capture();
  }
  await capture(9);
  for (const [key, symbol, count] of [['ArrowDown', '↓', 5], ['ArrowDown', '↓', 6], ['ArrowRight', '→', 8]]) {
    await page.keyboard.press(key);
    if (key === 'ArrowRight') await view.getByText('test/', {exact: true}).waitFor();
    await settle(view);
    assert.equal(await view.locator('.ribbon-counter').textContent(), count + ' / 10');
    await page.locator('#key').evaluate((el, text) => { el.textContent = text; el.hidden = false; }, symbol);
    await capture(11);
    await page.locator('#key').evaluate(el => { el.hidden = true; });
    await capture(key === 'ArrowRight' ? 25 : 13);
  }
  await input.evaluate(node => { node.textContent = ''; });
  for (let i = 1; i <= 10; i++) {
    await windowFade(1 - i / 10);
    await capture();
  }
  await page.close();
  encode();
}

async function comments(browser, report, dir) {
  const {page, view} = await scene(browser, report);
  const {capture, encode} = camera(page, dir);
  await page.locator('#terminal').evaluate(el => { el.hidden = true; });
  const pointer = page.locator('#pointer');
  let x = 840, y = 410;
  async function move(toX, toY, frames) {
    for (let i = 1; i <= frames; i++) {
      const k = (1 - Math.cos(Math.PI * i / frames)) / 2;
      const px = Math.round(x + (toX - x) * k);
      const py = Math.round(y + (toY - y) * k);
      await page.mouse.move(px, py);
      await pointer.evaluate((el, [x, y]) => {
        el.hidden = false;
        el.style.transform = 'translate(' + (x - 18) + 'px,' + (y - 18) + 'px)';
      }, [px, py]);
      await capture();
    }
    x = toX;
    y = toY;
  }
  async function click(button, frames) {
    const r = await button.boundingBox();
    await move(r.x + r.width / 2, r.y + r.height / 2, frames);
    await capture(3);
    await pointer.evaluate(el => el.classList.add('pressed'));
    await page.mouse.down();
    await capture(2);
    await page.mouse.up();
    await pointer.evaluate(el => { el.hidden = true; el.classList.remove('pressed'); });
  }

  const rows = view.locator('.gr-new');
  const a = rows.filter({hasText: 'const ms = BASE_MS'});
  const b = rows.filter({hasText: 'return Math.min'});
  await view.evaluate(y => scrollTo(0, y), (await a.boundingBox()).y - 237);
  await settle(view);
  const first = await a.locator('.gr-text').boundingBox();
  const last = await b.locator('.gr-text').boundingBox();
  await capture(8);
  await move(first.x + 1, first.y + 8, 8);
  await page.mouse.down();
  await move(last.x + last.width - 6, last.y + 10, 11);
  await page.mouse.up();
  await capture(6);
  await click(b.locator('.gr-action'), 8);
  const draft = view.getByRole('textbox', {name: 'Comment'});
  await draft.waitFor();
  assert.equal(await view.locator('.ribbon-location').innerText(), 'New lines 26–27');
  await capture(6);
  const comment = 'Add jitter so clients don’t retry in sync.';
  for (const chunk of comment.match(/.\s?/gu)) {
    await page.keyboard.insertText(chunk);
    await capture();
  }
  await capture(9);
  await click(view.getByRole('button', {name: 'Save', exact: true}), 8);
  await capture(9);
  await click(view.locator('.ribbon-copy'), 15);
  await view.locator('.ribbon-copied').waitFor();
  const markdown = await view.evaluate(() => window.copiedReview);
  assert.ok(markdown.includes('### New lines 26–27') && markdown.includes(comment));
  const code = await Promise.all([a, b].map(row => row.locator('.gr-text').textContent()));
  assert.ok(markdown.includes(code.join('\n')));
  await capture(13);

  // Paste the actual Markdown into a local editor, keeping its source visible.
  await page.evaluate(() => {
    document.querySelector('iframe').hidden = true;
    document.querySelector('#editor').hidden = false;
    document.querySelector('#paste').focus();
  });
  await capture(5);
  await page.keyboard.insertText(markdown);
  const pasted = await page.locator('#paste').inputValue();
  assert.equal(pasted, markdown);
  await page.locator('#paste').evaluate(input => {
    const el = document.createElement('pre');
    el.id = 'review';
    input.replaceWith(el);
    for (const line of input.value.trimEnd().split('\n')) {
      const kind = line.startsWith('#') ? 'b' : line.startsWith('From ') ? 'small' :
        line.startsWith('  ') || line.startsWith('```') ? 'code' : 'span';
      const node = document.createElement(kind);
      node.textContent = line + '\n';
      el.append(node);
    }
    if (el.getBoundingClientRect().bottom > el.parentElement.getBoundingClientRect().bottom) {
      throw Error('review does not fit');
    }
  });
  await capture(47);
  await page.close();
  encode();
}

async function main() {
  const executable = execFileSync('sh', ['-c', 'command -v git-ribbon'], {encoding: 'utf8'}).trim();
  console.log('Recording', fs.realpathSync(executable));
  const output = join(__dirname, '..', 'docs');
  const dir = fs.mkdtempSync(join(tmpdir(), 'ribbon-demos-'));
  try {
    const report = makeReport(dir);
    const browser = await chromium.launch();
    try {
      await review(browser, report, join(dir, 'review'));
      await comments(browser, report, join(dir, 'comments'));
    } finally { await browser.close(); }
    fs.mkdirSync(output, {recursive: true});
    for (const gif of ['review.gif', 'comments.gif']) fs.copyFileSync(join(dir, gif), join(output, gif));
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
