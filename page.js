/* The story. Scrolling moves its clock, and the clock moves the sky, the camera and the words.
   Birds and the hawk live in real time, so nothing hangs in the air when the reader stops.
   One seat on the wire is one payment that today's limit still has room for. */
(function () {
  var $ = function (id) { return document.getElementById(id) }, root = document.documentElement;
  var reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var clamp = function (v, a, b) { return v < a ? a : v > b ? b : v };
  var lin = function (v, a, b) { return clamp((v - a) / (b - a), 0, 1) };
  var seg = function (v, a, b) { v = lin(v, a, b); return v * v * (3 - 2 * v) };

  // ---------- the clock: u goes from START to START + SPAN. Up to 40.3 one unit is one hour, then time slows down for the flight
  var START = 7.7, SPAN = 55.8, u = START, SLOW = [[40.3, 40.3], [50, 40.8], [53.2, 44.6], [57.3, 45.2], [62.3, 66.85], [63.5, 67.1]];
  function hourAt(u) {
    if (u <= SLOW[0][0]) return u;
    for (var i = 1; i < SLOW.length - 1 && u > SLOW[i][0]; i++);
    return SLOW[i - 1][1] + (SLOW[i][1] - SLOW[i - 1][1]) * lin(u, SLOW[i - 1][0], SLOW[i][0]);
  }
  // when each screen fades in and out
  var SCREENS = [
    ['hero', 0, 0, 8.8, 9.5], ['need', 10, 10.9, 14.6, 15.4], ['problem', 17.4, 17.9, 20.6, 21.3], ['solution', 23.7, 24.4, 26.9, 27.7], ['two', 23.7, 24.4, 26.9, 27.7], ['thief', 30.2, 30.9, 34.4, 35.1],
    ['charge', 37, 37.8, 40.1, 40.7], ['payment', 41.6, 42.1, 45.3, 45.8], ['check', 46, 46.5, 49.7, 50.2], ['rest', 52.6, 53.4, 56.3, 56.9], ['try', 62, 62.6, 99, 100]
  ].map(function (s) { return { el: $(s[0]), at: s.slice(1) } });

  // ---------- the scene. Words and a blurred picture of the meadow are there at once, the meadow itself follows in a moment
  var canvas = $('scene'), stage = $('stage'), track = document.querySelector('.track'), W, h, scene = null, ready = false;
  requestAnimationFrame(function () { setTimeout(function () {
    try { scene = makeScene(canvas, reduce); scene.prepare(function () { ready = true }) } catch (e) { scene = null; root.classList.add('flat') } // no graphics card: a still picture of the meadow
  }) });
  var name = [].map.call($('two').children, function (el) { return { el: el } });
  function size() { W = innerWidth; h = innerHeight; if (scene) scene.size(); name.forEach(function (n) { n.w = n.el.offsetWidth; n.h = n.el.offsetHeight }) }
  function trackMax() { return track.offsetHeight - innerHeight }
  function goTo(place) { u = place; jump = true; canvas.classList.remove('on'); scrollTo({ top: (place - START) / SPAN * trackMax(), behavior: 'instant' }) }
  addEventListener('resize', size); size(); document.fonts.ready.then(size);

  // ---------- birds
  var birds = [], day = 0, turn = 0, jump = true;
  for (var i = 0; i < 7; i++) birds.push({ i: i, leave: 8.6 + i * 1.3, room: i < 4, sent: false, coin: true, gone: false, f: 0 });
  function away(b) {
    if (day === 0) return b.sent || u > b.leave; // one payment after another, until the wire is empty
    if (day === 1) return !b.room; // as many as the limit allows
    return b.sent || b.i < 1 || b.i > 5; // the last evening
  }
  function flock(dt, t, seen) {
    var now = u < 24 ? 0 : u < 58 ? 1 : 2; if (now !== day) { day = now; birds.forEach(function (b) { b.sent = false }) }
    birds.forEach(function (b) {
      var want = away(b), flying = b.f > 0 && b.f < 1;
      if (jump || reduce) { b.gone = want; b.f = want ? 1 : 0 }
      else {
        if (want !== b.gone && !seen) { if (!flying) { b.gone = want; b.f = want ? 1 : 0 } } // the camera is at the keys
        else if (want !== b.gone && (flying || t > turn)) { if (!flying) turn = t + .45; b.gone = want; if (want) b.coin = day !== 1 || b.sent; if (day === 1) b.sent = false } // they take turns
        b.f = clamp(b.f + (b.gone ? dt : -dt) / 2.8, 0, 1);
      }
      // the camera follows the first one, the scene draws that flight itself
      if (!b.i && u > 40.4 && u < 58) { b.gone = u > 40.8; b.f = b.gone ? 1 : 0 }
    });
    canvas.dataset.birds = birds.filter(function (b) { return !away(b) }).length;
  }

  // ---------- the hawk: comes when the thief is mentioned, stays in the air with the small key, leaves when the reader goes on
  var hawk = 0, HOVER = .74;
  function hunt(dt) {
    var to = u < 28.9 || u > 58 ? 0 : u < 34.5 ? HOVER : 1; if (jump || reduce) { hawk = to === HOVER ? .56 : to; return 1 }
    var rate = to === 1 ? .20 : to === 0 || hawk > HOVER ? .26 : hawk < .5 ? .125 : .012, way = to < hawk ? -1 : 1; hawk = way > 0 ? Math.min(to, hawk + rate * dt) : Math.max(to, hawk - rate * dt); return way;
  }

  // ---------- controls
  function limit() { var n = birds.filter(function (b) { return b.room }).length; $('room').textContent = n ? 'Room for ' + n + ' payment' + (n > 1 ? 's' : '') : 'No more payments'; $('less').disabled = !n; $('more').disabled = n > 6 }
  $('less').onclick = function () { for (var i = 6; i >= 0; i--) if (birds[i].room) { birds[i].room = false; break } limit() };
  $('more').onclick = function () { for (var i = 0; i < 7; i++) if (!birds[i].room) { birds[i].room = true; break } limit() }; limit();
  document.querySelectorAll('[data-to]').forEach(function (a) { a.addEventListener('click', function (e) { e.preventDefault(); goTo(+a.getAttribute('data-to')) }) });
  // a tap sends a bird off with a payment, the sun can be dragged across the sky
  var drag = null, mouse = 0;
  function birdAt(e) { return ready && birds.find(function (b) { if (b.gone || b.f > .02) return false; var q = scene.screen(b.i); return Math.hypot(e.clientX - q.x, e.clientY - q.y) < Math.max(26, q.r) }) }
  canvas.addEventListener('pointerdown', function (e) {
    if (!ready) return; var s = scene.sun(hourAt(u)); if (Math.hypot(e.clientX - s.x, e.clientY - s.y) < 80) { drag = { x: e.clientX, y: scrollY }; canvas.setPointerCapture(e.pointerId); return }
    var b = birdAt(e); if (b) { b.sent = true; if (day === 1) { b.room = false; limit() } }
  });
  addEventListener('pointermove', function (e) {
    mouse = e.clientX / W - .5; if (e.target === canvas && e.pointerType === 'mouse') canvas.style.cursor = birdAt(e) ? 'pointer' : '';
    if (drag) scrollTo({ top: drag.y + (drag.x - e.clientX) / (W * .18) * 12 / SPAN * trackMax(), behavior: 'instant' });
  });
  addEventListener('pointerup', function () { drag = null }); addEventListener('pointercancel', function () { drag = null });

  // ---------- each frame
  var slid = -1, last = performance.now();
  function colours(hour) {
    var alt = Math.sin((hour - 6) / 12 * Math.PI), night = 1 - seg(alt, -.3, .12), clock = hour % 24, dark = ready && (clock > 16.9 || clock < 7.1);
    root.style.setProperty('--ink', ready && (night > .24 || clock > 17.35 || clock < 6.6) ? '#fff' : '#0d2242'); root.style.setProperty('--top', dark ? '#fff' : '#0d2242'); root.style.setProperty('--inv', dark ? '#0d2242' : '#fff');
  }
  // the names of the two keys stand next to the keys, on a narrow screen under them and never closer than 20 px to each other
  function names() {
    var yours = scene.key(0), agents = scene.key(1), a = name[0], b = name[1], x, y;
    if (W < 1.15 * h) {
      x = [yours.x - a.w / 2, agents.x - b.w / 2]; y = yours.low + 14;
      var close = Math.max(0, x[0] + a.w + 20 - x[1]) / 2; x[0] -= close; x[1] += close;
    } else { x = [yours.x - yours.half - 34 - a.w, agents.x + agents.half + 34]; y = agents.mid - a.h / 2 }
    name.forEach(function (n, i) { n.el.style.transform = 'translate(' + x[i].toFixed(1) + 'px,' + y.toFixed(1) + 'px)' });
  }
  // A slow computer gets fewer pixels, less grass and smaller shadows after a second and a half of slow frames.
  // If that does not help, something else limits the frame rate, such as a battery saver, and the last step is taken back.
  var pace = { level: 0, n: -10, sum: 0, before: 0, done: false };
  function keepUp(d) {
    if (pace.done || d > 1 || ++pace.n < 1) return; pace.sum += d; if (pace.sum < 1.5) return;
    var mean = pace.sum / pace.n; pace.n = pace.sum = 0;
    if (mean > pace.before * .9 && pace.before) { pace.done = true; scene.level(--pace.level); return }
    pace.before = 0; if (mean > .027 && pace.level < 2) { pace.before = mean; pace.n = -3; scene.level(++pace.level) }
  }
  function frame(now) {
    var real = (now - last) / 1000, dt = Math.min(.05, real), t = now / 1000, to = START + clamp(scrollY / trackMax(), 0, 1) * SPAN; last = now;
    u = reduce ? to : u + (to - u) * (1 - Math.exp(-4 * dt)); var hour = hourAt(u), over = Math.max(0, scrollY - trackMax()), pan = lin(u, 21.4, 24) * (1 - lin(u, 35, 37.5)), way;
    if (over !== slid) { slid = over; stage.style.transform = over ? 'translateY(' + -over + 'px)' : 'none' } // the footer pushes the stage up
    colours(hour); flock(dt, t, pan < .9); way = hunt(dt);
    if (ready) {
      keepUp(real);
      scene.draw({ hour: hour, mx: mouse, birds: birds, pan: pan, hawk: hawk, back: way < 0, follow: (u - 40.8) / 9.8, barn: seg(u, 50.3, 53.4) * (1 - seg(u, 57, 59.9)), turn: seg(u, 52.4, 53.1) * (1 - seg(u, 58, 58.6)), open: seg(u, 53, 54.8) * (1 - seg(u, 56.8, 58.2)), up: 0, tags: 0 }, t, dt);
      names(); canvas.classList.add('on');
    }
    SCREENS.forEach(function (s, i) { var a = s.at, o = (i ? seg(u, a[0], a[1]) : 1) * (1 - seg(u, a[2], a[3])); s.el.style.opacity = o; s.el.style.visibility = o < .01 ? 'hidden' : 'visible'; s.el.style.transform = 'translate(0,' + (reduce ? 0 : (1 - o) * 24) + 'px)' });
    jump = false; requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
