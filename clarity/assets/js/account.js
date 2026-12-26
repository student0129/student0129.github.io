/* ==========================================================================
   Clarity — the pages that Clarity's emails open: verify/, reset/ and
   email-change/.

   The email link carries a single-use token after "#". Browsers never send
   that part to this site's server, so only this script and the Clarity API
   ever see it. The API address is fixed here on purpose: if a link could
   name it, a crafted link could send someone's token elsewhere.

   The pages speak the language of the email that opened them: the link
   carries ?lang=xx (before the #token), else the browser's language decides,
   else English. The words are in account-text.js.
   ========================================================================== */

(function () {
  'use strict';

  var API = 'https://clarity-api.promontoryai.com';
  var page = document.body.getAttribute('data-page');
  var token = location.hash.slice(1);
  var TOKEN_FORMAT = /^[0-9a-f]{32,256}$/i;
  var tokenLooksRight = TOKEN_FORMAT.test(token);

  // ── language ─────────────────────────────────────────────────────────────

  var TEXT = window.CLARITY_ACCOUNT_TEXT || {};
  var lang = pickLanguage();
  var words = TEXT[lang] || TEXT.en || {};

  /** The link's ?lang=, else the first of the browser's languages we have, else English. */
  function pickLanguage() {
    var asked = new URLSearchParams(location.search).get('lang');
    var wanted = (asked ? [asked] : []).concat(navigator.languages || [navigator.language || '']);
    for (var i = 0; i < wanted.length; i++) {
      var code = String(wanted[i] || '').slice(0, 2).toLowerCase();
      if (code !== 'en' && Object.prototype.hasOwnProperty.call(TEXT, code)) return code;
      if (code === 'en') return 'en';
    }
    return 'en';
  }

  /** The words for `key` in the page's language (English when a language lacks it). */
  function t(key) {
    return words[key] || (TEXT.en && TEXT.en[key]) || '';
  }

  /** Puts the page's language in place: every [data-t] element, the title, lang and dir. */
  function translate() {
    if (lang === 'en') return;               // the HTML is already English
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'fa' ? 'rtl' : 'ltr';
    var titleKey = document.body.getAttribute('data-title');
    if (titleKey && t(titleKey)) document.title = t(titleKey);
    var marked = document.querySelectorAll('[data-t]');
    for (var i = 0; i < marked.length; i++) {
      var value = t(marked[i].getAttribute('data-t'));
      // Our own words only (account-text.js), never anything from the link or the server.
      if (value) marked[i].innerHTML = value;
    }
  }

  /** Shows the section with data-state="name" and hides the others. */
  function show(name) {
    var sections = document.querySelectorAll('[data-state]');
    for (var i = 0; i < sections.length; i++) {
      sections[i].hidden = sections[i].getAttribute('data-state') !== name;
    }
  }

  /** POSTs JSON; resolves { status, body }. Rejects only when the API can't be reached. */
  function post(path, payload) {
    return fetch(API + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      credentials: 'omit',
      referrerPolicy: 'no-referrer'
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        return { status: res.status, body: body };
      });
    });
  }

  /**
   * What to say when the server refuses for too many requests: its own words in
   * English (they say which limit), ours in another language (the server's are
   * English only). `key` names ours.
   */
  function tooMany(r, key) {
    return lang === 'en' && r.body && typeof r.body.message === 'string' && r.body.message
      ? r.body.message
      : t(key);
  }

  // ── verify/ ──────────────────────────────────────────────────────────────

  function verify() {
    var error = document.getElementById('verify-error');

    function failed(message) {
      error.textContent = message;
      show('failed');
    }

    show('working');
    post('/api/verify-email', { token: token }).then(function (r) {
      if (r.status === 200) show(r.body.alreadyVerified ? 'already' : 'done');
      else if (r.status === 400) show('expired');
      else if (r.status === 429) failed(tooMany(r, 'msg.tooMany'));
      else failed(t('msg.server'));
    }, function () {
      show('offline');
    });
  }

  // ── reset/ ───────────────────────────────────────────────────────────────

  function reset() {
    // The token stays usable until the password is set, so keep it out of the
    // address bar, history and any screenshot. It lives on in `token`.
    history.replaceState(null, '', location.pathname + location.search);

    var form = document.getElementById('reset-form');
    var password = document.getElementById('password');
    var confirm = document.getElementById('confirm');
    var alert = document.getElementById('reset-alert');
    var button = form.querySelector('button[type="submit"]');

    function fail(message) {
      alert.textContent = message;
      alert.hidden = false;
      button.disabled = false;
    }

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      alert.hidden = true;
      var value = password.value;

      // The server applies the same rules; checking here saves a round trip.
      if (value.length < 10) return fail(t('pw.short'));
      if (value.length > 128) return fail(t('pw.long'));
      if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) return fail(t('pw.mix'));
      if (confirm.value !== value) return fail(t('pw.match'));

      button.disabled = true;
      post('/api/reset-password', { token: token, password: value }).then(function (r) {
        if (r.status === 200) return show('done');
        var errors = r.body.errors || [];
        var passwordError = errors.filter(function (e) { return e.path === 'password'; })[0];
        // The server's rules are the ones above; its words are English only.
        if (passwordError) return fail(lang === 'en' ? passwordError.msg : t('pw.mix'));
        if (r.status === 400) return show('expired');
        if (r.status === 429) return fail(tooMany(r, 'msg.tooMany'));
        fail(t('msg.server'));
      }, function () {
        fail(t('msg.unreachable'));
      });
    });

    show('form');
  }

  // ── email-change/ ────────────────────────────────────────────────────────

  function emailChange() {
    // Nothing happens until the person presses the button, so a mail scanner
    // that opens the link (and runs this page) can't change the address. The
    // token stays usable until then: keep it out of the address bar.
    history.replaceState(null, '', location.pathname + location.search);

    var button = document.getElementById('use-address');
    var alert = document.getElementById('change-alert');

    function fail(message) {
      show('confirm');
      alert.textContent = message;
      alert.hidden = false;
      button.disabled = false;
    }

    button.addEventListener('click', function () {
      alert.hidden = true;
      button.disabled = true;
      show('working');
      post('/api/confirm-email-change', { token: token }).then(function (r) {
        if (r.status === 200) return show(r.body.alreadyConfirmed ? 'already' : 'done');
        if (r.status === 400) return show('expired');
        if (r.status === 409) return show('taken');
        if (r.status === 429) return fail(tooMany(r, 'change.tooMany'));
        fail(t('change.server'));
      }, function () {
        fail(t('change.unreachable'));
      });
    });

    show('confirm');
  }

  // Opening another emailed link in a tab that already shows this page only
  // changes the part after "#", which doesn't reload it. Start over for it, but
  // only for a new token: "#main" (the skip link) must not lose this one.
  window.addEventListener('hashchange', function () {
    var next = location.hash.slice(1);
    if (TOKEN_FORMAT.test(next) && next !== token) location.reload();
  });

  // The skip link moves focus to the content without touching the address, so
  // verify/'s token stays in it (and a reload still works).
  var skip = document.querySelector('.skip-link');
  var main = document.getElementById('main');
  if (skip && main) {
    skip.addEventListener('click', function (event) {
      event.preventDefault();
      main.focus();
    });
  }

  translate();

  if (!tokenLooksRight) {
    show('missing');
  } else if (page === 'verify') {
    var retries = document.querySelectorAll('[data-retry]');
    for (var i = 0; i < retries.length; i++) retries[i].addEventListener('click', verify);
    verify();
  } else if (page === 'reset') {
    reset();
  } else if (page === 'email-change') {
    emailChange();
  }
})();
