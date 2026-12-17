import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { load } from 'cheerio';
import robotsParser from 'robots-parser';

const product = 'SirenHousing';
const userAgent = `${product}/1.0 (+https://github.com/chungboklee/siren-housing)`;
const noHeaderBackoff = 24 * 60 * 60 * 1000;
const minimumBackoff = 5 * 60 * 1000;
const sourceIntervals = { 'gwangyang.go.kr': 10_000 };
const disabledSource = 'jpdc.co.kr';

export class CrawlDeferred extends Error {}

function sourceHost(host) {
  return host.replace(/^www\./, '');
}

async function readHold(file) {
  let contents;
  try {
    contents = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const hold = JSON.parse(contents);
  if (hold?.status === 403 && hold.retryAt === null) return hold;
  if (hold?.status === 429 && Number.isFinite(hold.retryAt)) return hold;
  throw new Error('Invalid crawl hold file');
}

function retryAt(header, now) {
  const value = header?.trim();
  const until = /^\d+$/.test(value ?? '') ? now + Number(value) * 1000 : Date.parse(value);
  const deadline = Number.isFinite(until) ? until : now + noHeaderBackoff;
  return Math.min(8.64e15, Math.max(deadline, now + minimumBackoff));
}

async function readText(response, byteLimit, fatal = false) {
  if (!response.body) return '';
  const decoder = new TextDecoder('utf-8', { fatal });
  let size = 0;
  let text = '';
  for await (const part of response.body) {
    size += part.byteLength;
    if (size > byteLimit) throw new Error('response too large');
    text += decoder.decode(part, { stream: true });
  }
  return text + decoder.decode();
}

export function createCrawler({
  request = globalThis.fetch,
  log = () => {},
  stateDir = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'siren-housing', 'crawl'),
} = {}) {
  const sources = new Map();

  function source(host) {
    const key = sourceHost(host);
    if (!sources.has(key)) {
      sources.set(key, {
        key, tail: Promise.resolve(), robots: new Map(),
        interval: Object.hasOwn(sourceIntervals, key) ? sourceIntervals[key] : 1000,
        lastStart: -Infinity, attempts: 0, robotsRequests: 0, statuses: {}, deferred: {},
      });
    }
    return sources.get(key);
  }

  function recordDeferred(host, reason) {
    const entry = source(host);
    entry.deferred[reason] = (entry.deferred[reason] ?? 0) + 1;
  }

  async function requestPage(url, entry, kind) {
    const wait = Math.ceil(entry.interval - (performance.now() - entry.lastStart));
    if (wait > 0) await delay(wait + 1);
    const startedAt = new Date().toISOString();
    entry.lastStart = performance.now();
    entry.attempts += 1;
    if (kind === 'robots') entry.robotsRequests += 1;
    let status = 'network-error';
    try {
      const response = await request(url, {
        redirect: 'manual',
        headers: { accept: kind === 'robots' ? 'text/plain' : 'text/html', 'user-agent': userAgent },
        signal: AbortSignal.timeout(15_000),
      });
      status = response.status;
      if (status === 403 || status === 429) {
        entry.blockedThisRun = true;
        entry.hold = { status, retryAt: status === 403 ? null : retryAt(response.headers.get('retry-after'), Date.now()) };
        try {
          await mkdir(stateDir, { recursive: true, mode: 0o700 });
          const pending = `${entry.holdFile}.${randomUUID()}.tmp`;
          await writeFile(pending, JSON.stringify(entry.hold) + '\n', { flag: 'wx', mode: 0o600 });
          await rename(pending, entry.holdFile);
        } finally {
          await response.body?.cancel();
        }
        throw new Error(`HTTP ${status}`);
      }
      return response;
    } finally {
      entry.statuses[status] = (entry.statuses[status] ?? 0) + 1;
      log(JSON.stringify({ event: 'crawl_request', source: entry.key, host: url.hostname,
        kind, path: url.pathname, startedAt, status }));
    }
  }

  async function loadRobots(origin, entry) {
    const url = new URL('/robots.txt', origin);
    let response;
    try {
      response = await requestPage(url, entry, 'robots');
      if (response.status === 404 || response.status === 410) {
        await response.body?.cancel();
        return null;
      }
      if (!response.ok || !/^text\/plain(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel();
        throw new CrawlDeferred(`robots-unavailable-${response.status}`);
      }
      return robotsParser(url.href, await readText(response, 1024 * 1024, true));
    } catch (error) {
      if (error instanceof CrawlDeferred || entry.hold) throw error;
      throw new CrawlDeferred(response ? 'robots-invalid' : 'robots-unreachable');
    }
  }

  function fetchPage(address, host) {
    const url = new URL(address);
    if (url.hostname !== host || url.protocol !== 'https:' || url.port || url.username || url.password) {
      throw new Error('Unexpected source URL');
    }
    const entry = source(host);
    const job = entry.tail.then(async () => {
      if (entry.key === disabledSource) throw new CrawlDeferred('source-disabled');
      if (!entry.holdFile) {
        const holdFile = join(stateDir, `${entry.key}.json`);
        entry.hold = await readHold(holdFile);
        entry.holdFile = holdFile;
      }
      if (entry.hold && (entry.blockedThisRun || entry.hold.retryAt === null || entry.hold.retryAt > Date.now())) {
        throw new CrawlDeferred(`hold-${entry.hold.status}`);
      }
      entry.hold = null;

      if (!entry.robots.has(url.origin)) entry.robots.set(url.origin, loadRobots(url.origin, entry));
      const rules = await entry.robots.get(url.origin);
      const crawlDelay = (rules?.getCrawlDelay(product) ?? 0) * 1000;
      if (Number.isFinite(crawlDelay)) entry.interval = Math.max(entry.interval, crawlDelay);
      if (rules && !rules.isAllowed(url.href, product)) throw new CrawlDeferred('robots-disallowed');

      const response = await requestPage(url, entry, 'page');
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }
      const html = await readText(response, 5_000_000);
      return { $: load(html), html };
    }).catch(error => {
      if (error instanceof CrawlDeferred) recordDeferred(host, error.message);
      throw error;
    });
    entry.tail = job.catch(() => {});
    return job;
  }

  function logSummary() {
    for (const { key, attempts, robotsRequests, statuses, deferred, hold } of sources.values()) {
      log(JSON.stringify({ event: 'crawl_summary', source: key, attempts, robotsRequests, statuses, deferred,
        ...(hold && { hold: { status: hold.status, retryAt: hold.retryAt === null ? null : new Date(hold.retryAt).toISOString() } }),
      }));
    }
  }

  return { fetchPage, recordDeferred, logSummary };
}
