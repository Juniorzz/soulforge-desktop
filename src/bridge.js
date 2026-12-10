// Bridge between the optimizer userscript and SoulForge Desktop.
// Reports the optimizer's state to the app only when it changes. It watches just the optimizer's own
// small elements (#sfo-btn, #sfo, #sfo-note) with MutationObservers, never the busy game DOM, so it costs
// ~nothing while idle.
(function () {
  if (window.top !== window || location.hostname !== 'jogar.soulforgeidle.com') return;
  var post = function (o) { try { window.chrome.webview.postMessage(JSON.stringify(o)); } catch (_) { /* not in the app */ } };
  // Signed in = the optimizer can read the save. Fallback: the in-game Camp button (its label may be an
  // aria-label or a title, depending on the game version).
  var GAME = 'button[aria-label^="Camp"],button[aria-label^="Acampamento"],button[title^="Camp"],button[title^="Acampamento"]';
  function inGame() {
    try { var d = window.__sfoDebug; if (d && d.liveSave && d.liveSave()) return true; } catch (_) { /* not ready */ }
    return !!document.querySelector(GAME);
  }
  var last = '', timer = 0, gameSeen = false;

  // Settings backup. The game keeps your sign-in and settings in local storage, like in Chrome. The engine
  // writes that to disk lazily, so a crash or forced shutdown could lose recent changes. Whenever local storage
  // changes (event-driven, coalesced over 3 s), the app gets a copy and keeps it encrypted for your Windows
  // account; after a crash it fills back only keys that went missing.
  var lsTimer = 0, lastLs = '';
  function lsSnapshot() {
    lsTimer = 0;
    try {
      var o = {}, n = localStorage.length;
      for (var i = 0; i < n; i++) { var k = localStorage.key(i); o[k] = localStorage.getItem(k); }
      var s = JSON.stringify(o);
      if (s !== lastLs && s.length < 2000000) { lastLs = s; post({ ls: o }); }
    } catch (_) { /* storage unavailable */ }
  }
  function lsChanged(store) { if (store === window.localStorage && !lsTimer) lsTimer = setTimeout(lsSnapshot, 3000); }
  try {
    var SP = Storage.prototype, setI = SP.setItem, remI = SP.removeItem, clr = SP.clear;
    SP.setItem = function (k, v) { var r = setI.call(this, k, v); lsChanged(this); return r; };
    SP.removeItem = function (k) { var r = remI.call(this, k); lsChanged(this); return r; };
    SP.clear = function () { var r = clr.call(this); lsChanged(this); return r; };
  } catch (_) { /* leave storage alone */ }
  window.addEventListener('load', function () { setTimeout(lsSnapshot, 5000); }, { once: true });

  function lastLog() {
    try {
      var d = window.__sfoDebug, l = d && d.forgeLog && d.forgeLog();
      return Array.isArray(l) && l.length ? String(l[l.length - 1]) : '';
    } catch (_) { return ''; }
  }
  // One account, one client: the app compares a fingerprint of the signed-in save across its windows (a hash of
  // the save's creation time and player name; nothing readable leaves the page). If another window already runs
  // this account, the app tells us to pause: the optimizer reads window.__sfdPause before any automatic work.
  window.__sfdPause = '';
  try {
    window.chrome.webview.addEventListener('message', function (e) {
      var d = e.data;
      if (d && typeof d.sfdPause === 'string') { window.__sfdPause = d.sfdPause; try { window.dispatchEvent(new Event('sfd-pause')); } catch (_) { /* old engine */ } }
    });
  } catch (_) { /* not in the app */ }
  var lastAcct = null;
  function fingerprint() {
    try {
      var s = window.__sfoDebug && window.__sfoDebug.liveSave && window.__sfoDebug.liveSave();
      if (!s || !s.createdAt) return '';
      var t = String(s.createdAt) + '|' + String(s.playerName || ''), h1 = 0x811c9dc5, h2 = 0x01000193 ^ 0x5bd1e995;
      for (var i = 0; i < t.length; i++) { var c = t.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619) >>> 0; h2 = Math.imul(h2 ^ c, 2246822519) >>> 0; }
      return ('0000000' + h1.toString(16)).slice(-8) + ('0000000' + h2.toString(16)).slice(-8);
    } catch (_) { return ''; }
  }
  function send() {
    timer = 0;
    var b = document.getElementById('sfo-btn'), st = document.querySelector('#sfo .st'), n = document.getElementById('sfo-note');
    if (!gameSeen) gameSeen = inGame();
    var fp = fingerprint();
    if (fp && fp !== lastAcct) { lastAcct = fp; post({ account: fp }); }
    var o = {
      loaded: !!b, game: gameSeen,
      button: b ? b.textContent.trim() : '',
      status: st ? st.textContent.trim() : '',
      note: n && n.style.display !== 'none' ? n.textContent.trim() : '',
      log: lastLog()
    };
    var k = JSON.stringify(o);
    if (k !== last) { last = k; post(o); }
  }
  function soon() { if (!timer) timer = setTimeout(send, 300); } // coalesce bursts of mutations
  var watched = [];
  function watch(el) {
    if (!el || watched.indexOf(el) >= 0) return;
    watched.push(el);
    new MutationObserver(soon).observe(el, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['style'] });
  }
  function attach() {
    watch(document.getElementById('sfo-btn'));
    watch(document.getElementById('sfo'));
    watch(document.getElementById('sfo-note'));
    soon();
  }
  function start() {
    new MutationObserver(attach).observe(document.body, { childList: true }); // body's direct children only
    attach();
    // until the game UI shows up (sign-in screen), re-check every 5 s; then stop
    var iv = setInterval(function () { send(); if (gameSeen) clearInterval(iv); }, 5000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
