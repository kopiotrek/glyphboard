// SPDX-License-Identifier: GPL-2.0-or-later
// Open /tests/test.html on the running server. The title says "pass" or "FAIL".
import * as G from '../grid.js';

const layout = await (await fetch('/api/layout')).json();
const g = G.buildGrid(layout);
const brush = { color: '#112233', glyph: '▓' };
const results = [];
const eq = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} is not ${JSON.stringify(b)}`); };
const ok = (v, m = 'not true') => { if (!v) throw new Error(m); };
const test = (name, fn) => { try { fn(); results.push(`ok    ${name}`); } catch (e) { results.push(`FAIL  ${name}: ${e.message}`); } };

test('canvas size', () => { eq([g.lattice.length, g.lattice.every(l => l.length === 96)], [22, true]); });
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
  eq(runs.map(r => [r.line, r.col, r.len]), [[7, 68, 7], [8, 68, 7], [9, 70, 5], [10, 70, 5], [11, 70, 5]]);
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
    eq(Object.entries(q.glyphs).sort(), Object.entries(p.glyphs).sort());
  }
});
test('text round trip with a colour per key', () => {
  const p = { colors: {}, glyphs: {} };
  g.keys.forEach((k, i) => { p.colors[k.id] = G.toHex([i, 255 - i, 7]); p.glyphs[k.id] = '#'; });
  const t = G.splitText(G.toText(g, p));
  eq(Object.keys(t.legend).length, g.keys.length);
  eq(G.paintSymbols(G.readExact(g, t.art), t.legend, brush).colors, p.colors);
});
test('one edited character wins its key', () => {
  const p = { colors: { space: '#ff0000' }, glyphs: { space: '#' } };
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
  const art = Array.from({ length: 21 }, (_, y) => Array.from({ length: 95 }, (_, x) => ((x + y) % 4 ? ' ' : '*')).join(''));
  art[0] = '*' + ' '.repeat(93) + '*'; art[20] = art[0];
  ok(Object.keys(G.scaleArt(g, art, { cover: 0.1 }).symbols).length > 90);
  eq(Object.keys(G.scaleArt(g, art, { cover: 0.6 }).symbols).length, 0);
});
test('scaling: empty and huge input', () => {
  eq(G.scaleArt(g, ['', '   ']).symbols, {});
  ok(Object.keys(G.scaleArt(g, Array(3000).fill('x'.repeat(5000)), { stretch: true }).symbols).length === g.keys.length);
});
test('legend colours, tabs, CRLF', () => {
  const t = G.splitText('\tA\r\nB\r\nlegend\r\nA = #FF0000\r\nB = #00ff00 as #\r\n');
  eq(t, { exact: false, legend: { A: { color: '#ff0000', glyph: 'A' }, B: { color: '#00ff00', glyph: '#' } }, art: ['        A', 'B'] });
  eq(G.paintSymbols({ q: 'A', w: 'B', e: 'Z' }, t.legend, brush).colors, { q: '#ff0000', w: '#00ff00', e: '#112233' });
});
test('gradient ends', () => {
  const c = G.gradient(g, { x: 2, y: 3 }, { x: 93, y: 3 }, '#ff0000', '#0000ff');
  eq([c.pgdn, c.esc[1]], ['#0000ff', 'f']);
  eq(G.gradient(g, { x: 5, y: 3 }, { x: 5, y: 3 }, '#ff0000', '#0000ff').q, '#ff0000');
});
test('calibration patch', () => {
  eq(G.overridesFrom(g, {}, new Map([['3,2', 'q'], ['3,3', 'w']])), {});
  eq(G.overridesFrom(g, {}, new Map([['3,2', 'w'], ['3,3', 'q']])), { q: ['3,3'], w: ['3,2'] });
  eq(G.overridesFrom(g, {}, new Map([['3,2', null]])), { q: [] });
  eq(G.overridesFrom(g, { q: ['3,3'], w: ['3,2'] }, new Map([['3,2', 'q'], ['3,3', 'w']])), { q: null, w: null });
});

const bad = results.filter(r => r.startsWith('FAIL')).length;
document.getElementById('out').textContent = results.join('\n') + `\n\n${results.length - bad} passed, ${bad} failed`;
document.title = bad ? 'FAIL' : 'pass';
