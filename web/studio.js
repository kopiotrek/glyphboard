// SPDX-License-Identifier: GPL-2.0-or-later
// The animation panel: picture, text or painted frames + motion, live preview on the drawn keyboard,
// library, and the local mirror of what the keyboard plays. Nothing here reaches the keyboard before
// "save" or "play on keyboard".

import * as A from './anim.js';
import { isHex } from './grid.js';

const MAX_FILE = 30e6, MAX_PIXELS = 80e6, MAX_SOURCE = 150 * 1024, MAX_SOURCE_FRAMES = 100;
const KINDS = { library: 'library', picture: 'picture', text: 'text', frames: 'painted frames' };
const FITS = { cover: 'fill', contain: 'whole picture', stretch: 'stretch' };

export function createStudio(app) {
  const { h, $, G, store, slider, toggle, pressed, setText, shown, say } = app;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let view = 'library'; // what the panel shows: library | edit
  let R = null; // the animation being edited, see open()
  let peek = null; // {name, film}: preview started from the library
  let ui = {}; // widgets of the open panel
  let loading = 0; // newest picture load; older ones are dropped
  const mirror = { on: !calm, name: null, rev: null, film: null, failed: null };

  /* ---------- clock: one timer, and only while something moves on this page ---------- */

  const clock = { film: null, i: 0, start: 0, timer: 0, playing: false };
  function tick() {
    const { film } = clock, n = Math.floor((performance.now() - clock.start) / 1000 * film.fps);
    clock.i = n % film.frames.length;
    app.drawFilm(film.frames[clock.i]);
    markStrip();
    clock.timer = setTimeout(tick, Math.max(4, Math.ceil(clock.start + (n + 1) * 1000 / film.fps - performance.now()) + 1)); // timers may fire a little early
  }
  function halt() { clearTimeout(clock.timer); clock.timer = 0; }
  /** Make the clock follow whatever should be visible now, keeping the place in the loop. */
  function sync() {
    const edit = editing(), open = app.panel() === 'anim';
    let film = null, play = false;
    if (edit) { film = R.film; play = R.playing; if (edit === 'frames' && !play) film = null; }
    else if (open && peek) { film = peek.film; play = true; }
    else if (store.S?.mode === 'anim') { film = mirror.film; play = mirror.on && !!store.snap.anim?.playing; }
    const fps = film && film === mirror.film ? store.snap.anim?.fps || film.fps : film?.fps;
    if (film && film === mirror.film && film.fps !== fps) { clock.film = mirror.film = film = { ...film, fps }; clock.i %= film.frames.length; clock.start = 0; }
    if (film !== clock.film) {
      const at = clock.film && film ? clock.i / clock.film.frames.length : 0;
      Object.assign(clock, { film, i: film ? Math.floor(at * film.frames.length) : 0, start: 0 });
    }
    play = play && film && film.frames.length > 1 && !document.hidden;
    if (play && (!clock.timer || !clock.start)) {
      halt();
      clock.start = performance.now() - clock.i * 1000 / film.fps;
      clock.timer = setTimeout(tick, 1000 / film.fps);
    } else if (!play) { halt(); clock.start = 0; }
  }
  document.addEventListener('visibilitychange', sync);

  /* ---------- what the rest of the page asks ---------- */

  const editing = () => (app.panel() === 'anim' && view === 'edit' && R ? R.recipe.kind : null);
  const frame = () => (editing() === 'frames' && !R.playing ? R.frames[R.sel] : null);
  const showing = () => !!editing() || (app.panel() === 'anim' && !!peek);
  const film = () => { sync(); return clock.film && !frame() ? clock.film.frames[clock.i] : null; };

  function note(bright) {
    if (peek && !editing()) return [[bright(peek.name)], ['Preview: not on the keyboard.']];
    const kind = R.recipe.kind, state = [bright('preview'), ' - not on the keyboard yet'];
    if (kind === 'frames') return R.playing ? [state, ['Space stops it so that you can paint.']]
      : [[bright(`frame ${R.sel + 1} of ${R.frames.length}`)], ['Paint it here with all tools. Space plays.']];
    if (kind === 'picture') return R.pics.length ? [state, ['Drag to move the picture, wheel to zoom.']] : [[bright('drop a picture here')], ['or paste one, or choose a file below']];
    return [state, ['Space stops and starts it.']];
  }
  function pauseReason() {
    const a = store.snap?.anim, why = { idle: 'Paused while you are away.', locked: 'Paused: the screen is locked.', dark: 'Paused: the lights are off.' };
    return a?.paused ? why[a.paused] || `Paused: ${a.paused}` : '';
  }

  /* ---------- the keyboard's own animation ---------- */

  async function fetchFilm(name) {
    const obj = await store.api('GET', '/api/anim/' + encodeURIComponent(name));
    if (!Array.isArray(obj?.frames) || !obj.frames.length || !Array.isArray(obj.keys)) throw new Error(`"${name}" is damaged. It can only be deleted.`);
    return { obj, film: { fps: obj.fps, frames: A.readAnimation(app.grid(), obj) } };
  }
  function onState() {
    const { mode, animation } = store.S, name = animation?.name, rev = store.snap.animations?.[name]?.rev;
    if (mode === 'anim' && name && rev !== undefined && app.grid() && mirror.rev !== name + rev && mirror.failed !== name + rev) {
      const want = mirror.failed = name + rev; // also keeps a second request from starting
      fetchFilm(name).then(({ film }) => {
        if (mirror.failed !== want) return;
        Object.assign(mirror, { name, rev: want, film, failed: null });
        sync();
        app.render();
      }, e => say(e.message));
    }
    if (mirror.name !== name) mirror.film = null;
    if (mode !== 'anim' || !name) { mirror.film = mirror.rev = mirror.failed = null; }
    sync();
  }

  const bar = { sig: null };
  function renderBar() {
    if ($('animbar').hidden) return;
    if (!bar.speed) {
      bar.list = h('div', { class: 'group', role: 'group', ariaLabel: 'Animations' });
      bar.speed = slider('speed', 1, A.MAX_FPS, 25, v => store.set([['animation.fps', v]]), v => `${v} frames/s`);
      bar.info = h('span', { class: 'dim' });
      bar.mirror = toggle('show it here too', () => { mirror.on = !mirror.on; sync(); app.render(); });
      $('animbar').append(h('div', { class: 'line' }, bar.list), h('div', { class: 'line' }, bar.speed.el, bar.mirror.el, bar.info));
    }
    const { animation } = store.S, list = store.snap.animations || {}, sig = JSON.stringify(Object.keys(list));
    if (sig !== bar.sig) {
      bar.sig = sig;
      bar.list.replaceChildren(...Object.keys(list).map(n => h('button', { onclick: () => playSaved(n) }, n)),
        h('button', { class: 'act', onclick: () => { if (app.panel() !== 'anim') app.openPanel('anim'); } }, 'make one'));
    }
    for (const b of bar.list.children) if (!b.classList.contains('act')) pressed(b, b.textContent === animation?.name);
    bar.speed.set(animation?.fps || 12);
    bar.mirror.set(mirror.on);
    const meta = list[animation?.name], fps = store.snap.anim?.fps || animation?.fps;
    const capped = app.power().on_battery && animation?.fps > A.BATTERY_FPS ? `on battery at most ${A.BATTERY_FPS} frames/s` : '';
    setText(bar.info, [meta && meta.frames > 1 ? `one loop ${seconds(meta.frames / fps)}` : '', capped].filter(Boolean).join('   '));
  }
  async function playSaved(name) {
    try { await store.call('POST', `/api/anim/${encodeURIComponent(name)}/play`); say(''); } catch (e) { say(e.message); }
  }

  /* ---------- editing ---------- */

  const seconds = s => `${+s.toFixed(s < 10 ? 1 : 0)} s`;

  /** Start editing a recipe. saved = the name it is stored under, if any. */
  function open(recipe, { name = '', saved = null } = {}) {
    stopPeek();
    loading++;
    R = { recipe, name, saved, dirty: !saved, playing: !calm, film: null, pics: [], steps: [{ hold: 1, fade: 0 }], source: null, frames: [], sel: 0, undo: [], redo: [], stroke: false, hint: '' };
    if (recipe.kind === 'frames') {
      R.frames = A.unpackFrames(app.grid(), recipe.frames);
      if (!R.frames.length) R.frames.push({ colors: { ...store.S.colors }, hold: 0.5, fade: 0 });
      R.playing = false;
    }
    view = 'edit';
    build();
    if (recipe.kind === 'picture' && recipe.pic) loadSource();
    else changed(false);
  }
  /** Asks once before unsaved work is dropped. */
  function guard(fn) {
    if (view === 'edit' && R?.dirty && R.touched && guard.asked !== R) {
      guard.asked = R;
      return say('This animation is not saved. Click again to leave it.');
    }
    guard.asked = null;
    fn();
  }

  const exact = new WeakMap(); // colours of a painted frame -> {bytes, pic}
  function painted(f) {
    let e = exact.get(f.colors);
    if (!e) { const bytes = A.paintingToBytes(app.grid(), f); exact.set(f.colors, e = { bytes, pic: A.picFromBytes(app.grid(), bytes) }); }
    return e;
  }
  function scene(recipe = R.recipe) {
    const grid = app.grid();
    if (recipe.kind === 'frames') {
      const list = R.frames.map(painted);
      return A.makeScene(grid, recipe, list.map(e => e.pic), R.frames, list.map(e => e.bytes));
    }
    if (recipe.kind === 'text') {
      const t = A.textPixels(recipe.text);
      return A.makeScene(grid, recipe, [A.makePic(t.w, t.h, t.rgba, false)]);
    }
    return R.pics.length ? A.makeScene(grid, recipe, R.pics, R.steps) : null;
  }

  let frameRequest = 0;
  function changed(touch = true) {
    if (touch) { R.dirty = R.touched = true; guard.asked = null; }
    if (!frameRequest) frameRequest = requestAnimationFrame(() => { frameRequest = 0; if (R) { recompile(); app.render(); } });
  }
  function recompile() {
    const s = scene();
    R.film = s && A.compile(s, R.recipe.fps);
    sync();
  }
  /** The recipe in the form that is stored. */
  function finalRecipe() {
    const r = structuredClone(R.recipe);
    if (r.kind === 'frames') r.frames = A.packFrames(app.grid(), R.frames);
    return r;
  }

  /* painted frames: every change keeps the old list, colours are never modified in place */
  const snapshot = () => ({ frames: R.frames.map(f => ({ ...f })), sel: R.sel });
  function keep() { R.undo.push(snapshot()); if (R.undo.length > 200) R.undo.shift(); R.redo = []; }
  function paint(changes) {
    if (!changes.length) return;
    if (!R.stroke) { keep(); R.stroke = true; }
    const colors = { ...R.frames[R.sel].colors };
    for (const [id, c] of changes) { if (c) colors[id] = c; else delete colors[id]; }
    R.frames[R.sel].colors = colors;
    R.dirty = R.touched = true;
    app.render(); // the film is compiled when the stroke ends
  }
  function commit() { if (R.stroke) { R.stroke = false; changed(); } }
  function travel(back) {
    R.stroke = false;
    const from = back ? R.undo : R.redo, to = back ? R.redo : R.undo, s = from.pop();
    if (!s) return say(back ? 'Nothing to undo.' : 'Nothing to redo.');
    to.push(snapshot());
    R.frames = s.frames;
    R.sel = Math.min(s.sel, s.frames.length - 1);
    changed();
  }
  function frames(fn) { R.stroke = false; keep(); fn(); R.sel = Math.max(0, Math.min(R.sel, R.frames.length - 1)); changed(); app.renderTools(); }
  function addFrame(colors) {
    if (R.frames.length >= A.MAX_PAINTED) return say(`${A.MAX_PAINTED} painted frames is the limit.`);
    const now = R.frames[R.sel];
    frames(() => R.frames.splice(++R.sel, 0, { colors, hold: now.hold, fade: now.fade }));
  }

  /* ---------- pictures: decoded here in the browser, never sent as a file ---------- */

  const bytesToUrl = (bytes, type) => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return `data:${type};base64,${btoa(s)}`;
  };
  async function urlToImage(url) { // an <img> runs no scripts and loads nothing from outside, also for SVG
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  }
  function canvas(w, ht) {
    const c = h('canvas', { width: w, height: ht });
    return { c, x: c.getContext('2d', { willReadFrequently: true }) };
  }
  /** Any drawable -> RGBA at most `area` pixels large. */
  function pixels(img, w, ht, area) {
    const k = Math.min(1, 2048 / Math.max(w, ht)), a = Math.max(1, Math.round(w * k)), b = Math.max(1, Math.round(ht * k));
    const { x } = canvas(a, b);
    x.imageSmoothingQuality = 'high';
    x.drawImage(img, 0, 0, a, b);
    const s = Math.min(1, Math.sqrt(area / (a * b)));
    return A.shrink(a, b, x.getImageData(0, 0, a, b).data, Math.max(1, Math.round(a * s)), Math.max(1, Math.round(b * s)));
  }

  /** File -> {frames: [rgba], times: [s], hint}. */
  async function decodeFile(file) {
    if (file.size > MAX_FILE) throw new Error('That file is over 30 MB.');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const head = new TextDecoder().decode(bytes.subarray(0, 1000));
    if (file.type === 'image/svg+xml' || /<svg[\s>]/i.test(head)) {
      if (bytes.length > 3e6) throw new Error('That SVG is over 3 MB.');
      const img = await urlToImage(bytesToUrl(bytes, 'image/svg+xml')).catch(() => { throw new Error('The browser cannot draw that SVG.'); });
      const w = img.naturalWidth || 300, ht = img.naturalHeight || 150, k = Math.sqrt(400000 / (w * ht)); // vectors: draw them large enough
      return { frames: [pixels(img, w * k, ht * k, 100000)], times: [1] };
    }
    const size = A.imageSize(bytes);
    if (size && size.w * size.h > MAX_PIXELS) throw new Error(`That picture is ${size.w}x${size.h}: too large to open here.`);
    const type = { G: 'image/gif', R: 'image/webp' }[String.fromCharCode(bytes[0])];
    let hint = '';
    if (type && size && 'ImageDecoder' in window) {
      const d = new ImageDecoder({ data: bytes, type });
      try {
        await Promise.all([d.tracks.ready, d.completed]);
        const n = d.tracks.selectedTrack?.frameCount || 1;
        if (n > 1) {
          const every = Math.ceil(n / MAX_SOURCE_FRAMES), out = { frames: [], times: [], hint: every > 1 ? `Every ${every}th of ${n} pictures is used.` : '' };
          const area = Math.min(20000, 900000 / Math.ceil(n / every));
          for (let i = 0; i < n; i++) {
            const { image } = await d.decode({ frameIndex: i });
            const t = Math.max(0.02, (image.duration || 1e5) / 1e6);
            if (i % every) out.times[out.times.length - 1] += t;
            else { out.frames.push(pixels(image, image.displayWidth, image.displayHeight, area)); out.times.push(t); }
            image.close();
          }
          return out;
        }
      } finally { d.close(); }
    } else if (type === 'image/gif') hint = 'If this GIF moves: this browser can only read its first picture.';
    const img = await createImageBitmap(new Blob([bytes], { type: file.type }), { imageOrientation: 'from-image' })
      .catch(() => { throw new Error('That is not a picture this browser can open.'); });
    const px = pixels(img, img.width, img.height, 100000);
    img.close();
    return { frames: [px], times: [1], hint };
  }

  /** All source frames side by side in one compressed picture, small enough for the recipe. */
  function pack({ frames: list, times }) {
    for (let k = 1; ; k *= 0.8) {
      const w = Math.max(1, Math.round(list[0].w * k)), ht = Math.max(1, Math.round(list[0].h * k));
      const across = Math.max(1, Math.min(list.length, Math.floor(4096 / w))), { c, x } = canvas(across * w, Math.ceil(list.length / across) * ht);
      list.forEach((f, i) => {
        const s = A.shrink(f.w, f.h, f.rgba, w, ht);
        x.putImageData(new ImageData(s.rgba, s.w, s.h), (i % across) * w, Math.floor(i / across) * ht);
      });
      let src = c.toDataURL('image/png');
      if (src.length > 60000) { const lossy = c.toDataURL('image/webp', 0.9); if (lossy.length < src.length) src = lossy; }
      if (src.length <= MAX_SOURCE || w * ht < 64) return { src, times, across };
    }
  }

  function receive(file) {
    if (!file) return;
    const start = () => {
      const base = (file.name || '').replace(/\.[^.]*$/, '').replace(/\//g, '-').slice(0, 60), name = base === 'image' ? '' : base; // pasted pictures are all called "image"
      if (editing() !== 'picture') {
        if (app.panel() !== 'anim') app.openPanel('anim');
        open(A.newRecipe('picture'), { name });
      } else if (!R.saved && (!R.name || R.autoName === R.name)) ui.name.value = R.name = name;
      R.autoName = name;
      say('Reading the picture...');
      const mine = ++loading;
      decodeFile(file).then(d => {
        if (mine !== loading || editing() !== 'picture') return;
        R.recipe.pic = pack(d);
        R.recipe.view.pan = [0, 0];
        R.recipe.view.zoom = 1;
        R.hint = d.hint || '';
        say('');
        R.dirty = R.touched = true;
        return loadSource();
      }).catch(e => { if (mine === loading) say(e.message); });
    };
    if (editing() === 'picture') start(); else guard(start);
  }

  async function loadSource() {
    const mine = ++loading, target = R, p = R.recipe.pic;
    try {
      let list, times = [1];
      if (p.gen) list = [A.generate(p.gen)];
      else {
        const img = await urlToImage(p.src), n = p.times.length, side = split(img.naturalWidth, img.naturalHeight, n, p);
        const { x } = canvas(img.naturalWidth, img.naturalHeight);
        x.drawImage(img, 0, 0);
        list = Array.from({ length: n }, (_, i) => ({
          w: side.w, h: side.h, rgba: x.getImageData((i % side.across) * side.w, Math.floor(i / side.across) * side.h, side.w, side.h).data,
        }));
        times = p.times;
      }
      if (mine !== loading || R !== target) return;
      R.pics = list.map(f => A.makePic(f.w, f.h, f.rgba));
      R.steps = times.map(t => ({ hold: t, fade: 0 }));
      const { c, x } = canvas(list[0].w, list[0].h);
      x.putImageData(new ImageData(list[0].rgba, list[0].w, list[0].h), 0, 0);
      R.source = c;
      changed(false);
    } catch { say('The picture of this animation cannot be opened.'); }
  }
  const split = (W, H, n, p) => { // tile size in the packed picture
    const across = Math.max(1, Math.min(n, p.across || n)), down = Math.ceil(n / across);
    return { across, w: Math.floor(W / across), h: Math.floor(H / down) };
  };

  addEventListener('paste', e => {
    const f = [...(e.clipboardData?.files || [])].find(x => x.type.startsWith('image/'));
    if (f && store.S) { e.preventDefault(); receive(f); }
  });
  const carries = e => [...(e.dataTransfer?.types || [])].includes('Files');
  addEventListener('dragover', e => { if (carries(e)) { e.preventDefault(); document.body.classList.add('drop'); } });
  addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('drop'); });
  addEventListener('drop', e => {
    document.body.classList.remove('drop');
    if (!carries(e)) return;
    e.preventDefault();
    if (store.S) receive(e.dataTransfer.files[0]);
  });

  /* moving the picture: on the drawn keyboard or on the small map */
  function dragPan(e, el, unit) {
    let [px, py] = [e.clientX, e.clientY];
    el.setPointerCapture(e.pointerId);
    const move = m => {
      const v = R?.recipe.view;
      if (!v) return;
      v.pan = [v.pan[0] + (m.clientX - px) / unit[0], v.pan[1] + (m.clientY - py) / unit[1]];
      [px, py] = [m.clientX, m.clientY];
      changed();
    };
    const end = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end); };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }
  function grab(e) { if (editing() === 'picture' && R.pics.length) { const [cw, lh] = app.cell(); dragPan(e, $('board'), [cw * 5, lh * 3]); } }
  function wheel(e) {
    if (editing() !== 'picture' || !R.pics.length || e.ctrlKey) return;
    e.preventDefault();
    const v = R.recipe.view, k = Math.exp(-e.deltaY * 0.0015), z = Math.max(0.2, Math.min(8, v.zoom * k));
    v.pan = v.pan.map(p => p * z / v.zoom);
    v.zoom = z;
    changed();
  }
  $('board').addEventListener('wheel', wheel, { passive: false });

  /* ---------- panel ---------- */

  function panel() {
    ui = { root: h('div', { class: 'studio' }) };
    if (view === 'edit' && R) build(); else { view = 'library'; buildLibrary(); }
    return [ui.root];
  }
  function tabs() {
    return h('div', { class: 'group' }, Object.entries(KINDS).map(([id, label]) => {
      const on = view === 'edit' ? R.recipe.kind === id : id === 'library';
      return h('button', { ariaPressed: String(on), onclick: () => { if (!on) go(id); } }, id === 'library' ? label : `+ ${label}`);
    }));
  }
  const go = id => guard(() => { if (id === 'library') { view = 'library'; loading++; buildLibrary(); refit(); } else open(A.newRecipe(id)); });
  function refit() { sync(); app.render(); app.fit(); app.renderTools(); }

  /** A row of buttons of which one is on. */
  function choice(label, options, get, set, cls = 'group') {
    const bs = Object.entries(options).map(([id, text]) => { const b = h('button', { onclick: () => { set(id); changed(); } }, text); b.dataset.id = id; return b; });
    return { el: h('div', { class: cls, role: 'group', ariaLabel: label }, bs), sync() { for (const b of bs) pressed(b, b.dataset.id === get()); } };
  }
  function control(label, min, max, width, get, set, text) {
    const s = slider(label, min, max, width, v => { set(v); changed(); }, text);
    return { el: s.el, sync() { s.set(get()); } };
  }
  function check(label, get, set) {
    const t = toggle(label, () => { set(!get()); changed(); });
    return { el: t.el, sync() { t.set(get()); } };
  }
  function well(label, get, set) {
    const w = app.colorWell(label, c => { if (isHex(c)) { set(c); changed(); } });
    return { el: w.el, sync() { w.set(get()); } };
  }
  const part = (title, ...kids) => h('div', { class: 'part' }, title && h('div', { class: 'dim' }, title), kids);

  function build() {
    if (!ui.root) return;
    ui = { root: ui.root };
    const r = R.recipe, { motion: m, view: v, adj: a } = r;
    const W = []; // controls that show a value
    const add = c => { W.push(c); return c.el; };
    ui.all = W;
    ui.play = h('button', { class: 'act', title: 'Space', onclick: toggleplay });
    ui.info = h('div', { class: 'dim', role: 'status' });
    ui.warn = h('div', { class: 'note' });
    ui.name = h('input', { class: 'field', maxLength: 60, placeholder: 'name', value: R.name, spellcheck: false, ariaLabel: 'Name of this animation', oninput: () => { R.name = ui.name.value; R.sure = ''; } });
    ui.loop = control('one loop', 0, A.LOOPS.length - 1, 18, () => nearest(m.loop), i => { m.loop = A.LOOPS[i]; }, i => seconds(A.LOOPS[i]));
    ui.gap = control('gap', 0, 24, 12, () => Math.round(m.gap), n => { m.gap = n; }, n => `${n} keys`);
    const motion = part('motion', add(choice('Motion', A.MOTIONS, () => m.type, t => { m.type = t; }, 'motions')));
    const time = part('time', add(ui.loop), add(ui.gap),
      add(control('frames/s', 1, A.MAX_FPS, 12, () => r.fps, n => { r.fps = n; })), add(check('backwards', () => m.reverse, b => { m.reverse = b; })), ui.info, ui.warn);
    const out = h('div', { class: 'group push' }, ui.play, h('button', { class: 'act', onclick: usePainting }, 'use as painting'), h('span', {}, ' '), ui.name,
      h('button', { class: 'act', onclick: () => save(false) }, 'save'), h('button', { class: 'act', onclick: () => save(true) }, 'play on keyboard'));
    let top = null, first = [];

    if (r.kind === 'picture') {
      const file = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: () => { receive(file.files[0]); file.value = ''; } });
      ui.map = h('canvas', { class: 'place', width: 270, height: 110, ariaLabel: 'Position of the picture' });
      ui.map.addEventListener('pointerdown', e => { if (R.pics.length && e.button === 0) dragPan(e, ui.map, [MAP, MAP]); });
      ui.map.addEventListener('wheel', wheel, { passive: false });
      ui.hint = h('div', { class: 'dim' });
      const pct = n => `${n}%`;
      first = [part(null, h('div', { class: 'group' }, h('button', { class: 'act', onclick: () => file.click() }, 'choose picture'), file, h('span', { class: 'dim' }, '  or drop, or paste')),
        ui.map, add(choice('Fit', FITS, () => v.fit, f => { v.fit = f; v.pan = [0, 0]; v.zoom = 1; })), ui.hint),
      part('colours',
        add(control('brightness', 0, 250, 12, () => a.brightness, n => { a.brightness = n; }, pct)), add(control('contrast', 0, 250, 12, () => a.contrast, n => { a.contrast = n; }, pct)),
        add(control('saturation', 0, 250, 12, () => a.saturation, n => { a.saturation = n; }, pct)), add(control('hue', -180, 180, 12, () => a.hue, n => { a.hue = n; })),
        add(control('off below', 0, 60, 12, () => a.black, n => { a.black = n; }, pct)))];
    } else if (r.kind === 'text') {
      const t = r.text, box = h('input', { class: 'field', maxLength: 200, value: t.s, ariaLabel: 'Text', oninput: () => { t.s = box.value; m.loop = A.readableLoop(r); changed(); } });
      ui.second = well('Second text colour', () => t.color2, c => { t.color2 = c; });
      ui.backwell = well('Background colour', () => t.back || '#000000', c => { t.back = c; });
      first = [part('text', box,
        add(choice('Text colour', { one: 'one colour', two: 'two colours', rainbow: 'rainbow' }, () => t.paint, p => { t.paint = p; })),
        h('div', { class: 'group' }, ui.firstwell = add(well('Text colour', () => t.color, c => { t.color = c; })), h('span', {}, ' '), add(ui.second)),
        h('div', { class: 'group' }, add(check('background', () => !!t.back, b => { t.back = b ? '#100030' : null; })), add(ui.backwell)))];
      ui.box = box;
    } else {
      ui.strip = h('div', { class: 'strip', role: 'group', ariaLabel: 'Frames' });
      ui.stripSig = null;
      const f = () => R.frames[R.sel], tenth = n => seconds(n / 10);
      const move = d => { const j = R.sel + d; if (j >= 0 && j < R.frames.length) frames(() => { const [x] = R.frames.splice(R.sel, 1); R.frames.splice(j, 0, x); R.sel = j; }); };
      top = ui.strip;
      first = [part('frame',
        h('div', { class: 'group' }, h('button', { title: 'A copy after this frame', onclick: () => addFrame(f().colors) }, 'duplicate'), h('button', { onclick: () => addFrame({}) }, 'add empty'),
          h('button', { title: 'What is painted on the keyboard now', onclick: () => addFrame({ ...store.S.colors }) }, 'add keyboard painting')),
        h('div', { class: 'group' }, h('button', { onclick: () => move(-1) }, 'move left'), h('button', { onclick: () => move(1) }, 'move right'),
          h('button', { onclick: () => (R.frames.length > 1 ? frames(() => R.frames.splice(R.sel, 1)) : say('The last frame stays.')) }, 'delete')),
        add(control('stays', 1, 50, 16, () => Math.round(f().hold * 10), n => { f().hold = n / 10; }, tenth)),
        add(control('fades over', 0, 30, 16, () => Math.round(f().fade * 10), n => { f().fade = n / 10; }, n => (n ? tenth(n) : 'cut'))),
        h('button', { onclick: () => frames(() => { const { hold, fade } = f(); for (const x of R.frames) Object.assign(x, { hold, fade }); }) }, 'same times for all frames'))];
    }
    ui.root.replaceChildren(h('div', { class: 'line' }, tabs(), out), ...(top ? [top] : []), h('div', { class: 'cols' }, first, motion, time));
    refit();
  }
  const nearest = s => A.LOOPS.reduce((b, x, i) => (Math.abs(x - s) < Math.abs(A.LOOPS[b] - s) ? i : b), 0);

  function renderPanel() {
    if (view === 'library') return renderLibrary();
    if (!ui.all) return;
    const { recipe: r, film: f } = R, { type } = r.motion;
    ui.all.forEach(c => c.sync());
    setText(ui.play, R.playing ? 'stop' : 'play');
    ui.play.disabled = !f || f.frames.length < 2;
    ui.loop.el.hidden = type === 'still';
    ui.gap.el.hidden = !['left', 'right', 'up', 'down'].includes(type);
    if (!f) { setText(ui.info, ''); setText(ui.warn, ''); } else {
      const size = r.kind === 'picture' ? r.pic?.src?.length || 100 : r.kind === 'frames' ? R.frames.length * 440 : 300;
      setText(ui.info, f.count === 1 ? 'one still frame' : `${f.count} of ${A.MAX_FRAMES} frames, ${seconds(f.seconds)}; source ${Math.ceil(size / 1024)} of 200 KiB`);
      setText(ui.warn, f.lowered ? `${r.fps} frames/s would be too many: using ${f.fps}.` : '');
    }
    if (ui.map) { setText(ui.hint, R.hint); drawMap(); }
    if (ui.second) {
      ui.second.el.hidden = r.text.paint !== 'two';
      ui.firstwell.hidden = r.text.paint === 'rainbow';
      ui.backwell.el.hidden = !r.text.back;
    }
    if (ui.strip) drawStrip();
  }

  const MAP = 10; // pixels per key on the small map
  function drawMap() {
    const c = ui.map, x = c.getContext('2d'), { w, h: ht } = A.boardSize(app.grid());
    x.clearRect(0, 0, c.width, c.height);
    const ox = (c.width - w * MAP) / 2, oy = (c.height - ht * MAP) / 2;
    if (R.source) {
      const p = A.placePic({ w, h: ht }, R.pics[0], R.recipe.view);
      const paint = () => x.drawImage(R.source, ox + p.x * MAP, oy + p.y * MAP, p.w * MAP, p.h * MAP);
      x.globalAlpha = 0.3;
      paint();
      x.globalAlpha = 1;
      x.save();
      x.beginPath();
      x.rect(ox, oy, w * MAP, ht * MAP);
      x.clip();
      paint();
      x.restore();
    }
    x.strokeStyle = '#ffffff55';
    for (const k of app.grid().keys) for (const [x0, y0, x1, y1] of k.caps) x.strokeRect(ox + x0 * MAP + 0.5, oy + y0 * MAP + 0.5, (x1 - x0) * MAP, (y1 - y0) * MAP);
  }
  function drawStrip() {
    const had = ui.stripSig || [], now = R.frames.map(f => f.colors);
    if (had.length !== now.length || now.some((c, i) => c !== had[i])) {
      ui.stripSig = now;
      const keepScroll = ui.strip.scrollLeft;
      ui.strip.replaceChildren(...R.frames.map((f, i) => h('button', { ariaLabel: `Frame ${i + 1}`, onclick: () => { R.sel = i; R.playing = false; commit(); sync(); app.render(); app.renderTools(); } },
        app.picture(f, 38), h('span', {}))));
      ui.strip.scrollLeft = keepScroll;
    }
    [...ui.strip.children].forEach((b, i) => {
      const f = R.frames[i];
      pressed(b, i === R.sel);
      setText(b.lastChild, `${i + 1}  ${seconds(f.hold)}${f.fade ? ` ~ ${seconds(f.fade)}` : ''}`);
    });
    markStrip();
  }
  function markStrip() {
    if (editing() !== 'frames' || !ui.strip || !R.film) return;
    const total = R.frames.reduce((s, f) => s + f.hold + f.fade, 0), still = R.recipe.motion.type === 'still';
    const runs = still ? 1 : Math.max(1, Math.round(R.recipe.motion.loop / total));
    const p = clock.i / R.film.frames.length, at = R.playing && R.frames.length > 1 ? A.stepAt(R.frames, ((R.recipe.motion.reverse ? 1 - p : p) * runs % 1) * total)[0] : -1;
    [...ui.strip.children].forEach((b, i) => b.classList.toggle('now', i === at));
  }

  function toggleplay() {
    if (!editing()) return stopPeek(true);
    if (R.film?.frames.length < 2) return;
    R.playing = !R.playing;
    if (R.recipe.kind === 'frames') app.renderTools();
    refit();
  }

  function usePainting() {
    const s = scene({ ...R.recipe, motion: { ...R.recipe.motion, type: 'still' } });
    if (!s) return say('Choose a picture first.');
    const p = R.recipe.kind === 'frames' ? R.frames[R.sel] : A.bytesToPainting(app.grid(), A.renderPhase(s, 0));
    app.openPanel(null);
    app.applyPainting(p);
    say('This is on the keyboard now. Ctrl+Z brings the old painting back.');
  }

  /* ---------- saving ---------- */

  async function put(name, film, recipe) {
    if (A.jsonSize(recipe) > A.RECIPE_LIMIT) throw new Error('The source is over 200 KiB: use fewer frames or a smaller picture.');
    await store.call('PUT', '/api/anim/' + encodeURIComponent(name), A.animationObject(app.grid(), film, recipe));
  }
  async function save(play) {
    recompile();
    if (!R.film) return say('Choose a picture first.');
    if (!ui.name.value.trim()) ui.name.value = R.name = freeName(R.recipe.kind === 'text' ? R.recipe.text.s.replace(/\//g, '-').trim().slice(0, 40) || 'text' : R.recipe.kind === 'frames' ? 'frames' : 'picture');
    const name = app.saveName(ui.name.value), target = R;
    if (!name) return;
    if (store.snap.animations?.[name] && R.saved !== name && R.sure !== name) { R.sure = name; return say(`"${name}" exists. Click again to replace it.`); }
    try {
      await put(name, R.film, finalRecipe());
      Object.assign(target, { saved: name, name, sure: '', dirty: false, touched: false });
      if (play) await store.call('POST', `/api/anim/${encodeURIComponent(name)}/play`);
      say(play ? `${name} plays on the keyboard.` : `Saved ${name}.`);
    } catch (e) { say(e.message); }
  }
  function freeName(base) {
    const used = store.snap.animations || {};
    let name = base;
    for (let i = 2; used[name]; i++) name = `${base.slice(0, 55)} ${i}`;
    return name;
  }

  /* ---------- library ---------- */

  const lib = { sig: null, thumbs: new Map(), busy: false };

  function buildLibrary() {
    if (!ui.root) return;
    ui = { root: ui.root };
    ui.list = h('div', { class: 'art' });
    lib.sig = null;
    ui.root.replaceChildren(tabs(), ui.list);
  }
  function renderLibrary() {
    const mine = store.snap.animations || {}, sig = JSON.stringify([mine, lib.renaming]);
    if (sig !== lib.sig) {
      lib.sig = sig;
      ui.list.replaceChildren(...Object.entries(mine).map(([n, m]) => savedCard(n, m)),
        ...Object.entries(A.readyMade()).filter(([n]) => !mine[n]).map(([n, r]) => readyCard(n, r)));
      thumbs();
    }
    for (const b of ui.list.querySelectorAll('.pic')) pressed(b, peek?.name === b.dataset.name);
  }
  function card(name, pic, title, info, acts) {
    const b = h('button', { class: 'pic', ariaLabel: `Preview ${name}`, onclick: () => look(name) }, pic);
    b.dataset.name = name;
    return h('div', { class: 'card' }, b, h('div', { class: 'name' }, title, h('span', { class: 'dim' }, info)), h('div', { class: 'group acts' }, acts));
  }
  function readyFilm(name) {
    const recipe = A.readyMade()[name], grid = app.grid();
    const src = recipe.kind === 'text' ? A.textPixels(recipe.text) : A.generate(recipe.pic.gen);
    return { recipe, scene: A.makeScene(grid, recipe, [A.makePic(src.w, src.h, src.rgba, recipe.kind !== 'text')]) };
  }
  const readyThumbs = new Map();
  function readyCard(name, recipe) {
    if (!readyThumbs.has(name)) readyThumbs.set(name, A.bytesToPainting(app.grid(), A.renderPhase(readyFilm(name).scene, recipe.kind === 'text' ? 0 : 0.3)));
    return card(name, app.picture(readyThumbs.get(name)), h('span', {}, name), 'ready-made', [
      h('button', { onclick: async () => {
        const r = readyFilm(name);
        try { await put(name, A.compile(r.scene, r.recipe.fps), r.recipe); } catch (e) { return say(e.message); }
        stopPeek();
        playSaved(name);
      } }, 'play'),
      h('button', { onclick: () => open(recipe, { name }) }, 'edit')]);
  }
  function savedCard(name, meta) {
    const enc = '/api/anim/' + encodeURIComponent(name);
    const run = fn => async () => { try { await fn(); } catch (e) { say(e.message); } };
    const del = h('button', { ariaLabel: `Delete ${name}`, onblur: () => { setText(del, 'delete'); del.dataset.armed = ''; }, onclick: run(async () => {
      if (!del.dataset.armed) { del.dataset.armed = '1'; setText(del, 'really?'); return; }
      if (peek?.name === name) stopPeek();
      await store.call('DELETE', enc);
      if (R?.saved === name) Object.assign(R, { saved: null, dirty: true });
      say(`Deleted ${name}.`);
    }) }, 'delete');
    let title = h('span', { title: name }, name);
    if (lib.renaming === name) {
      const box = title = h('input', { class: 'field', value: name, maxLength: 60, ariaLabel: `New name for ${name}`, onkeydown: e => {
        if (e.key === 'Escape') { lib.renaming = null; app.render(); }
        if (e.key === 'Enter') run(() => rename(name, box.value))();
      } });
      queueMicrotask(() => { box.focus(); box.select(); });
    }
    const pic = h('pre', { ariaHidden: 'true' });
    pic.dataset.thumb = name;
    return card(name, pic, title, meta.frames > 1 ? `${seconds(meta.frames / meta.fps)}` : 'still', [
      h('button', { onclick: () => { stopPeek(); playSaved(name); } }, 'play'),
      h('button', { onclick: run(async () => {
        const { obj } = await fetchFilm(name), recipe = A.cleanRecipe(obj.recipe, app.grid().keys.length);
        if (!recipe) return say('This one was not made here, so it can be played but not edited.');
        open(recipe, { name, saved: name });
      }) }, 'edit'),
      h('button', { onclick: run(async () => {
        const { obj } = await fetchFilm(name);
        await store.call('PUT', '/api/anim/' + encodeURIComponent(freeName(name)), obj);
      }) }, 'copy'),
      h('button', { onclick: () => { lib.renaming = lib.renaming === name ? null : name; app.render(); } }, 'rename'), del]);
  }
  async function rename(from, text) {
    const to = app.saveName(text);
    if (!to) return;
    if (to !== from) {
      if (store.snap.animations[to]) return say(`"${to}" exists already.`);
      const { obj } = await fetchFilm(from), current = store.S.animation?.name === from, { mode } = store.S, { fps } = store.S.animation || {};
      await store.call('PUT', '/api/anim/' + encodeURIComponent(to), obj);
      if (current) await store.call('PATCH', '/api/state', { animation: { name: to, fps }, mode });
      await store.call('DELETE', '/api/anim/' + encodeURIComponent(from));
      if (peek?.name === from) stopPeek();
      if (R?.saved === from) Object.assign(R, { saved: to, name: to });
    }
    lib.renaming = null;
    app.render();
  }
  /** Thumbnails of saved animations, read one after another while the library is open. */
  async function thumbs() {
    if (lib.busy) return;
    lib.busy = true;
    try {
      for (let again = true; again;) {
        again = false;
        for (const pre of ui.list?.querySelectorAll('pre[data-thumb]') || []) {
          const name = pre.dataset.thumb, rev = store.snap.animations[name]?.rev;
          if (pre.dataset.done || rev === undefined) continue;
          if (lib.thumbs.get(name)?.rev !== rev) {
            let p = { colors: {} };
            try { const { film: f } = await fetchFilm(name); p = A.bytesToPainting(app.grid(), f.frames[Math.floor(f.frames.length * 0.3)]); } catch { /* shown empty */ }
            lib.thumbs.set(name, { rev, p });
            again = true; // the list may have been rebuilt meanwhile
          }
          pre.dataset.done = '1';
          pre.replaceChildren(...app.picture(lib.thumbs.get(name).p).childNodes);
        }
        if (app.panel() !== 'anim' || view !== 'library') break;
      }
    } finally { lib.busy = false; }
  }
  async function look(name) {
    if (peek?.name === name) return stopPeek(true);
    try {
      const made = !store.snap.animations?.[name] && readyFilm(name);
      const f = made ? A.compile(made.scene, made.recipe.fps) : (await fetchFilm(name)).film;
      if (app.panel() !== 'anim' || view !== 'library') return;
      peek = { name, film: f };
      sync();
      app.render();
    } catch (e) { say(e.message); }
  }
  function stopPeek(draw = false) { peek = null; if (draw) { sync(); app.render(); } }

  /** The panel is being closed; the edited animation stays in memory. */
  function close() { peek = null; lib.renaming = null; ui = {}; if (R?.stroke) R.stroke = false; }

  return {
    panel, renderPanel, renderBar, close, onState, editing, frame, showing, film, note, pauseReason, paint, commit, travel, grab,
    toggle: toggleplay, can: back => (back ? R.undo : R.redo).length > 0,
  };
}
