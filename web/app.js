// SPDX-License-Identifier: GPL-2.0-or-later
import * as G from './grid.js';
import { Store } from './store.js';
import { createStudio } from './studio.js';

const $ = id => document.getElementById(id);

/** Element builder. Text always goes in as text nodes. */
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k === 'color') e.style.color = v;
    else if (k.startsWith('aria')) e.setAttribute('aria-' + k.slice(4).toLowerCase(), v);
    else if (k === 'role') e.setAttribute(k, v);
    else e[k] = v;
  }
  if (tag === 'button') e.type = 'button';
  e.append(...kids.flat().filter(x => x !== null && x !== undefined && x !== false));
  return e;
}
const pressed = (e, on) => e.setAttribute('aria-pressed', String(!!on));
const setText = (e, t) => { if (e.textContent !== t) e.textContent = t; };

/* ---------- font: every character used for drawing must have the same advance ---------- */

const FONTS = ['Ubuntu Sans Mono', 'DejaVu Sans Mono', 'Noto Sans Mono', 'Liberation Mono', 'Ubuntu Mono', 'monospace'];
const ctx = document.createElement('canvas').getContext('2d');
const font = pickFont();

function pickFont() {
  let first = null;
  for (const name of FONTS) {
    const css = name === 'monospace' ? name : `"${name}"`;
    ctx.font = `100px ${css}, monospace`;
    const w = ctx.measureText('0').width, bar = ctx.measureText('│');
    const f = { css, font: ctx.font, w, adv: w / 100, lh: (bar.actualBoundingBoxAscent + bar.actualBoundingBoxDescent) / 100 };
    if (!(f.lh > 0.9 && f.lh < 1.6)) f.lh = 1.15;
    first ||= f;
    const missing = name !== 'monospace' && ['serif', 'sans-serif'].every(g => {
      ctx.font = `100px ${g}`; const a = ctx.measureText('iW0').width;
      ctx.font = `100px ${css}, ${g}`; return ctx.measureText('iW0').width === a;
    });
    ctx.font = f.font;
    if (!missing && Array.from('│─┌┬┼┘░▒▓█§¤½´¨ÅÖ£€·W.').every(c => Math.abs(ctx.measureText(c).width - w) < 0.02)) return f;
  }
  return first;
}
/* ---------- local settings ---------- */

const PALETTE = [['#ff0000', 'red'], ['#ff6a00', 'orange'], ['#ffd000', 'yellow'], ['#00ff30', 'green'], ['#00ffc8', 'teal'],
  ['#00a0ff', 'sky'], ['#1430ff', 'blue'], ['#9000ff', 'violet'], ['#ff00a0', 'pink'], ['#ffffff', 'white']];
const ui = Object.assign({ color: '#00a0ff', color2: '#ff00a0', tool: 'brush', recent: [] }, readPrefs());

function readPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem('glyphboard') || '{}'), o = {};
    if (G.isHex(p.color)) o.color = p.color;
    if (G.isHex(p.color2)) o.color2 = p.color2;
    if (Array.isArray(p.recent)) o.recent = p.recent.filter(G.isHex).slice(0, 6);
    return o;
  } catch { return {}; }
}
function savePrefs() {
  const { color, color2, recent } = ui;
  try { localStorage.setItem('glyphboard', JSON.stringify({ color, color2, recent })); } catch { /* private mode */ }
}

/* ---------- state ---------- */

let grid = null;
let panel = null; // null | text | art | anim | check | cal | help
let preview = null; // painting shown but not applied (text panel)
let ghost = null; // painting shown while a gradient is being dragged
let hover = null; // {id, col, row}
let focusId = null;
const keyEls = new Map(); // id -> {el, runs, name, sig: colour, glyph, rgb, film}
const history = { undo: [], redo: [], step: null };
const check = { seen: new Set(), down: new Set(), last: '', esc: 0 };
let cal = null; // {leds, i, answers}

const store = new Store({ onChange: () => { studio.onState(); render(); }, onNet: renderNet, onError: say });
/** What the tools work on: the keyboard, or the frame being edited in the animation panel. */
const painting = () => studio.frame() || { colors: store.S.colors };
const snapshotPower = () => store.snap?.power || {};

const status = h('div', { id: 'status', class: 'push', role: 'status' });
function say(text) { setText(status, text); status.title = text; }

/* ---------- painting ---------- */

/** next: [[id, color|null], ...]. Records undo and sends only what differs. */
function applyKeys(next, { record = true } = {}) {
  const { colors } = painting(), differ = next.filter(([id, c]) => (colors[id] || null) !== (c || null));
  if (studio.frame()) return studio.paint(differ);
  if (record)
    for (const [id, c] of differ) {
      history.step ||= new Map();
      history.step.set(id, { from: history.step.has(id) ? history.step.get(id).from : colors[id] || null, to: c || null });
    }
  const changes = differ.map(([id, c]) => ['colors.' + id, c || null]);
  if (store.S.mode !== 'paint') changes.push(['mode', 'paint']);
  if (changes.length) store.set(changes);
}
function commitStep() {
  if (studio.frame()) { studio.commit(); return renderTools(); }
  const s = history.step;
  history.step = null;
  if (!s || !s.size) return;
  history.undo.push(s);
  if (history.undo.length > 200) history.undo.shift();
  history.redo = [];
  renderTools();
}
function timeTravel(from, to, side) {
  if (studio.frame()) { studio.travel(side === 'from'); return renderTools(); }
  if (studio.editing()) return say('Undo works on paintings and painted frames.');
  if (preview) return say('A text preview is showing: apply or revert it first.');
  commitStep();
  const s = from.pop();
  if (!s) return say(side === 'from' ? 'Nothing to undo.' : 'Nothing to redo.');
  to.push(s);
  applyKeys([...s].map(([id, v]) => [id, v[side]]), { record: false });
  renderTools();
}
const undo = () => timeTravel(history.undo, history.redo, 'from');
const redo = () => timeTravel(history.redo, history.undo, 'to');

/** Replace the whole board as one undoable step. */
function applyPainting(p) {
  applyKeys(grid.keys.map(k => [k.id, p.colors[k.id] || null]));
  commitStep();
}

function scope(tool, at) {
  switch (tool) {
    case 'fill': return G.floodKeys(grid, painting().colors, at.id);
    case 'all': return grid.keys.map(k => k.id);
    case 'row': return G.rowKeys(grid, at.row);
    case 'column': return G.columnKeys(grid, at.col);
    default: return [at.id];
  }
}
const paintAt = (at, erase) =>
  applyKeys(scope(ui.tool, at).map(id => [id, erase || ui.tool === 'eraser' ? null : ui.color]));

const gradientPainting = (from, to) => ({ colors: G.gradient(grid, from, to, ui.color, ui.color2) });

function setColor(c, remember = true) {
  ui.color = c.toLowerCase();
  if (remember && !PALETTE.some(p => p[0] === ui.color)) ui.recent = [ui.color, ...ui.recent.filter(x => x !== ui.color)].slice(0, 6);
  if (ui.tool === 'eraser') ui.tool = 'brush';
  savePrefs();
  renderTools();
  refreshPreview();
}
function pick(id) {
  const c = painting().colors[id];
  if (!c) return say('That key is unlit: no colour to pick.');
  setColor(c);
}

/* ---------- board: geometry and pointer ---------- */

let cw = 13, lh = 26;

function fit() {
  const wide = (document.documentElement.clientWidth - 32) / grid.width;
  const others = ['top', 'net', 'hw', 'paintbar', 'fxbar', 'animbar', 'lightbarctl', 'tabs', 'panel'].reduce((s, id) => s + $(id).offsetHeight, 0);
  const tall = (innerHeight - others - 44) / (grid.height + 1) / font.lh * font.adv;
  cw = Math.floor(Math.max(Math.min(wide, tall), Math.min(wide, panel ? 8 : 10)) * 2) / 2;
  const fs = cw / font.adv;
  lh = Math.max(1, Math.floor(fs * font.lh));
  const st = document.documentElement.style;
  st.setProperty('--font', `${font.css}, monospace`);
  st.setProperty('--fs', fs + 'px');
  st.setProperty('--cw', cw + 'px');
  st.setProperty('--lh', lh + 'px');
  // Hinting may round the advance of a glyph; letter-spacing puts the columns back on the grid.
  st.setProperty('--ls', '0px');
  const probe = h('span', { textContent: '─'.repeat(100) });
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
  $('board').append(probe);
  const real = probe.getBoundingClientRect().width / 100;
  probe.remove();
  if (Math.abs(real - cw) > 0.001) st.setProperty('--ls', cw - real + 'px');
  $('tabs').style.maxWidth = $('lightbarctl').style.maxWidth = '';
}

function buildBoard() {
  $('lattice').textContent = grid.lattice.join('\n');
  for (const k of grid.keys) {
    const cells = grid.cells.get(k.id);
    const x0 = Math.min(...cells.map(r => r.col)), x1 = Math.max(...cells.map(r => r.col + r.len));
    const y0 = cells[0].line, y1 = cells[cells.length - 1].line + 1;
    const el = h('div', { class: 'key', role: 'button', tabIndex: -1 });
    el.dataset.id = k.id;
    Object.assign(el.style, {
      left: `calc(var(--cw) * ${x0})`, top: `calc(var(--lh) * ${y0})`,
      width: `calc(var(--cw) * ${x1 - x0})`, height: `calc(var(--lh) * ${y1 - y0})`,
    });
    const runs = cells.map(r => {
      const run = h('span', { class: 'run' });
      Object.assign(run.style, {
        left: `calc(var(--cw) * ${r.col - x0})`, top: `calc(var(--lh) * ${r.line - y0})`, width: `calc(var(--cw) * ${r.len})`,
      });
      el.append(run);
      return run;
    });
    const side = k.code.startsWith('Numpad') ? 'numpad ' : /Left$/.test(k.code) && !k.code.startsWith('Arrow') ? 'left ' : /Right$/.test(k.code) && !k.code.startsWith('Arrow') ? 'right ' : '';
    const word = k.code.startsWith('Arrow') ? k.code.slice(5).toLowerCase() + ' arrow' : k.id === 'backspace' ? 'Backspace' : side.trim() && k.code.startsWith('Bracket') ? k.label : side + k.label;
    keyEls.set(k.id, { el, runs, sig: null, name: word });
    $('keys').append(el);
  }
  setFocusKey(grid.byId.has('a') ? 'a' : grid.keys[0].id);

  const board = $('board');
  board.addEventListener('contextmenu', e => e.preventDefault());
  board.addEventListener('pointerdown', onDown);
  board.addEventListener('pointermove', onMove);
  board.addEventListener('pointerup', onUp);
  board.addEventListener('pointercancel', onUp);
  board.addEventListener('pointerleave', () => { if (!drag) setHover(null); });
  board.addEventListener('keydown', onBoardKey);
  board.addEventListener('focusin', e => {
    const id = e.target.dataset?.id;
    if (id) { setFocusKey(id); if (e.target.matches(':focus-visible')) setHover(atKey(id)); }
  });
}
function setFocusKey(id) {
  if (focusId) keyEls.get(focusId).el.tabIndex = -1;
  focusId = id;
  keyEls.get(id).el.tabIndex = 0;
}
const atKey = id => {
  const c = grid.centers.get(id);
  return { id, col: Math.floor(c.x), row: Math.floor(c.y), x: c.x, y: c.y };
};
function hit(px, py) { // pixels inside the board -> key; a border belongs half to each side
  const x = px / cw - 0.5, y = (py / lh - 0.5) / G.LINES_PER_ROW;
  const col = Math.floor(x), row = Math.floor(y);
  return { id: grid.owner(col, row), col, row, x, y };
}

let drag = null; // {erase, last: [px, py], from}

function onDown(e) {
  if (!store.S || drag) return;
  const box = $('board').getBoundingClientRect();
  const p = [e.clientX - box.left, e.clientY - box.top], at = hit(...p);
  if (panel === 'check') return;
  if (cal) { if (at.id && e.button === 0) answer(at.id); return; }
  if (preview) return say('A text preview is showing: apply or revert it first.');
  if (studio.editing() && !studio.frame()) { if (e.button === 0) studio.grab(e); return; }
  if (e.altKey || e.button === 1) { e.preventDefault(); if (at.id) pick(at.id); return; }
  if (e.button !== 0 && e.button !== 2) return;
  $('board').setPointerCapture(e.pointerId);
  drag = { erase: e.button === 2, last: p, from: at };
  if (at.id) setFocusKey(at.id);
  if (ui.tool === 'gradient' && !drag.erase) return;
  if (at.id) paintAt(at, drag.erase);
}
function onMove(e) {
  if (!store.S) return;
  const box = $('board').getBoundingClientRect();
  const now = [e.clientX - box.left, e.clientY - box.top];
  if (!drag) return setHover(hit(...now));
  const points = e.getCoalescedEvents?.().map(c => [c.clientX - box.left, c.clientY - box.top]) || [];
  points.push(now);
  if (ui.tool === 'gradient' && !drag.erase) {
    ghost = gradientPainting(drag.from, hit(...now));
    return render();
  }
  if (ui.tool === 'fill' || ui.tool === 'all') return;
  const hits = new Map();
  for (const p of points) { // walk the line between samples so that fast strokes have no holes
    const [x0, y0] = drag.last, n = Math.max(1, Math.ceil(Math.hypot((p[0] - x0) / cw, (p[1] - y0) / lh) * 2));
    for (let i = 1; i <= n; i++) {
      const at = hit(x0 + (p[0] - x0) * i / n, y0 + (p[1] - y0) * i / n);
      if (at.id) hits.set(ui.tool === 'row' ? at.row : ui.tool === 'column' ? at.col : at.id, at);
    }
    drag.last = p;
  }
  const ids = new Set();
  for (const at of hits.values()) for (const id of scope(ui.tool, at)) ids.add(id);
  const erase = drag.erase || ui.tool === 'eraser';
  if (ids.size) applyKeys([...ids].map(id => [id, erase ? null : ui.color]));
  setHover(hit(...now));
}
function onUp(e) {
  if (!drag) return;
  if (ghost) {
    const p = ghost;
    ghost = null;
    if (e.type === 'pointerup') applyPainting(p); else render();
  }
  drag = null;
  commitStep();
}

function setHover(at) {
  const old = hover;
  hover = at && at.id ? at : null;
  if (old?.id === hover?.id && old?.row === hover?.row && (ui.tool !== 'column' || old?.col === hover?.col)) return;
  renderHover();
  renderNote();
}
function renderHover() {
  const idle = studio.editing() && !studio.frame();
  const ids = new Set(idle ? [] : hover && store.S && !cal && panel !== 'check' && ui.tool !== 'gradient' ? scope(ui.tool, hover) : hover ? [hover.id] : []);
  for (const [id, k] of keyEls) k.el.classList.toggle('hot', ids.has(id));
}

const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
function onBoardKey(e) {
  if (panel === 'check' || e.ctrlKey || e.metaKey || e.altKey || !e.target.dataset?.id) return;
  const id = e.target.dataset.id;
  if (ARROWS[e.key]) {
    const n = G.nextKey(grid, id, ...ARROWS[e.key]);
    if (n) keyEls.get(n).el.focus();
  } else if (e.key === 'Enter' || e.key === ' ') {
    if (cal) { if (e.key === ' ') answer(id); else return; } // Enter confirms the expected key, handled globally
    else if (preview) say('A text preview is showing: apply or revert it first.');
    else if (studio.editing() && !studio.frame()) return;
    else if (ui.tool === 'gradient') applyPainting(gradientPainting({ x: 2, y: 3 }, { x: grid.cols - 2, y: 3 }));
    else { paintAt(atKey(id), false); commitStep(); }
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && !cal && !preview && (!studio.editing() || studio.frame())) {
    applyKeys([[id, null]]);
    commitStep();
  } else return;
  e.preventDefault();
  e.stopPropagation();
}

/* ---------- rendering ---------- */

/** Very dark LED colours are lifted a little so that they can be seen on this page. */
function shown(hex) {
  const c = G.toRgb(hex), m = Math.max(...c);
  return m >= 90 ? hex : m === 0 ? '#4a4a4a' : G.toHex(c.map(v => v * 90 / m));
}

function drawKey(k, e, color) {
  const glyph = color ? G.glyphFor(color) : ' ', fg = color ? shown(color) : '';
  e.sig = color;
  if (e.glyph !== glyph) {
    e.glyph = glyph;
    e.el.classList.toggle('lit', !!color);
    G.keyRuns(grid, k, glyph).forEach((r, i) => {
      const parts = [];
      let at = 0;
      for (let j = 1; j <= r.text.length; j++)
        if (j === r.text.length || r.marks[j] !== r.marks[at]) {
          const t = r.text.slice(at, j);
          parts.push(r.marks[at] ? h(r.marks[at] === 1 ? 'b' : 'i', {}, t) : t);
          at = j;
        }
      e.runs[i].replaceChildren(...parts);
    });
  }
  for (const run of e.runs) { run.style.color = fg; run.style.backgroundColor = color ? fg + '30' : ''; }
}

/** One animation frame: bytes r g b per key. Differences too small to see are skipped. */
function drawFilm(bytes) {
  grid.keys.forEach((k, i) => {
    const e = keyEls.get(k.id), c = bytes.subarray(i * 3, i * 3 + 3), o = e.rgb, lit = c[0] || c[1] || c[2];
    if (!e.film) { e.film = true; e.el.setAttribute('aria-label', e.name); }
    else if (lit && o && e.sig && Math.abs(o[0] - c[0]) < 4 && Math.abs(o[1] - c[1]) < 4 && Math.abs(o[2] - c[2]) < 4) return;
    const color = lit ? G.toHex([...c]) : '';
    e.rgb = c;
    if (e.sig !== color) drawKey(k, e, color);
  });
}

function render() {
  if (!grid || !store.S) return;
  const film = preview || ghost ? null : studio.film();
  if (film) drawFilm(film);
  else {
    const p = preview || ghost || painting();
    for (const k of grid.keys) {
      const e = keyEls.get(k.id), color = p.colors[k.id] || '';
      if (e.sig === color && !e.film) continue;
      e.film = false;
      drawKey(k, e, color);
      e.el.setAttribute('aria-label', `${e.name}, ${color || 'unlit'}`);
    }
  }
  const { mode } = store.S, dark = !!snapshotPower().sleeping || !!snapshotPower().suspended;
  const resting = dark || mode === 'off' || mode === 'effect' || (mode === 'anim' && !store.snap.anim?.playing);
  $('board').classList.toggle('rest', !cal && !preview && !studio.showing() && resting);
  $('board').classList.toggle('pan', studio.editing() === 'picture');
  renderTop();
  renderLightbar();
  renderNote();
  if (panel === 'text') syncText();
  if (panel === 'art') renderArt();
  if (panel === 'cal') renderCalReset();
  if (panel === 'anim') studio.renderPanel();
}

function renderNote() {
  if (!store.S) return;
  const pw = snapshotPower(), m = store.S.mode;
  let a = [], b = [];
  const bright = t => h('b', {}, t);
  if (cal) {
    const led = cal.leds[cal.i], k = expected(led);
    a = ['LED ', bright(led), ` is lit. Click the key that lights up.`];
    b = [k ? `Expected: ${keyEls.get(k).name}. Enter = yes, N = none lit` : 'No key is expected here. N = none lit'];
  } else if (panel === 'check') {
    a = [bright('key check'), ` ${check.seen.size} of ${grid.keys.length} keys seen`];
    b = [check.last || 'Press keys; each one should light up where it sits.'];
  } else if (preview) {
    a = [bright('preview'), ' - not on the keyboard yet'];
    b = ['Apply or revert it in the panel below.'];
  } else if (studio.showing()) {
    [a, b] = studio.note(bright);
  } else if (pw.sleeping || pw.suspended) {
    a = [bright('  z'), '  Z  ', bright('z'), '   lights are asleep'];
    b = [pw.suspended ? '    Z      the computer is suspended' : '    Z      what you paint is kept for later'];
  } else if (m === 'anim') {
    const n = store.S.animation?.name;
    a = n ? [bright(n), store.snap.anim?.playing ? ' is playing' : ' is paused'] : [bright('no animation chosen')];
    b = [studio.pauseReason() || 'Painting switches back to paint mode.'];
  } else if (m !== 'paint') {
    a = m === 'off' ? [bright('keys off')] : [bright(store.S.effect.name), ' runs in the keyboard itself'];
    b = ['Painting switches back to paint mode.'];
  } else if (hover) {
    const { colors, led_overrides } = store.S, k = grid.byId.get(hover.id);
    const s = h('b', {}, colors[k.id] ? G.glyphFor(colors[k.id]).repeat(2) : '');
    if (colors[k.id]) s.style.color = shown(colors[k.id]);
    a = [bright(keyEls.get(k.id).name), colors[k.id] ? h('span', {}, '  ', s, ` ${colors[k.id]}`) : '  unlit'];
    b = [`led ${(led_overrides[k.id] || k.leds).join('  ') || 'none'}`];
  } else {
    a = ['drag to paint, right button clears'];
    b = ['Alt-click picks a colour, ? lists the keys'];
  }
  $('note').replaceChildren(h('div', {}, a), h('div', {}, b));
}

/* ---------- controls ---------- */

function slider(label, min, max, width, onInput, text = String) {
  const input = h('input', { type: 'range', min, max, step: 1, ariaLabel: label, oninput: () => { draw(+input.value); onInput(+input.value); } });
  const bar = h('span', { ariaHidden: 'true' }), num = h('span', { class: 'num', ariaHidden: 'true' });
  const draw = v => {
    const n = Math.round((v - min) / (max - min) * width);
    setText(bar, '█'.repeat(n) + '░'.repeat(width - n));
    setText(num, text(v));
    input.setAttribute('aria-valuetext', text(v));
  };
  const el = h('span', { class: 'slider' }, h('span', { class: 'dim' }, label), h('span', { class: 'track' }, bar, input), num);
  return { el, set(v) { if (+input.value !== v) input.value = v; draw(v); } };
}
const toggle = (label, onClick) => {
  const el = h('button', { onclick: onClick, ariaPressed: 'false' });
  el.className = 'tick';
  return { el, set(on) { setText(el, `[${on ? 'x' : ' '}] ${label}`); pressed(el, on); } };
};
/** Label with its shortcut letter underlined. */
const keyed = (label, key) => {
  const i = label.indexOf(key);
  return i < 0 ? [label] : [label.slice(0, i), h('u', {}, key), label.slice(i + 1)];
};

const TOOLS = [['brush', 'b', 'Paint key by key. Right button clears, Alt-click picks a colour.'],
  ['eraser', 'e', 'Clear keys'], ['fill', 'f', 'Fill touching keys of the same colour'], ['all', 'a', 'Every key'],
  ['row', 'r', 'Whole row of keys'], ['column', 'c', 'Vertical line through the pointer'],
  ['gradient', 'g', 'Drag a line: first colour at its start, second colour at its end']];
const widgets = {};
const MODES = ['paint', 'effect', 'anim', 'off'];

function buildControls() {
  widgets.modes = MODES.map(m => h('button', { onclick: () => setMode(m) }, m === 'anim' ? 'animation' : m));
  $('modes').append(...widgets.modes);
  widgets.bright = slider('brightness', 0, 50, 20, v => store.set([['brightness', v]]));
  $('brightness').append(widgets.bright.el);

  widgets.tools = TOOLS.map(([t, k, title]) => h('button', { title: `${title} (${k.toUpperCase()})`, onclick: () => setTool(t) }, keyed(t, k)));
  $('tools').append(...widgets.tools);
  widgets.undo = h('button', { title: 'Ctrl+Z', onclick: undo }, 'undo');
  widgets.redo = h('button', { title: 'Ctrl+Shift+Z', onclick: redo }, 'redo');
  $('history').append(widgets.undo, widgets.redo);

  widgets.palette = PALETTE.map(([c, name], i) =>
    h('button', { class: 'sw', title: `${name} ${c}`, ariaLabel: `${name}, key ${(i + 1) % 10}`, onclick: () => setColor(c) },
      String((i + 1) % 10), h('b', { color: shown(c) }, '██')));
  widgets.recent = h('span', { class: 'group', role: 'group', ariaLabel: 'Recent colours' });
  widgets.well = colorWell('Brush colour', c => setColor(c, false), c => setColor(c));
  widgets.hex = h('input', { class: 'hex', maxLength: 7, spellcheck: false, ariaLabel: 'Brush colour as hex',
    onchange: () => { const v = '#' + widgets.hex.value.trim().replace(/^#/, ''); if (G.isHex(v)) setColor(v); else { say('A colour looks like #ff8800.'); renderTools(); } } });
  widgets.well2 = colorWell('Second gradient colour', c => { ui.color2 = c; renderTools(); }, savePrefs);
  widgets.second = h('span', { class: 'group' }, h('span', { class: 'dim' }, ' to '), widgets.well2.el, h('button', { title: 'Swap the two colours (X)', onclick: swap }, 'swap'));
  $('colors').append(...widgets.palette, widgets.recent, widgets.well.el, widgets.hex, widgets.second);

  widgets.speed = slider('speed', 1, 10, 10, v => store.set([['effect.speed', v]]));
  widgets.fxcolor = colorWell('Effect colour', c => store.set([['effect.color', c]]));
  widgets.fxcolorbox = h('span', { class: 'group' }, h('span', { class: 'dim' }, 'colour '), widgets.fxcolor.el,
    h('button', { onclick: () => store.set([['effect.color', ui.color]]) }, 'use brush colour'));
  widgets.dirs = ['left', 'right', 'up', 'down'].map(d => h('button', { onclick: () => store.set([['effect.direction', d]]) }, d));
  widgets.dirbox = h('span', { class: 'group', role: 'group', ariaLabel: 'Direction' }, h('span', { class: 'dim' }, 'direction '), widgets.dirs);
  $('fxopts').append(widgets.speed.el, widgets.fxcolorbox, widgets.dirbox);

  widgets.barOn = toggle('lightbar', () => store.set([['lightbar.on', !store.S.lightbar.on]]));
  widgets.barBright = slider('brightness', 0, 100, 20, v => store.set([['lightbar.brightness', v]]));
  widgets.barColor = h('span', { class: 'dim' });
  $('lightbarctl').append(widgets.barOn.el, widgets.barBright.el, widgets.barColor);
  $('lightbar').addEventListener('click', () => store.set([['lightbar.color', ui.color], ['lightbar.on', true]]));

  widgets.tabs = Object.entries({ text: 'text', art: 'saved', anim: 'animate', check: 'key check', cal: 'calibrate', help: 'help' }).map(([id, label]) => {
    const b = h('button', { ariaExpanded: 'false', onclick: () => openPanel(panel === id ? null : id) }, label);
    b.dataset.id = id;
    return b;
  });
  $('tabs').append(h('div', { class: 'group' }, widgets.tabs), status);

  widgets.sleepOpt = toggle('sleep in power saver', () => store.set([['power_sleep', !store.S.power_sleep]]));
  widgets.power = h('span');
  widgets.override = h('button', { class: 'act', onclick: () =>
    store.call('POST', '/api/override', { on: !snapshotPower().override }).catch(e => say(e.message)) });
  $('power').className = 'group push';
  $('power').append(widgets.power, widgets.override, widgets.sleepOpt.el);
}

function colorWell(label, onInput, onChange) {
  const input = h('input', { type: 'color', ariaLabel: label, title: label, oninput: () => onInput(input.value), onchange: () => onChange?.(input.value) });
  const face = h('span', {}, '████');
  return { el: h('span', { class: 'well' }, face, input), set(c) { if (input.value !== c) input.value = c; face.style.color = shown(c); setText(face, G.glyphFor(c).repeat(4)); } };
}
function swap() { [ui.color, ui.color2] = [ui.color2, ui.color]; savePrefs(); renderTools(); }
function setTool(t) { ui.tool = t; renderTools(); renderHover(); }
function setMode(m) {
  if (!store.S) return;
  if (m === 'anim' && !store.S.animation?.name) { if (panel !== 'anim') openPanel('anim'); return say('Choose an animation to play.'); }
  if (store.S.mode !== m) store.set([['mode', m]]);
}

let recentSig = '';
function renderTools() {
  widgets.tools.forEach((b, i) => pressed(b, ui.tool === TOOLS[i][0]));
  widgets.undo.disabled = studio.frame() ? !studio.can(true) : !history.undo.length;
  widgets.redo.disabled = studio.frame() ? !studio.can(false) : !history.redo.length;
  widgets.palette.forEach((b, i) => pressed(b, PALETTE[i][0] === ui.color));
  if (recentSig !== ui.recent.join()) {
    recentSig = ui.recent.join();
    widgets.recent.replaceChildren(...ui.recent.map(c => {
      const b = h('button', { class: 'sw', title: `recent ${c}`, ariaLabel: `Recent colour ${c}`, onclick: () => setColor(c, false) }, h('b', { color: shown(c) }, '█'));
      b.dataset.c = c;
      return b;
    }));
  }
  for (const b of widgets.recent.children) pressed(b, b.dataset.c === ui.color);
  widgets.well.set(ui.color);
  widgets.well2.set(ui.color2);
  widgets.second.hidden = ui.tool !== 'gradient';
  if (document.activeElement !== widgets.hex || G.isHex(widgets.hex.value)) widgets.hex.value = ui.color;
}

let layoutSig = '';
function renderTop() {
  const { mode, brightness, effect, power_sleep } = store.S, pw = snapshotPower();
  MODES.forEach((m, i) => pressed(widgets.modes[i], m === mode));
  widgets.bright.set(brightness);
  const edit = studio.editing();
  $('paintbar').hidden = edit ? !studio.frame() : mode === 'effect' || mode === 'anim';
  $('fxbar').hidden = !!edit || mode !== 'effect';
  $('animbar').hidden = !!edit || mode !== 'anim';
  studio.renderBar();

  const effects = store.snap.effects || {}, names = Object.keys(effects);
  if ($('effects').childElementCount !== names.length)
    $('effects').replaceChildren(...names.map(n => h('button', { onclick: () => store.set([['effect.name', n], ['mode', 'effect']]) }, n)));
  [...$('effects').children].forEach(b => pressed(b, b.textContent === effect.name));
  const has = effects[effect.name] || {};
  widgets.speed.el.hidden = !has.speed;
  widgets.fxcolorbox.hidden = !has.color;
  widgets.dirbox.hidden = !has.direction;
  widgets.speed.set(effect.speed);
  widgets.fxcolor.set(effect.color);
  widgets.dirs.forEach(b => pressed(b, b.textContent === effect.direction));

  setText(widgets.power, `${pw.on_battery ? 'battery' : 'AC'}, ${pw.profile || 'profile unknown'}${pw.sleeping ? '  zZz' : ''} `);
  widgets.override.hidden = !pw.sleeping && !pw.override;
  setText(widgets.override, pw.override ? 'lights kept on: let them sleep' : 'keep lights on');
  widgets.sleepOpt.set(power_sleep);

  const hw = store.snap.hw || {};
  const bad = ['keyboard', 'lightbar'].filter(d => hw[d] && hw[d] !== 'ok').map(d => `${d}: ${hw[d]}`);
  setText($('hw'), bad.join('\n'));
  $('hw').hidden = !bad.length;

  const sig = [$('paintbar').hidden, $('fxbar').hidden, $('animbar').hidden, bad.length, store.offline].join();
  if (sig !== layoutSig) { layoutSig = sig; fit(); }
}

function renderLightbar() {
  const { on, color, brightness } = store.S.lightbar, asleep = snapshotPower().sleeping;
  const lit = on && brightness > 0, n = grid.width;
  const g = !lit ? '─' : '░▒▓█'[Math.min(3, Math.floor(brightness / 25.1))];
  const label = ' lightbar ', left = (n - label.length) / 2;
  const el = $('lightbar');
  el.replaceChildren(g.repeat(left), h('span', {}, label), g.repeat(n - left - label.length));
  el.style.color = lit ? shown(color) : '';
  el.style.opacity = asleep ? '.38' : '';
  el.setAttribute('aria-label', `Lightbar, ${lit ? color : 'off'}. Press to use the brush colour.`);
  el.title = 'Click to use the brush colour';
  widgets.barOn.set(on);
  widgets.barBright.set(brightness);
  setText(widgets.barColor, `${color}   click the bar to give it the brush colour`);
}

function renderNet(offline, closed) {
  const el = $('net');
  el.hidden = !offline;
  el.replaceChildren(closed ? 'The glyphboard server does not answer. ' : 'The glyphboard server does not answer. Reconnecting when it is back; unsent strokes are kept.',
    ...(closed ? [h('button', { onclick: () => store.connect() }, 'try again')] : []));
  if (grid) fit();
}

/* ---------- panels ---------- */

function openPanel(id) {
  if (panel === 'cal' && cal) endCal(false);
  if (panel === 'anim' && id !== 'anim') studio.close();
  if (panel === 'check') { check.seen.clear(); check.down.clear(); markCheck(); }
  preview = null;
  say('');
  panel = id;
  for (const b of widgets.tabs) b.setAttribute('aria-expanded', String(b.dataset.id === id));
  const el = $('panel');
  el.hidden = !id;
  el.replaceChildren(...(id ? PANELS[id]() : []));
  render(); // fills the panel, so that fit() sees its real height
  fit();
  renderHover();
  renderTools();
  if (id === 'check') document.activeElement?.blur();
}

/* text */
const text = { area: null, base: '', stretch: false, cover: 30, overtype: true };

function textPanel() {
  text.base = G.toText(grid, painting());
  text.area = h('textarea', { spellcheck: false, value: text.base, wrap: 'off', ariaLabel: 'Painting as text', oninput: refreshPreview, onbeforeinput: overtype, onpaste: pasteArt });
  text.info = h('div', { class: 'dim', role: 'status' });
  text.apply = h('button', { class: 'act', onclick: applyText }, 'apply');
  text.revert = h('button', { class: 'act', onclick: revertText }, 'revert');
  const file = h('input', { type: 'file', accept: '.txt,.asc,.nfo,text/plain', hidden: true, onchange: async () => {
    const f = file.files[0];
    file.value = '';
    if (!f) return;
    if (f.size > 1e6) return say('That file is over 1 MB, too large for a keyboard.');
    text.area.value = await f.text();
    refreshPreview();
  } });
  text.shape = toggle('stretch to all keys', () => { text.stretch = !text.stretch; refreshPreview(); });
  text.coverBar = slider('lights at % ink', 1, 80, 16, v => { text.cover = v; refreshPreview(); });
  text.scaling = h('div', { class: 'group' }, text.shape.el, text.coverBar.el);
  const over = toggle('overtype', () => { text.overtype = !text.overtype; over.set(text.overtype); });
  over.set(text.overtype);
  refreshPreview();
  return [h('div', { class: 'cols' }, text.area, h('div', { class: 'stack' },
    h('div', { class: 'group' }, text.apply, text.revert),
    h('div', { class: 'group' },
      h('button', { onclick: copyText }, 'copy'),
      h('button', { onclick: () => file.click() }, 'load .txt'), file,
      h('button', { onclick: saveText }, 'save .txt'), over.el),
    text.info, text.scaling,
    h('p', { class: 'dim' }, 'Edit the characters, change a colour under "legend", or paste any ASCII art over it. Symbols without a legend line get the brush colour.')))];
}
const textClean = () => text.area.value === text.base;

function refreshPreview() {
  if (panel !== 'text' || !text.area) return;
  const clean = textClean();
  text.apply.disabled = text.revert.disabled = clean;
  text.shape.set(text.stretch);
  text.coverBar.set(text.cover);
  if (clean) {
    preview = null;
    text.scaling.hidden = true;
    setText(text.info, 'This is the painting on the keyboard.');
  } else {
    const t = G.splitText(text.area.value);
    let symbols;
    if (t.exact) {
      symbols = G.readExact(grid, t.art, G.splitText(text.base).art);
      setText(text.info, `Preview: ${Object.keys(symbols).length} keys lit.`);
    } else {
      const r = G.scaleArt(grid, t.art, { stretch: text.stretch, cover: text.cover / 100 });
      symbols = r.symbols;
      setText(text.info, r.width ? `Preview: ${r.width}x${r.height} characters scaled to ${Object.keys(symbols).length} keys.` : 'Nothing but blanks: this clears the board.');
    }
    text.scaling.hidden = t.exact;
    preview = G.paintSymbols(symbols, t.legend, ui.color);
  }
  render();
}
function syncText() { // painting changed under a text nobody edited
  if (preview || !text.area || !textClean()) return;
  const now = G.toText(grid, painting());
  if (now !== text.base) { text.base = now; text.area.value = now; }
}
function applyText() {
  const p = preview;
  if (!p) return;
  preview = null;
  text.base = text.area.value; // treat as clean; the sync below then shows the result
  applyPainting(p);
  syncText();
  refreshPreview();
  say('Applied. Ctrl+Z undoes it.');
}
function revertText() {
  text.base = text.area.value = G.toText(grid, painting());
  refreshPreview();
}
function insert(area, s) { // keeps the text box's own undo history
  if (!document.execCommand('insertText', false, s)) area.setRangeText(s, area.selectionStart, area.selectionEnd, 'end');
}
/** In our own form every column counts, so typing replaces instead of pushing the line to the right. */
function overtype(e) {
  const a = text.area, at = a.selectionStart;
  if (!text.overtype || at !== a.selectionEnd || e.isComposing || overtype.busy) return;
  const v = a.value, end = v.search(/^legend/m);
  if (!v.startsWith(G.HEADER) || at <= v.indexOf('\n') || (end >= 0 && at >= end)) return;
  const run = fn => { e.preventDefault(); overtype.busy = true; try { fn(); } finally { overtype.busy = false; } };
  if (e.inputType === 'insertText' && e.data?.length === 1) {
    if (at < v.length && v[at] !== '\n') run(() => { a.setSelectionRange(at, at + 1); insert(a, e.data); });
    else e.preventDefault(); // past the last column
  } else if (e.inputType === 'deleteContentBackward') {
    if (v[at - 1] === '\n') e.preventDefault();
    else run(() => { a.setSelectionRange(at - 1, at); insert(a, ' '); a.setSelectionRange(at - 1, at - 1); });
  }
}
function pasteArt(e) { // a whole picture replaces the text instead of landing in the middle of it
  const s = e.clipboardData?.getData('text/plain') || '';
  if (!s.trim().includes('\n') || !text.area.value.startsWith(G.HEADER)) return;
  e.preventDefault();
  overtype.busy = true;
  text.area.select();
  insert(text.area, s);
  overtype.busy = false;
  text.area.scrollTop = 0;
  refreshPreview();
}
async function copyText() {
  try { await navigator.clipboard.writeText(text.area.value); } catch {
    text.area.select();
    document.execCommand('copy');
  }
  say('Copied.');
}
function saveText() {
  const url = URL.createObjectURL(new Blob([text.area.value], { type: 'text/plain' }));
  h('a', { href: url, download: 'glyphboard.txt' }).click();
  URL.revokeObjectURL(url);
}

/* saved artworks */
const art = { list: null, sig: '' };

function picture(p, width) {
  return h('pre', { ariaHidden: 'true' }, G.thumbnail(grid, p, width).flatMap((runs, i) =>
    [i ? '\n' : null, ...runs.map(r => (r.color ? h('span', { color: shown(r.color) }, r.text) : r.text))]));
}
function card(name, p, saved) {
  const load = () => { applyPainting(p); say(`Loaded ${name}. Ctrl+Z brings the old painting back.`); };
  const del = h('button', { ariaLabel: `Delete ${name}`, onblur: () => { setText(del, 'delete'); del.dataset.armed = ''; }, onclick: async () => {
    if (!del.dataset.armed) { del.dataset.armed = '1'; setText(del, 'really delete?'); return; }
    try { await store.call('DELETE', '/api/art/' + encodeURIComponent(name)); say(`Deleted ${name}.`); } catch (e) { say(e.message); }
  } }, 'delete');
  return h('div', { class: 'card' },
    h('button', { class: 'pic', ariaLabel: `Load ${name}`, onclick: load }, picture(p)),
    h('div', { class: 'name' }, h('span', { title: name }, name), saved && del));
}
function saveName(s) {
  const n = s.trim();
  if (!n) say('Give it a name first.');
  else if (n === '.' || n === '..' || n.includes('/')) say('A name cannot contain "/" or be only dots.');
  else return n;
  return '';
}
function artPanel() {
  const name = h('input', { class: 'field', maxLength: 60, placeholder: 'name', ariaLabel: 'Name for this painting' });
  const save = async e => {
    e.preventDefault();
    const n = saveName(name.value);
    if (!n) return;
    if (store.S.art?.[n] && save.sure !== n) { save.sure = n; return say(`"${n}" exists. Save again to replace it.`); }
    save.sure = '';
    const { colors } = painting();
    try { await store.call('PUT', '/api/art/' + encodeURIComponent(n), { colors, glyphs: {} }); name.value = ''; say(`Saved ${n}.`); } catch (err) { say(err.message); }
  };
  art.list = h('div', { class: 'art' });
  art.sig = null;
  return [h('form', { class: 'line', onsubmit: save }, h('span', { class: 'dim' }, 'save this painting as'), name,
    h('button', { class: 'act', onclick: save }, 'save')), art.list];
}
function renderArt() {
  const mine = store.snap.state.art || {}, sig = JSON.stringify(mine);
  if (sig === art.sig) return;
  art.sig = sig;
  art.list.replaceChildren(...Object.entries(mine).map(([n, p]) => card(n, p, true)),
    ...Object.entries(G.starters(grid)).map(([n, p]) => card(n, p, false)));
}

/* key check */
function checkPanel() {
  check.esc = 0;
  check.last = '';
  return [h('p', {}, 'Press every key. It should light up at the place where you pressed it; tested keys stay marked. Shortcuts are off while this is open.'),
    h('p', { class: 'dim' }, 'Fn is handled by the keyboard and never reaches a browser. The desktop may keep some keys for itself: Win, PrtSc and the Fn combinations.'),
    h('button', { class: 'act', onclick: () => openPanel(null) }, 'done'), h('span', { class: 'dim' }, '  or press Esc twice')];
}
function markCheck() {
  for (const [id, k] of keyEls) {
    k.el.classList.toggle('seen', check.seen.has(id));
    k.el.classList.toggle('down', check.down.has(id));
  }
}
function onCheckKey(e) {
  e.preventDefault();
  e.stopImmediatePropagation();
  const k = grid.keys.find(x => x.code === e.code);
  if (e.type === 'keyup') { if (k) check.down.delete(k.id); return markCheck(); }
  if (e.repeat) return;
  check.esc = e.code === 'Escape' ? check.esc + 1 : 0;
  if (check.esc === 2) return openPanel(null);
  if (k) { check.seen.add(k.id); check.down.add(k.id); }
  check.last = k ? `${e.code} = ${keyEls.get(k.id).name}${e.key.length === 1 && e.key !== ' ' ? `, types ${e.key}` : ''}`
    : `${e.code || 'no code'} (${e.key}) is not in the layout`;
  markCheck();
  renderNote();
}

/* calibration */
const ROWS = ['bottom row', 'Z row', 'A row', 'Q row', 'number row', 'F row'];
function expected(led) {
  const o = store.S.led_overrides;
  return grid.keys.find(k => (o[k.id] || k.leds).includes(led))?.id || null;
}
function calPanel() {
  cal = null;
  const { led_rows: R, led_cols: C } = grid.layout;
  const leds = rows => rows.flatMap(r => Array.from({ length: C }, (_, c) => `${r},${c}`));
  const all = Array.from({ length: R }, (_, i) => R - 1 - i);
  return calView = [h('p', {}, 'Use this when a painted key lights up in the wrong place. One light at a time turns white; click the key that lit up, or "none". Nothing changes until you save.'),
    h('div', { class: 'group' }, h('button', { class: 'act', onclick: () => startCal(leds(all)) }, `all ${R * C} lights`),
      h('span', { class: 'dim' }, '  or only the '), all.map(r => h('button', { onclick: () => startCal(leds([r])) }, ROWS[r] || `row ${r}`))),
    h('p', {}), widgets.calReset = h('button', { class: 'act', onclick: resetCal })];
}
let calView = [];
function renderCalReset() {
  if (cal || !widgets.calReset) return;
  const n = Object.keys(store.S.led_overrides).length;
  widgets.calReset.disabled = !n;
  if (!widgets.calReset.dataset.armed) setText(widgets.calReset, n ? `reset ${n} changed keys to defaults` : 'no changes to the default map');
}
function resetCal() {
  store.set(Object.keys(store.S.led_overrides).map(id => ['led_overrides.' + id, null]));
  say('Light map is back to defaults.');
}
let identifying = Promise.resolve();
function identify(led) { // one at a time, in order
  identifying = identifying.then(() => store.api('POST', '/api/identify', { led })).catch(e => {
    say(e.message);
    if (led !== null && cal) endCal(false);
  });
}
function startCal(leds) {
  if (snapshotPower().sleeping) return say('The lights are asleep. Press "keep lights on" first.');
  cal = { leds, i: 0, answers: new Map() };
  $('panel').replaceChildren(
    h('div', { class: 'group' },
      widgets.calYes = h('button', { class: 'act', onclick: () => confirmCal() }, 'as expected'),
      h('button', { class: 'act', onclick: () => answer(null) }, h('u', {}, 'n'), 'one'),
      h('button', { onclick: () => stepCal(1) }, h('u', {}, 's'), 'kip'),
      h('button', { onclick: () => stepCal(-1) }, 'back'),
      h('span', { class: 'dim' }, '   '),
      h('button', { class: 'act', onclick: () => endCal(true) }, 'save and finish'),
      h('button', { class: 'act', onclick: () => endCal(false) }, 'cancel')),
    widgets.calInfo = h('p', { class: 'dim', role: 'status' }));
  document.activeElement?.blur();
  fit();
  showCal();
}
function showCal() {
  const led = cal.leds[cal.i], want = expected(led), done = new Set(cal.answers.values());
  for (const [id, k] of keyEls) {
    k.el.classList.toggle('expect', id === want);
    k.el.classList.toggle('answered', done.has(id));
  }
  widgets.calYes.disabled = !want;
  setText(widgets.calInfo, `Light ${cal.i + 1} of ${cal.leds.length}. ${cal.answers.size} answered.`);
  render();
  identify(led);
}
function answer(id) { cal.answers.set(cal.leds[cal.i], id); stepCal(1); }
function confirmCal() { const id = expected(cal.leds[cal.i]); if (id) answer(id); }
function stepCal(d) {
  const i = cal.i + d;
  if (i < 0) return;
  if (i >= cal.leds.length) { say('That was the last light. Save or cancel.'); setText(widgets.calInfo, `All ${cal.leds.length} lights shown, ${cal.answers.size} answered. Save or cancel.`); return; }
  cal.i = i;
  showCal();
}
function endCal(save) {
  const answers = cal.answers;
  cal = null;
  for (const k of keyEls.values()) k.el.classList.remove('expect', 'answered');
  if (save) {
    const patch = Object.entries(G.overridesFrom(grid, store.S.led_overrides, answers));
    if (patch.length) store.set(patch.map(([id, v]) => ['led_overrides.' + id, v]));
    say(patch.length ? `Saved: ${patch.length} keys changed.` : 'The map was right already; nothing changed.');
  }
  identify(null);
  if (panel === 'cal') { $('panel').replaceChildren(...calPanel()); fit(); render(); }
}
addEventListener('pagehide', () => { if (cal) identify(null); });

/* help */
function helpPanel() {
  const list = (title, rows) => h('div', {}, h('h2', {}, title), h('dl', {}, rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])));
  return [h('div', { class: 'help' },
    list('Painting', [['drag', 'paint'], ['right button', 'clear'], ['Alt-click, or I', 'pick up the colour under the pointer'],
      ['1 to 9, 0', 'palette colour'], ['X', 'swap the two gradient colours'],
      ['Ctrl+Z', 'undo'], ['Ctrl+Shift+Z', 'redo']]),
    list('Tools', TOOLS.map(([t, k, d]) => [`${k.toUpperCase()}  ${t}`, d])),
    list('Without a mouse', [['Tab', 'to the keyboard'], ['arrows', 'move between keys'], ['Enter', 'use the tool'], ['Delete', 'clear the key']]),
    list('Good to know', [['░▒▓█', 'show how bright a colour is; the lights get the colour itself'],
      ['pictures', 'drop one anywhere on this page, or paste it, to make an animation'],
      ['sleep', 'in the power saver profile on battery the lights turn off; your edits wait'],
      ['effects', 'run inside the keyboard and cost no processor time']]))];
}

const PANELS = { text: textPanel, art: artPanel, anim: () => studio.panel(), check: checkPanel, cal: calPanel, help: helpPanel };

/* ---------- shortcuts ---------- */

function onKey(e) {
  if (!store.S) return;
  if (panel === 'check') {
    // The "done" button must still work with the keyboard, but only when it was focused on purpose.
    return onCheckKey(e);
  }
  if (e.type !== 'keydown') return;
  const t = e.target, typing = t.matches?.('textarea, input:not([type=range]):not([type=color])');
  if (typing) return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    if (k === 'z') { e.preventDefault(); if (!drag && !cal) (e.shiftKey ? redo : undo)(); }
    if (k === 'y') { e.preventDefault(); if (!drag && !cal) redo(); }
    return;
  }
  if (e.altKey || e.metaKey || e.ctrlKey) return;
  if (k === ' ' && studio.showing() && t.tagName !== 'BUTTON' && !(t.dataset?.id && studio.frame())) { e.preventDefault(); return studio.toggle(); }
  if (cal) {
    if (k === 'enter' && t.tagName !== 'BUTTON') { e.preventDefault(); if (!e.repeat) confirmCal(); }
    else if (e.repeat) return;
    else if (k === 'n') answer(null);
    else if (k === 's') stepCal(1);
    else if (k === 'escape') endCal(false);
    return;
  }
  const tool = TOOLS.find(x => x[1] === k);
  if (tool) setTool(tool[0]);
  else if (/^[0-9]$/.test(k)) setColor(PALETTE[(+k + 9) % 10][0]);
  else if (k === 'x') swap();
  else if (k === 'i' && hover) pick(hover.id);
  else if (k === '?') openPanel(panel === 'help' ? null : 'help');
  else if (k === 'escape' && panel) openPanel(null);
}
addEventListener('keydown', onKey, true);
addEventListener('keyup', onKey, true);
addEventListener('blur', () => { if (check.down.size) { check.down.clear(); markCheck(); } });
addEventListener('resize', () => { if (grid) fit(); });

/* ---------- animations ---------- */

const studio = createStudio({
  h, $, G, store, slider, toggle, colorWell, pressed, setText, shown, say, render, fit, drawFilm, openPanel, applyPainting, renderTools,
  grid: () => grid, panel: () => panel, power: snapshotPower, cell: () => [cw, lh], saveName, picture,
});

/* ---------- start ---------- */

async function start() {
  buildControls();
  renderTools();
  try {
    grid = G.buildGrid(await store.api('GET', '/api/layout'));
  } catch (e) {
    $('net').hidden = false;
    $('net').replaceChildren(`Cannot load the keyboard layout: ${e.message}. `, h('button', { onclick: () => location.reload() }, 'reload'));
    return;
  }
  buildBoard();
  fit();
  store.connect();
}
start();
