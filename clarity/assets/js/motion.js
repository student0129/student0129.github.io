/* Home page motion (site.css, section 16). Runs in <head>, before the first
   paint. Adds class "m" to <html> unless the visitor prefers reduced motion.
   When the page is opened (not reloaded or returned to) it adds "m-intro" for
   the hero's entrance, and "m-go" once the fonts are in. Where CSS
   scroll-driven animations are missing it also adds "m-js" and sets each
   paused animation's time from the scroll position, from the first frame on,
   reading the ranges from the CSS custom properties. On any error it removes
   its classes, leaving the static page. */
(function () {
  var root = document.documentElement;
  if (!window.matchMedia || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  // Without overflow-x: clip the moving pieces could widen the page: stay static.
  if (!window.CSS || !CSS.supports || !CSS.supports('overflow-x', 'clip')) return;

  // Ask for the first screen's fonts now, before the page is laid out.
  var fonts = document.fonts && document.fonts.load && window.Promise && Promise.all([
    '400 1em "Instrument Serif"', 'italic 400 1em "Instrument Serif"',
    '200 1em Inter', '300 1em Inter', '400 1em Inter', '500 1em Inter'
  ].map(function (f) { return document.fonts.load(f); }));

  function intro() {
    var p = window.performance, nav = p && p.getEntriesByType && p.getEntriesByType('navigation')[0];
    var type = nav ? nav.type : p && p.navigation ? ['navigate', 'reload', 'back_forward'][p.navigation.type] : 'navigate';
    if (type !== 'navigate') return;
    root.classList.add('m-intro');
    function go() { root.classList.add('m-go'); }
    setTimeout(go, 1200);
    if (fonts) fonts.then(go, go);
  }

  var native = CSS.supports('animation-timeline: view()') && CSS.supports('timeline-scope: --a');
  if (native) { root.classList.add('m'); intro(); return; }

  if (!document.getAnimations || !window.requestAnimationFrame) return;
  root.classList.add('m', 'm-js');
  function off() { root.classList.remove('m', 'm-js', 'm-intro', 'm-go'); }
  intro();

  var LEAD = 56;      // "exit" starts this many px before the element meets the masthead
  var items = [];
  var queued = false;
  var scrollMax = 0;

  function num(cs, name, fallback) {
    var v = parseFloat(cs.getPropertyValue(name));
    return isNaN(v) ? fallback : v;
  }
  // Position in the page, from layout: transforms (the animations themselves) don't move it.
  function pageTop(el) {
    var y = 0;
    while (el) { y += el.offsetTop; el = el.offsetParent; }
    return y;
  }
  // How far a sticky box travels down its container while it is stuck. A view
  // timeline runs from where such a box first shows to where it finally leaves,
  // so anything in it rests for as long as it is stuck. y is its unstuck top.
  function stickyTravel(box, y) {
    var c = box.parentElement;
    while (c && getComputedStyle(c).display === 'contents') c = c.parentElement;
    if (!c) return 0;
    var travel = pageTop(c) + c.offsetHeight - parseFloat(getComputedStyle(c).paddingBottom || 0) - box.offsetHeight - y;
    return travel > 0 ? travel : 0;
  }

  function collect() {
    // Measure with sticky boxes where they would lie unstuck.
    var boxes = [];
    Array.prototype.forEach.call(document.querySelectorAll('.home *'), function (el) {
      if (getComputedStyle(el).position === 'sticky') boxes.push(el);
    });
    boxes.forEach(function (b) { b.style.position = 'static'; });
    var rest = boxes.map(function (b) { return pageTop(b); });
    // The paused scroll-linked animations; not the hero's timed entrance.
    var list = document.getAnimations().filter(function (a) {
      return a.animationName && a.animationName !== 'm-rise' && a.animationName !== 'm-word' &&
        a.playState === 'paused' && a.effect && a.effect.target;
    });
    items = list.map(function (a) {
      var el = a.effect.target, cs = getComputedStyle(el);
      var name = cs.getPropertyValue('--m-src').trim();
      var src = (name && name !== 'self' && document.querySelector('[data-tl="' + name + '"]')) || el;
      var mode = cs.getPropertyValue('--m-mode').trim() || 'cover';
      var shift = mode === 'cover' ? num(cs, '--c', 0) * 4 + num(cs, '--k', 0) * 2.5 : 0;
      return {
        a: a, src: src, mode: mode,
        from: num(cs, '--m-a', 0) + shift,
        to: num(cs, '--m-b', 100) + shift,
        inset: num(getComputedStyle(src), '--m-top', 60),
        box: boxes.filter(function (b) { return b.contains(src); })[0] || null,
        y: pageTop(src), h: src.offsetHeight, travel: 0, last: -1
      };
    });
    boxes.forEach(function (b) { b.style.position = ''; });
    scrollMax = root.scrollHeight;
    items.forEach(function (it) {
      var i = boxes.indexOf(it.box);
      if (i >= 0) it.travel = stickyTravel(it.box, rest[i]);
    });
  }

  function update() {
    queued = false;
    var H = window.innerHeight, sy = window.pageYOffset;
    var max = scrollMax - H;
    for (var i = 0; i < items.length; i++) {
      var it = items[i], p;
      var top = it.y - sy;
      if (it.mode === 'page') {
        p = max > 0 ? sy / max : 0;
      } else if (it.mode === 'exit') {
        p = (it.inset + LEAD - top) / (it.h + LEAD);
      } else if (it.mode === 'entry') {
        p = ((H - top) / Math.min(it.h, H - it.inset) * 100 - it.from) / (it.to - it.from);
      } else {
        p = ((H - top) / (H - it.inset + it.h + it.travel) * 100 - it.from) / (it.to - it.from);
      }
      p = p < 0 ? 0 : p > 1 ? 1 : p;
      if (p !== it.last) { it.a.currentTime = p * 1000; it.last = p; }
    }
  }
  function queue() {
    if (!queued) { queued = true; requestAnimationFrame(guard(update)); }
  }
  function remeasure() { collect(); update(); }
  var resizing = false;
  function onResize() {
    if (!resizing) { resizing = true; requestAnimationFrame(guard(function () { resizing = false; remeasure(); })); }
  }
  function guard(fn) {
    return function () { try { fn(); } catch (e) { off(); } };
  }

  // Start as soon as the page is parsed, without waiting for deferred scripts.
  var started = false;
  function start() {
    if (started || document.readyState === 'loading') return;
    started = true;
    remeasure();
    window.addEventListener('scroll', queue, { passive: true });
    window.addEventListener('resize', onResize);
    window.addEventListener('load', guard(remeasure));
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(guard(remeasure));
  }
  document.addEventListener('readystatechange', guard(start));
  guard(start)();
  // While the page is still being parsed, set what has arrived so far before
  // each frame is painted, so the first frame already shows every piece where
  // the scroll position puts it.
  function early() {
    if (started) return;
    remeasure();
    requestAnimationFrame(guard(early));
  }
  requestAnimationFrame(guard(early));
})();
