// Live checks for hf-downloader.js against huggingface.co, run in headless Chrome.
//
//   PLAYWRIGHT_FROM=/path/to/a/project/with/playwright/ node tests/live.test.mjs [screenshot-dir]
//   (SHOTS_ONLY=1 skips the functional checks and only takes the screenshots)
//
// Playwright is loaded from PLAYWRIGHT_FROM (any folder whose node_modules has
// `playwright`), so nothing is installed into this repository. The system
// Chrome is used (channel "chrome"). The run makes about a dozen page loads and
// a few dozen small API calls; downloads are intercepted, and URLs are checked
// with 1 kB Range requests only.
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import https from 'https';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(process.env.PLAYWRIGHT_FROM ? path.resolve(process.env.PLAYWRIGHT_FROM) + '/' : import.meta.url);
const { chromium } = require('playwright');
const SRC = fs.readFileSync(path.join(here, '..', 'hf-downloader.js'), 'utf8');
const SHOTS = process.argv[2] || null;
const HF = 'https://huggingface.co';

let failures = 0;
function check(cond, msg) {
    console.log((cond ? 'PASS ' : 'FAIL ') + msg);
    if (!cond) failures++;
}

function fmt(n) { // same rule as the script and the Hugging Face page
    if (n < 1000) return `${n} Bytes`;
    const u = ['kB', 'MB', 'GB', 'TB', 'PB']; let v = n / 1000, i = 0;
    while (v >= 999.5 && i < u.length - 1) { v /= 1000; i++; }
    return `${parseFloat(v.toPrecision(3))} ${u[i]}`;
}

// Node's built-in fetch could not connect on the machine where this was written,
// so plain https requests are used; redirects are not followed.
function hget1(url, headers = {}, readBody = true) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { family: 4, agent: false, headers: { 'user-agent': 'hf-downloader-tests', ...headers } }, (res) => {
            if (!readBody) { res.destroy(); return resolve({ status: res.statusCode, headers: res.headers }); }
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        });
        req.on('error', reject);
        req.setTimeout(20000, () => req.destroy(new Error('timeout ' + url)));
    });
}

// Connections from the test machine occasionally stall; retry up to five times on a fresh connection.
async function hget(url, headers, readBody) {
    for (let attempt = 1; ; attempt++) {
        try { return await hget1(url, headers, readBody); }
        catch (e) { if (attempt === 5) throw e; }
    }
}

async function apiTree(kind, repo, rev, folder, recursive) {
    let url = `${HF}/api/${kind}s/${repo}/tree/${encodeURIComponent(rev)}${folder ? '/' + folder.split('/').map(encodeURIComponent).join('/') : ''}?expand=false${recursive ? '&recursive=true' : ''}`;
    const out = [];
    while (url) {
        const r = await hget(url);
        if (r.status !== 200) throw new Error(`API ${r.status} for ${url}`);
        out.push(...JSON.parse(r.body));
        const m = (r.headers.link || '').match(/<([^>]+)>\s*;\s*rel="next"/);
        url = m ? m[1] : null;
    }
    return out;
}

// Follow redirects (to the CDN) and require the final answer to be 200 or 206.
async function rangeOk(url) {
    const chain = [];
    for (let hop = 0; hop < 6; hop++) {
        const r = await hget(url, { Range: 'bytes=0-1023' }, false);
        chain.push(r.status);
        if (r.status >= 300 && r.status < 400 && r.headers.location) { url = new URL(r.headers.location, url).href; continue; }
        return r.status === 200 || r.status === 206 ? chain.join('>') : null;
    }
    return null;
}

const browser = await chromium.launch({ headless: true, channel: 'chrome' });

// The script is added as an init script, so it runs on every document load
// of the context the way a userscript manager runs it.
async function openPage(url, opts = {}) {
    const context = await browser.newContext({ viewport: opts.viewport || { width: 1440, height: 900 }, colorScheme: opts.colorScheme || 'light' });
    await context.addInitScript({ content: SRC });
    if (opts.init) await context.addInitScript(opts.init);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console.error: ' + m.text().slice(0, 200)); });
    page.on('response', (r) => { if (r.status() >= 400) errors.push(`  http ${r.status()} ${r.url().slice(0, 160)}`); });
    if (opts.before) await opts.before(page);
    // Page loads from the test machine sometimes stall on a late subresource;
    // wait for the response, then for the control, and try up to three times.
    for (let attempt = 1; ; attempt++) {
        try {
            await page.goto(url, { waitUntil: 'commit', timeout: 30000 });
            await page.waitForFunction(() => document.querySelectorAll('hf-batch-downloader').length === 1, null, { timeout: 30000 });
            break;
        } catch (e) { if (attempt === 3) throw e; console.log(`  (retrying page load of ${url})`); }
    }
    await page.waitForTimeout(1500);
    const bodyBefore = await bodyTags(page);
    return { page, context, errors, bodyBefore };
}

const bodyTags = (page) => page.evaluate(() => [...document.body.children].map((c) => c.tagName).filter((t) => t !== 'HF-BATCH-DOWNLOADER').join(','));

const hosts = (page) => page.evaluate(() => document.querySelectorAll('hf-batch-downloader').length);
const rows = (page) => page.evaluate(() => [...document.querySelector('hf-batch-downloader').shadowRoot.querySelectorAll('.item')]
    .map((r) => ({ path: r.dataset.path, size: r.dataset.size, sizeText: r.querySelector('.size').textContent, checked: r.querySelector('input').checked, dir: r.classList.contains('dir') })));
const summary = (page) => page.evaluate(() => document.querySelector('hf-batch-downloader').shadowRoot.querySelector('.summary')?.textContent || '');
const footerText = (page) => page.evaluate(() => document.querySelector('hf-batch-downloader').shadowRoot.querySelector('footer')?.textContent || '');
const commands = (page) => page.evaluate(() => document.querySelector('hf-batch-downloader').shadowRoot.querySelector('textarea')?.value ?? null);
const panelLocator = (page) => page.locator('hf-batch-downloader .panel');

async function openPanel(page) {
    await page.locator('hf-batch-downloader .launcher .open').click();
    await page.waitForFunction(() => {
        const s = document.querySelector('hf-batch-downloader').shadowRoot;
        return s.querySelector('.panel') && !s.querySelector('.note[role=status]');
    }, null, { timeout: 20000 });
}

async function waitRowsFor(page, prefix) {
    await page.waitForFunction((p) => {
        const s = document.querySelector('hf-batch-downloader')?.shadowRoot;
        if (!s || s.querySelector('.note[role=status]')) return false;
        const first = s.querySelector('.item');
        return first && first.dataset.path.startsWith(p);
    }, prefix, { timeout: 20000 });
}

async function compareListing(page, label, apiEntries) {
    const got = await rows(page);
    const want = apiEntries.map((e) => ({ path: e.path, dir: e.type === 'directory', size: e.type === 'directory' ? '' : String(e.size) }));
    const same = got.length === want.length && want.every((w, i) => got[i].path === w.path && got[i].dir === w.dir && got[i].size === w.size);
    const textOk = got.every((g) => g.dir || g.sizeText === fmt(+g.size));
    check(same, `${label}: ${got.length} listed entries equal the tree API (${want.length})`);
    check(textOk, `${label}: size labels use the decimal format`);
}

async function selectPath(page, p) {
    await page.locator(`hf-batch-downloader .item[data-path="${p}"] input`).check();
}

async function waitSummary(page) {
    await page.waitForFunction(() => {
        const t = document.querySelector('hf-batch-downloader').shadowRoot.querySelector('.summary')?.textContent || '';
        return t && !t.startsWith('Counting');
    }, null, { timeout: 30000 });
    return summary(page);
}

// `expected` names a status whose failed responses the test caused on purpose;
// Chrome logs each one as "Failed to load resource", which is not a script error.
async function finish(t, label, expected) {
    if (expected) t.errors = t.errors.filter((e) => !e.includes(`http ${expected} `) && !e.includes(`status of ${expected} `));
    check(t.errors.length === 0, `${label}: no console errors or page errors after injection` + (t.errors.length ? ' -> ' + t.errors.join(' | ') : ''));
    await t.context.close();
}

// SHOTS_ONLY=1 runs only the screenshot section.
if (!process.env.SHOTS_ONLY) {
// 1. Model repo root: listing, LFS sizes, recursive folder selection, downloads, client-side navigation, close.
{
    // Record download clicks instead of downloading 2 GB of ONNX files.
    const t = await openPage(`${HF}/openai-community/gpt2/tree/main`, {
        init: () => {
            window.__clicked = [];
            const orig = HTMLAnchorElement.prototype.click;
            HTMLAnchorElement.prototype.click = function () {
                if (this.hasAttribute('download') && this.href.includes('/resolve/')) { window.__clicked.push(this.href); return; }
                return orig.call(this);
            };
        },
    });
    const { page } = t;
    check(await hosts(page) === 1, 'model root: control appears once');
    await openPanel(page);
    const api = await apiTree('model', 'openai-community/gpt2', 'main', '', false);
    await compareListing(page, 'model root', api);
    const lfs = (await rows(page)).find((r) => r.path === 'model.safetensors');
    check(lfs && lfs.sizeText === fmt(548105171), `model root: LFS file model.safetensors shows ${lfs && lfs.sizeText}`);

    // Recursive folder selection -> intercepted downloads.
    const onnx = await apiTree('model', 'openai-community/gpt2', 'main', 'onnx', true);
    const onnxFiles = onnx.filter((e) => e.type === 'file');
    await selectPath(page, 'onnx');
    const sum = await waitSummary(page);
    const total = onnxFiles.reduce((a, f) => a + f.size, 0);
    check(sum === `${onnxFiles.length} files selected, ${fmt(total)}`, `model root: folder selection summary "${sum}"`);
    await page.locator('hf-batch-downloader [data-k=action]').click();
    await page.waitForFunction((n) => (document.querySelector('hf-batch-downloader').shadowRoot.querySelector('footer')?.textContent || '').includes(`Started ${n} of ${n} downloads. The browser`), onnxFiles.length, { timeout: 40000 });
    const gets = await page.evaluate(() => window.__clicked);
    const expected = onnxFiles.map((f) => `${HF}/openai-community/gpt2/resolve/main/${f.path.split('/').map(encodeURIComponent).join('/')}?download=true`).sort();
    check(JSON.stringify([...gets].sort()) === JSON.stringify(expected), `model root: ${gets.length} started downloads equal the recursive file URLs of onnx/`);
    const statuses = [];
    for (const u of expected) statuses.push(await rangeOk(u.replace('?download=true', '')));
    check(statuses.every(Boolean), `model root: every onnx URL answers a 1 kB Range request (${statuses.join(', ')})`);

    // Client-side navigation (history.pushState, as a single-page app does), then back.
    await page.evaluate(() => history.pushState({}, '', '/openai-community/gpt2/tree/main/onnx'));
    await waitRowsFor(page, 'onnx/');
    check(await hosts(page) === 1, 'client-side navigation to onnx/: control appears once');
    await compareListing(page, 'after client-side navigation to onnx/', onnx.filter((e) => e.path.split('/').length === 2));
    await page.goBack();
    await page.waitForURL('**/gpt2/tree/main');
    await waitRowsFor(page, 'onnx');
    check(await hosts(page) === 1, 'client-side navigation back to root: control appears once');
    await compareListing(page, 'after navigating back', api);

    // Hugging Face folder links currently do full page loads; the script runs again on each.
    await page.locator('main a[href="/openai-community/gpt2/tree/main/onnx"]').first().click();
    await page.waitForURL('**/tree/main/onnx');
    await page.waitForFunction(() => document.querySelector('hf-batch-downloader'), null, { timeout: 20000 });
    await page.waitForTimeout(1500);
    check(await hosts(page) === 1, 'link to onnx/ (full page load): control appears once');
    await page.goBack();
    await page.waitForURL('**/gpt2/tree/main');
    await page.waitForFunction(() => document.querySelector('hf-batch-downloader'), null, { timeout: 20000 });
    await page.waitForTimeout(1500);
    check(await hosts(page) === 1, 'back to root (full page load): control appears once');
    await openPanel(page);

    // One real download of a 665-byte file proves the browser download path.
    await page.locator('hf-batch-downloader .item[data-path="config.json"] input').check();
    await page.evaluate(() => { delete HTMLAnchorElement.prototype.click; });
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), page.locator('hf-batch-downloader [data-k=action]').click()]);
    check(dl.suggestedFilename() === 'config.json' && /\/config\.json\?download=true/.test(dl.url()), `real download: ${dl.suggestedFilename()} from ${dl.url()}`);
    const dlPath = await dl.path();
    check(dlPath && fs.statSync(dlPath).size === 665, 'real download: 665 bytes saved');

    // Close the panel with Escape, then remove the control.
    const before = await bodyTags(page);
    await page.keyboard.press('Escape');
    const afterEsc = await page.evaluate(() => {
        const s = document.querySelector('hf-batch-downloader').shadowRoot;
        return { panel: !!s.querySelector('.panel'), focus: s.activeElement?.className || '' };
    });
    check(!afterEsc.panel && afterEsc.focus === 'open', 'close: Escape closes the panel and returns focus to the launcher');
    await page.locator('hf-batch-downloader .dismiss').click();
    const bodyAfter = await page.evaluate(() => [...document.body.children].map((c) => c.tagName).join(','));
    check(await hosts(page) === 0 && bodyAfter === before, 'close: after hiding, the page body is as it was before injection');
    await page.evaluate(() => history.pushState({}, '', '/openai-community/gpt2/tree/main/onnx'));
    await page.waitForTimeout(1200);
    check(await hosts(page) === 0, 'close: the control stays removed after client-side navigation');
    await finish(t, 'model root');
}

// 2. Nested folder loaded directly.
{
    const t = await openPage(`${HF}/openai-community/gpt2/tree/main/onnx`);
    await openPanel(t.page);
    await compareListing(t.page, 'nested folder', await apiTree('model', 'openai-community/gpt2', 'main', 'onnx', false));
    await finish(t, 'nested folder');
}

// 3. Dataset repo: recursive listing and glob selection.
{
    const t = await openPage(`${HF}/datasets/stanfordnlp/imdb/tree/main`);
    const { page } = t;
    await openPanel(page);
    await compareListing(page, 'dataset root', await apiTree('dataset', 'stanfordnlp/imdb', 'main', '', false));
    await page.locator('hf-batch-downloader .tools input[type=checkbox]').check();
    await waitRowsFor(page, '');
    const rec = (await apiTree('dataset', 'stanfordnlp/imdb', 'main', '', true)).filter((e) => e.type === 'file');
    await compareListing(page, 'dataset with subfolders', rec);
    await page.locator('hf-batch-downloader input[type=search]').fill('*.parquet');
    await page.locator('hf-batch-downloader .tools .btn', { hasText: 'Select shown' }).click();
    const pq = rec.filter((e) => e.path.endsWith('.parquet'));
    const s = await waitSummary(page);
    check(s === `${pq.length} files selected, ${fmt(pq.reduce((a, f) => a + f.size, 0))}`, `dataset: glob *.parquet selects ${s}`);
    await page.locator('hf-batch-downloader select[data-k=mode]').selectOption('commands');
    const cmd = await commands(page);
    check(cmd === `huggingface-cli download stanfordnlp/imdb ${pq.map((f) => `'${f.path}'`).join(' ')} --repo-type dataset --local-dir 'imdb'`, 'dataset: huggingface-cli command has --repo-type dataset');
    const st = await rangeOk(`${HF}/datasets/stanfordnlp/imdb/resolve/main/${pq[0].path}`);
    check(Boolean(st), `dataset: LFS parquet URL answers a Range request (${st})`);
    await finish(t, 'dataset');
}

// 4. Space.
{
    const t = await openPage(`${HF}/spaces/gradio/hello_world/tree/main`);
    await openPanel(t.page);
    await compareListing(t.page, 'space', await apiTree('space', 'gradio/hello_world', 'main', '', false));
    await selectPath(t.page, 'app.py');
    await t.page.locator('hf-batch-downloader select[data-k=mode]').selectOption('commands');
    await t.page.locator('hf-batch-downloader select[data-k=tool]').selectOption('curl');
    const cmd = await commands(t.page);
    check(cmd === `curl -L --fail -C - --create-dirs -o 'hello_world/app.py' 'https://huggingface.co/spaces/gradio/hello_world/resolve/main/app.py'`, 'space: curl command uses /spaces/ resolve URL');
    const st = await rangeOk(`${HF}/spaces/gradio/hello_world/resolve/main/app.py`);
    check(Boolean(st), `space: app.py URL answers a Range request (${st})`);
    await finish(t, 'space');
}

// 5. Folder long enough for the page's "Load more files" button.
{
    const t = await openPage(`${HF}/datasets/HuggingFaceFW/fineweb/tree/main/data/CC-MAIN-2024-10`);
    const loadMore = await t.page.getByText(/load more/i).count();
    await openPanel(t.page);
    const api = await apiTree('dataset', 'HuggingFaceFW/fineweb', 'main', 'data/CC-MAIN-2024-10', false);
    await compareListing(t.page, `long folder (page shows "Load more": ${loadMore > 0})`, api);
    await finish(t, 'long folder');
}

// 6. /blob/ page: the open file is preselected.
{
    const t = await openPage(`${HF}/openai-community/gpt2/blob/main/config.json`);
    await openPanel(t.page);
    const r = (await rows(t.page)).filter((x) => x.checked).map((x) => x.path);
    check(r.length === 1 && r[0] === 'config.json', 'blob page: the open file is preselected');
    check(await summary(t.page) === '1 file selected, 665 Bytes', 'blob page: summary for the open file');
    await finish(t, 'blob page');
}

// 7. Revision with slashes, and copy commands for paths with spaces and quotes.
{
    const t = await openPage(`${HF}/openai-community/gpt2/tree/refs%2Fpr%2F1`);
    await openPanel(t.page);
    await compareListing(t.page, 'revision refs/pr/1', await apiTree('model', 'openai-community/gpt2', 'refs/pr/1', '', false));
    await selectPath(t.page, 'config.json');
    await t.page.locator('hf-batch-downloader select[data-k=mode]').selectOption('commands');
    await t.page.locator('hf-batch-downloader select[data-k=tool]').selectOption('wget');
    const url = 'https://huggingface.co/openai-community/gpt2/resolve/refs%2Fpr%2F1/config.json';
    check(await commands(t.page) === `mkdir -p 'gpt2'\nwget -c -O 'gpt2/config.json' '${url}'`, 'revision: wget command encodes refs/pr/1');
    const st = await rangeOk(url);
    check(Boolean(st), `revision: ${url} answers a Range request (${st})`);
    await finish(t, 'revision');
}
{
    const fake = [
        { type: 'directory', path: 'my dir', size: 0, oid: 'x' },
        { type: 'file', path: "it's a file.txt", size: 5, oid: 'y' },
    ];
    const t = await openPage(`${HF}/openai-community/gpt2/tree/main`, {
        before: (page) => page.route(/\/api\/models\/openai-community\/gpt2\/tree\/main(\/my%20dir)?\?/, (route) => {
            const nested = route.request().url().includes('my%20dir');
            const body = nested ? [{ type: 'file', path: 'my dir/model (final) [v2].bin', size: 7, oid: 'z' }] : fake;
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
        }),
    });
    const { page } = t;
    await openPanel(page);
    await page.locator('hf-batch-downloader .tools .btn', { hasText: 'Select shown' }).click();
    check(await waitSummary(page) === '2 files selected, 12 Bytes', 'spaces in paths: folder and file selected');
    await page.locator('hf-batch-downloader select[data-k=mode]').selectOption('commands');
    const base = 'https://huggingface.co/openai-community/gpt2/resolve/main/';
    const u1 = base + 'my%20dir/model%20(final)%20%5Bv2%5D.bin', u2 = base + "it's%20a%20file.txt";
    check(await commands(page) === `huggingface-cli download openai-community/gpt2 --include 'my dir/*' 'it'\\''s a file.txt' --local-dir 'gpt2'`, 'spaces in paths: huggingface-cli --include patterns are quoted');
    await page.locator('hf-batch-downloader select[data-k=tool]').selectOption('wget');
    check(await commands(page) === `mkdir -p 'gpt2/my dir' 'gpt2'\nwget -c -O 'gpt2/my dir/model (final) [v2].bin' '${u1}'\nwget -c -O 'gpt2/it'\\''s a file.txt' '${u2.replace("'", "'\\''")}'`, 'spaces in paths: wget lines are quoted and URL-encoded');
    await page.locator('hf-batch-downloader select[data-k=tool]').selectOption('curl');
    check(await commands(page) === `curl -L --fail -C - --create-dirs -o 'gpt2/my dir/model (final) [v2].bin' '${u1}'\ncurl -L --fail -C - --create-dirs -o 'gpt2/it'\\''s a file.txt' '${u2.replace("'", "'\\''")}'`, 'spaces in paths: curl lines are quoted and URL-encoded');
    await finish(t, 'spaces in paths');
}

// 8. Simulated 403 and 429, a real gated repository, and a rate-limited listing.
for (const [status, code, expect] of [[403, 'GatedRepo', /gated or private/], [429, '', /HTTP 429/]]) {
    const t = await openPage(`${HF}/openai-community/gpt2/tree/main`);
    const { page } = t;
    await openPanel(page);
    await selectPath(page, 'config.json');
    await selectPath(page, 'merges.txt');
    let gets = 0;
    await page.route('**/resolve/**', (route) => {
        if (route.request().method() === 'HEAD') return route.fulfill({ status, headers: code ? { 'x-error-code': code } : {}, body: '' });
        gets++; return route.abort();
    });
    await page.locator('hf-batch-downloader [data-k=action]').click();
    await page.waitForFunction(() => document.querySelector('hf-batch-downloader').shadowRoot.querySelector('[data-k=retry]'), null, { timeout: 15000 });
    const text = await footerText(page);
    check(expect.test(text) && gets === 0, `simulated ${status}: message shown, no download started ("${text.slice(0, 120)}")`);
    if (status === 429) check(/Started 0 of 2/.test(text) && /Retry 2 files/.test(text), 'simulated 429: queue stops at the first file and offers Retry');
    check(await page.locator('header').first().isVisible(), `simulated ${status}: the page is still intact`);
    await finish(t, `simulated ${status}`, status);
}
{
    const t = await openPage(`${HF}/meta-llama/Llama-3.2-1B/tree/main`);
    const { page } = t;
    await openPanel(page);
    await selectPath(page, 'config.json');
    await page.locator('hf-batch-downloader [data-k=action]').click();
    await page.waitForFunction(() => document.querySelector('hf-batch-downloader').shadowRoot.querySelector('[data-k=retry]'), null, { timeout: 15000 });
    check(/gated or private/.test(await footerText(page)), 'real gated repository (logged out): access message shown');
    await page.locator('hf-batch-downloader select[data-k=mode]').selectOption('commands');
    await page.waitForTimeout(500);
    check((await commands(page)).startsWith('# Gated or private repository'), 'real gated repository: commands carry the login hint');
    await finish(t, 'gated repository', 401);
}
{
    const t = await openPage(`${HF}/openai-community/gpt2/tree/main`, {
        before: (page) => page.route(/\/api\/models\/openai-community\/gpt2\/tree\//, (r) => r.fulfill({ status: 429, body: 'Too Many Requests' })),
    });
    await t.page.locator('hf-batch-downloader .launcher .open').click();
    await t.page.waitForFunction(() => document.querySelector('hf-batch-downloader').shadowRoot.querySelector('.note.error'), null, { timeout: 10000 });
    const msg = await t.page.evaluate(() => document.querySelector('hf-batch-downloader').shadowRoot.querySelector('.note.error').textContent);
    check(/HTTP 429/.test(msg) && /Retry/.test(msg), 'simulated 429 on the listing: message with Retry');
    await finish(t, 'listing 429', 429);
}

} // end of functional checks

// 9. Screenshots in light and dark theme.
if (SHOTS) {
    fs.mkdirSync(SHOTS, { recursive: true });
    for (const [w, h] of [[1440, 900], [390, 844]]) {
        for (const scheme of ['light', 'dark']) {
            const t = await openPage(`${HF}/openai-community/gpt2/tree/main`, { viewport: { width: w, height: h }, colorScheme: scheme });
            const dark = await t.page.evaluate(() => document.documentElement.classList.contains('dark'));
            await t.page.screenshot({ path: `${SHOTS}/launcher-${w}-${scheme}.png` });
            await openPanel(t.page);
            await selectPath(t.page, 'onnx');
            await selectPath(t.page, 'config.json');
            await waitSummary(t.page);
            await t.page.screenshot({ path: `${SHOTS}/panel-${w}-${scheme}.png` });
            check(dark === (scheme === 'dark'), `screenshot ${w}x${h} ${scheme}: page theme is ${dark ? 'dark' : 'light'}`);
            await finish(t, `screenshot ${w} ${scheme}`);
        }
    }
}

await browser.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
