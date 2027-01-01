'use strict';
const $ = (id) => document.getElementById(id);
const SEARCH = 'https://html.duckduckgo.com/html/?q=';
const store = {
  get relay() { return localStorage.getItem('relay.address') || ''; },
  get key() { return localStorage.getItem('relay.key') || ''; },
  save(relay, key) { localStorage.setItem('relay.address', relay); localStorage.setItem('relay.key', key); },
};
let session = null; // { token, exp }
let current = '';
let retried = false;
let starts = []; // recent page starts, to catch pages that reload forever

async function login(relay, key) {
  let res;
  try {
    res = await fetch(relay + '/__login', { method: 'POST', body: key, headers: { 'content-type': 'text/plain' } });
  } catch {
    throw new Error("Can't reach the relay. Check that it's running, and allow local network access if the browser asks.");
  }
  if (res.status === 403) throw new Error("That key doesn't match the relay's key.");
  if (!res.ok) throw new Error('The relay answered with an error (' + res.status + ').');
  return res.json();
}

async function ensureSession() {
  if (!store.key) { openSetup(); return false; }
  if (session && session.exp - 60 > Date.now() / 1000) return true;
  try {
    session = await login(store.relay, store.key);
    return true;
  } catch (e) {
    openSetup(e.message);
    return false;
  }
}

function toUrl(text) {
  const t = text.trim();
  if (/^https?:\/\//i.test(t)) { try { return new URL(t).href; } catch {} }
  if (!/\s/.test(t) && /^[^\/?#]+\.[a-z0-9-]{2,}(:\d+)?([\/?#]|$)/i.test(t)) { try { return new URL('https://' + t).href; } catch {} }
  return SEARCH + encodeURIComponent(t);
}

async function open(url) {
  current = url;
  starts = [];
  $('address').value = url;
  if (!(await ensureSession())) return;
  const u = new URL(url);
  $('home').hidden = true;
  $('view').hidden = false;
  $('bar').hidden = false;
  $('view').src = store.relay + '/' + session.token + '/' + u.protocol.slice(0, -1) + '/' + u.host + u.pathname + u.search + u.hash;
}

function stopLoop(url) {
  starts = [];
  $('view').src = 'about:blank';
  $('view').hidden = true;
  $('home').hidden = false;
  $('bar').hidden = true;
  $('status').textContent = new URL(url).host + " kept reloading itself, so it was stopped. It may not work through the relay.";
  document.title = 'Relay';
}

function openSetup(message = '') {
  if (store.relay) $('relay').value = store.relay;
  $('key').value = store.key;
  $('error').textContent = message;
  if (!$('setup').open) $('setup').showModal();
}

$('go').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!$('address').value.trim()) return;
  $('address').blur();
  retried = false;
  open(toUrl($('address').value));
});
$('address').addEventListener('focus', (e) => e.target.select());
$('back').addEventListener('click', () => history.back());
$('forward').addEventListener('click', () => history.forward());
$('reload').addEventListener('click', () => { if (current) { retried = false; open(current); } });
$('settings').addEventListener('click', () => openSetup());
$('cancel').addEventListener('click', () => $('setup').close());
$('view').addEventListener('load', () => { $('bar').hidden = true; });

$('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('error').textContent = 'Connecting…';
  try {
    const relay = new URL($('relay').value).origin;
    const key = $('key').value.trim();
    session = await login(relay, key);
    store.save(relay, key);
    $('setup').close();
    $('status').textContent = 'Connected.';
    if (current) open(current); else $('address').focus();
  } catch (err) {
    $('error').textContent = err.message;
  }
});

addEventListener('message', (e) => {
  if (e.source !== $('view').contentWindow || e.origin !== store.relay) return;
  const d = e.data || {};
  if (d.type === 'proxy:start' && typeof d.url === 'string' && /^https?:\/\//.test(d.url)) {
    const now = Date.now();
    starts = starts.filter((s) => now - s.at < 15000);
    starts.push({ url: d.url, at: now });
    if (starts.filter((s) => s.url === d.url).length >= 5) stopLoop(d.url);
  } else if (d.type === 'proxy:nav' && typeof d.url === 'string' && /^https?:\/\//.test(d.url)) {
    current = d.url;
    if (document.activeElement !== $('address')) $('address').value = d.url;
    document.title = (typeof d.title === 'string' && d.title) || 'Relay';
  } else if (d.type === 'proxy:expired' && !retried && current) {
    retried = true;
    session = null;
    open(current);
  }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
if (store.key) ensureSession().then((ok) => { if (ok && !current) $('status').textContent = 'Connected.'; });
else openSetup();
