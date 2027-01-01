// Runs first in every proxied page: keeps URLs created by scripts going through the relay.
(function () {
  if (window.__relay) return;
  window.__relay = true;
  var m = /^(\/\d+\.[\w-]+)\/(https?)\/([^\/]+)/.exec(location.pathname);
  if (!m) return;
  var root = m[1], scope = m[0];

  function rewrite(value) {
    if (value === null || value === undefined) return value;
    var s = String(value).trim();
    if (!s || s[0] === '#') return value;
    var u;
    try { u = new URL(s, document.baseURI); } catch (e) { return value; }
    var p = { 'http:': 'http', 'https:': 'https', 'ws:': 'http', 'wss:': 'https' }[u.protocol];
    if (!p) return value;
    var here = u.host === location.host;
    var ws = u.protocol[0] === 'w';
    var path;
    if (here) {
      if (u.pathname.indexOf(root + '/http') === 0 || u.pathname === '/__client.js') path = u.pathname;
      else {
        var b = /^\/\d+\.[\w-]+\/https?\/[^\/]+/.exec(new URL(document.baseURI).pathname);
        path = (b ? b[0] : scope) + u.pathname;
      }
    } else path = root + '/' + p + '/' + u.host + u.pathname;
    return (ws ? location.origin.replace(/^http/, 'ws') : location.origin) + path + u.search + u.hash;
  }
  function rewriteSrcset(v) {
    return String(v).split(/,\s+/).map(function (part) {
      var bits = part.trim().split(/\s+/);
      bits[0] = rewrite(bits[0]);
      return bits.join(' ');
    }).join(', ');
  }
  function realUrl() {
    var x = /^\/\d+\.[\w-]+\/(https?)\/([^\/]+)(.*)$/.exec(location.pathname);
    // Some sites set their own short address, which drops the relay prefix.
    return (x ? x[1] + '://' + x[2] + (x[3] || '/') : m[2] + '://' + m[3] + location.pathname) + location.search + location.hash;
  }

  // Network APIs
  var _fetch = window.fetch, _Request = window.Request;
  window.Request = new Proxy(_Request, {
    construct: function (T, args, nt) {
      if (!(args[0] instanceof _Request)) args[0] = rewrite(args[0]);
      return Reflect.construct(T, args, nt);
    }
  });
  window.fetch = function (input, init) {
    if (input instanceof _Request) {
      var r = rewrite(input.url);
      if (r === input.url) return _fetch.call(window, input, init);
      if (!input.body) return _fetch.call(window, new _Request(r, input), init);
      // Copying a Request turns its body into a stream, which browsers only send over HTTP/2. Buffer it instead.
      return input.arrayBuffer().then(function (body) {
        return _fetch.call(window, new _Request(r, {
          method: input.method, headers: input.headers, body: body, credentials: input.credentials,
          cache: input.cache, redirect: input.redirect, signal: input.signal
        }), init);
      });
    }
    return _fetch.call(window, rewrite(input), init);
  };
  var _open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function () {
    arguments[1] = rewrite(arguments[1]);
    return _open.apply(this, arguments);
  };
  ['WebSocket', 'EventSource', 'Worker', 'SharedWorker'].forEach(function (name) {
    if (!window[name]) return;
    window[name] = new Proxy(window[name], {
      construct: function (T, args, nt) { args[0] = rewrite(args[0]); return Reflect.construct(T, args, nt); }
    });
  });
  if (navigator.sendBeacon) {
    var _beacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (u, d) { return _beacon(rewrite(u), d); };
  }
  if (navigator.serviceWorker) {
    navigator.serviceWorker.register = function () { return Promise.reject(new DOMException('Disabled', 'SecurityError')); };
  }

  // Elements
  function patchProp(ctor, prop, fn) {
    var d = ctor && Object.getOwnPropertyDescriptor(ctor.prototype, prop);
    if (!d || !d.set) return;
    Object.defineProperty(ctor.prototype, prop, {
      configurable: true, enumerable: d.enumerable, get: d.get,
      set: function (v) { d.set.call(this, fn(v)); }
    });
  }
  ['Image', 'Script', 'IFrame', 'Media', 'Source', 'Embed', 'Track'].forEach(function (n) {
    patchProp(window['HTML' + n + 'Element'], 'src', rewrite);
  });
  ['Anchor', 'Link', 'Area'].forEach(function (n) { patchProp(window['HTML' + n + 'Element'], 'href', rewrite); });
  patchProp(window.HTMLFormElement, 'action', rewrite);
  patchProp(window.HTMLImageElement, 'srcset', rewriteSrcset);
  patchProp(window.HTMLSourceElement, 'srcset', rewriteSrcset);
  patchProp(window.HTMLScriptElement, 'integrity', function () { return ''; });
  patchProp(window.HTMLLinkElement, 'integrity', function () { return ''; });

  var URLS = { src: 1, href: 1, action: 1, formaction: 1, poster: 1 };
  var _set = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (k, v) {
    var n = String(k).toLowerCase();
    if (n === 'integrity') return;
    if (URLS[n]) v = rewrite(v);
    else if (n === 'srcset') v = rewriteSrcset(v);
    return _set.call(this, k, v);
  };
  function fixCss(el) {
    var css = el.textContent;
    var out = css.replace(/url\(\s*(["']?)((?:https?:)?\/[^"')\s]+)\1\s*\)/gi, function (m, q, u) { return 'url(' + q + rewrite(u) + q + ')'; });
    if (out !== css) el.textContent = out;
  }
  function fix(el) {
    if (el.nodeName === 'STYLE') return fixCss(el);
    for (var n in URLS) {
      var v = el.getAttribute(n);
      if (!v || v[0] === '#') continue;
      var r = rewrite(v), abs;
      try { abs = new URL(v, document.baseURI).href; } catch (e) { continue; }
      if (r !== v && r !== abs) _set.call(el, n, r);
    }
  }
  new MutationObserver(function (list) {
    list.forEach(function (rec) {
      rec.addedNodes.forEach(function (node) {
        if (node.nodeType === 3 && rec.target.nodeName === 'STYLE') return fixCss(rec.target);
        if (node.nodeType !== 1) return;
        fix(node);
        node.querySelectorAll('[src],[href],[action],[formaction],[poster],style').forEach(fix);
      });
    });
  }).observe(document, { childList: true, subtree: true });

  // Cookies set by scripts stay scoped to this site
  var cd = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
  if (cd) Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: function () { return cd.get.call(document).replace(/(^|;\s*)__x(Host|Secure)-/gi, '$1__$2-'); },
    set: function (line) {
      var parts = String(line).split(';');
      var out = [parts.shift().trim().replace(/^__(Host|Secure)-/i, '__x$1-')], path = '/';
      parts.forEach(function (p) {
        if (/^\s*path\s*=\s*\//i.test(p)) path = p.split('=')[1].trim();
        if (/^\s*(expires|max-age)\s*=/i.test(p)) out.push(p.trim());
      });
      if (path.indexOf(scope) !== 0) path = scope + path;
      out.push('Path=' + path, 'Secure', 'SameSite=None', 'Partitioned');
      cd.set.call(document, out.join('; '));
    }
  });

  // Navigation
  var _wopen = window.open;
  window.open = function (u, t, f) { return _wopen.call(window, u ? rewrite(u) : u, t, f); };
  function report() {
    if (parent !== window) parent.postMessage({ type: 'proxy:nav', url: realUrl(), title: document.title }, '*');
  }
  if (parent !== window) parent.postMessage({ type: 'proxy:start', url: realUrl() }, '*');
  ['pushState', 'replaceState'].forEach(function (n) {
    var orig = History.prototype[n];
    History.prototype[n] = function (s, t, u) {
      var r = orig.call(this, s, t, u === undefined || u === null ? u : rewrite(u));
      report();
      return r;
    };
  });
  if (window.navigation && navigation.addEventListener) {
    navigation.addEventListener('navigate', function (e) {
      var to = e.destination.url, r = rewrite(to);
      if (r === to || e.destination.sameDocument || !e.cancelable || e.formData || e.downloadRequest !== null) return;
      e.preventDefault();
      setTimeout(function () { location.assign(r); });
    });
  }
  addEventListener('popstate', report);
  addEventListener('hashchange', report);
  addEventListener('DOMContentLoaded', report);
  addEventListener('load', report);
  addEventListener('pageshow', report);
})();
