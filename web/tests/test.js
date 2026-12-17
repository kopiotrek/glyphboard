// SPDX-License-Identifier: GPL-2.0-or-later
// Open /tests/test.html on the running server. The title says "pass" or "FAIL".
import * as G from '../grid.js';
import * as A from '../anim.js';

const layout = await (await fetch('/api/layout')).json();
const g = G.buildGrid(layout);
const brush = '#112233';
const results = [];
const eq = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} is not ${JSON.stringify(b)}`); };
const ok = (v, m = 'not true') => { if (!v) throw new Error(m); };
const test = (name, fn) => { try { fn(); results.push(`ok    ${name}`); } catch (e) { results.push(`FAIL  ${name}: ${e.message}`); } };

test('canvas size', () => { eq([g.lattice.length, g.lattice.every(l => l.length === 91)], [22, true]); });
test('every key has its own cells', () => {
  const seen = new Set();
  for (const k of g.keys) {
    ok(g.cells.get(k.id).length >= 2, k.id);
    for (const r of g.cells.get(k.id)) for (let c = r.col; c < r.col + r.len; c++) {
      ok(!seen.has(r.line + ',' + c), `${k.id} overlaps`);
      ok(g.lattice[r.line][c] === ' ', `${k.id} covers a border`);
      seen.add(r.line + ',' + c);
    }
  }
});
test('borders join: every arm meets an arm', () => {
  const R = '─┌└├┬┴┼', L = '─┐┘┤┬┴┼', D = '│┌┐├┤┬┼', U = '│└┘├┤┴┼';
  g.lattice.forEach((l, y) => [...l].forEach((ch, x) => {
    eq(R.includes(ch), L.includes(l[x + 1] || ' ') && l[x + 1] !== undefined);
    eq(D.includes(ch), g.lattice[y + 1] !== undefined && U.includes(g.lattice[y + 1][x]));
  }));
});
test('Enter is one shape without an inner line', () => {
  const runs = g.cells.get('enter');
  eq(runs.map(r => [r.line, r.col, r.len]), [[7, 68, 6], [8, 68, 6], [9, 69, 5], [10, 69, 5], [11, 69, 5]]);
});
test('tall numpad keys', () => { eq(g.cells.get('numadd').length, 5); eq(g.cells.get('numenter').length, 5); });
test('nothing drawn where no key is', () => {
  ok(g.lattice[20].slice(0, 59).trim() === '');
  eq(g.lattice[16].slice(60, 64), '    ');
  eq(g.owner(60, 5), null);
});
test('labels fit and keep fill', () => {
  for (const k of g.keys) {
    const runs = G.keyRuns(g, k, '#');
    eq(runs.flatMap(r => [...r.text].filter((c, i) => r.marks[i] === 1)).join(''), k.label);
    ok(runs.some(r => r.marks.includes(0)), k.id);
  }
});
test('flood fill', () => {
  eq(G.floodKeys(g, {}, 'q').length, g.keys.length);
  const c = { w: '#ff0000', e: '#ff0000', s: '#ff0000', p: '#ff0000', d: '#00ff00' };
  eq(G.floodKeys(g, c, 'w').sort(), ['e', 's', 'w']);
  eq(G.floodKeys(g, c, 'd'), ['d']);
});
test('row and column', () => {
  ok(G.rowKeys(g, 3).includes('enter') && G.rowKeys(g, 3).includes('numadd') && G.rowKeys(g, 2).includes('enter'));
  eq(G.columnKeys(g, 1), ['esc', 'section', 'tab', 'caps', 'lshift', 'lctrl']);
});
test('arrow navigation reaches every key', () => {
  const seen = new Set(['a']), todo = ['a'];
  while (todo.length) { const id = todo.pop(); for (const d of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const n = G.nextKey(g, id, ...d); if (n && !seen.has(n)) { seen.add(n); todo.push(n); } } }
  eq(g.keys.filter(k => !seen.has(k.id)).map(k => k.id), []);
  eq([G.nextKey(g, 'g', 1, 0), G.nextKey(g, 'g', -1, 0), G.nextKey(g, 'up', 0, 1)], ['h', 'f', 'down']);
});
test('text round trip', () => {
  for (const [name, p] of Object.entries(G.starters(g))) {
    const text = G.toText(g, p), t = G.splitText(text);
    ok(t.exact, name);
    eq(t.art.length, 7);
    const q = G.paintSymbols(G.readExact(g, t.art), t.legend, brush);
    eq(Object.entries(q.colors).sort(), Object.entries(p.colors).sort());
  }
});
test('text round trip with a colour per key', () => {
  const p = { colors: {} };
  g.keys.forEach((k, i) => { p.colors[k.id] = G.toHex([i, 255 - i, 7]); });
  const t = G.splitText(G.toText(g, p));
  eq(Object.keys(t.legend).length, g.keys.length);
  eq(G.paintSymbols(G.readExact(g, t.art), t.legend, brush).colors, p.colors);
});
test('one edited character wins its key', () => {
  const p = { colors: { space: '#ff0000' } };
  const a = G.splitText(G.toText(g, p)).art, b = [...a];
  b[5] = b[5].slice(0, 30) + '@' + b[5].slice(31);
  eq(G.readExact(g, b, a), { space: '@' });
  b[5] = a[5].slice(0, 30) + ' ' + a[5].slice(31);
  eq(G.readExact(g, b, a), {});
});
test('scaling: a full block lights everything when stretched', () => {
  eq(Object.keys(G.scaleArt(g, ['##', '##'], { stretch: true }).symbols).length, g.keys.length);
});
test('scaling: halves stay halves', () => {
  const s = G.scaleArt(g, ['', '  ab', '  ab', ''], { stretch: true });
  eq([s.width, s.height, s.symbols.esc, s.symbols.pgdn, s.symbols.num5], [2, 2, 'a', 'b', 'b']);
});
test('scaling: shape is kept and centred', () => {
  const s = G.scaleArt(g, Array(21).fill('#'.repeat(21))).symbols;
  ok(!s.esc && !s.pgdn && s.j && s.k);
});
test('scaling: cover threshold', () => {
  const art = Array.from({ length: 21 }, (_, y) => Array.from({ length: 90 }, (_, x) => ((x + y) % 4 ? ' ' : '*')).join(''));
  art[0] = '*' + ' '.repeat(88) + '*'; art[20] = art[0];
  ok(Object.keys(G.scaleArt(g, art, { cover: 0.1 }).symbols).length > 90);
  eq(Object.keys(G.scaleArt(g, art, { cover: 0.6 }).symbols).length, 0);
});
test('scaling: empty and huge input', () => {
  eq(G.scaleArt(g, ['', '   ']).symbols, {});
  ok(Object.keys(G.scaleArt(g, Array(3000).fill('x'.repeat(5000)), { stretch: true }).symbols).length === g.keys.length);
});
test('legend colours, tabs, CRLF', () => {
  const t = G.splitText('\tA\r\nB\r\nlegend\r\nA = #FF0000\r\nB = #00ff00 as #\r\n');
  eq(t, { exact: false, legend: { A: '#ff0000', B: '#00ff00' }, art: ['        A', 'B'] });
  eq(G.paintSymbols({ q: 'A', w: 'B', e: 'Z' }, t.legend, brush).colors, { q: '#ff0000', w: '#00ff00', e: '#112233' });
});
test('gradient ends', () => {
  const c = G.gradient(g, { x: 2, y: 3 }, { x: 88, y: 3 }, '#ff0000', '#0000ff');
  eq([c.pgdn, c.esc[1]], ['#0000ff', 'f']);
  eq(G.gradient(g, { x: 5, y: 3 }, { x: 5, y: 3 }, '#ff0000', '#0000ff').q, '#ff0000');
});
test('calibration patch', () => {
  eq(G.overridesFrom(g, {}, new Map([['3,2', 'q'], ['3,3', 'w']])), {});
  eq(G.overridesFrom(g, {}, new Map([['3,2', 'w'], ['3,3', 'q']])), { q: ['3,3'], w: ['3,2'] });
  eq(G.overridesFrom(g, {}, new Map([['3,2', null]])), { q: [] });
  eq(G.overridesFrom(g, { q: ['3,3'], w: ['3,2'] }, new Map([['3,2', 'q'], ['3,3', 'w']])), { q: null, w: null });
});

test('one character per colour, files with glyphs still load', () => {
  const t = G.toText(g, { colors: { q: '#ff0000', w: '#ff0000', e: '#00ff00' } });
  ok(t.endsWith('legend\n# = #ff0000\n@ = #00ff00\n'), t);
  eq(G.splitText('x\nlegend\n▓ = #ff0000\na = #ffd000 as ▓\n').legend, { '▓': '#ff0000', a: '#ffd000' });
});
test('fill character follows brightness', () => {
  eq(['#000040', '#1430ff', '#ff0000', '#00ff30', '#ffffff'].map(G.glyphFor), ['░', '▒', '▓', '█', '█']);
});

/* ---------- animations ---------- */

const N = g.keys.length, idx = id => g.keys.findIndex(k => k.id === id);
const at = (bytes, id) => [...bytes.subarray(idx(id) * 3, idx(id) * 3 + 3)];
const bitmap = (w, h, fn) => {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d.set(fn(x, y), (y * w + x) * 4);
  return d;
};
const RED = [255, 0, 0, 255], BLUE = [0, 0, 255, 255], NONE = [255, 255, 255, 0];
const recipe = (motion, view, adj) => {
  const r = A.newRecipe('picture');
  r.adj = { ...A.NEUTRAL, ...adj };
  Object.assign(r.motion, motion); Object.assign(r.view, view);
  return r;
};
const noise = (w, h) => A.makePic(w, h, bitmap(w, h, (x, y) => [(x * 37 + y * 91) % 256, (x * 83) % 256, (y * 57 + x * 11) % 256, 255]));
const scene = (pic, ...r) => A.makeScene(g, recipe(...r), [pic]);
const near = (a, b, d = 1) => [...a].every((v, i) => Math.abs(v - b[i]) <= d);

test('area average is in linear light', () => {
  const s = scene(A.makePic(2, 1, bitmap(2, 1, x => (x ? RED : [0, 0, 0, 255]))), { type: 'still' }, { fit: 'stretch' });
  const p = A.makePic(95, 7, bitmap(95, 7, x => (x % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255])));
  const space = at(A.renderPhase(scene(p, { type: 'still' }, { fit: 'stretch' }), 0), 'space')[0];
  ok(space > 180 && space < 196, space); // half the light is about 188, not 128
  eq([at(A.renderPhase(s, 0), 'a'), at(A.renderPhase(s, 0), 'num5')], [[0, 0, 0], [255, 0, 0]]);
});
test('seamless wrap: one full loop later it is the same frame', () => {
  for (const type of ['left', 'right', 'up', 'down']) for (const gap of [0, 3.7]) {
    const s = scene(noise(131, 23), { type, gap });
    ok(near(A.renderPhase(s, 0), A.renderPhase(s, 1)), type);
    ok(near(A.renderPhase(s, 0), A.renderPhase(s, 1 - 1e-7)), type + ' just before the end');
    ok(near(A.renderPhase(s, 0.25), A.renderPhase(s, 3.25)), type);
  }
});
test('every motion returns to its start', () => {
  for (const type of Object.keys(A.MOTIONS)) {
    const s = scene(noise(76, 28), { type });
    ok(near(A.renderPhase(s, 0), A.renderPhase(s, 1 - 1e-7)), type);
  }
});
test('last step of a slide is as small as the others', () => {
  const s = scene(A.makePic(190, 70, bitmap(190, 70, x => { const v = 128 + 100 * Math.sin(x / 190 * 2 * Math.PI); return [v, v, v, 255]; })), { type: 'left', loop: 6 });
  const { frames } = A.compile(s, 12), step = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  const steps = frames.map((f, i) => step(f, frames[(i + 1) % frames.length]));
  eq(frames.length, 72);
  ok(steps[71] <= Math.max(...steps.slice(0, 71)) + 1, steps[71]);
});
test('slide left moves from right to left', () => {
  // a red bar, 1 key wide, in a picture as wide as the board
  const s = scene(A.makePic(19, 7, bitmap(19, 7, x => (x === 15 ? RED : NONE))), { type: 'left' }, { fit: 'stretch' });
  const middle = p => { const b = A.renderPhase(s, p); let x = 0, w = 0; g.keys.forEach((k, i) => { x += g.centers.get(k.id).x * b[i * 3]; w += b[i * 3]; }); return x / w; };
  const xs = [0, 0.2, 0.4, 0.6].map(middle);
  ok(xs[0] > xs[1] && xs[1] > xs[2] && xs[2] > xs[3], xs.join());
  ok(Math.abs(xs[0] - xs[1] - 19) < 4, 'a fifth of the loop is a fifth of the board');
  s.motion = { ...s.motion, reverse: true };
  ok(middle(0.2) > middle(0) || middle(0.1) > middle(0));
});
test('subpixel: a tiny step changes the picture a little', () => {
  const s = scene(noise(40, 15), { type: 'left' }), a = A.renderPhase(s, 0.1), b = A.renderPhase(s, 0.1 + 0.02 / 19);
  ok(a.some((v, i) => v !== b[i]) && near(a, b, 20));
});
test('aspect ratio: a square picture covers a square of keys', () => {
  const p = A.makePic(10, 10, bitmap(10, 10, () => RED)), b = { w: 19, h: 7 };
  eq(A.placePic(b, p, { fit: 'contain', zoom: 1, pan: [0, 0] }), { w: 7, h: 7, x: 6, y: 0 });
  eq(A.placePic(b, p, { fit: 'cover', zoom: 1, pan: [0, 0] }), { w: 19, h: 19, x: 0, y: -6 });
  const f = A.renderPhase(scene(p, { type: 'still' }, { fit: 'contain' }), 0);
  eq(['f5', 'f7', 'f9', 'f12', 'ins'].map(id => at(f, id)[0] > 0), [false, true, true, true, false]);
});
test('wide pictures slide over their whole width', () => {
  const s = scene(A.makePic(400, 40, bitmap(400, 40, x => (x < 100 ? RED : BLUE))), { type: 'left', loop: 10 });
  const reds = A.compile(s, 10).frames.filter(f => at(f, 'g')[0] > 200).length;
  ok(Math.abs(reds - 25) <= 2, reds);
});
test('gap is unlit', () => {
  const s = scene(A.makePic(19, 7, bitmap(19, 7, () => RED)), { type: 'left', gap: 19 });
  ok(A.renderPhase(s, 0.5).every(v => v === 0));
});
test('transparent pixels are unlit', () => {
  const f = A.renderPhase(scene(A.makePic(2, 1, bitmap(2, 1, x => (x ? NONE : BLUE))), { type: 'still' }, { fit: 'stretch' }, { contrast: 50 }), 0);
  eq([at(f, 'num5'), at(f, 'q')[2] > 0], [[0, 0, 0], true]);
  eq(Object.keys(A.bytesToPainting(g, f).colors).includes('num5'), false);
});
test('adjustments', () => {
  eq(A.adjust([0.5, 0.5, 0.5], { ...A.NEUTRAL, saturation: 200 }).map(v => Math.round(v * 100)), [50, 50, 50]);
  eq(A.adjust([0.1, 0, 0], { ...A.NEUTRAL, black: 20 }), [0, 0, 0]);
  eq(A.adjust([1, 0, 0], { ...A.NEUTRAL, hue: 120 }).map(v => Math.round(v * 10) / 10), [0, 1, 0]);
});
test('fps is lowered to stay within 480 frames', () => {
  const s = scene(noise(19, 7), { type: 'left', loop: 60 });
  const t = A.timing(s, 12);
  eq([t.fps, t.count, t.lowered, t.seconds], [8, 480, true, 60]);
  eq(A.timing(scene(noise(19, 7), { type: 'left', loop: 120 }), 25).count, 480);
  eq(A.timing(scene(noise(19, 7), { type: 'still' }), 12).count, 1);
});
test('base64: 4 characters for every key', () => {
  const f = A.renderPhase(scene(noise(50, 20), { type: 'still' }), 0);
  eq([f.length, A.encode(f).length], [N * 3, N * 4]);
  eq([...A.decode(A.encode(f))], [...f]);
});
test('stored keys in another order are put right', () => {
  const o = { keys: ['w', 'q'], frames: [btoa('\x01\x02\x03\x04\x05\x06')] };
  const [f] = A.readAnimation(g, o);
  eq([at(f, 'w'), at(f, 'q'), at(f, 'e')], [[1, 2, 3], [4, 5, 6], [0, 0, 0]]);
});
test('painted frames: exact colours, hold, fade, round trip', () => {
  const frames = [{ colors: { q: '#ff0000', space: '#123456' }, hold: 0.5, fade: 0 }, { colors: { q: '#0000ff' }, hold: 0.5, fade: 1 }];
  const packed = A.packFrames(g, frames);
  eq(A.unpackFrames(g, packed), frames);
  const bytes = frames.map(f => A.paintingToBytes(g, f));
  const s = A.makeScene(g, A.newRecipe('frames'), bytes.map(b => A.picFromBytes(g, b)), frames, bytes);
  const f = A.compile(s, 10).frames;
  eq([f.length, at(f[0], 'space'), at(f[4], 'q'), at(f[5], 'q')], [20, [0x12, 0x34, 0x56], [255, 0, 0], [0, 0, 255]]);
  ok(at(f[15], 'q')[0] > 150 && at(f[15], 'q')[2] > 150, 'halfway the fade');
});
test('a painting can slide', () => {
  const colors = { a: '#ff0000' }, b = A.paintingToBytes(g, { colors }), r = A.newRecipe('frames');
  r.motion = { type: 'right', loop: 5, gap: 0, reverse: false };
  const s = A.makeScene(g, r, [A.picFromBytes(g, b)], [{ hold: 1, fade: 0 }], [b]);
  ok(at(A.renderPhase(s, 0), 'a')[0] > 200 && !at(A.renderPhase(s, 0), 's')[0]);
  ok(at(A.renderPhase(s, 1 / 19), 's')[0] > 200);
});
test('moving pictures play a whole number of times', () => {
  const pics = [RED, BLUE].map(c => A.makePic(1, 1, bitmap(1, 1, () => c)));
  const s = A.makeScene(g, recipe({ type: 'left', loop: 5 }, { fit: 'stretch' }), pics, [{ hold: 1, fade: 0 }, { hold: 1, fade: 0 }]);
  const f = A.compile(s, 10).frames, turns = f.filter((x, i) => at(x, 'a')[0] !== at(f[(i + 1) % f.length], 'a')[0]).length;
  eq(turns % 2, 0);
  eq([at(f[0], 'a'), at(f[f.length - 1], 'a')], [[255, 0, 0], [0, 0, 255]]);
});
test('font: five rows, equal widths, letters of both languages', () => {
  for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZÅÄÖĄĆĘŁŃÓŚŹŻ0123456789.,!?:;-+=()/♥') {
    const r = A.glyphRows(c);
    ok(r.length === 5 && r.every(x => x.length === r[0].length && /^[01]+$/.test(x)), c);
    ok(c === '?' || r !== A.glyphRows('?'), c + ' is missing');
  }
  ok(new Set([...'OÖÓ0'].map(c => A.glyphRows(c).join())).size === 4);
  eq(A.glyphRows('å'), A.glyphRows('Å'));
  eq(A.glyphRows('è'), A.glyphRows('E'));
});
test('text lies on the upper rows', () => {
  const t = A.textPixels({ s: 'I', color: '#ffffff', color2: '#000000', paint: 'one', back: null });
  eq([t.w, t.h, [0, 1, 2, 3, 4, 5, 6].map(y => t.rgba[y * 4 + 3])], [1, 7, [255, 255, 255, 255, 255, 0, 0]]);
});
const says = (s, motion, text) => {
  const r = A.newRecipe('text');
  Object.assign(r.text, { s, color: '#ffffff' }, text); Object.assign(r.motion, motion);
  const t = A.textPixels(r.text);
  return A.makeScene(g, r, [A.makePic(t.w, t.h, t.rgba, false)]);
};
const lit = b => g.keys.filter((k, i) => b[i * 3] > 127).map(k => k.id);
test('text: strokes are whole keys, never stretched, on real key columns', () => {
  const f = A.renderPhase(says('L', { type: 'still' }), 0); // 3 wide, centred: columns 8 to 10
  eq(lit(f).sort(), ['f9', '8', 'i', 'k', 'm', 'comma', 'dot'].sort());
});
test('text: crisp in every frame, moves by whole keys, same letter shape', () => {
  const s = says('I', { type: 'left', loop: 8, gap: 18 }), rows = ['1 2 3 4 5 6 7 8 9 0 plus acute', 'q w e r t y u i o p aring diaeresis', 'a s d f g h j k l odia adia apostrophe', 'less z x c v b n m comma dot minus'].map(x => x.split(' '));
  let seen = 0;
  for (const f of A.compile(s, 25).frames) {
    const on = rows.map(r => r.flatMap((id, i) => (at(f, id)[0] ? [i] : [])));
    ok(g.keys.map(k => k.id).every(id => [0, 255].includes(at(f, id)[0])), 'half lit');
    if (on.every(r => r.length === 1)) { seen++; eq(new Set(on.map(r => r[0])).size, 1); }
  }
  ok(seen > 80, seen);
});
test('text: background and reading speed', () => {
  const f = A.renderPhase(says('I', { type: 'still' }, { back: '#102030' }), 0);
  eq([at(f, 'q'), at(f, 'space')], [[16, 32, 48], [16, 32, 48]]);
  const r = A.newRecipe('text');
  eq(A.readableLoop(r), 8);
  r.text.s = 'A LONG SENTENCE TO READ';
  ok(A.readableLoop(r) >= 20, A.readableLoop(r));
});
test('real geometry: F row, numpad and signs of wide keys', () => {
  const box = id => g.byId.get(id).light, mid = id => (box(id)[0] + box(id)[2]) / 2;
  ok(box('f5')[3] - box('f5')[1] < 0.6 && box('num5')[2] - box('num5')[0] < 0.85);
  ok(mid('backspace') > 14 && mid('rshift') > 14 && mid('caps') < 1);
  ok(Math.abs(mid('a') - mid('q') - 0.26) < 0.01 && Math.abs(mid('up') - mid('down')) < 0.02);
  for (const k of g.keys) ok(box(k.id)[0] >= 0 && box(k.id)[2] <= 17.951 && box(k.id)[3] <= 6.541, k.id);
});
test('built-in pictures and ready-made animations', () => {
  for (const n of A.GENERATORS) { const p = A.generate(n); ok(p.rgba.some((v, i) => i % 4 < 3 && v > 100), n); }
  for (const [n, r] of Object.entries(A.readyMade())) eq(A.cleanRecipe(JSON.parse(JSON.stringify(r)), N), r);
});
test('recipes from storage are checked', () => {
  eq(A.cleanRecipe({ kind: 'picture', pic: { src: 'https://example.org/x.png' } }, N), null);
  eq(A.cleanRecipe({ kind: 'picture', pic: { src: 'data:image/svg+xml;base64,AAAA' } }, N), null);
  eq(A.cleanRecipe({}, N), null);
  const r = A.cleanRecipe({ kind: 'text', motion: { type: 'constructor', loop: 1e9, gap: 'x' }, text: { s: 5, color: 'red' } }, N);
  eq([r.motion.type, r.motion.loop, r.motion.gap, r.text.s, r.text.color], ['left', 120, 6, '', '#ffffff']);
});
test('shrinking averages light and keeps transparency', () => {
  const s = A.shrink(4, 2, bitmap(4, 2, x => (x < 2 ? (x ? [255, 255, 255, 255] : [0, 0, 0, 255]) : NONE)), 2, 1);
  eq([s.w, s.h, s.rgba[3], s.rgba[7]], [2, 1, 255, 0]);
  ok(Math.abs(s.rgba[0] - 188) < 2, s.rgba[0]);
  eq(A.shrink(100, 30, bitmap(100, 30, () => RED), 37, 11).rgba.every((v, i) => v === RED[i % 4]), true);
});
test('picture sizes from file headers', () => {
  const b = s => Uint8Array.from(s, c => c.charCodeAt(0));
  eq(A.imageSize(b('GIF89a\x40\x01\xc8\x00')), { w: 320, h: 200 });
  eq(A.imageSize(b('\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x01\0\0\0\0\x10')), { w: 256, h: 16 });
  eq(A.imageSize(b('\xff\xd8\xff\xe0\0\x04ab\xff\xc0\0\x11\x08\0\x20\0\x30\0\0')), { w: 48, h: 32 });
  eq(A.imageSize(b('hello')), null);
});

const bad = results.filter(r => r.startsWith('FAIL')).length;
document.getElementById('out').textContent = results.join('\n') + `\n\n${results.length - bad} passed, ${bad} failed`;
document.title = bad ? 'FAIL' : 'pass';
