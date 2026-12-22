(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const ICONS = {
    download: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4V15M7.5 11L12 15.5L16.5 11M5 19H19"/></svg>',
    open: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4H20V10M20 4L11 13M18 14V18A2 2 0 0 1 16 20H6A2 2 0 0 1 4 18V8A2 2 0 0 1 6 6H10"/></svg>',
    folder: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 7.5A2 2 0 0 1 5.5 5.5H9L11 8H18.5A2 2 0 0 1 20.5 10V17A2 2 0 0 1 18.5 19H5.5A2 2 0 0 1 3.5 17V7.5Z"/></svg>',
    cancel: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" aria-hidden="true"><path d="M6 6L18 18M18 6L6 18"/></svg>',
    retry: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11A8 8 0 1 1 6.2 17M4 5V11H10"/></svg>',
    size: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5H14L19 8.5V20.5H6V3.5Z"/><path d="M14 3.5V8.5H19"/></svg>',
  };
  const TERMINAL = new Set(['completed', 'failed', 'canceled']);
  const STATUS_LABEL = {
    queued: '排队中', resolving: '获取地址', downloading: '下载中',
    completed: '已完成', failed: '下载失败', canceled: '已取消',
  };
  const COVER_PALETTE = [
    ['#1a7160', '#0a3b33'], ['#c8684c', '#7c3028'], ['#436b9b', '#203854'],
    ['#b17e32', '#654318'], ['#755696', '#3d2c59'], ['#2e7775', '#123f40'],
    ['#9a4d5d', '#5b2634'], ['#4f7b50', '#26442d'],
  ];
  const els = {};
  const state = {
    status: null, searching: false, searchAbort: null, lastQuery: '', books: [],
    jobs: new Map(), jobNodes: new Map(), jobStatuses: new Map(), activeJobs: 0,
    jobsPolling: false, jobsTimer: null, statusBusy: false, wakeBusy: false,
    noticeMode: '', toastTimer: null, autostart: false, autostartBusy: false, quitting: false,
  };

  const el = (tag, className = '', text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  function fmtBytes(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n < 1024) return `${Math.round(n)} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n;
    let i = -1;
    do { v /= 1024; i += 1; } while (v >= 1024 && i < units.length - 1);
    const digits = v >= 100 ? 0 : v >= 10 ? 1 : 2;
    return `${v.toFixed(digits)} ${units[i]}`;
  }

  function fmtSpeed(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n >= 10 * 1024 * 1024 ? 1 : 2)} MB/s`;
    return `${Math.max(1, Math.round(n / 1024))} KB/s`;
  }

  function fmtEta(seconds) {
    if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '';
    if (seconds < 1) return '不到 1 秒';
    if (seconds < 60) return `${Math.ceil(seconds)} 秒`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${Math.ceil(seconds % 60)} 秒`;
    return `${Math.floor(seconds / 3600)} 小时 ${Math.ceil((seconds % 3600) / 60)} 分`;
  }

  function shorten(text, max) {
    const arr = Array.from(String(text || ''));
    return arr.length > max ? `${arr.slice(0, max).join('')}…` : arr.join('');
  }

  async function api(path, options = {}) {
    const { method = 'GET', body, signal } = options;
    let response;
    try {
      response = await fetch(path, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
        cache: 'no-store',
      });
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      const wrapped = new Error('连接不上本机小工具，请确认它仍在运行');
      wrapped.code = 'OFFLINE';
      throw wrapped;
    }
    let data;
    try { data = await response.json(); } catch {
      throw Object.assign(new Error('本机服务返回了无法识别的内容'), { code: 'BAD_RESPONSE' });
    }
    if (!response.ok || !data?.ok) {
      const error = new Error(data?.error || `请求没有完成（${response.status}）`);
      error.code = data?.code || 'REQUEST_FAILED';
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function toast(message, isError = false) {
    clearTimeout(state.toastTimer);
    els.toast.textContent = message;
    els.toast.classList.toggle('is-error', isError);
    els.toast.classList.add('is-show');
    state.toastTimer = setTimeout(() => els.toast.classList.remove('is-show'), isError ? 4200 : 2600);
  }

  function showNotice(title, text, mode = '') {
    els.noticeTitle.textContent = title;
    els.noticeText.textContent = text;
    els.notice.hidden = false;
    els.notice.classList.remove('is-info');
    state.noticeMode = mode;
    els.noticeAction.hidden = !mode;
    els.noticeAction.textContent = mode === 'search' ? '重试搜索' : '唤醒暖通道';
  }

  function hideNotice() {
    els.notice.hidden = true;
    state.noticeMode = '';
  }

  function renderStatus(channel) {
    const ch = channel || { state: 'asleep', message: '暖通道还未连接', origin: '', port: null };
    const safeState = ['ready', 'waking', 'asleep'].includes(ch.state) ? ch.state : 'asleep';
    els.statusPill.className = `status-pill is-${safeState}`;
    if (safeState === 'ready') els.statusText.textContent = '暖通道已就绪';
    else if (safeState === 'waking' || state.wakeBusy) els.statusText.textContent = '正在唤醒暖通道…';
    else els.statusText.textContent = '暖通道待唤醒 · 点此连接';
    els.statusPill.title = ch.message || (safeState === 'ready' ? '官方客户端在线，可以开始找书' : '点击唤醒官方客户端');
    els.dialogChannel.textContent = safeState === 'ready' ? '已连接，书库通道在线' : (safeState === 'waking' || state.wakeBusy ? '正在唤醒，请稍候…' : (ch.message || '官方客户端尚未连接'));
    els.dialogOrigin.textContent = safeState === 'ready' && ch.origin ? `${ch.origin}  ·  本机 CDP ${ch.port || ''}` : '连接后自动复用官方登录会话';
    els.wakeBtn.textContent = safeState === 'ready' ? '已就绪' : (safeState === 'waking' || state.wakeBusy ? '唤醒中' : '唤醒');
    els.wakeBtn.disabled = safeState === 'ready' || safeState === 'waking' || state.wakeBusy;
    if (state.searching) {
      els.searchStage.textContent = safeState === 'ready'
        ? '正在书库中查找，请稍等片刻…'
        : '正在通过官方暖通道连接书库…';
    }
  }

  async function refreshStatus() {
    if (state.statusBusy || state.quitting) return;
    state.statusBusy = true;
    try {
      const data = await api('/api/status');
      state.status = data;
      renderStatus(data.channel);
      els.dialogDir.textContent = data.downloadDir || '';
      els.footerDir.textContent = `下载位置 · ${data.downloadDir || ''}`;
      els.footerDir.title = data.downloadDir || '';
      if (!state.autostartBusy) {
        state.autostart = Boolean(data.autostart);
        els.autostartToggle.setAttribute('aria-checked', String(state.autostart));
      }
    } catch (err) {
      renderStatus({ state: 'asleep', message: err.message || '本机服务未连接' });
    } finally {
      state.statusBusy = false;
    }
  }

  function setSearchLoading(loading, query = '') {
    els.searchBtn.disabled = loading;
    els.searchBtn.classList.toggle('is-loading', loading);
    els.searchBtn.querySelector('.search-btn-label').textContent = loading ? '找书中' : '找书';
    if (loading) {
      els.emptyState.hidden = true;
      els.noResults.hidden = true;
      els.bookGrid.hidden = true;
      els.loadingState.hidden = false;
      els.resultsTitle.textContent = '正在寻书…';
      els.resultsMeta.textContent = `关键词：${shorten(query, 18)}`;
      els.searchStage.textContent = state.status?.channel?.state === 'ready' ? '正在书库中查找，请稍等片刻…' : '正在通过官方暖通道连接书库…';
    } else {
      els.loadingState.hidden = true;
    }
  }

  function makeCover(book, index) {
    const cover = el('div', 'book-cover');
    const palette = COVER_PALETTE[index % COVER_PALETTE.length];
    cover.style.setProperty('--cover-a', palette[0]);
    cover.style.setProperty('--cover-b', palette[1]);
    const fallback = () => {
      const inner = el('div', 'cover-fallback');
      inner.append(el('strong', '', Array.from(book.title.replace(/\s+/g, '')).slice(0, 2).join('') || '书'));
      inner.append(el('small', '', `${book.extension || 'book'} · z-library`));
      cover.replaceChildren(inner);
    };
    if (/^https?:\/\//.test(book.cover || '')) {
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.referrerPolicy = 'no-referrer';
      img.src = book.cover;
      img.addEventListener('error', fallback, { once: true });
      cover.append(img);
    } else {
      fallback();
    }
    return cover;
  }

  function makeBookCard(book, index) {
    const card = el('article', 'book-card');
    card.style.animationDelay = `${Math.min(index, 10) * 32}ms`;
    card.append(makeCover(book, index));
    const info = el('div', 'book-info');
    const title = el('h3', 'book-title', book.title);
    title.title = book.title;
    info.append(title);
    const author = el('p', 'book-author', book.author || '作者未知');
    author.title = book.author || '作者未知';
    info.append(author);
    if (book.note) {
      const note = el('p', 'book-note', book.note);
      note.title = book.note;
      info.append(note);
    }
    const tags = el('div', 'book-tags');
    tags.append(el('span', 'tag tag-ext', String(book.extension || 'file').toUpperCase()));
    if (book.year) tags.append(el('span', 'tag', book.year));
    if (book.language) tags.append(el('span', 'tag', shorten(book.language, 13)));
    if (book.rating) tags.append(el('span', 'tag tag-rating', `★ ${book.rating}`));
    if (book.premium) tags.append(el('span', 'tag tag-premium', '精选'));
    info.append(tags);

    const foot = el('div', 'book-foot');
    const size = el('span', 'book-size');
    const sizeIcon = el('span');
    sizeIcon.innerHTML = ICONS.size;
    size.append(sizeIcon, document.createTextNode(book.filesize || (book.sizeBytes ? fmtBytes(book.sizeBytes) : '大小未知')));
    const button = el('button', 'download-btn');
    button.type = 'button';
    button.innerHTML = `${ICONS.download}<span>下载</span>`;
    button.addEventListener('click', () => requestDownload(book, button));
    foot.append(size, button);
    info.append(foot);
    card.append(info);
    return card;
  }

  function renderBooks(data) {
    state.books = data.books;
    els.bookGrid.replaceChildren();
    els.loadingState.hidden = true;
    els.emptyState.hidden = true;
    const host = (() => { try { return new URL(data.origin).hostname.replace(/^www\./, ''); } catch { return '书库'; } })();
    if (!data.books.length) {
      els.bookGrid.hidden = true;
      els.noResults.hidden = false;
      els.resultsTitle.textContent = `“${shorten(data.query, 22)}”`;
      els.resultsMeta.textContent = '0 本 · 换个关键词试试';
      els.noResultsText.textContent = '没有找到匹配的书。书名可以少写几个字，也可以试试作者名或 ISBN。';
      return;
    }
    els.noResults.hidden = true;
    els.bookGrid.hidden = false;
    els.resultsTitle.textContent = `“${shorten(data.query, 22)}” 的搜索结果`;
    els.resultsMeta.textContent = `找到 ${data.count} 本 · 来自 ${host}`;
    const fragment = document.createDocumentFragment();
    data.books.forEach((book, index) => fragment.append(makeBookCard(book, index)));
    els.bookGrid.append(fragment);
  }

  async function doSearch(rawQuery) {
    const query = String(rawQuery ?? els.searchInput.value).replace(/\s+/g, ' ').trim();
    if (!query) {
      els.searchInput.focus();
      toast('先输入书名、作者或 ISBN');
      return;
    }
    if (state.searchAbort) state.searchAbort.abort();
    const controller = new AbortController();
    state.searchAbort = controller;
    state.searching = true;
    state.lastQuery = query;
    els.searchInput.value = query;
    hideNotice();
    setSearchLoading(true, query);
    try {
      const data = await api(`/api/search?q=${encodeURIComponent(query)}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      renderBooks(data);
      refreshStatus();
    } catch (err) {
      if (err?.name === 'AbortError') return;
      if (state.books.length) {
        els.bookGrid.hidden = false;
        els.resultsTitle.textContent = `“${shorten(state.lastQuery, 22)}” 的搜索结果`;
      } else {
        els.emptyState.hidden = false;
        els.resultsTitle.textContent = '书架待命';
        els.resultsMeta.textContent = '输入关键词，开始找书';
      }
      showNotice('这次没有搜到', err.message || '请稍后再试', 'search');
      toast(err.message || '搜索没有完成', true);
      refreshStatus();
    } finally {
      if (state.searchAbort === controller) {
        state.searchAbort = null;
        state.searching = false;
        setSearchLoading(false);
      }
    }
  }

  async function requestDownload(book, button) {
    if (button.disabled) return;
    const label = button.querySelector('span');
    button.disabled = true;
    label.textContent = '加入中';
    try {
      const data = await api('/api/download', {
        method: 'POST',
        body: {
          token: book.token,
          bookId: book.id,
          bookHash: book.hash,
          sourceQuery: state.lastQuery,
          title: book.title,
          author: book.author,
          extension: book.extension,
        },
      });
      label.textContent = '已加入';
      state.jobs.set(data.job.id, data.job);
      applyJobs([data.job, ...Array.from(state.jobs.values()).filter((j) => j.id !== data.job.id)].filter((j, i, arr) => arr.findIndex((x) => x.id === j.id) === i));
      toast(`《${shorten(book.title, 22)}》已加入下载队列`);
      scheduleJobsPoll(350);
    } catch (err) {
      button.disabled = false;
      label.textContent = '下载';
      toast(err.message || '加入下载队列失败', true);
    }
  }

  async function wakeChannel() {
    if (state.wakeBusy) return;
    state.wakeBusy = true;
    hideNotice();
    renderStatus({ state: 'waking', message: '正在打开官方客户端' });
    try {
      const data = await api('/api/wake', { method: 'POST' });
      state.status = { ...(state.status || {}), channel: data.channel };
      renderStatus(data.channel);
      toast('暖通道已就绪，可以开始找书了');
    } catch (err) {
      renderStatus({ state: 'asleep', message: err.message });
      showNotice('暖通道还没连上', err.message || '请稍后重试', 'wake');
      toast(err.message || '唤醒没有完成', true);
    } finally {
      state.wakeBusy = false;
      refreshStatus();
    }
  }

  function makeJobNode(job) {
    const node = el('article', 'job');
    node.dataset.id = job.id;
    node.innerHTML = [
      '<div class="job-head"><span class="job-ext"></span><div class="job-main"><h3 class="job-title"></h3><p class="job-stage"></p></div><span class="job-badge"></span></div>',
      '<div class="job-progress"><div class="job-fill"></div></div>',
      '<div class="job-metrics"><span class="job-percent"></span><span class="job-bytes"></span><span class="job-speed"></span><span class="job-eta"></span></div>',
      '<div class="job-actions"></div>',
    ].join('');
    node._refs = {
      ext: node.querySelector('.job-ext'), title: node.querySelector('.job-title'), stage: node.querySelector('.job-stage'),
      badge: node.querySelector('.job-badge'), fill: node.querySelector('.job-fill'), percent: node.querySelector('.job-percent'),
      bytes: node.querySelector('.job-bytes'), speed: node.querySelector('.job-speed'), eta: node.querySelector('.job-eta'),
      actions: node.querySelector('.job-actions'),
    };
    node._actionSig = '';
    return node;
  }

  function actionButton(action, label, icon, extra = '') {
    const button = el('button', `job-btn ${extra}`.trim());
    button.type = 'button';
    button.dataset.action = action;
    button.innerHTML = `${icon}<span>${label}</span>`;
    return button;
  }

  function updateJobNode(node, job) {
    const r = node._refs;
    node.dataset.status = job.status;
    r.ext.textContent = String(job.extension || 'file').toUpperCase().slice(0, 5);
    r.ext.dataset.ext = job.extension || '';
    r.title.textContent = `《${job.title}》`;
    r.title.title = job.title;
    r.badge.textContent = STATUS_LABEL[job.status] || job.status;
    const indeterminate = ['queued', 'resolving'].includes(job.status) || (job.status === 'downloading' && job.percent === null);
    node.classList.toggle('is-indeterminate', indeterminate);
    if (job.status === 'failed') {
      r.stage.textContent = job.error || '下载没有完成';
      r.stage.title = r.stage.textContent;
    } else if (job.status === 'completed') {
      r.stage.textContent = `已保存 · ${job.fileName || '下载文件'}`;
      r.stage.title = job.fileName || '';
    } else {
      r.stage.textContent = job.stage || '准备中…';
      r.stage.title = '';
    }
    if (job.status === 'completed') r.fill.style.width = '100%';
    else if (job.percent !== null && job.percent !== undefined) r.fill.style.width = `${Math.max(0, Math.min(100, job.percent))}%`;
    else r.fill.style.width = '0%';

    if (job.status === 'completed') {
      r.percent.textContent = '100%';
      r.bytes.textContent = `共 ${fmtBytes(job.totalBytes || job.bytesDownloaded)}`;
      r.speed.textContent = '下载完成';
      r.eta.textContent = '';
    } else if (job.status === 'failed') {
      r.percent.textContent = job.percent !== null && job.bytesDownloaded > 0 ? `${Math.floor(job.percent)}%` : '已中断';
      r.bytes.textContent = job.bytesDownloaded > 0 ? `已下载 ${fmtBytes(job.bytesDownloaded)}` : '';
      r.speed.textContent = '重试会刷新下载链接';
      r.eta.textContent = '';
    } else if (job.status === 'canceled') {
      r.percent.textContent = '已取消';
      r.bytes.textContent = job.bytesDownloaded > 0 ? `停在 ${fmtBytes(job.bytesDownloaded)}` : '';
      r.speed.textContent = '';
      r.eta.textContent = '';
    } else {
      r.percent.textContent = job.percent !== null && job.percent !== undefined ? `${Math.floor(job.percent)}%` : '准备中';
      if (job.bytesDownloaded > 0) {
        r.bytes.textContent = `${fmtBytes(job.bytesDownloaded)}${job.totalBytes > 0 ? ` / ${fmtBytes(job.totalBytes)}` : ' 已下载'}`;
      } else {
        r.bytes.textContent = job.totalBytes > 0 ? `0 B / ${fmtBytes(job.totalBytes)}` : '';
      }
      if (job.status === 'downloading') {
        const speed = fmtSpeed(job.speedBytesPerSec);
        r.speed.textContent = speed ? speed : '测速中…';
        r.eta.textContent = job.etaSeconds !== null && job.etaSeconds !== undefined
          ? `剩余 ${fmtEta(job.etaSeconds)}`
          : (job.totalBytes > 0 ? '计算剩余时间…' : '大小待确认');
      } else {
        r.speed.textContent = job.status === 'queued' ? '等待通道' : '等待临时直链';
        r.eta.textContent = '';
      }
    }

    let signature = '';
    const buttons = [];
    if (job.status === 'completed') {
      signature = 'open,folder';
      buttons.push(actionButton('open', '打开文件', ICONS.open, 'primary'), actionButton('folder', '所在文件夹', ICONS.folder));
    } else if (['failed', 'canceled'].includes(job.status)) {
      signature = 'retry';
      buttons.push(actionButton('retry', job.status === 'failed' ? '重试下载' : '重新下载', ICONS.retry, 'danger'));
    } else {
      signature = 'cancel';
      buttons.push(actionButton('cancel', '取消', ICONS.cancel));
    }
    if (node._actionSig !== signature) {
      node._actionSig = signature;
      r.actions.replaceChildren(...buttons);
    }
  }

  function applyJobs(jobs) {
    const ids = new Set();
    const oldActive = state.activeJobs;
    jobs.forEach((job, index) => {
      ids.add(job.id);
      let node = state.jobNodes.get(job.id);
      if (!node) {
        node = makeJobNode(job);
        state.jobNodes.set(job.id, node);
      }
      const current = els.jobsList.children[index];
      if (current !== node) els.jobsList.insertBefore(node, current || null);
      updateJobNode(node, job);
      const previous = state.jobStatuses.get(job.id);
      if (previous && !TERMINAL.has(previous) && job.status === 'completed') {
        toast(`《${shorten(job.title, 20)}》下载完成`);
      } else if (previous && !TERMINAL.has(previous) && job.status === 'failed') {
        toast(`《${shorten(job.title, 18)}》下载失败：${shorten(job.error || '请重试', 28)}`, true);
      }
      state.jobStatuses.set(job.id, job.status);
    });
    for (const [id, node] of state.jobNodes) {
      if (!ids.has(id)) {
        node.remove();
        state.jobNodes.delete(id);
      }
    }
    state.jobs = new Map(jobs.map((job) => [job.id, job]));
    state.activeJobs = jobs.filter((job) => !TERMINAL.has(job.status)).length;
    els.queueEmpty.hidden = jobs.length > 0;
    els.queueCount.textContent = String(jobs.length);
    els.queueCount.classList.toggle('has-active', state.activeJobs > 0);
    if (oldActive === 0 && state.activeJobs > 0) scheduleJobsPoll(350);
  }

  async function pollJobs() {
    if (state.jobsPolling || state.quitting) return;
    state.jobsPolling = true;
    try {
      const data = await api('/api/jobs');
      applyJobs(data.jobs || []);
    } catch {
      // 短暂断线由下一次轮询自动恢复，界面保留最后状态。
    } finally {
      state.jobsPolling = false;
      if (!state.quitting) state.jobsTimer = setTimeout(pollJobs, state.activeJobs > 0 ? 400 : 2200);
    }
  }

  function scheduleJobsPoll(delay) {
    clearTimeout(state.jobsTimer);
    state.jobsTimer = setTimeout(pollJobs, delay);
  }

  async function handleJobAction(id, action, button) {
    if (button.disabled) return;
    if (action === 'folder') {
      try { await api(`/api/jobs/${encodeURIComponent(id)}/folder`, { method: 'POST' }); } catch (err) { toast(err.message, true); }
      return;
    }
    if (action === 'open') {
      try { await api(`/api/jobs/${encodeURIComponent(id)}/open`, { method: 'POST' }); } catch (err) { toast(err.message, true); }
      return;
    }
    button.disabled = true;
    try {
      const data = await api(`/api/jobs/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
      if (data.job) {
        applyJobs([data.job, ...Array.from(state.jobs.values()).filter((j) => j.id !== data.job.id)]);
        toast(action === 'cancel' ? '下载已取消，临时文件已清理' : '正在刷新下载链接并重试');
      }
      scheduleJobsPoll(300);
    } catch (err) {
      button.disabled = false;
      toast(err.message || '操作没有完成', true);
    }
  }

  async function openDownloadsFolder() {
    try {
      await api('/api/open-downloads', { method: 'POST' });
      toast('已打开下载文件夹');
    } catch (err) { toast(err.message || '无法打开下载文件夹', true); }
  }

  async function toggleAutostart() {
    const desired = !state.autostart;
    state.autostartBusy = true;
    els.autostartToggle.disabled = true;
    try {
      const data = await api('/api/autostart', { method: 'POST', body: { enabled: desired } });
      state.autostart = Boolean(data.enabled);
      els.autostartToggle.setAttribute('aria-checked', String(state.autostart));
      toast(state.autostart ? '已开启开机自动待命' : '已关闭开机自启');
    } catch (err) {
      toast(err.message || '设置没有保存成功', true);
    } finally {
      state.autostartBusy = false;
      els.autostartToggle.disabled = false;
    }
  }

  async function quitApp() {
    if (state.quitting) return;
    if (state.activeJobs > 0) {
      toast('还有下载正在进行，请等待完成或先取消', true);
      return;
    }
    if (!window.confirm('退出后下载队列和搜索页面会关闭，官方客户端保持运行。确定退出小工具吗？')) return;
    els.quitBtn.disabled = true;
    try {
      await api('/api/quit', { method: 'POST' });
      state.quitting = true;
      clearTimeout(state.jobsTimer);
      if (els.settingsDialog.open) els.settingsDialog.close();
      toast('小工具已退出，官方客户端仍在后台待命');
    } catch (err) {
      els.quitBtn.disabled = false;
      toast(err.message || '退出没有完成', true);
    }
  }

  function bindEvents() {
    els.searchForm.addEventListener('submit', (event) => { event.preventDefault(); doSearch(); });
    document.querySelectorAll('.chip').forEach((chip) => chip.addEventListener('click', () => {
      els.searchInput.value = chip.dataset.q || '';
      doSearch();
    }));
    els.clearSearchBtn.addEventListener('click', () => {
      els.searchInput.value = '';
      els.searchInput.focus();
      state.books = [];
      els.noResults.hidden = true;
      els.bookGrid.hidden = true;
      els.emptyState.hidden = false;
      els.resultsTitle.textContent = '书架待命';
      els.resultsMeta.textContent = '输入关键词，开始找书';
    });
    els.noticeClose.addEventListener('click', hideNotice);
    els.noticeAction.addEventListener('click', () => {
      if (state.noticeMode === 'search') doSearch(state.lastQuery);
      else wakeChannel();
    });
    els.statusPill.addEventListener('click', () => {
      const ch = state.status?.channel;
      if (ch?.state === 'ready') { els.settingsDialog.showModal(); refreshStatus(); }
      else wakeChannel();
    });
    els.settingsBtn.addEventListener('click', () => { els.settingsDialog.showModal(); refreshStatus(); });
    els.settingsClose.addEventListener('click', () => els.settingsDialog.close());
    els.settingsDialog.addEventListener('click', (event) => { if (event.target === els.settingsDialog) els.settingsDialog.close(); });
    els.wakeBtn.addEventListener('click', wakeChannel);
    els.autostartToggle.addEventListener('click', toggleAutostart);
    els.openFolderTop.addEventListener('click', openDownloadsFolder);
    els.dialogOpenFolder.addEventListener('click', openDownloadsFolder);
    els.quitBtn.addEventListener('click', quitApp);
    els.jobsList.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-action]');
      if (!button) return;
      const card = button.closest('.job');
      if (card?.dataset.id) handleJobAction(card.dataset.id, button.dataset.action, button);
    });
  }

  function init() {
    [
      'statusPill', 'statusText', 'settingsBtn', 'searchForm', 'searchInput', 'searchBtn', 'notice', 'noticeTitle', 'noticeText',
      'noticeAction', 'noticeClose', 'resultsTitle', 'resultsMeta', 'emptyState', 'loadingState', 'searchStage', 'bookGrid',
      'noResults', 'noResultsText', 'clearSearchBtn', 'queueTitle', 'queueCount', 'openFolderTop', 'queueEmpty', 'jobsList',
      'settingsDialog', 'settingsClose', 'dialogChannel', 'dialogOrigin', 'wakeBtn', 'autostartToggle', 'dialogDir',
      'dialogOpenFolder', 'quitBtn', 'toast', 'footerDir',
    ].forEach((id) => { els[id] = $(id); });
    bindEvents();
    refreshStatus();
    pollJobs();
    setInterval(refreshStatus, 4500);
    setTimeout(() => { if (!state.searching && window.innerWidth > 700) els.searchInput.focus({ preventScroll: true }); }, 250);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
