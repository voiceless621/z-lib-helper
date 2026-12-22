import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { AppError } from '../lib/cdp.mjs';
import { DownloadManager } from '../lib/downloads.mjs';

const BODY = Buffer.from('%PDF-1.7\nlocal test payload for the refreshed download\n');
const SOURCE = Object.freeze({
  token: '/dl/oldtoken1',
  bookId: '11552828',
  bookHash: 'ZjdbbJByOW',
  sourceQuery: '不可不知的心理学系列',
  title: '不可不知的心理学系列',
  author: '理查德·怀斯曼',
  extension: 'azw3',
});
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function unavailable() {
  return new AppError('这个版本或格式暂时没有可用的下载资源，请换一种格式或其他版本', 'LINK_UNAVAILABLE', 502);
}

async function fixture(t, options = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zlib-helper-test-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/ok.azw3') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': BODY.length });
      res.end(BODY);
    } else if (req.url === '/busy.azw3') {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('busy');
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('missing');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const logs = [];
  const manager = new DownloadManager({
    downloadDir: dir,
    log: (...args) => logs.push(args),
    resolver: options.resolver,
    finder: options.finder,
    resolveTimeoutMs: options.resolveTimeoutMs,
  });
  await manager.init();
  t.after(async () => {
    await manager.shutdown();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(dir, { recursive: true, force: true });
  });
  return { dir, manager, logs, url: (name) => `http://127.0.0.1:${port}/${name}` };
}

async function waitFor(manager, id, wanted, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = manager.list().find((item) => item.id === id);
    if (job && wanted.includes(job.status)) return job;
    await delay(15);
  }
  throw new Error(`download did not reach ${wanted.join('/')}`);
}

function matched(token) {
  return {
    query: SOURCE.sourceQuery,
    books: [
      // A different format/edition must never satisfy the refresh.
      { id: '999', hash: 'otherHash', extension: 'pdf', token: '/dl/wrongformat1' },
      { id: SOURCE.bookId, hash: SOURCE.bookHash, extension: SOURCE.extension, token },
    ],
  };
}

test('a 204-style empty link automatically refreshes once and completes the same edition', async (t) => {
  const tokens = [];
  const searches = [];
  const ctx = await fixture(t, {
    resolveTimeoutMs: 1234,
    finder: async (query) => {
      searches.push(query);
      return matched('/dl/newtoken1');
    },
    resolver: async (token, options) => {
      tokens.push({ token, timeoutMs: options.timeoutMs });
      if (token === SOURCE.token) throw unavailable();
      if (token === '/dl/newtoken1') return ctx.url('ok.azw3');
      throw new Error('unexpected token');
    },
  });

  const created = await ctx.manager.create(SOURCE);
  const job = await waitFor(ctx.manager, created.id, ['completed', 'failed']);
  assert.equal(job.status, 'completed', job.error);
  assert.equal(job.attempts, 1);
  assert.deepEqual(tokens, [
    { token: SOURCE.token, timeoutMs: 1234 },
    { token: '/dl/newtoken1', timeoutMs: 1234 },
  ]);
  assert.deepEqual(searches, [SOURCE.sourceQuery]);
  assert.equal(job.bytesDownloaded, BODY.length);
  assert.deepEqual(await fsp.readFile(path.join(ctx.dir, job.fileName)), BODY);
});

test('when the refreshed token is also empty, the job fails with format guidance without looping', async (t) => {
  const tokens = [];
  const searches = [];
  const ctx = await fixture(t, {
    finder: async (query) => {
      searches.push(query);
      return matched('/dl/newtoken1');
    },
    resolver: async (token) => {
      tokens.push(token);
      throw unavailable();
    },
  });

  const created = await ctx.manager.create(SOURCE);
  const job = await waitFor(ctx.manager, created.id, ['completed', 'failed']);
  assert.equal(job.status, 'failed');
  assert.equal(job.error, '刷新后仍没有可用的下载资源，请换一种格式或其他版本');
  assert.equal(job.attempts, 1);
  assert.deepEqual(tokens, [SOURCE.token, '/dl/newtoken1']);
  assert.equal(searches.length, 1);
  assert.deepEqual(await fsp.readdir(ctx.dir), []);
});

test('a vanished edition is reported honestly instead of reusing a random replacement', async (t) => {
  const tokens = [];
  const ctx = await fixture(t, {
    finder: async (query) => ({
      query,
      books: [{ id: 'different', hash: 'differentHash', extension: SOURCE.extension, token: '/dl/randomother' }],
    }),
    resolver: async (token) => {
      tokens.push(token);
      throw unavailable();
    },
  });

  const created = await ctx.manager.create(SOURCE);
  const job = await waitFor(ctx.manager, created.id, ['completed', 'failed']);
  assert.equal(job.status, 'failed');
  assert.match(job.error, /没有重新找到刚才的同一个版本/);
  assert.match(job.error, /换一种格式或其他版本/);
  assert.deepEqual(tokens, [SOURCE.token]);
});

test('refresh falls back to an exact title search when the original broad query no longer lists the book', async (t) => {
  const searches = [];
  const ctx = await fixture(t, {
    finder: async (query) => {
      searches.push(query);
      if (query === '心理学') return { query, books: [{ id: 'other', hash: 'other', extension: 'pdf', token: '/dl/unrelated1' }] };
      if (query === SOURCE.title) return matched('/dl/newtoken1');
      throw new Error('unexpected query');
    },
    resolver: async (token) => {
      if (token === SOURCE.token) throw unavailable();
      return ctx.url('ok.azw3');
    },
  });

  const created = await ctx.manager.create({ ...SOURCE, sourceQuery: '心理学' });
  const job = await waitFor(ctx.manager, created.id, ['completed', 'failed']);
  assert.equal(job.status, 'completed', job.error);
  assert.deepEqual(searches, ['心理学', SOURCE.title]);
});

test('manual retry searches again and uses a fresh token instead of the failed one', async (t) => {
  const tokens = [];
  const searches = [];
  let searchCount = 0;
  const ctx = await fixture(t, {
    finder: async (query) => {
      searches.push(query);
      searchCount += 1;
      return matched(`/dl/fresh${searchCount}`);
    },
    resolver: async (token) => {
      tokens.push(token);
      if (token === SOURCE.token) throw unavailable();
      if (token === '/dl/fresh1') return ctx.url('busy.azw3');
      if (token === '/dl/fresh2') return ctx.url('ok.azw3');
      throw new Error('unexpected token');
    },
  });

  const created = await ctx.manager.create(SOURCE);
  const failed = await waitFor(ctx.manager, created.id, ['completed', 'failed']);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /HTTP 503/);
  assert.deepEqual(tokens, [SOURCE.token, '/dl/fresh1']);
  assert.equal(searches.length, 1);

  await ctx.manager.retry(created.id);
  const completed = await waitFor(ctx.manager, created.id, ['completed', 'failed']);
  assert.equal(completed.status, 'completed', completed.error);
  assert.equal(completed.attempts, 2);
  assert.deepEqual(tokens, [SOURCE.token, '/dl/fresh1', '/dl/fresh2']);
  assert.equal(searches.length, 2);
  assert.deepEqual(await fsp.readFile(path.join(ctx.dir, completed.fileName)), BODY);
});
