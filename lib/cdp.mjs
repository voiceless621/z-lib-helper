import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseSearchHtml } from './parser.mjs';

const execFileAsync = promisify(execFile);

export class AppError extends Error {
  constructor(message, code = 'APP_ERROR', status = 500) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
  }
}

export const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason || new DOMException('Aborted', 'AbortError'));
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  const onAbort = () => {
    clearTimeout(timer);
    reject(signal.reason || new DOMException('Aborted', 'AbortError'));
  };
  signal?.addEventListener('abort', onAbort, { once: true });
});

export function officialPaths() {
  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const userData = path.join(roaming, 'Z-Library');
  return {
    userData,
    debugPortFile: path.join(userData, 'DevToolsActivePort'),
    exe: path.join(local, 'Programs', 'Z-Library', 'Z-Library.exe'),
  };
}

async function readPort() {
  const { debugPortFile } = officialPaths();
  try {
    const raw = await fs.readFile(debugPortFile, 'utf8');
    const port = Number.parseInt(raw.split(/\r?\n/)[0], 10);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('bad port');
    return port;
  } catch {
    throw new AppError('官方客户端还没启动，正在尝试唤醒…', 'CLIENT_NOT_RUNNING', 503);
  }
}

async function jsonFrom(port, route = '/json/list') {
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(1800) });
  } catch {
    throw new AppError('还连不上官方客户端，正在尝试唤醒…', 'CLIENT_NOT_READY', 503);
  }
  if (!response.ok) throw new AppError(`官方客户端本机接口返回 ${response.status}`, 'CLIENT_BAD_RESPONSE', 502);
  return response.json();
}

export class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
  }

  async connect(timeoutMs = 5000) {
    await new Promise((resolve, reject) => {
      let done = false;
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try { ws.close(); } catch {}
        reject(new Error('连接官方客户端页面超时'));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('message', (event) => this.#onMessage(event.data));
      ws.addEventListener('error', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(new Error('连接官方客户端页面失败'));
      });
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const item of this.pending.values()) {
          clearTimeout(item.timer);
          item.reject(new Error('官方客户端页面连接已关闭'));
        }
        this.pending.clear();
        for (const listener of this.listeners) {
          try { listener({ method: '__closed', params: {} }); } catch {}
        }
      });
    });
    return this;
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(method, params = {}, timeoutMs = 20000) {
    if (this.closed || !this.ws) return Promise.reject(new Error('页面连接不可用'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`本机页面操作超时（${method}）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('无法向官方客户端页面发送指令'));
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.ws?.close(); } catch {}
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('页面连接已关闭'));
    }
    this.pending.clear();
  }

  #onMessage(raw) {
    let msg;
    try { msg = JSON.parse(typeof raw === 'string' ? raw : String(raw)); } catch { return; }
    if (msg.id) {
      const item = this.pending.get(msg.id);
      if (!item) return;
      this.pending.delete(msg.id);
      clearTimeout(item.timer);
      if (msg.error) item.reject(new Error(`${item.method}: ${msg.error.message || '未知错误'}`));
      else item.resolve(msg.result || {});
      return;
    }
    if (msg.method) {
      for (const listener of this.listeners) {
        try { listener(msg); } catch {}
      }
    }
  }
}

export async function evaluate(session, expression, { timeoutMs = 20000 } = {}) {
  const reply = await session.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  }, timeoutMs);
  if (reply.exceptionDetails) {
    const detail = reply.exceptionDetails.exception?.description || reply.exceptionDetails.text || '页面脚本报错';
    throw new Error(String(detail).split('\n')[0].slice(0, 300));
  }
  return reply.result?.value;
}

async function debugInfo() {
  const port = await readPort();
  const targets = await jsonFrom(port, '/json/list');
  if (!Array.isArray(targets)) throw new AppError('官方客户端页面列表格式异常', 'CLIENT_BAD_RESPONSE', 502);
  return { port, targets };
}

export async function getWarmSession() {
  const { port, targets } = await debugInfo();
  const candidates = targets
    .filter((t) => t && typeof t.webSocketDebuggerUrl === 'string' && /^(https?):\/\//.test(t.url || '') && !/\/dl\//i.test(t.url))
    .map((t) => {
      let rank = 3;
      try {
        const u = new URL(t.url);
        if (u.pathname === '/' || u.pathname === '') rank = 0;
        else if (u.pathname.startsWith('/book/')) rank = 1;
        else if (u.pathname.startsWith('/s/')) rank = 2;
      } catch {}
      return { target: t, rank };
    })
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 4);
  if (!candidates.length) throw new AppError('官方客户端页面还没准备好，请稍等片刻…', 'CLIENT_NOT_READY', 503);
  let lastError;
  for (const { target } of candidates) {
    const session = new CdpSession(target.webSocketDebuggerUrl);
    try {
      await session.connect(3500);
      const info = await evaluate(session, '({href:location.href,origin:location.origin,title:document.title,ready:document.readyState})', { timeoutMs: 3500 });
      if (info && /^https?:\/\//.test(info.origin || '') && !/\/dl\//i.test(info.href || '')) {
        return { session, target, origin: info.origin, href: info.href, title: info.title || '', port };
      }
      session.close();
    } catch (err) {
      lastError = err;
      session.close();
    }
  }
  throw new AppError(lastError?.message || '官方客户端页面暂时没有响应', 'CLIENT_NOT_READY', 503);
}

async function officialProcessRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const { stdout } = await execFileAsync('tasklist.exe', ['/FI', 'IMAGENAME eq Z-Library.exe', '/FO', 'CSV', '/NH'], { timeout: 5000, windowsHide: true });
    return /z-library\.exe/i.test(stdout);
  } catch {
    return false;
  }
}

let wakePromise = null;

/** 已有暖页面直接用；没有才唤起官方客户端，并等它真正可操作。 */
export function ensureWarm({ onStage = () => {}, waitMs = 60000 } = {}) {
  if (wakePromise) return wakePromise;
  wakePromise = (async () => {
    try { return await getWarmSession(); } catch {}
    const { exe } = officialPaths();
    if (!existsSync(exe)) {
      throw new AppError('没有找到官方客户端，请先确认 Z-Library 已安装在这台电脑上', 'CLIENT_MISSING', 503);
    }
    onStage('检查官方客户端');
    const running = await officialProcessRunning();
    if (!running) {
      onStage('正在打开官方客户端');
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      try {
        const child = spawn(exe, [], { cwd: path.dirname(exe), env, detached: true, stdio: 'ignore', windowsHide: false });
        child.on('error', () => {});
        child.unref();
      } catch {
        throw new AppError('唤起官方客户端失败，请手动打开 Z-Library 后重试', 'WAKE_FAILED', 503);
      }
    } else {
      onStage('等待官方客户端页面响应');
    }
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await sleep(650);
      try { return await getWarmSession(); } catch {}
      if (!(await officialProcessRunning()) && Date.now() + 2500 < deadline) {
        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;
        try {
          const child = spawn(exe, [], { cwd: path.dirname(exe), env, detached: true, stdio: 'ignore', windowsHide: false });
          child.on('error', () => {});
          child.unref();
        } catch {}
        await sleep(1800);
      }
    }
    throw new AppError('等待官方客户端响应超时，请在桌面打开 Z-Library 查看网络状态后重试', 'CLIENT_TIMEOUT', 504);
  })().finally(() => { wakePromise = null; });
  return wakePromise;
}

export async function getChannelStatus() {
  try {
    const info = await getWarmSession();
    info.session.close();
    return { reachable: true, state: 'ready', origin: info.origin, port: info.port, message: '暖通道已就绪' };
  } catch (err) {
    return { reachable: false, state: wakePromise ? 'waking' : 'asleep', origin: '', port: null, message: err.message || '暖通道未连接' };
  }
}

export async function searchBooks(query, { onStage = () => {} } = {}) {
  const q = String(query ?? '').replace(/\s+/g, ' ').trim();
  if (!q) throw new AppError('请输入书名、作者或 ISBN', 'EMPTY_QUERY', 400);
  if (q.length > 200) throw new AppError('搜索内容太长，请控制在 200 个字以内', 'QUERY_TOO_LONG', 400);
  onStage('连接暖通道');
  const warm = await ensureWarm({ onStage });
  const { session, origin } = warm;
  try {
    const expression = `(async () => {
      try {
        const q = ${JSON.stringify(q)};
        const res = await fetch('/s/' + encodeURIComponent(q) + '?', { credentials: 'include' });
        const text = await res.text();
        return { status: res.status, finalUrl: res.url, text };
      } catch (e) {
        return { error: String(e && e.message || e) };
      }
    })()`;
    onStage('在书库中搜索');
    const payload = await evaluate(session, expression, { timeoutMs: 70000 });
    if (!payload || payload.error) throw new AppError('搜索请求失败，请检查网络后重试', 'SEARCH_FAILED', 502);
    if (payload.status !== 200) {
      throw new AppError(`书库暂时返回 ${payload.status}，请稍后重试`, 'SEARCH_HTTP', 502);
    }
    const html = String(payload.text || '');
    const books = parseSearchHtml(html);
    if (!books.length && /captcha|challenge|just a moment|verify (?:you are|that you are)|人机验证/i.test(html) && html.length < 120000) {
      throw new AppError('书库要求人工验证，请切到官方客户端完成验证后再搜索', 'CHALLENGE', 502);
    }
    return { query: q, origin, count: books.length, books };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('搜索没有完成，请确认官方客户端页面可用后重试', 'SEARCH_FAILED', 502);
  } finally {
    session.close();
  }
}

/**
 * 让官方客户端打开 /dl/<token>，监听新 target 的 Network 事件，只取 CDN 临时直链。
 * 该函数内不向磁盘写 URL，也不把令牌写进日志。
 */
function isCdnDownloadUrl(raw) {
  try {
    const u = new URL(raw);
    const allowedHost = /(^|\.)ncdn\.ec$/i.test(u.hostname) || /(^|\.)cloudfront\.net$/i.test(u.hostname) || /(^|\.)amazonaws\.com$/i.test(u.hostname);
    return u.protocol === 'https:' && allowedHost;
  } catch {
    return false;
  }
}

/**
 * 把官方下载标签页的网络事件归类。除了跳过站外直链，也必须识别官方 /dl 页
 * 直接返回 204/4xx 的情况：浏览器此时会中止导航并停在空白页，不会再发 CDN 请求。
 */
export function classifyDownloadNetworkEvent(msg, downloadPath) {
  const method = msg?.method;
  const p = msg?.params || {};
  if (method === 'Network.requestWillBeSent') {
    const url = p.request?.url || '';
    return isCdnDownloadUrl(url) ? { kind: 'cdn', url } : null;
  }
  if (method === 'Network.responseReceived') {
    const response = p.response || {};
    if (isCdnDownloadUrl(response.url || '')) return { kind: 'cdn', url: response.url };
    if (p.type !== 'Document') return null;
    let pathname = '';
    try { pathname = new URL(response.url || '').pathname; } catch { return null; }
    if (pathname !== downloadPath) return null;
    const status = Number(response.status) || 0;
    if (status === 204) return { kind: 'unavailable', status, reason: 'empty' };
    if (status >= 400) return { kind: 'unavailable', status, reason: 'http' };
    return null;
  }
  if (method === 'Network.loadingFailed' && p.type === 'Document') {
    return { kind: 'load_failed', errorText: String(p.errorText || '').replace(/[^\w:.-]/g, '').slice(0, 80) };
  }
  return null;
}

export async function resolveCdnUrl(downloadPath, { signal, timeoutMs = 45000, onStage = () => {} } = {}) {
  if (!/^\/dl\/[A-Za-z0-9_-]{4,96}$/.test(downloadPath || '')) {
    throw new AppError('下载参数无效', 'BAD_DOWNLOAD_PATH', 400);
  }
  if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
  onStage('准备下载通道');
  const warm = await ensureWarm({ onStage });
  const mainSession = warm.session;
  const tokenPart = downloadPath.slice(4);
  let pageSession = null;
  let browserSession = null;
  let targetId = null;
  let onMainEvent = null;
  let onPageEvent = null;
  try {
    const before = await jsonFrom(warm.port, '/json/list');
    const beforeIds = new Set((before || []).map((t) => t.id));
    let denySet = false;
    try {
      const version = await jsonFrom(warm.port, '/json/version');
      if (version?.webSocketDebuggerUrl) {
        browserSession = new CdpSession(version.webSocketDebuggerUrl);
        await browserSession.connect(3000);
        await browserSession.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true }, 4000);
        denySet = true;
      }
    } catch {
      browserSession?.close();
      browserSession = null;
    }
    if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
    onStage('请求临时下载地址');
    const opened = await evaluate(mainSession, `(() => { try { window.open(${JSON.stringify(downloadPath)}, '_blank'); return true; } catch (e) { return false; } })()`);
    if (!opened) throw new AppError('官方客户端没有接受下载请求，请重试', 'OPEN_DL_FAILED', 502);
    const deadline = Date.now() + timeoutMs;
    let found = null;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
      const list = await jsonFrom(warm.port, '/json/list');
      found = (list || []).find((t) => !beforeIds.has(t.id) && typeof t.url === 'string' && t.url.includes(downloadPath));
      if (found) break;
      await sleep(35, signal);
    }
    if (!found) throw new AppError('等待下载页打开超时，请重试', 'DL_TARGET_TIMEOUT', 504);
    targetId = found.id;
    onStage('等待书库生成下载直链');
    pageSession = new CdpSession(found.webSocketDebuggerUrl);
    let settle;
    const captured = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    let sawCandidate = false;
    onPageEvent = (msg) => {
      if (msg.method === '__closed') {
        settle.reject(new AppError('下载页被提前关闭，请重试', 'DL_TARGET_CLOSED', 502));
        return;
      }
      const event = classifyDownloadNetworkEvent(msg, downloadPath);
      if (!event || sawCandidate) return;
      if (event.kind === 'cdn') {
        sawCandidate = true;
        settle.resolve(event.url);
      } else if (event.kind === 'unavailable') {
        const message = event.status === 204
          ? '这个版本或格式暂时没有可用的下载资源，请换一种格式或其他版本'
          : `下载页返回错误（HTTP ${event.status}），请稍后重试`;
        const code = [204, 403, 404, 410].includes(event.status) ? 'LINK_UNAVAILABLE' : `DL_HTTP_${event.status}`;
        settle.reject(new AppError(message, code, 502));
      } else if (event.kind === 'load_failed') {
        if (event.errorText === 'net::ERR_ABORTED') {
          settle.reject(new AppError('这个版本或格式暂时没有可用的下载资源，请换一种格式或其他版本', 'LINK_UNAVAILABLE', 502));
        } else {
          settle.reject(new AppError(`打开下载页失败（${event.errorText || '网络错误'}），请检查网络后重试`, 'DL_LOAD_FAILED', 502));
        }
      }
    };
    pageSession.onEvent(onPageEvent);
    await pageSession.connect(4000);
    await pageSession.send('Network.enable', { maxTotalBufferSize: 1024 * 1024, maxResourceBufferSize: 1024 * 1024 }, 5000);
    // 若 requestWillBeSent 已错过，用 Network.getResponseBody 无从恢复；正常会在数秒后发出。
    const abortHandler = () => settle.reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    signal?.addEventListener('abort', abortHandler, { once: true });
    const timer = setTimeout(() => settle.reject(new AppError('获取临时下载地址超时，请重试', 'CDN_URL_TIMEOUT', 504)), Math.max(1000, deadline - Date.now()));
    try {
      const url = await captured;
      const parsed = new URL(url);
      if (!/^https:$/.test(parsed.protocol) || parsed.href.length > 6000) throw new AppError('下载地址格式异常，请重试', 'BAD_CDN_URL', 502);
      return url;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortHandler);
    }
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw new DOMException('Aborted', 'AbortError');
    if (err instanceof AppError) throw err;
    throw new AppError(err?.message || '获取临时下载地址失败，请重试', 'RESOLVE_FAILED', 502);
  } finally {
    try { onPageEvent && pageSession?.onEvent && pageSession.close(); } catch {}
    try { mainSession.close(); } catch {}
    if (browserSession) {
      try { await browserSession.send('Browser.setDownloadBehavior', { behavior: 'default' }, 2500); } catch {}
      try { browserSession.close(); } catch {}
    }
    // 不强制关闭官方 /dl 标签：官方主进程把它当自己的窗口，强关可能连带退出整个客户端。
    void targetId;
  }
}
