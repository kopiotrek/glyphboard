// SPDX-License-Identifier: GPL-2.0-or-later
// Pure logic: layout -> character grid, text <-> painting, art scaling, selections. No DOM.
// A painting is {colors: {keyId: "#rrggbb"}, glyphs: {keyId: "#"}}; a key without a colour is unlit.

export const LINES_PER_ROW = 3; // one border line + two lines inside the key
export const DEFAULT_GLYPH = '▓';
export const HEADER = 'glyphboard';

const BOX = {
  // up, right, down, left
  '0101': '─', '1010': '│', '0110': '┌', '0011': '┐', '1100': '└', '1001': '┘',
  '1110': '├', '1011': '┤', '0111': '┬', '1101': '┴', '1111': '┼', '0000': ' ',
  '1000': '│', '0010': '│', '0100': '─', '0001': '─',
};

/** Everything that can be derived once from the layout file. */
export function buildGrid(layout) {
  const { cols, rows } = layout;
  const keys = layout.keys;
  const byId = new Map(keys.map(k => [k.id, k]));
  const owners = Array.from({ length: rows }, () => new Array(cols).fill(null));
  for (const k of keys)
    for (const r of k.rects)
      for (let y = r.row; y < r.row + r.h; y++)
        for (let x = r.x; x < r.x + r.w; x++) owners[y][x] = k.id;
  const owner = (c, r) => (r < 0 || r >= rows || c < 0 || c >= cols ? null : owners[r][c]);

  // Canvas: one more column and line than the cells, for the closing border.
  const width = cols + 1;
  const height = rows * LINES_PER_ROW + 1;
  const lattice = [];
  const cells = new Map(keys.map(k => [k.id, []])); // id -> [{line, col, len}]
  for (let l = 0; l < height; l++) {
    const onBorder = l % LINES_PER_ROW === 0;
    const r = Math.floor(l / LINES_PER_ROW);
    let text = '';
    for (let c = 0; c < width; c++) {
      const ul = owner(c - 1, onBorder ? r - 1 : r), ur = owner(c, onBorder ? r - 1 : r);
      const dl = owner(c - 1, r), dr = owner(c, r);
      const arms = [ul !== ur, ur !== dr, dl !== dr, ul !== dl].map(Number).join('');
      const ch = BOX[arms];
      text += ch;
      if (ch === ' ' && dr) {
        const runs = cells.get(dr), last = runs[runs.length - 1];
        if (last && last.line === l && last.col + last.len === c) last.len++;
        else runs.push({ line: l, col: c, len: 1 });
      }
    }
    lattice.push(text);
  }

  const neighbours = new Map(keys.map(k => [k.id, new Set()]));
  const touch = (a, b) => {
    if (a && b && a !== b) { neighbours.get(a).add(b); neighbours.get(b).add(a); }
  };
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      touch(owner(c, r), owner(c + 1, r));
      touch(owner(c, r), owner(c, r + 1));
    }

  const centers = new Map(keys.map(k => {
    let a = 0, x = 0, y = 0;
    for (const r of k.rects) {
      const s = r.w * r.h;
      a += s; x += s * (r.x + r.w / 2); y += s * (r.row + r.h / 2);
    }
    return [k.id, { x: x / a, y: y / a }];
  }));
  return { layout, cols, rows, width, height, keys, byId, owner, lattice, cells, neighbours, centers };
}

/** Put the legend in a key: returns runs [{line, col, text, marks}], marks[i] = 0 fill, 1 legend, 2 alternate legend. */
export function keyRuns(grid, key, glyph) {
  const runs = grid.cells.get(key.id).map(r => ({
    line: r.line, col: r.col, chars: new Array(r.len).fill(glyph), marks: new Array(r.len).fill(0),
  }));
  const put = (run, at, text, mark) => {
    Array.from(text).forEach((ch, i) => {
      if (run && at + i >= 0 && at + i < run.chars.length) { run.chars[at + i] = ch; run.marks[at + i] = mark; }
    });
  };
  const [top, low] = runs;
  const alt = Array.from(key.alt || '');
  const letter = /^\p{L}$/u.test(key.label);
  if (alt.length && !letter) {
    // As printed on the caps: shifted sign above, plain sign below, AltGr sign low right.
    put(top, 0, alt[0], 2);
    put(low, 0, key.label, 1);
    if (alt[1]) put(low, low.chars.length - 1, alt[1], 2);
  } else {
    put(top, 0, key.label, 1);
    if (alt[0]) put(low, low.chars.length - 1, alt[0], 2);
  }
  return runs.map(r => ({ line: r.line, col: r.col, text: r.chars.join(''), marks: r.marks }));
}

/* ---------- selections ---------- */

export function floodKeys(grid, colors, start) {
  const want = colors[start] || null;
  const seen = new Set([start]), todo = [start];
  while (todo.length)
    for (const n of grid.neighbours.get(todo.pop()))
      if (!seen.has(n) && (colors[n] || null) === want) { seen.add(n); todo.push(n); }
  return [...seen];
}

export const rowKeys = (grid, row) =>
  grid.keys.filter(k => k.rects.some(r => r.row <= row && row < r.row + r.h)).map(k => k.id);

export const columnKeys = (grid, col) =>
  grid.keys.filter(k => k.rects.some(r => r.x <= col && col < r.x + r.w)).map(k => k.id);

/** Nearest key in a direction, for arrow-key navigation. */
export function nextKey(grid, id, dx, dy) {
  const a = grid.centers.get(id);
  let best = null, score = Infinity;
  for (const k of grid.keys) {
    if (k.id === id) continue;
    const b = grid.centers.get(k.id);
    const x = (b.x - a.x) / 5, y = b.y - a.y; // a normal key is 5 columns wide
    const along = x * dx + y * dy, across = Math.abs(x * dy) + Math.abs(y * dx);
    if (along < 0.45) continue;
    const s = along + across * (dy ? 2 : 6);
    if (s < score) { score = s; best = k.id; }
  }
  return best;
}

/* ---------- colour ---------- */

export const isHex = s => typeof s === 'string' && /^#[0-9a-f]{6}$/i.test(s);
export const toRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
export const toHex = rgb => '#' + rgb.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

/** Mix in approximately linear light: keeps the middle of a gradient from going muddy. */
export function mix(a, b, t) {
  const p = toRgb(a), q = toRgb(b);
  return toHex(p.map((v, i) => 255 * Math.pow((1 - t) * Math.pow(v / 255, 2.2) + t * Math.pow(q[i] / 255, 2.2), 1 / 2.2)));
}

/** from/to are {x: column, y: row}. Returns {id: colour} for every key. */
export function gradient(grid, from, to, a, b) {
  // 5 columns are as wide as one row is high.
  const vx = (to.x - from.x) / 5, vy = to.y - from.y, n = vx * vx + vy * vy;
  const out = {};
  for (const [id, c] of grid.centers) {
    const t = n ? ((c.x - from.x) / 5 * vx + (c.y - from.y) * vy) / n : 0;
    out[id] = mix(a, b, Math.max(0, Math.min(1, t)));
  }
  return out;
}

/* ---------- text <-> painting ---------- */

const POOL = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#@*+%&$!?<>/|^;:~' +
  'àáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞ';

/** Painting as a 95x7 text with a legend. Each (glyph, colour) pair gets its own symbol. */
export function toText(grid, painting) {
  const pairs = new Map(); // "glyph colour" -> symbol
  const list = [];
  for (const k of grid.keys) {
    const color = painting.colors[k.id];
    if (!color) continue;
    const glyph = painting.glyphs[k.id] || DEFAULT_GLYPH, id = glyph + color;
    if (!pairs.has(id)) { pairs.set(id, null); list.push({ id, glyph, color }); }
  }
  const used = new Set();
  for (const p of list) // first colour of a glyph keeps the glyph itself as its symbol
    if (p.glyph !== ' ' && !used.has(p.glyph)) { used.add(p.glyph); pairs.set(p.id, p.glyph); }
  const spare = Array.from(POOL).filter(c => !used.has(c));
  for (const p of list) if (!pairs.get(p.id)) pairs.set(p.id, spare.shift());

  const rows = Array.from({ length: grid.rows }, () => new Array(grid.cols).fill(' '));
  for (const k of grid.keys) {
    const color = painting.colors[k.id];
    if (!color) continue;
    const s = pairs.get((painting.glyphs[k.id] || DEFAULT_GLYPH) + color);
    eachCell(k, (c, r) => { rows[r][c] = s; });
  }
  const out = [`${HEADER} ${grid.cols}x${grid.rows}`, ...rows.map(r => r.join('')), 'legend'];
  for (const p of list) {
    const s = pairs.get(p.id);
    out.push(`${s} = ${p.color}${s === p.glyph ? '' : ' as ' + p.glyph}`);
  }
  return out.join('\n') + '\n';
}

function eachCell(key, fn) { // the first column of a key is its border: left blank in text
  for (const q of key.rects)
    for (let r = q.row; r < q.row + q.h; r++)
      for (let c = q.x + 1; c < q.x + q.w; c++) fn(c, r);
}

/** Split text into art lines and a legend {symbol: {color, glyph}}. */
export function splitText(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map(expandTabs);
  const exact = new RegExp(`^${HEADER}\\b`).test(lines[0] || '');
  let cut = -1;
  lines.forEach((l, i) => { if (/^\s*-*\s*legend\s*:?\s*-*\s*$/i.test(l)) cut = i; });
  const legend = {};
  if (cut >= 0)
    for (const l of lines.slice(cut + 1)) {
      const m = /^\s*(\S)\s*=\s*(#[0-9a-f]{6})(?:\s+(?:as\s+)?(\S))?\s*$/iu.exec(l);
      if (m) legend[m[1]] = { color: m[2].toLowerCase(), glyph: m[3] || m[1] };
    }
  return { exact, legend, art: lines.slice(exact ? 1 : 0, cut >= 0 ? cut : undefined) };
}

function expandTabs(l) {
  if (!l.includes('\t')) return l;
  let o = '';
  for (const ch of l) o += ch === '\t' ? ' '.repeat(8 - (o.length % 8)) : ch;
  return o;
}

function winner(counts) {
  let best = null, n = 0;
  for (const [c, v] of counts) if (v > n) { n = v; best = c; }
  return best;
}

/**
 * Text -> symbol per key, for text in our own 95x7 form. `baseArt` is the text that was generated;
 * within a key, characters the user changed win over the ones left alone.
 */
export function readExact(grid, art, baseArt = null) {
  const out = {};
  const now = art.map(l => Array.from(l)), was = baseArt && baseArt.map(l => Array.from(l));
  for (const k of grid.keys) {
    const all = new Map(), changed = new Map();
    eachCell(k, (c, r) => {
      const ch = (now[r] || [])[c] || ' ', old = was ? (was[r] || [])[c] || ' ' : ch;
      all.set(ch, (all.get(ch) || 0) + 1);
      if (ch !== old) changed.set(ch, (changed.get(ch) || 0) + 1);
    });
    const ch = winner(changed.size ? changed : all);
    if (ch && ch !== ' ') out[k.id] = ch;
  }
  return out;
}

const isBlank = ch => /\s/u.test(ch) || ch === '\u2800' || ch === '\u200b';

/**
 * Scale any ASCII art onto the keys. Each key looks at the characters it covers, weighted by area:
 * it lights up when at least `cover` of them are not blank, and takes the most common one.
 */
export function scaleArt(grid, art, { stretch = false, cover = 0.3 } = {}) {
  let rows = art.slice(0, 2000).map(l => Array.from(l).slice(0, 4000));
  let x0 = Infinity, x1 = 0, y0 = Infinity, y1 = 0;
  rows.forEach((l, y) => l.forEach((ch, x) => {
    if (!isBlank(ch)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1); }
  }));
  if (x1 === 0) return { symbols: {}, width: 0, height: 0 };
  rows = rows.slice(y0, y1).map(l => l.slice(x0, x1));
  const W = x1 - x0, H = y1 - y0;
  // The board on screen is cols characters by rows*3 lines, so art keeps its shape in those units.
  let sx = grid.cols / W, sy = grid.rows * LINES_PER_ROW / H;
  if (!stretch) sx = sy = Math.min(sx, sy);
  const ox = (grid.cols - W * sx) / 2, oy = (grid.rows * LINES_PER_ROW - H * sy) / 2;
  const symbols = {};
  for (const k of grid.keys) {
    const counts = new Map();
    let area = 0, filled = 0;
    for (const q of k.rects) {
      const ax = (q.x + 0.5 - ox) / sx, bx = (q.x + q.w + 0.5 - ox) / sx;
      const ay = (q.row * LINES_PER_ROW - oy) / sy, by = ((q.row + q.h) * LINES_PER_ROW - oy) / sy;
      area += (bx - ax) * (by - ay);
      for (let y = Math.max(0, Math.floor(ay)); y < Math.min(H, by); y++)
        for (let x = Math.max(0, Math.floor(ax)); x < Math.min(W, bx); x++) {
          const ch = rows[y][x];
          if (ch === undefined || isBlank(ch)) continue;
          const w = (Math.min(x + 1, bx) - Math.max(x, ax)) * (Math.min(y + 1, by) - Math.max(y, ay));
          filled += w;
          counts.set(ch, (counts.get(ch) || 0) + w);
        }
    }
    if (filled > 0 && filled / area >= cover - 1e-9) symbols[k.id] = winner(counts);
  }
  return { symbols, width: W, height: H };
}

/** Give symbols their colour: from the legend, else the brush. okGlyph says whether a character can be drawn. */
export function paintSymbols(symbols, legend, brush, okGlyph = () => true) {
  const p = { colors: {}, glyphs: {} };
  for (const [id, s] of Object.entries(symbols)) {
    const e = legend[s] || { color: brush.color, glyph: s };
    p.colors[id] = e.color;
    p.glyphs[id] = okGlyph(e.glyph) ? e.glyph : brush.glyph;
  }
  return p;
}

/* ---------- calibration ---------- */

/**
 * answers: Map led -> keyId | null. Returns the led_overrides patch ({id: [leds] | null}).
 * LEDs that were not asked about stay where they are.
 */
export function overridesFrom(grid, overrides, answers) {
  const patch = {};
  for (const k of grid.keys) {
    const cur = overrides[k.id] || k.leds;
    const next = cur.filter(l => !answers.has(l) || answers.get(l) === k.id);
    for (const [l, id] of answers) if (id === k.id && !next.includes(l)) next.push(l);
    if (next.join() === cur.join()) continue;
    patch[k.id] = next.join() === k.leds.join() ? null : next;
  }
  return patch;
}

/* ---------- built-in pieces ---------- */

export function starters(grid) {
  const make = fn => {
    const p = { colors: {}, glyphs: {} };
    for (const k of grid.keys) {
      const c = grid.centers.get(k.id), r = fn(k, c.x / grid.cols, (c.y - 0.5) / (grid.rows - 1), c);
      if (r) [p.colors[k.id], p.glyphs[k.id]] = r;
    }
    return p;
  };
  const hue = h => toHex([0, 8, 4].map(n => {
    const k = (n + h * 12) % 12;
    return 255 * (0.5 - 0.5 * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  }));
  const heart = [' .##.   .##. ', '############', '############', ' ########## ', '  ########  ', '    ####    ', '     ##     '];
  const beat = scaleArt(grid, heart, { cover: 0.5 }).symbols;
  return {
    'svensk flagga': make((k, x, y, c) =>
      k.rects.some(r => r.row <= 3 && 3 < r.row + r.h) || (c.x > 26 && c.x < 37) ? ['#ffc800', '█'] : ['#0038ff', '▒']),
    sunset: make((k, x, y) => [y < 0.5 ? mix('#5a10c8', '#ff2850', y * 2) : mix('#ff2850', '#ffb400', y * 2 - 1), '░▒▓█'[Math.min(3, Math.floor(y * 4))]]),
    prism: make((k, x) => [hue(x * 0.85), '▓']),
    heart: make(k => (beat[k.id] ? ['#ff1430', '#'] : null)),
    fire: make((k, x, y) => {
      const t = y + 0.16 * Math.sin(x * 23) + 0.08 * Math.sin(x * 61);
      return t < 0.22 ? null : [mix('#c80000', '#ffd000', Math.min(1, Math.max(0, t - 0.2))), '.:+*#@'[Math.min(5, Math.max(0, Math.floor(t * 6)))]];
    }),
    wasd: make(k => ['w', 'a', 's', 'd', 'up', 'left', 'down', 'right'].includes(k.id) ? ['#00ff66', '#']
      : ['q', 'e', 'r', 'f', 'space', 'lshift', 'esc', 'tab'].includes(k.id) ? ['#0078ff', '+'] : ['#140a3c', '.']),
  };
}

/** Miniature: rows of [{text, color}] runs. */
export function thumbnail(grid, p, cols = 48) {
  const out = [];
  for (let r = 0; r < grid.rows; r++) {
    const runs = [];
    for (let i = 0; i < cols; i++) {
      const id = grid.owner(Math.floor((i + 0.5) * grid.cols / cols), r);
      const color = id ? p.colors[id] || '' : '';
      const text = !id ? ' ' : color ? p.glyphs[id] || DEFAULT_GLYPH : '·';
      const last = runs[runs.length - 1];
      if (last && last.color === color) last.text += text; else runs.push({ text, color });
    }
    out.push(runs);
  }
  return out;
}
