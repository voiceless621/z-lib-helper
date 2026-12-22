import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolveCdnUrl, searchBooks, AppError } from './cdp.mjs';

const TERMINAL = new Set(['completed', 'failed', 'canceled']);
const EXT_RE = /^[a-z0-9]{1,10}$/;

function abortError() {
  return new DOMException('已取消', 'AbortError');
}

function cleanError(err) {
  const text = String(err?.message || err || '未知错误')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[链接已隐藏]')
    .replace(/\/dl\/[A-Za-z0-9_-]+/g, '/dl/[令牌已隐藏]')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  return (text || '未知错误').slice(0, 240);
}

function friendlyNetworkError(err) {
  const code = err?.code || '';
  if (code === 'ENOSPC') return '磁盘空间不足，请清理空间后重试';
  if (code === 'EACCES' || code === 'EPERM') return '保存文件失败：下载目录没有写入权限';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '连接文件服务器失败，请检查网络后重试';
  if (code === 'ECONNRESET' || code === 'ECONNABORTED' || code === 'EPIPE') return '下载连接被中断，请重试';
  if (code === 'ETIMEDOUT' || /超时/.test(String(err?.message))) return '连接文件服务器超时，请重试';
  return cleanError(err);
}

export function sanitizeFileBase(title, author, ext) {
  const fix = (s, max) => Array.from(String(s || '')
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, ''))
    .slice(0, max).join('').replace(/[. ]+$/g, '');
  let name = fix(title, 120);
  if (!name || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) name = `${name || '电子书'} - 书籍`;
  const writer = fix(author, 42);
  let base = writer && !/^(未知|unknown|anonymous)$/i.test(writer) ? `${name} - ${writer}` : name;
  if (base.length > 156) base = Array.from(base).slice(0, 156).join('').replace(/[. ]+$/g, '');
  return `${base || '电子书'}.${ext}`;
}

export class DownloadManager {
  constructor({ downloadDir, log = () => {}, resolver = resolveCdnUrl, finder = searchBooks, resolveTimeoutMs = 45000 }) {
    this.downloadDir = downloadDir;
    this.log = log;
    this.resolver = resolver;
    this.finder = finder;
    this.resolveTimeoutMs = resolveTimeoutMs;
    this.jobs = new Map();
    this.reserved = new Set();
    this.resolveBusy = false;
    this.resolveQueue = [];
  }

  async init() {
    await fsp.mkdir(this.downloadDir, { recursive: true });
    try {
      for (const name of await fsp.readdir(this.downloadDir)) {
        if (/\.zlibpart$/i.test(name)) await fsp.rm(path.join(this.downloadDir, name), { force: true });
      }
    } catch {}
  }

  async #allocatePath(title, author, ext) {
    const fileName = sanitizeFileBase(title, author, ext);
    const parsed = path.parse(fileName);
    for (let n = 1; n < 1000; n += 1) {
      const candidate = path.join(this.downloadDir, n === 1 ? fileName : `${parsed.name} (${n})${parsed.ext}`);
      const key = candidate.toLowerCase();
      if (this.reserved.has(key)) continue;
      try {
        await fsp.access(candidate);
      } catch {
        this.reserved.add(key);
        return candidate;
      }
    }
    throw new AppError('同名文件太多，请先整理下载目录', 'TOO_MANY_DUPLICATES', 409);
  }

  async create(input) {
    const title = String(input?.title || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 260);
    const author = String(input?.author || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 180);
    const token = String(input?.token || '');
    const bookId = String(input?.bookId || '').trim().slice(0, 100);
    const bookHash = String(input?.bookHash || '').trim().slice(0, 100);
    const sourceQuery = String(input?.sourceQuery || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    let ext = String(input?.extension || '').toLowerCase();
    if (!EXT_RE.test(ext)) ext = 'bin';
    if (!title) throw new AppError('缺少书名，无法创建下载', 'BAD_TITLE', 400);
    if (!/^\/dl\/[A-Za-z0-9_-]{4,96}$/.test(token)) throw new AppError('下载参数无效，请重新搜索后再试', 'BAD_TOKEN', 400);
    const now = Date.now();
    const finalPath = await this.#allocatePath(title, author, ext);
    const job = {
      id: randomUUID(),
      token,
      tokenRevision: 0,
      needsTokenRefresh: false,
      sourceQuery,
      bookId,
      bookHash,
      title,
      author,
      extension: ext,
      status: 'queued',
      stage: '排队等待下载通道…',
      bytes: 0,
      total: 0,
      samples: [],
      attempts: 0,
      error: '',
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      finalPath,
      fileName: path.basename(finalPath),
      partPath: path.join(this.downloadDir, `.zlib-${randomUUID()}.zlibpart`),
      controller: null,
      canceled: false,
      req: null,
      res: null,
      out: null,
      donePromise: null,
    };
    this.jobs.set(job.id, job);
    this.log('info', '下载已加入队列', { id: job.id.slice(0, 8), extension: ext });
    job.donePromise = this.#run(job);
    return this.snapshot(job);
  }

  getJob(id) {
    const job = this.jobs.get(String(id || ''));
    if (!job) throw new AppError('没有找到这条下载记录', 'JOB_NOT_FOUND', 404);
    return job;
  }

  snapshot(job) {
    const now = Date.now();
    let speed = 0;
    if (job.status === 'downloading' && job.bytes > 0) {
      const valid = job.samples.filter((s) => now - s.t <= 5500);
      if (valid.length >= 2) {
        const first = valid[0];
        const last = valid[valid.length - 1];
        const dt = (last.t - first.t) / 1000;
        if (dt >= 0.08) speed = Math.max(0, (last.b - first.b) / dt);
      }
      if (!speed && job.startedAt) {
        const dt = (now - job.startedAt) / 1000;
        if (dt > 0.15) speed = job.bytes / dt;
      }
    }
    if (TERMINAL.has(job.status)) speed = 0;
    const total = job.total > 0 ? job.total : 0;
    const percent = total > 0 ? Math.max(0, Math.min(100, (job.bytes / total) * 100)) : (job.status === 'completed' ? 100 : null);
    const etaSeconds = job.status === 'downloading' && total > 0 && speed > 1 ? Math.max(0, (total - job.bytes) / speed) : null;
    return {
      id: job.id,
      title: job.title,
      author: job.author,
      extension: job.extension,
      status: job.status,
      stage: job.stage,
      bytesDownloaded: job.bytes,
      totalBytes: total,
      percent,
      speedBytesPerSec: Math.round(speed),
      etaSeconds,
      attempts: job.attempts,
      error: job.error,
      fileName: job.fileName,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      canOpen: job.status === 'completed' && Boolean(job.finalPath) && fs.existsSync(job.finalPath),
    };
  }

  list() {
    return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt).map((job) => this.snapshot(job));
  }

  activeCount() {
    return [...this.jobs.values()].filter((job) => !TERMINAL.has(job.status)).length;
  }

  async #acquireResolve(job) {
    const signal = job.controller.signal;
    if (signal.aborted) throw abortError();
    if (!this.resolveBusy) {
      this.resolveBusy = true;
      return;
    }
    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      waiter.onAbort = () => {
        const i = this.resolveQueue.indexOf(waiter);
        if (i >= 0) this.resolveQueue.splice(i, 1);
        reject(abortError());
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      this.resolveQueue.push(waiter);
    });
  }

  #releaseResolve() {
    const next = this.resolveQueue.shift();
    if (!next) {
      this.resolveBusy = false;
      return;
    }
    next.signal.removeEventListener('abort', next.onAbort);
    next.resolve();
  }

  #canRefresh(job) {
    return Boolean(job.sourceQuery && (job.bookId || job.bookHash));
  }

  #updateStage(job, stage) {
    if (!job.controller.signal.aborted) job.stage = `${stage}…`;
  }

  async #refreshToken(job) {
    if (!this.#canRefresh(job)) {
      throw new AppError('缺少最初的搜索条件，请回到搜索结果重新选择这个版本', 'REFRESH_SOURCE_MISSING', 409);
    }
    const signal = job.controller.signal;
    this.#updateStage(job, '下载链接不可用，正在刷新');
    const queries = [job.sourceQuery];
    const titleQuery = String(job.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (titleQuery && titleQuery !== job.sourceQuery) queries.push(titleQuery);
    let searchError = null;
    for (const query of queries) {
      let result;
      try {
        result = await this.finder(query, { onStage: (stage) => this.#updateStage(job, stage) });
      } catch (err) {
        if (signal.aborted || err?.name === 'AbortError') throw abortError();
        searchError = err;
        continue;
      }
      if (signal.aborted) throw abortError();
      const books = Array.isArray(result?.books) ? result.books : [];
      const found = books.find((book) => book
        && book.extension === job.extension
        && typeof book.token === 'string'
        && /^\/dl\/[A-Za-z0-9_-]{4,96}$/.test(book.token)
        && ((job.bookId && String(book.id) === job.bookId) || (job.bookHash && String(book.hash || '') === job.bookHash)));
      if (found) {
        job.token = found.token;
        job.tokenRevision += 1;
        return found;
      }
    }
    if (searchError) {
      throw new AppError(`刷新下载链接失败：${cleanError(searchError)}`, 'TOKEN_REFRESH_FAILED', 502);
    }
    throw new AppError('没有重新找到刚才的同一个版本，可能已下架；请换一种格式或其他版本', 'SOURCE_NOT_FOUND', 502);
  }

  async #resolveWithRefresh(job) {
    const signal = job.controller.signal;
    let refreshed = false;
    if (job.needsTokenRefresh) {
      job.needsTokenRefresh = false;
      await this.#refreshToken(job);
      refreshed = true;
    }
    const attempt = () => {
      if (signal.aborted) throw abortError();
      job.status = 'resolving';
      this.#updateStage(job, refreshed ? '正在获取新的临时下载地址' : '连接官方暖通道');
      return this.resolver(job.token, {
        signal,
        timeoutMs: this.resolveTimeoutMs,
        onStage: (stage) => this.#updateStage(job, stage),
      });
    };
    try {
      return await attempt();
    } catch (err) {
      if (signal.aborted || err?.name === 'AbortError') throw abortError();
      if (err?.code !== 'LINK_UNAVAILABLE' || refreshed || !this.#canRefresh(job)) throw err;
      await this.#refreshToken(job);
      refreshed = true;
      try {
        return await attempt();
      } catch (err2) {
        if (signal.aborted || err2?.name === 'AbortError') throw abortError();
        if (err2?.code === 'LINK_UNAVAILABLE') {
          throw new AppError('刷新后仍没有可用的下载资源，请换一种格式或其他版本', 'LINK_UNAVAILABLE', 502);
        }
        throw err2;
      }
    }
  }

  async #run(job) {
    job.controller = new AbortController();
    job.canceled = false;
    job.attempts += 1;
    job.status = 'queued';
    job.stage = job.attempts > 1 ? '重新排队，准备获取新的临时地址…' : '排队等待下载通道…';
    job.error = '';
    let completed = false;
    try {
      if (job.attempts > 1) {
        await fsp.rm(job.partPath, { force: true });
        job.bytes = 0;
        job.total = 0;
        job.samples = [];
        job.startedAt = null;
        job.finishedAt = null;
      }
      await this.#acquireResolve(job);
      let cdnUrl;
      try {
        if (job.controller.signal.aborted) throw abortError();
        cdnUrl = await this.#resolveWithRefresh(job);
      } finally {
        this.#releaseResolve();
      }
      if (job.controller.signal.aborted) throw abortError();
      job.status = 'downloading';
      job.stage = '正在连接文件服务器…';
      await this.#stream(job, cdnUrl);
      cdnUrl = '';
      let destination = job.finalPath;
      let occupied = true;
      try { await fsp.access(destination); } catch { occupied = false; }
      if (occupied) {
        destination = await this.#allocatePath(job.title, job.author, job.extension);
        job.finalPath = destination;
        job.fileName = path.basename(destination);
      }
      await fsp.rename(job.partPath, destination);
      job.status = 'completed';
      job.stage = '已下载完成';
      job.finishedAt = Date.now();
      completed = true;
      this.log('info', '下载完成', { id: job.id.slice(0, 8), bytes: job.bytes, extension: job.extension });
    } catch (err) {
      if (job.canceled || job.controller.signal.aborted || err?.name === 'AbortError') {
        job.status = 'canceled';
        job.stage = '已取消';
        job.error = '';
        this.log('info', '下载已取消', { id: job.id.slice(0, 8) });
      } else {
        job.status = 'failed';
        job.stage = '下载失败';
        job.error = err instanceof AppError ? cleanError(err) : friendlyNetworkError(err);
        this.log('warn', '下载失败', { id: job.id.slice(0, 8), code: err?.code || 'DOWNLOAD_ERROR', reason: job.error });
      }
      job.finishedAt = Date.now();
    } finally {
      job.req = null;
      job.res = null;
      job.out = null;
      if (!completed) await fsp.rm(job.partPath, { force: true }).catch(() => {});
    }
  }

  #stream(job, cdnUrl, redirects = 0) {
    return new Promise((resolve, reject) => {
      const signal = job.controller.signal;
      if (signal.aborted) return reject(abortError());
      let settled = false;
      let url;
      try { url = new URL(cdnUrl); } catch { return reject(new AppError('下载直链格式异常', 'BAD_URL', 502)); }
      if (!/^https?:$/.test(url.protocol)) return reject(new AppError('下载直链格式异常', 'BAD_URL', 502));
      const transport = url.protocol === 'https:' ? https : http;
      let req;
      try {
        req = transport.request(url, {
          method: 'GET',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ZLibHelper/1.0',
            'Accept': '*/*',
            'Accept-Encoding': 'identity',
          },
        });
      } catch (err) {
        return reject(err);
      }
      job.req = req;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const cleanup = () => {};
      req.setTimeout(35000, () => req.destroy(Object.assign(new Error('连接文件服务器超时'), { code: 'ETIMEDOUT' })));
      req.on('error', (err) => {
        if (job.canceled || signal.aborted) fail(abortError());
        else fail(err);
      });
      req.on('response', (res) => {
        job.res = res;
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirects < 5) {
          res.resume();
          settled = true;
          let next;
          try { next = new URL(res.headers.location, url).href; } catch { return reject(new AppError('下载地址跳转异常', 'BAD_REDIRECT', 502)); }
          return resolve(this.#stream(job, next, redirects + 1));
        }
        if (status !== 200) {
          let detail = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { if (detail.length < 500) detail += chunk; });
          res.on('end', () => {
            const msg = status === 416 ? '临时下载地址不支持续传，请重新获取' : `文件服务器返回错误（HTTP ${status}），请重试获取新地址`;
            fail(new AppError(msg, `CDN_HTTP_${status}`, 502));
          });
          res.on('error', () => fail(new AppError(`文件服务器返回错误（HTTP ${status}），请重试`, `CDN_HTTP_${status}`, 502)));
          return;
        }
        const mime = String(res.headers['content-type'] || '').toLowerCase();
        if (/^text\/html/.test(mime)) {
          res.resume();
          return fail(new AppError('文件服务器返回了网页而不是电子书，请重试', 'BAD_CONTENT_TYPE', 502));
        }
        const contentLength = Number(res.headers['content-length']);
        job.total = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0;
        job.stage = '正在下载';
        job.startedAt = Date.now();
        job.bytes = 0;
        job.samples = [{ t: job.startedAt, b: 0 }];
        const out = fs.createWriteStream(job.partPath, { flags: 'w' });
        job.out = out;
        let ended = false;
        let finished = false;
        const finishIfReady = () => {
          if (settled || !ended || !finished) return;
          if (job.total > 0 && job.bytes !== job.total) {
            return fail(new Error(`文件没有下载完整（${job.bytes}/${job.total} 字节），请重试`));
          }
          if (job.bytes <= 0) return fail(new Error('文件内容为空，请重试'));
          settled = true;
          cleanup();
          resolve();
        };
        res.on('data', (chunk) => {
          if (job.canceled || signal.aborted) return;
          job.bytes += chunk.length;
          const now = Date.now();
          const lastSample = job.samples[job.samples.length - 1];
          if (!lastSample || now - lastSample.t >= 120) job.samples.push({ t: now, b: job.bytes });
          while (job.samples.length > 2 && now - job.samples[0].t > 5500) job.samples.shift();
        });
        res.on('aborted', () => fail(job.canceled ? abortError() : new Error('下载连接被中断，请重试')));
        res.on('error', (err) => fail(job.canceled ? abortError() : err));
        res.on('end', () => {
          ended = true;
          out.end();
          finishIfReady();
        });
        out.on('finish', () => {
          finished = true;
          finishIfReady();
        });
        out.on('error', (err) => {
          res.destroy();
          fail(err);
        });
        res.pipe(out);
      });
      req.end();
    });
  }

  async cancel(id) {
    const job = this.getJob(id);
    if (TERMINAL.has(job.status)) throw new AppError('这条下载已经结束，无需取消', 'ALREADY_FINISHED', 409);
    job.canceled = true;
    job.stage = '正在取消…';
    try { job.controller?.abort(); } catch {}
    try { job.req?.destroy(); } catch {}
    try { job.res?.destroy(); } catch {}
    try { job.out?.destroy(); } catch {}
    await job.donePromise;
    return this.snapshot(job);
  }

  async retry(id) {
    const job = this.getJob(id);
    if (!['failed', 'canceled'].includes(job.status)) throw new AppError('只有失败或已取消的下载可以重试', 'CANNOT_RETRY', 409);
    if (fs.existsSync(job.finalPath)) {
      throw new AppError('同名文件已经存在，请重新从搜索列表下载', 'FILE_EXISTS', 409);
    }
    job.canceled = false;
    job.controller = null;
    job.needsTokenRefresh = this.#canRefresh(job);
    job.error = '';
    job.status = 'queued';
    job.bytes = 0;
    job.total = 0;
    job.startedAt = null;
    job.finishedAt = null;
    job.stage = job.needsTokenRefresh ? '重新排队，准备刷新下载链接…' : '重新排队，准备获取新的临时地址…';
    job.donePromise = this.#run(job);
    return this.snapshot(job);
  }

  async #completeFileReady(job) {
    if (job.status !== 'completed') throw new AppError('文件还没下载完成', 'NOT_COMPLETED', 409);
    let ready = false;
    try { await fsp.access(job.finalPath, fs.constants.R_OK); ready = true; } catch {}
    if (!ready) throw new AppError('找不到已下载的文件，可能已被移动或删除', 'FILE_MISSING', 404);
  }

  async openFile(id) {
    const job = this.getJob(id);
    await this.#completeFileReady(job);
    const child = spawn('explorer.exe', [job.finalPath], { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => {});
    child.unref();
    return { ok: true };
  }

  async openFolder(id) {
    const job = this.jobs.get(String(id || ''));
    if (job) await this.#completeFileReady(job);
    const target = job?.finalPath;
    let args = [this.downloadDir];
    if (target && fs.existsSync(target)) args = ['/select,', target];
    const child = spawn('explorer.exe', args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => {});
    child.unref();
    return { ok: true };
  }

  async shutdown() {
    const active = [...this.jobs.values()].filter((job) => !TERMINAL.has(job.status));
    await Promise.allSettled(active.map((job) => this.cancel(job.id)));
  }
}
