const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', middot: '·',
};

export function decodeEntities(input = '') {
  return String(input).replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
    }
    return NAMED[code.toLowerCase()] ?? match;
  });
}

const clean = (value = '') => decodeEntities(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/\s+/g, ' ').trim();

function parseAttributes(source) {
  const attrs = Object.create(null);
  const re = /([^\s=<>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(source))) {
    if (!match[1]) continue;
    attrs[match[1].toLowerCase()] = clean(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

export function parseSizeToBytes(label = '') {
  const m = String(label).trim().match(/^([\d.,]+)\s*(B|KB|MB|GB|TB)?$/i);
  if (!m) return 0;
  const value = Number(m[1].replace(',', '.'));
  const unit = (m[2] || 'B').toUpperCase();
  const power = { B: 0, KB: 1, MB: 2, GB: 3, TB: 4 }[unit] ?? 0;
  return Number.isFinite(value) ? Math.round(value * (1024 ** power)) : 0;
}

function safeCover(raw) {
  if (!raw) return '';
  try {
    const url = new URL(decodeEntities(raw), 'https://placeholder.invalid');
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
  } catch {
    return '';
  }
}

/** 解析服务器渲染的 z-bookcard；只输出界面需要的字段，不保留 HTML。 */
export function parseSearchHtml(html = '') {
  const books = [];
  const seen = new Set();
  const cardRe = /<z-bookcard\b([^>]*)>([\s\S]*?)<\/z-bookcard\s*>/gi;
  let card;
  while ((card = cardRe.exec(html))) {
    const attrs = parseAttributes(card[1]);
    const body = card[2];
    const slot = (name) => {
      const m = body.match(new RegExp(`<(?:div|span|p)[^>]*\\bslot=["']${name}["'][^>]*>([\\s\\S]*?)<\\/(?:div|span|p)>`, 'i'));
      return m ? clean(m[1].replace(/<[^>]*>/g, ' ')) : '';
    };
    const img = body.match(/<img\b([^>]*)>/i);
    const imgAttrs = img ? parseAttributes(img[1]) : {};
    const href = attrs.href || '';
    const hash = (href.match(/\/book\/([^/]+)/) || [])[1] || '';
    const token = attrs.download || '';
    const title = slot('title') || attrs.title || '';
    if (!title || !/^\/dl\/[A-Za-z0-9_-]+$/.test(token)) continue;
    const id = String(attrs.id || hash || `${token}`);
    const key = `${id}|${attrs.extension || ''}|${token}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ext = (attrs.extension || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10);
    const sizeLabel = clean(attrs.filesize || '');
    const language = clean(attrs.language || '');
    const publisher = clean(attrs.publisher || '');
    books.push({
      id,
      hash,
      href: /^\/book\/[A-Za-z0-9_./-]+$/.test(href) ? href : (hash ? `/book/${hash}/` : ''),
      token,
      title: title.slice(0, 260),
      author: (slot('author') || clean(attrs.author || '')).slice(0, 180),
      note: slot('note').slice(0, 220),
      cover: safeCover(imgAttrs['data-src'] || imgAttrs.src || ''),
      extension: ext || 'file',
      filesize: sizeLabel,
      sizeBytes: parseSizeToBytes(sizeLabel),
      year: clean(attrs.year || ''),
      publisher: publisher.slice(0, 120),
      language: language.slice(0, 40),
      rating: clean(attrs.rating || ''),
      isbn: clean(attrs.isbn || ''),
      premium: /\bpremium\b/i.test(card[1]) && attrs.premium !== '0' || attrs.premium === '1' || attrs.premium === 'true' || attrs.premium === 'premium',
    });
    if (books.length >= 80) break;
  }
  return books;
}
