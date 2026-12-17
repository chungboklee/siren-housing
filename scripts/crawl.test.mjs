import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { load } from 'cheerio';
import { createCrawler } from './crawl.mjs';
import { sync } from './sync-notices.mjs';

async function fixture(t, reply) {
  const stateDir = await mkdtemp(join(tmpdir(), 'siren-crawl-'));
  const hits = [];
  const log = [];
  const server = createServer((request, response) => {
    const host = request.headers['x-fixture-host'];
    hits.push({ host, path: request.url, agent: request.headers['user-agent'] });
    const { status = 200, type = 'text/plain', headers = {}, body = '' } = reply(host, request.url);
    response.writeHead(status, { 'Content-Type': type, ...headers });
    response.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(stateDir, { recursive: true, force: true });
  });
  const request = (url, options) => fetch(`http://127.0.0.1:${server.address().port}${url.pathname}${url.search}`, {
    ...options, headers: { ...options.headers, 'x-fixture-host': url.hostname },
  });
  const crawler = () => createCrawler({ stateDir, request, log: message => log.push(JSON.parse(message)) });
  return { stateDir, hits, log, crawler };
}

function page(crawler, host, path) {
  return crawler.fetchPage(`https://${host}${path}`, host);
}

test('Jeju sends no robots or notice requests', async t => {
  const { crawler, hits, log } = await fixture(t, () => ({}));
  const client = crawler();
  await assert.rejects(page(client, 'www.jpdc.co.kr', '/open/news/notice.htm'), /source-disabled/);
  await assert.rejects(page(client, 'jpdc.co.kr', '/open/news/notice.htm'), /source-disabled/);
  client.logSummary();
  assert.equal(hits.length, 0);
  assert.deepEqual(log, [{ event: 'crawl_summary', source: 'jpdc.co.kr', attempts: 0,
    robotsRequests: 0, statuses: {}, deferred: { 'source-disabled': 2 } }]);
});

test('robots rules use SirenHousing and authorize the Chungnam board exception', async t => {
  const host = 'youth.chungnam.go.kr';
  const { crawler, hits, log } = await fixture(t, (_, path) => path === '/robots.txt'
    ? { body: 'User-agent: Googlebot\nAllow: /\nUser-agent: *\nDisallow: /\nAllow: /web/*/bbs/\n' }
    : { type: 'text/html', body: '<h1>공고</h1>' });
  const client = crawler();
  const path = '/web/main/bbs/cnyouth_notice?cp=2';
  const result = await Promise.allSettled([page(client, host, '/private'), page(client, host, path)]);
  assert.match(result[0].reason.message, /robots-disallowed/);
  assert.equal(result[1].value.$('h1').text(), '공고');
  assert.deepEqual(hits.map(hit => hit.path), ['/robots.txt', path]);
  assert.ok(hits.every(hit => hit.agent.startsWith('SirenHousing/')));
  client.logSummary();
  assert.deepEqual(log.at(-1).deferred, { 'robots-disallowed': 1 });
});

test('Gwangyang serializes robots, listing and detail with at least ten seconds between starts', async t => {
  const host = 'gwangyang.go.kr';
  const { crawler, hits, log } = await fixture(t, (_, path) => path === '/robots.txt'
    ? { body: 'User-agent: *\nAllow: /\nCrawl-delay: 10\n' }
    : { type: 'text/html', body: '<h1>공고</h1>' });
  const client = crawler();
  await Promise.all([page(client, host, '/saeol/gosi.es?act=list'), page(client, host, '/saeol/gosi.es?act=view')]);
  client.logSummary();
  assert.deepEqual(hits.map(hit => hit.path), ['/robots.txt', '/saeol/gosi.es?act=list', '/saeol/gosi.es?act=view']);
  const requests = log.filter(entry => entry.event === 'crawl_request');
  const starts = requests.map(entry => Date.parse(entry.startedAt));
  assert.ok(starts[1] - starts[0] >= 10_000);
  assert.ok(starts[2] - starts[1] >= 10_000);
  assert.deepEqual(requests.map(entry => [entry.kind, entry.status]), [['robots', 200], ['page', 200], ['page', 200]]);
  assert.deepEqual(log.at(-1), { event: 'crawl_summary', source: host, attempts: 3,
    robotsRequests: 1, statuses: { 200: 3 }, deferred: {} });
});

test('robots failures and redirects defer crawling, and robots redirects are not followed', async t => {
  const { crawler, hits } = await fixture(t, host => host === 'unavailable.example'
    ? { status: 503 }
    : { status: 302, headers: { Location: 'https://other.example/robots.txt' } });
  const client = crawler();
  await assert.rejects(page(client, 'unavailable.example', '/list'), /robots-unavailable-503/);
  await assert.rejects(page(client, 'redirect.example', '/list'), /robots-unavailable-302/);
  await assert.rejects(page(client, 'redirect.example', '/detail'), /robots-unavailable-302/);
  assert.deepEqual(hits.map(hit => hit.path), ['/robots.txt', '/robots.txt']);
});

test('403 stops queued requests and persists a hold across crawler instances and www aliases', async t => {
  const host = 'www.daejeonyouthportal.kr';
  const { stateDir, crawler, hits, log } = await fixture(t, (_, path) =>
    ({ status: path === '/robots.txt' ? 404 : 403 }));
  const client = crawler();
  const results = await Promise.allSettled([page(client, host, '/list'), page(client, host, '/detail')]);
  assert.match(results[0].reason.message, /HTTP 403/);
  assert.match(results[1].reason.message, /hold-403/);
  await assert.rejects(page(crawler(), 'daejeonyouthportal.kr', '/application'), /hold-403/);
  assert.deepEqual(hits.map(hit => hit.path), ['/robots.txt', '/list']);
  assert.deepEqual(JSON.parse(await readFile(join(stateDir, 'daejeonyouthportal.kr.json'), 'utf8')),
    { status: 403, retryAt: null });
  client.logSummary();
  assert.deepEqual(log.at(-1).statuses, { 403: 1, 404: 1 });
  assert.deepEqual(log.at(-1).deferred, { 'hold-403': 1 });
});

test('429 on robots or a page stops the source and persists Retry-After', async t => {
  const seconds = 7200;
  const date = new Date(Date.now() + 10_800_000).toUTCString();
  const { stateDir, crawler, hits, log } = await fixture(t, (host, path) => {
    if (host === 'date.example') return { status: 429, headers: { 'Retry-After': date } };
    if (host === 'no-header.example') return { status: 429 };
    return path === '/robots.txt' ? { status: 404 } : { status: 429, headers: { 'Retry-After': String(seconds) } };
  });
  const client = crawler();
  const before = Date.now();
  for (const host of ['seconds.example', 'date.example', 'no-header.example']) {
    const results = await Promise.allSettled([page(client, host, '/list'), page(client, host, '/detail')]);
    assert.match(results[0].reason.message, /HTTP 429/);
    assert.match(results[1].reason.message, /hold-429/);
    await assert.rejects(page(crawler(), host, '/list'), /hold-429/);
  }
  assert.deepEqual(hits.map(hit => [hit.host, hit.path]), [
    ['seconds.example', '/robots.txt'], ['seconds.example', '/list'],
    ['date.example', '/robots.txt'], ['no-header.example', '/robots.txt'],
  ]);
  const state = async host => JSON.parse(await readFile(join(stateDir, `${host}.json`), 'utf8'));
  assert.ok((await state('seconds.example')).retryAt >= before + seconds * 1000);
  assert.equal((await state('date.example')).retryAt, Date.parse(date));
  assert.ok((await state('no-header.example')).retryAt >= before + 86_400_000);
  client.logSummary();
  assert.ok(log.filter(entry => entry.event === 'crawl_summary').every(entry =>
    entry.statuses[429] === 1 && entry.deferred['hold-429'] === 1));
});

test('an unreadable hold does not let later requests through', async t => {
  const host = 'broken.example';
  const { stateDir, crawler, hits } = await fixture(t, () => ({}));
  await writeFile(join(stateDir, `${host}.json`), '{}');
  const client = crawler();
  const results = await Promise.allSettled([page(client, host, '/list'), page(client, host, '/detail')]);
  assert.ok(results.every(result => result.reason.message === 'Invalid crawl hold file'));
  assert.equal(hits.length, 0);
});

test('old closed notices are checked weekly, with immediate checks for reopening and title changes', async () => {
  const today = '2026-12-18';
  const slot = (Date.parse(today) / 86_400_000) % 7;
  const host = 'example.test';
  const rows = ['1', '2', '3', '4'].map((index, offset) => ({
    id: String(70 + slot + offset), title: `청년월세 ${index}`,
  }));
  const notices = rows.map(row => ({
    title: row.title, source: `https://${host}/view?id=${row.id}`,
    opens: '2026-01-01', closes: '2026-02-01',
  }));
  rows[2].status = 'open';
  rows[3].title += ' (정정)';
  const seen = [];
  const deferred = [];
  const result = await sync(notices, {
    today,
    sourcesToCheck: [{ key: 'fixture', host, idParam: 'id', lists: [`https://${host}/list`],
      list: () => rows, detailUrl: id => `https://${host}/view?id=${id}`, detail: (_, __, item) => ({ title: item.title }) }],
    fetch: async address => {
      seen.push(new URL(address).searchParams.get('id'));
      return { $: load(''), html: '' };
    },
    recordDeferred: (...event) => deferred.push(event),
  });
  assert.deepEqual(seen, [null, rows[0].id, rows[2].id, rows[3].id]);
  assert.deepEqual(deferred, [[host, 'closed-weekly']]);
  assert.deepEqual(result, { added: 0, updated: 0, checked: 3, failures: [] });
});
