'use strict';

const fs = require('fs');
const path = require('path');

// Third-party stylesheets that only carry icons or web fonts. Loading them without blocking the first paint
// moves LCP; the page shows fallback fonts and blank icon slots for a moment instead.
const ASYNC_CSS_HOSTS = ['cdn.jsdelivr.net/npm/@fortawesome/', 'fonts.googleapis.com/'];

const rLink = /<link rel="stylesheet" href="([^"]+)"([^>]*)>/g;
// gtag.js is 168KB and, even with async, splits a slow phone's bandwidth with the LCP image. Fetch it after load;
// NexT's google-analytics.js already queues the config call in dataLayer, so the pageview is still sent.
const rGtag = /<script async src="(https:\/\/www\.googletagmanager\.com\/gtag\/js\?id=[^"]+)"><\/script>/g;
const rImg = /<img\b([^>]*)>/g;
const rSrc = /\ssrc="([^"]+)"/;

function imageSize(file) {
  const buf = fs.readFileSync(file);
  const ascii = (start, end) => buf.toString('ascii', start, end);

  if (ascii(1, 4) === 'PNG') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (ascii(0, 3) === 'GIF') return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
    const chunk = ascii(12, 16);
    if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    if (chunk === 'VP8L') {
      const bits = buf.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
      if (isSof) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}

const sizeCache = new Map();
let assetFiles = null;

function sourceFileFor(urlPath) {
  if (!assetFiles) {
    assetFiles = new Map();
    hexo.model('PostAsset').forEach(asset => assetFiles.set(asset.path, asset.source));
  }
  return assetFiles.get(urlPath) || path.join(hexo.source_dir, urlPath);
}

function sizeFor(src) {
  const root = hexo.config.root;
  if (!src.startsWith(root)) return null;
  let urlPath;
  try {
    urlPath = decodeURIComponent(src.slice(root.length).split(/[?#]/)[0]);
  } catch {
    return null;
  }
  if (!sizeCache.has(urlPath)) {
    const file = sourceFileFor(urlPath);
    let size = null;
    try {
      if (fs.existsSync(file)) size = imageSize(file);
    } catch {
      size = null;
    }
    sizeCache.set(urlPath, size);
  }
  return sizeCache.get(urlPath);
}

// A theme upgrade can change the markup these regexes expect; the filter then silently stops applying.
const stats = { pages: 0, blockingPages: 0, sizedImages: 0 };

hexo.extend.filter.register('before_generate', () => {
  assetFiles = null;
  sizeCache.clear();
  stats.pages = 0;
  stats.blockingPages = 0;
  stats.sizedImages = 0;
});

// Pages render lazily while files are written, after every generate event, so check the counts on exit.
hexo.extend.filter.register('before_exit', () => {
  if (stats.pages === 0) return;
  if (stats.blockingPages > 0) {
    hexo.log.warn(`perf.js: ${stats.blockingPages} pages still load icon/font CSS or gtag.js early. Theme markup changed?`);
  }
  if (stats.sizedImages === 0 && hexo.model('PostAsset').length > 0) {
    hexo.log.warn('perf.js: no <img> got width/height. Theme or asset_img markup changed?');
  }
});

hexo.extend.filter.register('after_render:html', html => {
  stats.pages++;
  let out = html.replace(rLink, (tag, href, rest) => {
    if (!ASYNC_CSS_HOSTS.some(host => href.includes(host))) return tag;
    return `<link rel="stylesheet" href="${href}"${rest} media="print" onload="this.media='all'"><noscript>${tag}</noscript>`;
  });

  out = out.replace(rGtag, (tag, src) => '<script>addEventListener(\'load\',function(){var s=document.createElement(\'script\');'
    + `s.async=true;s.src='${src}';document.head.appendChild(s)})</script>`);

  // Width and height let the browser reserve the box before the image arrives, so later content does not shift.
  // Only the first image loads eagerly: on a slow phone the rest would split the bandwidth with the LCP image.
  let first = true;
  out = out.replace(rImg, (tag, attrs) => {
    const src = attrs.match(rSrc);
    const size = src && sizeFor(src[1]);
    if (!size) return tag;
    let extra = '';
    if (!/\s(width|height)=/.test(attrs)) extra += ` width="${size.width}" height="${size.height}"`;
    if (!/\sloading=/.test(attrs)) extra += first ? ' fetchpriority="high"' : ' loading="lazy" decoding="async"';
    first = false;
    stats.sizedImages++;
    return `<img${attrs.replace(/\s*\/$/, '')}${extra}>`;
  });

  const blocking = out.replace(/<noscript>[\s\S]*?<\/noscript>/g, '').match(/<link\b[^>]*>/g) || [];
  if (blocking.some(tag => /stylesheet/.test(tag) && !/media=/.test(tag) && ASYNC_CSS_HOSTS.some(h => tag.includes(h)))
    || /<script[^>]*\ssrc="https:\/\/www\.googletagmanager\.com\/gtag\/js/.test(out)) {
    stats.blockingPages++;
  }

  if (out !== html) out = out.replace('</head>', '<style>img[width][height]{height:auto}</style></head>');
  return out;
});
