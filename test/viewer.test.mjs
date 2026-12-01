// Браузерный тест просмотрщика на демо-трейсе trace.json: `npm test`.
// Поднимает статический сервер (как GitHub Pages) и гоняет страницу в headless Chromium.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile, mkdtemp, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { chromium } from 'playwright';

const ROOT = new URL('..', import.meta.url).pathname;
const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json' };
const ROOT_SPAN = '0000000000001034';   // POST /api/reports/monthly — корень 12-секундной операции
const DEEP_SPAN = '0000000000001036';   // третий уровень: 1034 → 1035 → 1036

let server, browser, base;

// fake SignalFx API: 2 segments overlapping by 10 spans, the second shaped as {spans};
// 401 for trace 'bad' or without the X-SF-Token the UI keeps in localStorage['X-SF-TOKEN']
const SF_TOKEN = 'test-token';
async function fakeSfxApi(req, res, id, seg) {
  if (id === 'bad' || req.headers['x-sf-token'] !== SF_TOKEN) return res.writeHead(401).end();
  const spans = JSON.parse(await readFile(join(ROOT, 'trace.json'), 'utf8')).spans, h = spans.length >> 1;
  const body = { segments: ['s1', 's2'], s1: spans.slice(0, h + 10), s2: { spans: spans.slice(h) } }[seg];
  if (!body) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}
before(async () => {
  server = http.createServer(async (req, res) => {
    let path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
    if (path === '/') path = '/index.html';
    const api = path.match(/^\/v2\/apm\/trace\/([^/]+)\/([^/]+)$/);
    if (api) return fakeSfxApi(req, res, api[1], api[2]);
    try {
      const body = await readFile(join(ROOT, path));
      res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); server?.close(); });

async function open(hash) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(`${base}/${hash}`);
  await page.waitForFunction(() => window.__viewer?.S.spans.length > 0);
  return { page, errors };
}
const subtree = (page, id) => page.evaluate(id => {
  const S = window.__viewer.S, out = [], st = [id];
  while (st.length) { const x = st.pop(); out.push(x); (S.children.get(x) || []).forEach(c => st.push(c.id)); }
  return out;
}, id);
const rowIds = page => page.$$eval('.row[data-id]', rs => rs.map(r => r.dataset.id));

test('корень Pages (index.html) ведёт на просмотрщик и сохраняет #span', async () => {
  const { page } = await open(`#span=${ROOT_SPAN}`);
  assert.match(page.url(), new RegExp(`trace_viewer\\.html#span=${ROOT_SPAN}$`));
  await page.close();
});

test('ссылка #span показывает поддерево целиком и путь от корня над ним', async () => {
  const { page, errors } = await open(`trace_viewer.html#span=${DEEP_SPAN}`);
  const rows = await rowIds(page);
  const sub = await subtree(page, DEEP_SPAN);
  assert.deepEqual(rows.slice(0, 3), [ROOT_SPAN, '0000000000001035', DEEP_SPAN]);
  assert.equal(rows.length, 2 + sub.length);
  assert.ok(sub.every(id => rows.includes(id)));
  assert.equal(await page.evaluate(() => window.__viewer.S.selId), DEEP_SPAN);
  assert.deepEqual(errors, []);
  await page.close();
});

test('self time: 0 ≤ self ≤ dur у всех спанов, у корня — время без детей', async () => {
  const { page } = await open('trace_viewer.html');
  const r = await page.evaluate(id => {
    const S = window.__viewer.S;
    return { bad: S.spans.filter(s => !(s.self >= 0 && s.self <= s.dur + 1e-9)).length, root: S.byId.get(id).self };
  }, ROOT_SPAN);
  assert.equal(r.bad, 0);
  assert.ok(Math.abs(r.root - 303) < 1, `self корня ${r.root}`);   // 120 с минус generate-monthly и s3
  await page.close();
});

test('критический путь проходит сквозь перекрытие s3 / generate-monthly до листьев', async () => {
  const { page } = await open(`trace_viewer.html#span=${ROOT_SPAN}`);
  await page.check('#critOn');
  const ops = await page.$$eval('.row.crit .op', rs => rs.map(r => r.textContent));
  assert.ok(ops.includes('generate-monthly'));
  assert.ok(ops.some(o => o.startsWith('render-chunk/')));
  assert.ok(ops.includes('draw-page'));
  assert.ok(await page.$$eval('.row.nocrit', rs => rs.length) > 0);
  await page.close();
});

test('«Почему медленно» находит повторы ×60 и фильтрует по клику', async () => {
  const { page, errors } = await open(`trace_viewer.html#span=${ROOT_SPAN}`);
  await page.click('#btnWhy');
  const groups = await page.$$eval('#details tr[data-q]', rs => rs.map(r => [r.dataset.q, r.querySelector('.n1')?.textContent || '']));
  const badge = Object.fromEntries(groups);
  assert.equal(badge['draw-page'], '×60');
  assert.equal(badge['SELECT * FROM billing_rows'], '×60');
  assert.equal(badge['generate-monthly'], '');
  await page.click('#details tr[data-q="draw-page"]');
  assert.equal(await page.inputValue('#search'), 'draw-page');
  assert.equal((await rowIds(page)).length, 60);   // вышли из поддерева — фильтр не срезает ветки
  assert.deepEqual(errors, []);
  await page.close();
});

test('fmtDur: 2 минуты — «2m0s», а не «1m60s»', async () => {
  const { page } = await open(`trace_viewer.html#span=${ROOT_SPAN}`);
  await page.click('#btnWhy');
  const txt = await page.textContent('#details');
  assert.ok(txt.includes('2m0s') && !txt.includes('1m60s'));
  await page.close();
});

const traceJson = async () => JSON.parse(await readFile(join(ROOT, 'trace.json'), 'utf8'));
async function openSfx(path = 'trace_viewer.html?from=sfx') {
  const page = await browser.newPage();
  const errors = [], dialogs = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
  await page.goto(`${base}/${path}`);
  await page.waitForFunction(() => window.__viewer);
  return { page, errors, dialogs };
}

test('?from=sfx: loads a trace from postMessage and skips the demo', async () => {
  const { page, errors } = await openSfx();
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.__viewer.S.spans.length), 0);
  const spans = (await traceJson()).spans.slice(0, 50);
  await page.evaluate(spans => window.postMessage({ type: 'sfx-trace', name: 'x', data: { traceId: 't1', spans } }, '*'), spans);
  await page.waitForFunction(() => window.__viewer.S.spans.length > 0);
  assert.equal(await page.evaluate(() => window.__viewer.S.spans.length), 50);
  assert.equal(await page.evaluate(() => window.__viewer.S.traceId), 't1');
  assert.deepEqual(errors, []);
  await page.close();
});

test('?from=sfx: ignores messages from a foreign window', async () => {
  const { page } = await openSfx();
  const spans = (await traceJson()).spans.slice(0, 50);
  await page.evaluate(spans => {
    const f = document.createElement('iframe');
    document.body.append(f);
    f.contentWindow.eval(`parent.postMessage(${JSON.stringify({ type: 'sfx-trace', name: 'evil', data: { traceId: 'evil', spans } })}, '*')`);
  }, spans);
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.__viewer.S.spans.length), 0);
  await page.close();
});

test('?from=sfx: bad data shows an alert without crashing', async () => {
  const { page, errors, dialogs } = await openSfx();
  await page.evaluate(() => window.postMessage({ type: 'sfx-trace', name: 'x', data: 42 }, '*'));
  await page.waitForTimeout(300);
  assert.equal(dialogs.length, 1);
  assert.deepEqual(errors, []);
  await page.close();
});

async function sfxPage(traceId, token = SF_TOKEN) {
  const page = await browser.newPage();
  const dialogs = [];
  page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
  await page.goto(`${base}/test/fake-sfx.html#/apm/traces/${traceId}`);
  await page.evaluate(([v, t]) => {
    window.SFX_GRAB = { viewerUrl: v };
    if (t) localStorage.setItem('X-SF-TOKEN', t);
  }, [`${base}/trace_viewer.html`, token]);
  const grab = () => page.addScriptTag({ path: join(ROOT, 'extension/sfx-grab.js') });
  return { page, dialogs, grab };
}

test('sfx-grab: merges segments without duplicates and opens the viewer', async () => {
  const total = (await traceJson()).spans.length;
  const { page, dialogs, grab } = await sfxPage('abc');
  const [viewer, download] = await Promise.all([page.waitForEvent('popup'), page.waitForEvent('download'), grab()]);
  assert.equal(download.suggestedFilename(), 'trace-abc.json');
  await viewer.waitForFunction(() => window.__viewer?.S.spans.length > 0);
  assert.equal(await viewer.evaluate(() => window.__viewer.S.spans.length), total);
  assert.equal(await viewer.evaluate(() => window.__viewer.S.traceId), 'abc');
  assert.deepEqual(dialogs, []); // opens without a confirm
  await viewer.close(); await page.close();
});

test('sfx-grab: 401 shows an auth error and closes the viewer window', async () => {
  const { page, dialogs, grab } = await sfxPage('bad');
  const [viewer] = await Promise.all([page.waitForEvent('popup'), grab()]);
  await page.waitForTimeout(500);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0], /not authorized/);
  assert.ok(viewer.isClosed());
  await page.close();
});

test('sfx-grab: no session token in localStorage gives a clear error and closes the window', async () => {
  const { page, dialogs, grab } = await sfxPage('abc', null);
  const [viewer] = await Promise.all([page.waitForEvent('popup'), grab()]);
  await page.waitForTimeout(500);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0], /no SignalFx session token/);
  assert.ok(viewer.isClosed());
  await page.close();
});

test('sfx-grab: silent viewer leads to a message about the saved file', async () => {
  const { page, dialogs, grab } = await sfxPage('abc');
  await page.evaluate(v => { window.SFX_GRAB = { viewerUrl: v, readyTimeoutMs: 300 }; }, `${base}/test/fake-sfx.html`);
  const [popup] = await Promise.all([page.waitForEvent('popup'), grab()]);
  await page.waitForTimeout(800);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0], /trace-abc\.json/);
  await popup.close(); await page.close();
});

test('sfx-grab: opens the window before the first API request (popup blocker)', async () => {
  const { page, grab } = await sfxPage('abc');
  await page.evaluate(() => {
    window.__order = [];
    const open = window.open, f = window.fetch;
    window.open = (...a) => (window.__order.push('open'), open.apply(window, a));
    window.fetch = (...a) => (window.__order.push('fetch'), f.apply(window, a));
  });
  const [viewer] = await Promise.all([page.waitForEvent('popup'), grab()]);
  await viewer.waitForFunction(() => window.__viewer?.S.spans.length > 0);
  assert.equal(await page.evaluate(() => window.__order[0]), 'open');
  await viewer.close(); await page.close();
});

test('?from=sfx: accepts a trace only once', async () => {
  const { page } = await openSfx();
  const spans = (await traceJson()).spans;
  await page.evaluate(spans => {
    window.postMessage({ type: 'sfx-trace', name: 'a', data: { traceId: 'first', spans: spans.slice(0, 50) } }, '*');
    setTimeout(() => window.postMessage({ type: 'sfx-trace', name: 'b', data: { traceId: 'second', spans: spans.slice(0, 20) } }, '*'), 100);
  }, spans);
  await page.waitForTimeout(400);
  assert.equal(await page.evaluate(() => window.__viewer.S.traceId), 'first');
  await page.close();
});

// Extension (stage 2): a copy of extension/ with the test origin pre-granted, so that
// chrome.permissions.request in the options page resolves without a prompt.
async function launchExtension() {
  const dir = await mkdtemp(join(tmpdir(), 'sfx-ext-'));
  await cp(join(ROOT, 'extension'), dir, { recursive: true });
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
  const ctx = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  let [sw] = ctx.serviceWorkers();
  sw ??= await ctx.waitForEvent('serviceworker');
  return { ctx, ext: `chrome-extension://${new URL(sw.url()).host}` };
}

test('extension: on-page button sends the trace to the viewer, history reopens it', async () => {
  const total = (await traceJson()).spans.length;
  const { ctx, ext } = await launchExtension();
  try {
    const options = await ctx.newPage();
    await options.goto(`${ext}/options.html`);
    await options.fill('#sfx', base);
    await options.fill('#viewer', `${base}/trace_viewer.html`);
    await options.click('#save');
    await options.waitForFunction(() => /Сохранено/.test(document.querySelector('#status').textContent));

    const sfx = await ctx.newPage();
    const dialogs = [];
    sfx.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
    await sfx.goto(`${base}/test/fake-sfx.html#/apm/whatever`);
    await sfx.evaluate(t => localStorage.setItem('X-SF-TOKEN', t), SF_TOKEN);
    await sfx.waitForTimeout(300);
    assert.equal(await sfx.$('#sfx-viewer-open'), null, 'no button outside a trace page');
    await sfx.evaluate(() => { location.hash = '#/apm/traces/abc'; });
    const [viewer, download] = await Promise.all([
      ctx.waitForEvent('page'), sfx.waitForEvent('download'), sfx.click('#sfx-viewer-open'),
    ]);
    assert.equal(download.suggestedFilename(), 'trace-abc.json');
    await viewer.waitForFunction(() => window.__viewer?.S.spans.length > 0);
    assert.equal(await viewer.evaluate(() => window.__viewer.S.spans.length), total);
    assert.equal(await viewer.evaluate(() => window.__viewer.S.traceId), 'abc');
    assert.deepEqual(dialogs, []);

    const popup = await ctx.newPage();
    await popup.goto(`${ext}/popup.html`);
    await popup.waitForSelector('[data-trace="abc"]');
    const [again] = await Promise.all([ctx.waitForEvent('page'), popup.click('[data-trace="abc"]')]);
    await again.waitForFunction(() => window.__viewer?.S.spans.length > 0);
    assert.equal(await again.evaluate(() => window.__viewer.S.spans.length), total);
  } finally { await ctx.close(); }
});

// Excluding an operation (plan.md). Fixture, ms from the trace start, trace length 1000:
//   r api GET /report 0–1000
//   ├ a  k8s scale up 0–300 └ a1 k8s pull image 50–250
//   ├ b  api handler 300–700 └ b1 db SELECT 350–450
//   ├ p  cache prefetch 400–600   (runs in parallel with b)
//   ├ d  k8s scale up 700–800      (second instance of the same key)
//   └ e  api respond 800–1000
async function openExcl(page) {
  const fixture = JSON.parse(await readFile(join(ROOT, 'test/exclude-fixture.json'), 'utf8'));
  if (!page) { page = await browser.newPage(); await page.goto(`${base}/trace_viewer.html?trace=none`); }
  await page.evaluate(f => window.__viewer.loadTrace(f, 'excl.json'), fixture);
  return page;
}
const exclState = page => page.evaluate(() => ({
  hidden: [...window.__viewer.S.exclIds].sort(), sub: window.__viewer.S.exclSub, par: window.__viewer.S.exclPar,
}));
async function excludeVia(page, id) {
  await page.click(`.row[data-id="${id}"]`);
  await page.click('#detExclude');
}

test('exclude: hides every instance with its subtree and subtracts sequential time', async () => {
  const page = await openExcl();
  await excludeVia(page, 'a');
  assert.deepEqual(await exclState(page), { hidden: ['a', 'a1', 'd'], sub: 400, par: 0 });
  assert.deepEqual(await rowIds(page), ['r', 'b', 'b1', 'p', 'e']);
  assert.match(await page.textContent('#stats'), /−400ms исключено/);
  assert.match(await page.textContent('#btnExcl'), /Исключено: 1 \(−400ms\)/);
  await page.close();
});

test('exclude: a parallel operation is hidden but not subtracted', async () => {
  const page = await openExcl();
  await excludeVia(page, 'p');
  assert.deepEqual(await exclState(page), { hidden: ['p'], sub: 0, par: 200 });
  assert.match(await page.textContent('#stats'), /200ms не вычтено: параллельные/);
  await page.click('#btnExcl');
  assert.match(await page.textContent('#details'), /параллельная — не вычтена/);
  await page.close();
});

test('exclude: nested exclusions do not count time twice', async () => {
  const page = await openExcl();
  await excludeVia(page, 'a1');
  assert.equal((await exclState(page)).sub, 200);
  await excludeVia(page, 'a');
  assert.deepEqual(await exclState(page), { hidden: ['a', 'a1', 'd'], sub: 400, par: 0 });
  await page.close();
});

test('exclude: keys persist across traces and reloads, return brings spans back', async () => {
  const page = await openExcl();
  await excludeVia(page, 'a');
  await openExcl(page);                      // a new trace: exclusions are applied again
  assert.deepEqual((await exclState(page)).hidden, ['a', 'a1', 'd']);
  await page.reload();
  await openExcl(page);
  assert.deepEqual((await exclState(page)).hidden, ['a', 'a1', 'd']);
  await excludeVia(page, 'p');
  await page.click('#btnExcl');
  await page.click('#details tr:has-text("k8s · scale up") [data-unexcl]');
  assert.deepEqual((await exclState(page)).hidden, ['p']);
  await page.click('#exclAll');
  assert.deepEqual(await exclState(page), { hidden: [], sub: 0, par: 0 });
  assert.ok(await page.$eval('#btnExcl', b => b.classList.contains('hidden')));
  await page.reload();
  await openExcl(page);
  assert.deepEqual((await exclState(page)).hidden, []);
  await page.close();
});

test('exclude: export leaves excluded spans out', async () => {
  const page = await openExcl();
  await excludeVia(page, 'a');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btnExport')]);
  const ids = JSON.parse(await readFile(await download.path(), 'utf8')).spans.map(s => s.spanId).sort();
  assert.deepEqual(ids, ['b', 'b1', 'e', 'p', 'r']);
  await page.close();
});

test('exclude: ancestors show their duration without the excluded subtrees', async () => {
  const page = await openExcl();
  await excludeVia(page, 'a');               // a (300) and d (100) under r (1000)
  assert.equal(await page.textContent('.row[data-id="r"] .d'), '600ms');
  assert.match(await page.getAttribute('.row[data-id="r"] .d', 'title'), /из 1s, исключено 400ms/);
  await page.click('.row[data-id="r"]');
  assert.match(await page.textContent('#details .facts'), /600ms/);
  await excludeVia(page, 'p');               // parallel: not subtracted from ancestors either
  assert.equal(await page.textContent('.row[data-id="r"] .d'), '600ms');
  await page.close();
});

test('exclude: a parent loses its child even when another instance of the key runs in parallel', async () => {
  const page = await openExcl();
  // a second "cache prefetch" under e (800–1000) that runs alone: e must drop to 100ms,
  // though the key as a whole is parallel (the instance under r overlaps b)
  await page.evaluate(() => {
    const raw = window.__viewer.S.spans.map(s => s.raw);
    const T = raw.find(s => s.spanId === 'r').startTime;
    raw.push({ spanId: 'p2', parentId: 'e', serviceName: 'cache', operationName: 'prefetch', startTime: T + 850, durationMs: 100 });
    window.__viewer.loadTrace({ traceId: 'excl', spans: raw }, 'excl.json');
  });
  await excludeVia(page, 'p2');
  assert.deepEqual(await exclState(page), { hidden: ['p', 'p2'], sub: 100, par: 200 }); // p2 runs alone, p under b
  assert.equal(await page.textContent('.row[data-id="e"] .d'), '100ms');
  assert.equal(await page.textContent('.row[data-id="b"] .d'), '400ms'); // p is not b's child
  assert.equal(await page.textContent('.row[data-id="r"] .d'), '900ms'); // p overlaps b inside r, p2 does not
  await page.close();
});

test('exclude: a long parallel operation is cut down to the longest kept sibling', async () => {
  const page = await openExcl();
  // under e (800–1000): slow 800–1000 is excluded, fast 800–850 stays
  await page.evaluate(() => {
    const raw = window.__viewer.S.spans.map(s => s.raw);
    const T = raw.find(s => s.spanId === 'r').startTime;
    raw.push({ spanId: 'slow', parentId: 'e', serviceName: 'pdf', operationName: 'render', startTime: T + 800, durationMs: 200 },
             { spanId: 'fast', parentId: 'e', serviceName: 'pdf', operationName: 'meta', startTime: T + 800, durationMs: 50 });
    window.__viewer.loadTrace({ traceId: 'excl', spans: raw }, 'excl.json');
  });
  await excludeVia(page, 'slow');
  assert.deepEqual(await exclState(page), { hidden: ['slow'], sub: 150, par: 50 });
  assert.equal(await page.textContent('.row[data-id="e"] .d'), '50ms');
  assert.equal(await page.textContent('.row[data-id="r"] .d'), '850ms');
  await page.click('#btnExcl');
  assert.match(await page.textContent('#details'), /вычтено 150ms · параллельно 50ms/);
  await page.close();
});

test('exclude: a parent marks where its children were cut out', async () => {
  const page = await openExcl();
  await excludeVia(page, 'a');               // a 0–300 and d 700–800 under r
  assert.equal(await page.textContent('.row[data-id="r"] .xb'), '✂ 2');
  assert.match(await page.getAttribute('.row[data-id="r"] .xb', 'title'), /k8s · scale up/);
  assert.equal(await page.$$eval('.row[data-id="r"] .xghost', g => g.length), 2);
  assert.equal(await page.$$eval('.row:not([data-id="r"]) .xb', b => b.length), 0);
  await page.close();
});

test('filters: a parent marks children hidden by filters, apart from excluded ones', async () => {
  const page = await openExcl();
  await page.click('.chip[data-svc="db"]');  // hides b1 under b
  assert.equal(await page.textContent('.row[data-id="b"] .fb'), '⊘ 1');
  assert.match(await page.getAttribute('.row[data-id="b"] .fb', 'title'), /Скрыто фильтрами: db · SELECT/);
  assert.equal(await page.$$eval('.row[data-id="b"] .fghost', g => g.length), 1);
  await excludeVia(page, 'a');               // excluded children get ✂, not ⊘
  assert.equal(await page.$$eval('.row[data-id="r"] .fb', b => b.length), 0);
  await page.close();
});
