'use strict';
// Personal web relay. No dependencies: `node relay.js`
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { pipeline } = require('stream');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '127.0.0.1'; // loopback only; put an HTTPS tunnel in front for other devices
const SESSION_HOURS = 24;
const MAX_REWRITE = 25 * 1024 * 1024;
const KEY_FILE = path.join(__dirname, 'key.txt');

function loadKey() {
  if (process.env.PROXY_KEY) return process.env.PROXY_KEY;
  try {
    const k = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (k) return k;
  } catch {}
  const k = crypto.randomBytes(18).toString('base64url');
  fs.writeFileSync(KEY_FILE, k + '\n', { mode: 0o600 });
  return k;
}
const KEY = loadKey();

// ---------- auth: the key is swapped for a short-lived token used in URLs ----------
const sign = (s) => crypto.createHmac('sha256', KEY).update(s).digest('base64url');
const same = (a, b) => {
  const h = (x) => crypto.createHash('sha256').update(String(x)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
const makeToken = (exp) => exp + '.' + sign('session:' + exp);
function validToken(token) {
  const [exp, sig] = token.split('.');
  return Number(exp) > Date.now() / 1000 && same(sig, sign('session:' + exp));
}

// ---------- never let proxied pages reach this PC or the home network ----------
const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) {
  blocked.addSubnet(a, p, 'ipv4');
}
function isPublic(ip) {
  if (net.isIPv4(ip)) return !blocked.check(ip, 'ipv4');
  // Only global unicast IPv6, minus 6to4/Teredo which can embed private IPv4.
  return /^[23][0-9a-f]{3}:/i.test(ip) && !/^(2002:|2001:0{0,4}:)/i.test(ip);
}
function safeLookup(hostname, options, cb) {
  dns.lookup(hostname, { ...options, all: true }, (err, list) => {
    if (err) return cb(err);
    const ok = list.filter((a) => isPublic(a.address));
    if (!ok.length) return cb(new Error('That address is on a private network, so the relay refuses it.'));
    if (options.all) cb(null, ok);
    else cb(null, ok[0].address, ok[0].family);
  });
}
function checkTarget(target) {
  const h = target.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(h) && !isPublic(h)) throw new Error('That address is on a private network, so the relay refuses it.');
}
const agents = {
  'http:': new http.Agent({ keepAlive: true, lookup: safeLookup }),
  'https:': new https.Agent({ keepAlive: true, lookup: safeLookup }),
};

// ---------- URL scheme: /<token>/<http|https>/<host>/<path> ----------
const ROUTE = /^\/(\d+\.[\w-]+)\/(https?)\/([^\/?#@\\]+)([^?#]*)(\?[^#]*)?/;
function parseRoute(p) {
  const m = ROUTE.exec(p);
  if (!m) return null;
  try {
    return { token: m[1], target: new URL(m[2] + '://' + m[3] + (m[4] || '/') + (m[5] || '')) };
  } catch { return null; }
}
function parseReferer(req) {
  try {
    const r = new URL(req.headers.referer);
    return r.host === req.headers.host ? parseRoute(r.pathname + r.search) : null;
  } catch { return null; }
}
function toProxy(raw, base, token) {
  const s = raw.trim();
  if (!s || s[0] === '#') return raw;
  let u;
  try { u = new URL(s, base); } catch { return raw; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return raw;
  return '/' + token + '/' + u.protocol.slice(0, -1) + '/' + u.host + u.pathname + u.search + u.hash;
}

// ---------- rewriting ----------
function rewriteCss(css, base, token) {
  return css
    .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s]+))\s*\)/gi, (m, a, b, c) => {
      const v = a ?? b ?? c;
      const q = a !== undefined ? '"' : b !== undefined ? "'" : '';
      return 'url(' + q + toProxy(v, base, token) + q + ')';
    })
    .replace(/(@import\s+)(["'])([^"']+)\2/gi, (m, p, q, v) => p + q + toProxy(v, base, token) + q);
}
function rewriteJs(js, base, token) {
  return js
    // Pages think they're the top window, so "break out of frames" code stays inside the app.
    .replace(/(?<![\w$.])(?:(?:window|self)\.)?(?:parent|top)\.location\b/g, 'self.location')
    .replace(/(\bfrom\s*|\bimport\s*\(?\s*)(["'])(https?:\/\/[^"'\s]+)\2/g,
    (m, p, q, v) => p + q + toProxy(v, base, token) + q);
}
function rewriteSrcset(v, fn) {
  return v.replace(/(^|,\s+|,(?=https?:|\/))(\s*)([^\s,][^\s]*)/g, (m, sep, sp, u) => {
    const comma = u.endsWith(',') ? ',' : '';
    return sep + sp + fn(comma ? u.slice(0, -1) : u) + comma;
  });
}
const chr = (n) => { try { return String.fromCodePoint(n); } catch { return ''; } };
const decodeAttr = (s) => s
  .replace(/&#x([0-9a-f]+);?/gi, (m, n) => chr(parseInt(n, 16)))
  .replace(/&#(\d+);?/g, (m, n) => chr(Number(n)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const encodeAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

const ATTRS = '((?:"[^"]*"|\'[^\']*\'|[^>"\'])*)';
const HTML = new RegExp('<!--[\\s\\S]*?-->|<(script|style|textarea|title)\\b' + ATTRS +
  '>([\\s\\S]*?)</\\1\\s*>|<([a-z][^\\s/>]*)' + ATTRS + '>', 'gi');
const ATTR = /([^\s=\/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'background', 'data', 'xlink:href']);

function rewriteHtml(html, pageUrl, token, inject) {
  let base = pageUrl;
  let injected = !inject;
  const tagFor = (name, attrs) => {
    const values = {};
    for (const m of attrs.matchAll(ATTR)) values[m[1].toLowerCase()] = decodeAttr(m[2] ?? m[3] ?? m[4] ?? '');
    const equiv = (values['http-equiv'] || '').toLowerCase();
    if (name === 'meta' && (equiv === 'content-security-policy' || (values.name || '').toLowerCase() === 'referrer')) {
      return { text: '', values };
    }
    if (name === 'base' && values.href) { try { base = new URL(values.href, pageUrl).href; } catch {} }
    const out = attrs.replace(ATTR, (m, rawName, a, b, c) => {
      const n = rawName.toLowerCase();
      const raw = a ?? b ?? c;
      if (raw === undefined) return m;
      if (n === 'integrity' || n === 'referrerpolicy') return '';
      const v = decodeAttr(raw);
      let r = v;
      if (URL_ATTRS.has(n) && !(n === 'data' && name !== 'object')) r = toProxy(v, base, token);
      else if (n === 'srcset' || n === 'imagesrcset') r = rewriteSrcset(v, (u) => toProxy(u, base, token));
      else if (n === 'style') r = rewriteCss(v, base, token);
      else if (n === 'target' && /^_(top|parent)$/i.test(v)) r = '_self';
      else if (n === 'content' && equiv === 'refresh') {
        r = v.replace(/(url\s*=\s*)(["']?)([^"']+)\2/i, (x, p, q, u) => p + q + toProxy(u, base, token) + q);
      }
      return r === v ? m : rawName + '="' + encodeAttr(r) + '"';
    });
    return { text: '<' + name + out + '>', values };
  };
  const out = html.replace(HTML, (m, rawTag, rawAttrs, body, tag, attrs) => {
    if (m.startsWith('<!--')) return m;
    const name = (rawTag || tag).toLowerCase();
    const t = tagFor(name, rawTag ? rawAttrs : attrs);
    let text = t.text;
    if (rawTag) {
      if (name === 'style') body = rewriteCss(body, base, token);
      if (name === 'script') {
        const type = (t.values.type || '').toLowerCase();
        if (type === 'importmap') body = body.replace(/"(https?:\/\/[^"]+)"/g, (x, u) => '"' + toProxy(u, base, token) + '"');
        else if (!type || type === 'module' || type.includes('javascript')) body = rewriteJs(body, base, token);
      }
      text += body + '</' + name + '>';
    }
    if (!injected && name !== 'html') {
      injected = true;
      const s = '<script src="/__client.js"></script>';
      return name === 'head' ? text + s : s + text;
    }
    return text;
  });
  return out;
}

// ---------- cookies: scoped by path so each site only ever sees its own ----------
function rewriteSetCookie(line, route) {
  const parts = line.split(';');
  const pair = parts.shift().trim().replace(/^__(Host|Secure)-/i, '__x$1-');
  let p = '/';
  const keep = [];
  for (const part of parts) {
    const i = part.indexOf('=');
    const k = (i < 0 ? part : part.slice(0, i)).trim().toLowerCase();
    if (k === 'path') p = part.slice(i + 1).trim();
    if (['expires', 'max-age', 'httponly'].includes(k)) keep.push(part.trim());
  }
  if (p[0] !== '/') p = '/';
  const prefix = '/' + route.token + '/' + route.target.protocol.slice(0, -1) + '/' + route.target.host;
  return [pair, ...keep, 'Path=' + prefix + p, 'Secure', 'SameSite=None', 'Partitioned'].join('; ');
}

// ---------- headers ----------
const DROP_REQ = /^(host|connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade|origin|referer|forwarded|x-forwarded-.*|x-real-ip|via|tailscale-.*|accept-encoding|upgrade-insecure-requests)$/;
const DROP_RES = /^(connection|keep-alive|proxy-.*|trailer|transfer-encoding|upgrade|content-security-policy.*|x-frame-options|cross-origin-.*|strict-transport-security|permissions-policy|referrer-policy|report-to|reporting-endpoints|nel|alt-svc|service-worker-allowed|access-control-.*|clear-site-data|link|refresh|set-cookie|location|sourcemap)$/;

function requestHeaders(req, target, from) {
  const h = {};
  for (const [k, v] of Object.entries(req.headers)) if (!DROP_REQ.test(k)) h[k] = v;
  h.host = target.host;
  h['accept-encoding'] = 'gzip, deflate, br';
  if (h.cookie) h.cookie = h.cookie.replace(/(^|;\s*)__x(Host|Secure)-/gi, '$1__$2-');
  if (from) h.referer = from.target.origin === target.origin ? from.target.href : from.target.origin + '/';
  if (req.headers.origin) h.origin = (from || { target }).target.origin;
  if (h['sec-fetch-dest'] === 'iframe') h['sec-fetch-dest'] = 'document';
  if (h['sec-fetch-site']) h['sec-fetch-site'] = !from ? 'none' : from.target.origin === target.origin ? 'same-origin' : 'cross-site';
  return h;
}

// Anything a page tries to load without going through the relay is blocked.
const CSP = "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; form-action 'self'; worker-src 'self' blob:";

function responseHeaders(up, route) {
  const h = {};
  for (const [k, v] of Object.entries(up.headers)) if (!DROP_RES.test(k)) h[k] = v;
  if (up.headers['set-cookie']) h['set-cookie'] = up.headers['set-cookie'].map((c) => rewriteSetCookie(c, route));
  if (up.headers.location) h.location = toProxy(up.headers.location, route.target.href, route.token);
  h['content-security-policy'] = CSP;
  h['referrer-policy'] = 'same-origin';
  return h;
}

const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function page(res, status, title, detail, script) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>' + escapeHtml(title) +
    '</title><body style="font:16px system-ui;max-width:32rem;margin:15vh auto;padding:0 1rem"><h1 style="font-size:1.3rem">' +
    escapeHtml(title) + '</h1><p>' + escapeHtml(detail) + '</p>' + (script ? '<script>' + script + '</script>' : ''));
}

// ---------- login ----------
function login(req, res) {
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-private-network': 'true',
    'cache-control': 'no-store',
  };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.method !== 'POST') { res.writeHead(405, cors); return res.end(); }
  let body = '';
  req.on('data', (d) => { body += d; if (body.length > 1000) req.destroy(); });
  req.on('end', () => {
    const ok = same(body.trim(), KEY);
    res.writeHead(ok ? 200 : 403, { ...cors, 'content-type': 'application/json' });
    const exp = Math.floor(Date.now() / 1000) + SESSION_HOURS * 3600;
    res.end(JSON.stringify(ok ? { token: makeToken(exp), exp } : { error: 'Wrong key' }));
  });
}

// ---------- proxying ----------
function decoderFor(up) {
  const enc = (up.headers['content-encoding'] || '').toLowerCase();
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.createGunzip();
  if (enc === 'br') return zlib.createBrotliDecompress();
  if (enc === 'deflate') return zlib.createInflate();
  return null;
}
function decodeText(buf, type, isHtml) {
  let cs = (/charset\s*=\s*["']?([\w-]+)/i.exec(type) || [])[1];
  if (!cs && isHtml) cs = (/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(buf.subarray(0, 2048).toString('latin1')) || [])[1];
  try { return new TextDecoder(cs || 'utf-8').decode(buf); } catch { return buf.toString('utf8'); }
}

function proxy(req, res, route) {
  const { target, token } = route;
  checkTarget(target);
  const mod = target.protocol === 'https:' ? https : http;
  const up = mod.request(target, {
    method: req.method, agent: agents[target.protocol], headers: requestHeaders(req, target, parseReferer(req)),
  });
  up.setTimeout(60000, () => up.destroy(new Error('The site took too long to answer.')));
  up.on('error', (e) => page(res, 502, "Couldn't load " + target.host, e.message));
  res.on('close', () => up.destroy());
  up.on('response', (r) => {
    const headers = responseHeaders(r, route);
    const type = r.headers['content-type'] || '';
    const kind = /text\/html/i.test(type) ? 'html' : /text\/css/i.test(type) ? 'css' : /(java|ecma)script/i.test(type) ? 'js' : null;
    const hasBody = req.method !== 'HEAD' && ![204, 304].includes(r.statusCode);
    if (!kind || !hasBody || r.statusCode === 206) {
      res.writeHead(r.statusCode, headers);
      return pipeline(r, res, () => {});
    }
    const chunks = [];
    let size = 0;
    const dec = decoderFor(r);
    const src = dec ? pipeline(r, dec, () => {}) : r;
    src.on('data', (c) => {
      size += c.length;
      if (size > MAX_REWRITE) { up.destroy(); return page(res, 502, 'Page too large', target.href); }
      chunks.push(c);
    });
    src.on('error', (e) => page(res, 502, "Couldn't read " + target.host, e.message));
    src.on('end', () => {
      if (res.headersSent) return;
      let text = decodeText(Buffer.concat(chunks), type, kind === 'html');
      if (kind === 'html') {
        const dest = req.headers['sec-fetch-dest'];
        text = rewriteHtml(text, target.href, token, !dest || /^(document|iframe|frame)$/.test(dest));
      } else if (kind === 'css') text = rewriteCss(text, target.href, token);
      else text = rewriteJs(text, target.href, token);
      delete headers['content-encoding'];
      headers['content-type'] = type.split(';')[0] + '; charset=utf-8';
      headers['content-length'] = Buffer.byteLength(text);
      res.writeHead(r.statusCode, headers);
      res.end(text);
    });
  });
  pipeline(req, up, () => {});
}

// ---------- script injected into every page ----------
const CLIENT = fs.readFileSync(path.join(__dirname, 'client.js'));

const server = http.createServer((req, res) => {
  try {
    const p = req.url.split('?')[0];
    if (p === '/__login') return login(req, res);
    if (p === '/__client.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(CLIENT);
    }
    // A proxied site must not install a service worker over the other sites.
    if (req.headers['service-worker']) return page(res, 403, 'Blocked', 'Service workers are disabled.');
    const route = parseRoute(req.url);
    if (!route) {
      // A root-relative URL we didn't rewrite: work out its site from the page that asked.
      const from = parseReferer(req);
      if (from && validToken(from.token)) {
        res.writeHead(307, { location: toProxy(req.url, from.target.origin, from.token), 'referrer-policy': 'same-origin' });
        return res.end();
      }
      return page(res, p === '/' ? 200 : 404, p === '/' ? 'Relay is running' : 'Not found', 'Open the installed app to browse.');
    }
    if (!validToken(route.token)) {
      return page(res, 401, 'Session expired', 'Reopen this page from the app.', "parent.postMessage({type:'proxy:expired'},'*')");
    }
    proxy(req, res, route);
  } catch (e) {
    page(res, 400, 'Blocked', e.message);
  }
});

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  const route = parseRoute(req.url);
  try {
    if (!route || !validToken(route.token)) throw new Error('unauthorized');
    checkTarget(route.target);
  } catch { return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); }
  const { target } = route;
  const headers = requestHeaders(req, target, null);
  headers.connection = 'Upgrade';
  headers.upgrade = 'websocket';
  const up = (target.protocol === 'https:' ? https : http).request(target, { headers, lookup: safeLookup, agent: false });
  up.on('error', () => socket.destroy());
  up.on('response', () => { socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); up.destroy(); });
  up.on('upgrade', (r, upSocket, upHead) => {
    let out = 'HTTP/1.1 101 Switching Protocols\r\n';
    for (const [k, v] of Object.entries(r.headers)) if (k !== 'set-cookie') out += k + ': ' + v + '\r\n';
    socket.write(out + '\r\n');
    if (upHead.length) socket.write(upHead);
    if (head.length) upSocket.write(head);
    pipeline(upSocket, socket, () => {});
    pipeline(socket, upSocket, () => {});
  });
  up.end();
});

if (require.main === module) {
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? 'Port ' + PORT + ' is already in use. Is the relay already running?' : e.message);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    console.log('Relay running. Keep this window open.\n');
    console.log('  Relay address: http://localhost:' + PORT);
    console.log('  Key:           ' + (process.env.PROXY_KEY ? '(from PROXY_KEY)' : 'saved in ' + KEY_FILE) + '\n');
  });
}
module.exports = { rewriteHtml, rewriteCss, rewriteSrcset, isPublic, parseRoute, rewriteSetCookie };
