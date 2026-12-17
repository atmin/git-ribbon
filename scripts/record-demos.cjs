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
    count: () => index,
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

async function open(browser, viewport) {
  const page = await browser.newPage({viewport, deviceScaleFactor: 1, colorScheme: 'light'});
  page.setDefaultTimeout(5000);
  // Record page errors and any request that leaves the machine.
  page.bugs = [];
  page.on('pageerror', error => page.bugs.push(error.message));
  page.on('request', request => {
    if (!/^(file|data|blob):/.test(request.url())) page.bugs.push(request.url().slice(0, 40));
  });
  // Capture the exact text sent to Copy review without touching the system clipboard.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {async writeText(text) { window.copiedReview = text; }},
    });
  });
  return page;
}

async function close(page) {
  assert.deepEqual(page.bugs, []);
  await page.close();
}

async function scene(browser, report) {
  const page = await open(browser, {width: 920, height: 498});
  await page.goto(pathToFileURL(join(__dirname, 'demos', 'stage.html')).href);
  await page.locator('iframe').evaluate((node, url) => { node.src = url; }, pathToFileURL(report).href);
  const view = await (await page.locator('iframe').elementHandle()).contentFrame();
  // The comments loop needs the full width of the frame for Split.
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

function currentLeaf(page) {
  return page.locator('.ribbon-leaf[aria-current]').getAttribute('aria-label');
}

// Open the report itself, with Files open, at the size of the docs screenshots.
async function load(browser, report) {
  const page = await open(browser, {width: 1080, height: 496});
  await page.goto(pathToFileURL(report).href);
  await page.locator('.gr-band').first().waitFor();
  await page.evaluate(async () => { await document.fonts.ready; });
  return page;
}

// Screenshot a chart clipped from the last section header's x, y and width.
async function chartShot(page, path, height) {
  const head = page.locator('.ribbon-section-head').last();
  await head.waitFor();
  const box = await head.boundingBox();
  await page.screenshot({path, clip: {x: box.x, y: box.y, width: box.width, height}});
}

// A 160-frame loop that scrolls the long insertion and on into the next file.
async function review(browser, report, dir, output) {
  const page = await load(browser, report);
  const {capture, encode, count} = camera(page, dir);
  const left = page.locator('.gr-old-side .gr-text').filter({hasText: 'function request('});
  const right = page.locator('.gr-new-side .gr-text').filter({hasText: 'function request('});
  const sample = async () => [(await left.boundingBox()).y, (await right.boundingBox()).y];
  async function show(y, frames = 1) {
    await page.evaluate(y => scrollTo(0, y), y);
    await settle(page);
    await capture(frames);
  }
  // Returns the request line positions after step `sampleAt`, if given.
  async function slide(a, b, n, sampleAt) {
    let sampled;
    for (let k = 1; k < n; k++) {
      await show(Math.round(a + (b - a) * (1 - Math.cos(k * Math.PI / n)) / 2));
      if (k === sampleAt) sampled = await sample();
    }
    return sampled;
  }
  await show(178, 19);
  assert.ok((await currentLeaf(page)).startsWith('src/client.js'));
  const start = await sample();
  const middle = await slide(178, 357, 36, 16);
  // While the new side scrolls through the insertion, the old side holds still.
  assert.ok(Math.abs(middle[0] - start[0]) < 2, 'old pane did not pause');
  assert.ok(Math.abs(middle[1] - start[1]) > 40, 'new pane did not scroll');
  await show(357, 20);
  await slide(357, 703, 53);
  await show(703, 34);
  assert.equal(count(), 160);
  assert.ok((await currentLeaf(page)).startsWith('test/client.js'), 'tree highlight did not change');
  encode();

  // The last file is the retry chart.
  await page.locator('.ribbon-leaf').last().click();
  await page.mouse.move(1, 1);
  await page.locator('canvas[data-side=old]').first().waitFor();
  await page.locator('canvas[data-side=new]').first().waitFor();
  await settle(page);
  await chartShot(page, join(output, 'compare.png'), 300);
  await close(page);
}

async function comments(browser, report, dir) {
  const {page, view} = await scene(browser, report);
  const {capture, encode} = camera(page, dir);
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
  await close(page);
  encode();
}

// Walk the same report as a reader: scroll, comment, compare images and copy the review.
async function walkthrough(browser, report, dir) {
  const page = await load(browser, report);
  const button = name => page.getByRole('button', {name, exact: true});
  const leaf = page.locator('.ribbon-leaf');
  const files = page.locator('.ribbon-files');
  const scroll = async y => { await page.evaluate(y => scrollTo(0, y), y); await settle(page); };
  assert.equal(await files.getAttribute('aria-expanded'), 'true');
  assert.equal(await leaf.count(), 4);
  assert.ok((await currentLeaf(page)).startsWith('src/client.js'));
  await scroll(330);
  await scroll(504);
  await page.screenshot({path: join(dir, 'from-code-to-tests.png')});
  await scroll(704);
  assert.ok((await currentLeaf(page)).startsWith('test/client.js'));
  assert.match(await page.locator('body').innerText(), /250, 500,/);
  await leaf.nth(0).click();
  await settle(page);
  assert.ok((await currentLeaf(page)).startsWith('src/client.js'));
  await files.click();
  await settle(page);
  assert.equal(await files.getAttribute('aria-expanded'), 'false');

  const a = page.locator('.gr-new').filter({hasText: 'function canRetry('});
  const b = page.locator('.gr-new').filter({hasText: 'i >= MAX_TRIES'});
  await a.waitFor();
  await scroll(await page.evaluate(() => scrollY) + (await a.locator('.gr-text').boundingBox()).y - 218);
  const first = await a.locator('.gr-text').boundingBox();
  const last = await b.locator('.gr-text').boundingBox();
  await page.mouse.move(first.x + 2, first.y + 6);
  await page.mouse.down();
  await page.mouse.move(last.x + last.width - 2, last.y + 10, {steps: 10});
  await page.mouse.up();
  await b.locator('.gr-action').click();
  const draft = page.getByRole('textbox', {name: 'Comment'});
  await draft.waitFor();
  assert.equal(await page.locator('.ribbon-location').innerText(), 'New lines 19–20');
  const note = 'Can we test that the client stops after the fourth failure without waiting again?';
  await draft.fill(note);
  await settle(page);
  await page.screenshot({path: join(dir, 'line-comment.png'), caret: 'hide'});
  await button('Save').click();
  await files.click();
  await settle(page);
  await leaf.nth(3).click();
  await button('Difference').click();
  await page.mouse.move(2, 2);
  await page.locator('canvas.ribbon-image-map').waitFor();
  await settle(page);
  await chartShot(page, join(dir, 'changed-pixels.png'), 334);
  await button('File comment').click();
  await draft.fill('Four attempts allow only three waits. Can we remove the 2,000 ms bar?');
  await button('Save').click();
  await page.locator('.ribbon-comments').click();
  await settle(page);
  const actions = page.locator('.ribbon-revisit');
  assert.equal(await actions.count(), 2);
  await actions.first().click();
  await settle(page);
  assert.ok((await currentLeaf(page)).startsWith('src/client.js'));
  await page.locator('.ribbon-copy').click();
  await page.locator('.ribbon-copied').waitFor();
  const markdown = await page.evaluate(() => window.copiedReview);
  assert.ok(markdown.includes(note) && markdown.includes('### New lines 19–20'));
  assert.ok(markdown.includes('### File comment'));
  fs.writeFileSync(join(dir, 'example-review.md'), markdown);
  await close(page);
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
      await review(browser, report, join(dir, 'review'), dir);
      await comments(browser, report, join(dir, 'comments'));
      await walkthrough(browser, report, dir);
    } finally { await browser.close(); }
    fs.copyFileSync(report, join(dir, 'sample-review.html'));
    fs.mkdirSync(output, {recursive: true});
    for (const name of ['review.gif', 'comments.gif', 'compare.png', 'from-code-to-tests.png',
      'line-comment.png', 'changed-pixels.png', 'example-review.md', 'sample-review.html']) {
      fs.copyFileSync(join(dir, name), join(output, name));
    }
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
