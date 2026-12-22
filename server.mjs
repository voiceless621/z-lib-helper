#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError, ensureWarm, getChannelStatus, getWarmSession, searchBooks } from './lib/cdp.mjs';
import { DownloadManager } from './lib/downloads.mjs';
import { createLogger, isAutostartEnabled, setAutostart, openInDefaultBrowser } from './lib/system.mjs';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const DOWNLOAD_DIR = path.join(APP_DIR, '下载');
const LOG_DIR = path.join(APP_DIR, 'logs');
const VERSION = '1.1.0';
const args = new Set(process.argv.slice(2));
let PORT = Number(process.env.ZLIB_HELPER_PORT) || 37621;
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) PORT = 37621;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const log = createLogger(LOG_DIR);
const downloads = new DownloadManager({ downloadDir: DOWNLOAD_DIR, log });
let shuttingDown = false;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function securityHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https: http:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    ...extra,
  };
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, securityHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  }));
  res.end(body);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32768) throw new AppError('请求内容过大', 'BODY_TOO_LARGE', 413);
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
    return parsed;
  } catch {
    throw new AppError('请求格式无效', 'BAD_JSON', 400);
  }
}

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (!/^[A-Za-z0-9._-]+$/.test(rel) || rel.includes('..')) {
    res.writeHead(404, securityHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }));
    res.end('Not found');
    return;
  }
  const file = path.join(PUBLIC_DIR, rel);
  if (path.dirname(file) !== PUBLIC_DIR) {
    res.writeHead(404, securityHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }));
    res.end('Not found');
    return;
  }
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) throw new Error('not file');
    const ext = path.extname(file).toLowerCase();
    const cache = ['.html', '.js', '.css'].includes(ext) ? 'no-cache' : 'public, max-age=3600';
    res.writeHead(200, securityHeaders({
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': cache,
    }));
    if (rel === 'index.html') res.end(await fsp.readFile(file));
    else fs.createReadStream(file).pipe(res);
  } catch {
    res.writeHead(404, securityHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }));
    res.end('Not found');
  }
}

async function handleApi(req, res, url) {
  const method = req.method || 'GET';
  const pathname = url.pathname;
  if (method === 'GET' && pathname === '/api/status') {
    const channel = await getChannelStatus();
    return sendJson(res, 200, {
      ok: true,
      app: 'zlib-helper',
      version: VERSION,
      channel,
      autostart: isAutostartEnabled(),
      downloadDir: DOWNLOAD_DIR,
      activeDownloads: downloads.activeCount(),
      port: PORT,
    });
  }
  if (method === 'POST' && pathname === '/api/wake') {
    try {
      const warm = await ensureWarm({});
      warm.session.close();
    } catch (err) {
      log('warn', '唤醒暖通道未成功', { reason: err?.message || 'unknown' });
      throw err;
    }
    return sendJson(res, 200, { ok: true, channel: await getChannelStatus() });
  }
  if (method === 'GET' && pathname === '/api/search') {
    const started = Date.now();
    try {
      const result = await searchBooks(url.searchParams.get('q') || '');
      log('info', '搜索完成', { query: result.query.slice(0, 60), results: result.count, ms: Date.now() - started });
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      log('warn', '搜索未完成', { code: err?.code || 'ERROR', reason: err?.message || 'unknown', ms: Date.now() - started });
      throw err;
    }
  }
  if (method === 'GET' && pathname === '/api/jobs') {
    return sendJson(res, 200, { ok: true, jobs: downloads.list(), active: downloads.activeCount(), serverTime: Date.now() });
  }
  if (method === 'POST' && pathname === '/api/download') {
    const body = await readJson(req);
    const job = await downloads.create(body);
    return sendJson(res, 202, { ok: true, job });
  }
  const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/(cancel|retry|open|folder)$/);
  if (method === 'POST' && jobMatch) {
    const id = decodeURIComponent(jobMatch[1]);
    const action = jobMatch[2];
    if (action === 'cancel') return sendJson(res, 200, { ok: true, job: await downloads.cancel(id) });
    if (action === 'retry') return sendJson(res, 202, { ok: true, job: await downloads.retry(id) });
    if (action === 'open') return sendJson(res, 200, await downloads.openFile(id));
    return sendJson(res, 200, await downloads.openFolder(id));
  }
  if (method === 'POST' && pathname === '/api/open-downloads') {
    return sendJson(res, 200, await downloads.openFolder(''));
  }
  if (pathname === '/api/autostart' && method === 'GET') {
    return sendJson(res, 200, { ok: true, enabled: isAutostartEnabled() });
  }
  if (pathname === '/api/autostart' && method === 'POST') {
    const body = await readJson(req);
    if (typeof body.enabled !== 'boolean') throw new AppError('缺少自启开关状态', 'BAD_AUTOSTART', 400);
    const state = await setAutostart(body.enabled, APP_DIR);
    log('info', '开机自启设置已更新', { enabled: state.enabled });
    return sendJson(res, 200, { ok: true, ...state });
  }
  if (method === 'POST' && pathname === '/api/quit') {
    if (downloads.activeCount() > 0) throw new AppError('还有下载正在进行，请先等待完成或取消后再退出', 'DOWNLOADS_ACTIVE', 409);
    sendJson(res, 200, { ok: true });
    setTimeout(() => gracefulExit('界面退出'), 180);
    return;
  }
  throw new AppError('接口不存在', 'NOT_FOUND', 404);
}

const server = http.createServer(async (req, res) => {
  try {
    const host = String(req.headers.host || '').toLowerCase();
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
      return sendJson(res, 403, { ok: false, error: '仅接受本机访问', code: 'LOCAL_ONLY' });
    }
    const url = new URL(req.url || '/', BASE_URL);
    if (url.pathname.startsWith('/api/')) {
      try {
        await handleApi(req, res, url);
      } catch (err) {
        const status = err instanceof AppError ? err.status : 500;
        const code = err instanceof AppError ? err.code : 'INTERNAL_ERROR';
        const message = err instanceof AppError ? err.message : '本机服务暂时出错，请稍后重试';
        if (!(err instanceof AppError)) log('error', '接口内部错误', { code: err?.code || 'ERROR' });
        sendJson(res, status, { ok: false, error: message, code });
      }
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, securityHeaders({ Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end('Method not allowed');
      return;
    }
    await serveStatic(res, decodeURIComponent(url.pathname));
  } catch {
    if (!res.headersSent) sendJson(res, 400, { ok: false, error: '请求无法处理', code: 'BAD_REQUEST' });
    else res.end();
  }
});

async function gracefulExit(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('info', '小工具正在退出', { reason });
  try { await downloads.shutdown(); } catch {}
  try { server.close(() => process.exit(0)); } catch { process.exit(0); }
  setTimeout(() => process.exit(0), 1800).unref();
}

async function alreadyRunning() {
  try {
    const r = await fetch(`${BASE_URL}/api/status`, { signal: AbortSignal.timeout(900) });
    if (!r.ok) return false;
    const data = await r.json();
    return data?.app === 'zlib-helper';
  } catch {
    return false;
  }
}

async function main() {
  await downloads.init();
  if (await alreadyRunning()) {
    log('info', '小工具已经在后台运行，直接复用');
    if (args.has('--open')) openInDefaultBrowser(BASE_URL);
    process.exit(0);
  }
  server.on('error', (err) => {
    if (err?.code === 'EADDRINUSE') {
      log('warn', '端口已被其他程序占用', { port: PORT });
      process.exit(1);
    }
    log('error', '本机服务启动失败', { code: err?.code || 'ERROR' });
    process.exit(1);
  });
  server.listen(PORT, '127.0.0.1', () => {
    log('info', 'Z-Lib 小工具已启动', { version: VERSION, port: PORT });
    if (args.has('--open')) openInDefaultBrowser(BASE_URL);
    setTimeout(async () => {
      try {
        const warm = await ensureWarm({ onStage: () => {} });
        warm.session.close();
        log('info', '官方暖通道已就绪');
      } catch (err) {
        log('warn', '启动时暂未连上官方暖通道，首次搜索会自动重试', { code: err?.code || 'ERROR' });
      }
    }, 250).unref();
  });
}

process.on('SIGINT', () => gracefulExit('收到中断信号'));
process.on('SIGTERM', () => gracefulExit('收到结束信号'));
process.on('uncaughtException', (err) => {
  log('error', '未捕获异常', { name: err?.name || 'Error', code: err?.code || 'ERROR' });
});
process.on('unhandledRejection', () => {
  log('error', '存在未处理的异步错误');
});

main().catch((err) => {
  log('error', '启动流程失败', { code: err?.code || 'ERROR' });
  process.exit(1);
});
