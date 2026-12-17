// SPDX-License-Identifier: GPL-2.0-or-later
// Pure logic: picture, text or painted frames + motion -> finished keyboard frames. No DOM.
//
// Geometry: one unit is the distance between two letter keys. Pictures are sampled where the light of
// each key really is (`light` in the layout, measured from a photo): low F row, narrow numpad, and wide
// keys glow only at their sign. Text uses whole key columns (`text` in the layout), see textPixels.
// A pic is {w, h, sat, linear}: a summed-area table of premultiplied RGBA, so the average over any
// rectangle is exact for any subpixel position. That is what makes slow slides smooth.

import { toHex, toRgb, isHex } from './grid.js';

export const MAX_FRAMES = 480, MAX_FPS = 25, BATTERY_FPS = 8, RECIPE_LIMIT = 200 * 1024, MAX_PAINTED = 200;
export const MOTIONS = {
  left: 'slide left', right: 'slide right', up: 'slide up', down: 'slide down', bounce: 'bounce', zoom: 'zoom',
  rotate: 'rotate', hue: 'hue cycle', fade: 'fade', wave: 'wave', still: 'still',
};
export const LOOPS = [0.5, 1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 30, 45, 60, 90, 120];
export const GENERATORS = ['rainbow', 'flames', 'stars', 'flag', 'aurora', 'scanner', 'heart', 'pulse'];

export const TEXT_BOARD = { w: 19, h: 7 };
export const boardSize = grid => ({ w: grid.layout.size[0], h: grid.layout.size[1] });
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const mod = (a, n) => ((a % n) + n) % n;

/* ---------- light ---------- */

export const toLinear = v => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
export const fromLinear = v => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
const LIN = Float64Array.from({ length: 256 }, (_, i) => toLinear(i / 255));

/** rgba: bytes, not premultiplied. linear=false averages the raw values, which keeps text crisper. */
export function makePic(w, h, rgba, linear = true) {
  const W = w + 1, sat = new Float64Array(W * (h + 1) * 4);
  for (let y = 0; y < h; y++) {
    const row = [0, 0, 0, 0];
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4, a = rgba[i + 3] / 255, o = ((y + 1) * W + x + 1) * 4;
      for (let c = 0; c < 4; c++) {
        row[c] += c === 3 ? a : a * (linear ? LIN[rgba[i + c]] : rgba[i + c] / 255);
        sat[o + c] = sat[o - W * 4 + c] + row[c];
      }
    }
  }
  return { w, h, sat, linear };
}

const cum = new Float64Array(4);
/** Integral of the pic over [0,u] x [0,v], added to `cum` with weight k. Outside is transparent. */
function addCorner(p, u, v, k) {
  u = clamp(u, 0, p.w); v = clamp(v, 0, p.h);
  const x = Math.min(p.w - 1, Math.floor(u)), y = Math.min(p.h - 1, Math.floor(v)), fx = u - x, fy = v - y;
  const W = (p.w + 1) * 4, o = y * W + x * 4, s = p.sat;
  const a = (1 - fx) * (1 - fy) * k, b = fx * (1 - fy) * k, c = (1 - fx) * fy * k, d = fx * fy * k;
  for (let i = 0; i < 4; i++) cum[i] += a * s[o + i] + b * s[o + 4 + i] + c * s[o + W + i] + d * s[o + W + 4 + i];
}
/** The same for a pic repeated with period pu and/or pv (0 = not repeated). */
function addRepeated(p, u, v, k, pu, pv) {
  if (pu) {
    const n = Math.floor(u / pu);
    if (n) addRepeated(p, p.w, v, k * n, 0, pv);
    addRepeated(p, Math.min(u - n * pu, p.w), v, k, 0, pv);
  } else if (pv) {
    const n = Math.floor(v / pv);
    if (n) addCorner(p, u, p.h, k * n);
    addCorner(p, u, Math.min(v - n * pv, p.h), k);
  } else addCorner(p, u, v, k);
}

/** Add the light a board rectangle receives from a placed pic to out[rgba]. */
function gather(p, place, x0, y0, x1, y1, out) {
  const sx = p.w / place.w, sy = p.h / place.h;
  const u0 = (x0 - place.x) * sx, u1 = (x1 - place.x) * sx, v0 = (y0 - place.y) * sy, v1 = (y1 - place.y) * sy;
  const pu = (place.px || 0) * sx, pv = (place.py || 0) * sy;
  cum.fill(0);
  addRepeated(p, u1, v1, 1, pu, pv); addRepeated(p, u0, v1, -1, pu, pv);
  addRepeated(p, u1, v0, -1, pu, pv); addRepeated(p, u0, v0, 1, pu, pv);
  const k = 1 / (sx * sy); // back to board units, so that `out` is light x area
  for (let i = 0; i < 4; i++) out[i] += cum[i] * k;
}

/* ---------- placement ---------- */

/** Where the picture lies on the board before any motion. view: {fit, zoom, pan: [x, y]}. */
export function placePic(board, p, view, cover = 0) {
  let w, h;
  const aspect = p.w / p.h;
  if (view.fit === 'stretch') { w = board.w; h = board.h; }
  else {
    const s = view.fit === 'contain' ? Math.min(board.w / aspect, board.h) : Math.max(board.w / aspect, board.h);
    h = s; w = s * aspect;
  }
  if (cover && view.fit === 'cover') { const k = Math.max(1, cover / Math.min(w, h)); w *= k; h *= k; }
  w *= view.zoom; h *= view.zoom;
  return { w, h, x: (board.w - w) / 2 + view.pan[0], y: (board.h - h) / 2 + view.pan[1] };
}

/* ---------- colour adjustment ---------- */

export const NEUTRAL = { brightness: 100, contrast: 100, saturation: 100, hue: 0, black: 0 };

/** rgb 0..1 (sRGB) -> rgb 0..1 */
export function adjust([r, g, b], a, hueTurn = 0) {
  if (Math.max(r, g, b) <= 0.002) return [0, 0, 0]; // low contrast must not light up what is unlit
  const turn = a.hue / 360 + hueTurn;
  if (turn % 1) { // rotation about the grey axis
    const c = Math.cos(turn * 2 * Math.PI), s = Math.sin(turn * 2 * Math.PI), k = (1 - c) / 3, q = s / Math.sqrt(3);
    [r, g, b] = [r * (c + k) + g * (k - q) + b * (k + q), r * (k + q) + g * (c + k) + b * (k - q), r * (k - q) + g * (k + q) + b * (c + k)];
  }
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b, s = a.saturation / 100, m = a.brightness / 100, k = a.contrast / 100;
  const out = [r, g, b].map(v => clamp((((l + (v - l) * s) * m) - 0.5) * k + 0.5, 0, 1));
  return Math.max(...out) * 100 < a.black ? [0, 0, 0] : out;
}

/* ---------- scene: one moment of an animation ---------- */

/**
 * pics: one per source frame; steps: [{hold, fade}] seconds for each of them, a single one = a still source.
 * exact: for painted frames, their key bytes: shown without any adjustment.
 */
export function makeScene(grid, recipe, pics, steps = [{ hold: 1, fade: 0 }], exact = null) {
  const text = recipe.kind === 'text', drawn = recipe.kind === 'frames'; // painted on the drawn keys
  const rects = grid.keys.map(k => (drawn ? k.rects.map(r => [r.x / 5, r.row, (r.x + r.w) / 5, r.row + r.h]) : [text ? k.text : k.light]));
  const board = text ? TEXT_BOARD : drawn ? { w: grid.cols / 5, h: grid.rows } : boardSize(grid);
  const back = text ? toRgb(recipe.text.back || '#000000').map(v => v / 255) : null;
  const total = steps.length > 1 ? steps.reduce((s, f) => s + f.hold + f.fade, 0) : 0;
  return { board, text, back, rects, pics, steps, total, exact, view: recipe.view, adj: recipe.adj, motion: recipe.motion };
}

/** Which source frames are visible at time t: [first, second, share of second]. */
export function stepAt(steps, t) {
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (t < s.hold - 1e-9) return [i, i, 0];
    t -= s.hold;
    if (t < s.fade - 1e-9) return [i, (i + 1) % steps.length, Math.max(0, t / s.fade)];
    t -= s.fade;
  }
  return [0, 0, 0];
}

/** Colours at phase 0..1 of the loop, as bytes r g b per key in layout order. */
export function renderPhase(scene, phase) {
  const { steps, motion, total, exact } = scene;
  const p = motion.reverse ? mod(-phase, 1) : mod(phase, 1);
  let a = 0, b = 0, m = 0;
  if (total) {
    // A moving animation plays its source frames a whole number of times per loop: no jump at the end.
    const runs = motion.type === 'still' ? 1 : Math.max(1, Math.round(motion.loop / total));
    [a, b, m] = stepAt(steps, mod(p * runs, 1) * total);
  }
  const out = new Uint8Array(scene.rects.length * 3);
  const x = light(scene, a, p), y = m > 0 ? light(scene, b, p) : null;
  const linear = scene.pics[a].linear, hue = motion.type === 'hue' ? p : 0;
  const level = motion.type === 'fade' ? (1 + Math.cos(2 * Math.PI * p)) / 2 : 1;
  for (let i = 0; i < out.length; i += 3) {
    let c = [0, 1, 2].map(j => (y ? x[i + j] * (1 - m) + y[i + j] * m : x[i + j]) * level);
    if (linear) c = c.map(fromLinear);
    if (!exact || hue) c = adjust(c, exact ? NEUTRAL : scene.adj, hue);
    for (let j = 0; j < 3; j++) out[i + j] = Math.round(clamp(c[j], 0, 1) * 255);
  }
  return out;
}

/** Linear (or raw) light per key from source frame n. */
function light(scene, n, p) {
  const { board, rects, motion, view } = scene, type = motion.type;
  const out = new Float64Array(rects.length * 3);
  if (scene.exact && ['still', 'hue', 'fade'].includes(type)) {
    scene.exact[n].forEach((v, i) => { out[i] = LIN[v]; });
    return out;
  }
  const pic = scene.pics[n], swing = (1 - Math.cos(2 * Math.PI * p)) / 2;
  const place = scene.text ? { w: pic.w, h: pic.h, x: Math.max(0, Math.round((board.w - pic.w) / 2)), y: 0 }
    : placePic(board, pic, view, type === 'rotate' ? Math.hypot(board.w, board.h) : 0);
  if (type === 'left' || type === 'right') {
    place.px = place.w + motion.gap;
    place.x += (type === 'left' ? -p : p) * place.px;
  } else if (type === 'up' || type === 'down') {
    place.py = place.h + motion.gap;
    place.y += (type === 'up' ? -p : p) * place.py;
  } else if (type === 'bounce') {
    const ox = place.w - board.w, oy = place.h - board.h;
    if (Math.abs(oy) > Math.abs(ox)) place.y = -oy * swing;
    else if (Math.abs(ox) > 0.5) place.x = -ox * swing;
    else { place.px = place.w; place.x -= 5 * swing; } // it fills the board exactly: swing it a little
  } else if (type === 'zoom') {
    const k = 1 + 0.9 * swing;
    place.x = board.w / 2 + (place.x - board.w / 2) * k; place.y = board.h / 2 + (place.y - board.h / 2) * k;
    place.w *= k; place.h *= k;
  }
  // Letters move by whole keys: between two keys every stroke would be smeared over both.
  const snap = scene.text && !['zoom', 'rotate', 'wave'].includes(type);
  if (snap) { place.x = Math.round(place.x); place.y = Math.round(place.y); }
  const sum = new Float64Array(4), cos = Math.cos(2 * Math.PI * p), sin = Math.sin(2 * Math.PI * p);
  rects.forEach((list, i) => {
    let area = 0;
    sum.fill(0);
    for (const [x0, y0, x1, y1] of list) {
      area += (x1 - x0) * (y1 - y0);
      if (type === 'rotate') { // small boxes at turned positions
        const nx = Math.ceil((x1 - x0) * 3), ny = Math.ceil((y1 - y0) * 3), w = (x1 - x0) / nx, h = (y1 - y0) / ny;
        for (let a = 0; a < nx; a++) for (let b = 0; b < ny; b++) {
          const dx = x0 + (a + 0.5) * w - board.w / 2, dy = y0 + (b + 0.5) * h - board.h / 2;
          const x = board.w / 2 + dx * cos + dy * sin, y = board.h / 2 - dx * sin + dy * cos;
          gather(pic, place, x - w / 2, y - h / 2, x + w / 2, y + h / 2, sum);
        }
      } else if (type === 'wave') {
        // Edges stay put where the picture covers the board, so that no dark border flickers in.
        let d = 0.8 * Math.sin(2 * Math.PI * ((x0 + x1) / board.w - p));
        if (y0 >= place.y - 1e-9 && y1 <= place.y + place.h + 1e-9) d = clamp(d, place.y - y0, place.y + place.h - y1);
        gather(pic, place, x0, y0 + d, x1, y1 + d, sum);
      } else gather(pic, place, x0, y0, x1, y1, sum);
    }
    if (scene.text) { // a key belongs to a stroke or it does not
      const cover = sum[3] / area, ink = snap ? +(cover >= 0.5) : clamp((cover - 0.4) / 0.2, 0, 1);
      for (let j = 0; j < 3; j++) out[i * 3 + j] = (ink ? Math.max(0, sum[j] / sum[3]) * ink : 0) + scene.back[j] * (1 - ink);
    } else for (let j = 0; j < 3; j++) out[i * 3 + j] = Math.max(0, sum[j] / area);
  });
  return out;
}

/** How many frames, at what fps. Lowers the fps when the loop would be too long for the frame limit. */
export function timing(scene, fpsWanted) {
  const moving = scene.motion.type !== 'still', seconds = moving ? scene.motion.loop : scene.total;
  let fps = clamp(Math.round(fpsWanted), 1, MAX_FPS);
  if (!seconds) return { count: 1, fps, seconds: 0, lowered: false };
  const lowered = Math.round(seconds * fps) > MAX_FRAMES;
  if (lowered) fps = Math.max(1, Math.floor(MAX_FRAMES / seconds));
  const count = clamp(Math.round(seconds * fps), 2, MAX_FRAMES);
  return { count, fps, seconds: count / fps, lowered };
}

export function compile(scene, fpsWanted) {
  const t = timing(scene, fpsWanted), frames = [];
  for (let i = 0; i < t.count; i++) frames.push(renderPhase(scene, i / t.count));
  return { ...t, frames };
}

/* ---------- encoding ---------- */

export function encode(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }
export const decode = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

export const animationObject = (grid, film, recipe) => ({
  version: 1, fps: film.fps, keys: grid.keys.map(k => k.id), frames: film.frames.map(encode), recipe,
});
export const jsonSize = o => new TextEncoder().encode(JSON.stringify(o)).length;

/** A stored animation -> frames in layout order, whatever order its keys have. */
export function readAnimation(grid, obj) {
  const at = new Map(obj.keys.map((id, i) => [id, i]));
  return obj.frames.map(f => {
    const b = decode(f), out = new Uint8Array(grid.keys.length * 3);
    grid.keys.forEach((k, i) => { const j = at.get(k.id); if (j !== undefined) out.set(b.subarray(j * 3, j * 3 + 3), i * 3); });
    return out;
  });
}

export function bytesToPainting(grid, bytes) {
  const colors = {};
  grid.keys.forEach((k, i) => {
    const c = bytes.subarray(i * 3, i * 3 + 3);
    if (c[0] || c[1] || c[2]) colors[k.id] = toHex([...c]);
  });
  return { colors };
}
export function paintingToBytes(grid, p) {
  const out = new Uint8Array(grid.keys.length * 3);
  grid.keys.forEach((k, i) => { if (p.colors[k.id]) out.set(toRgb(p.colors[k.id]), i * 3); });
  return out;
}

/* ---------- painted frames ---------- */

/** One pixel per character column, so that a painting can be slid around like a picture. */
export function picFromBytes(grid, bytes) {
  const px = new Uint8ClampedArray(grid.cols * grid.rows * 4);
  const at = new Map(grid.keys.map((k, i) => [k.id, i * 3]));
  for (let r = 0; r < grid.rows; r++) for (let c = 0; c < grid.cols; c++) {
    const i = at.get(grid.owner(c, r)), o = (r * grid.cols + c) * 4;
    if (i === undefined || !(bytes[i] || bytes[i + 1] || bytes[i + 2])) continue;
    px.set(bytes.subarray(i, i + 3), o);
    px[o + 3] = 255;
  }
  return makePic(grid.cols, grid.rows, px);
}

/** frames: [{colors, hold, fade}] <-> compact form for the recipe. */
export const packFrames = (grid, frames) =>
  frames.map(f => ({ c: encode(paintingToBytes(grid, f)), hold: f.hold, fade: f.fade }));
export const unpackFrames = (grid, list) =>
  list.map(f => ({ ...bytesToPainting(grid, decode(f.c)), hold: f.hold, fade: f.fade }));

/* ---------- text ---------- */

// Five rows: the F keys down to the Z row. The row below has the space bar, too wide to draw with.
const FONT = {};
String.raw`A 010 101 111 101 101
B 110 101 110 101 110
C 011 100 100 100 011
D 110 101 101 101 110
E 111 100 110 100 111
F 111 100 110 100 100
G 0111 1000 1011 1001 0111
H 101 101 111 101 101
I 1 1 1 1 1
J 001 001 001 101 010
K 101 101 110 101 101
L 100 100 100 100 111
M 10001 11011 10101 10001 10001
N 1001 1101 1011 1001 1001
O 0110 1001 1001 1001 0110
P 110 101 110 100 100
Q 0110 1001 1001 1011 0111
R 110 101 110 101 101
S 011 100 010 001 110
T 111 010 010 010 010
U 101 101 101 101 111
V 101 101 101 101 010
W 10001 10001 10101 11011 10001
X 101 101 010 101 101
Y 101 101 010 010 010
Z 111 001 010 100 111
Å 010 101 010 111 101
Ä 1001 0110 1001 1111 1001
Ö 1001 0110 1001 1001 0110
Ü 101 000 101 101 111
É 001 111 110 100 111
Ą 0100 1010 1110 1010 0001
Ć 001 011 100 100 011
Ę 111 110 100 111 001
Ł 0100 0110 1100 0100 0111
Ń 0010 1001 1101 1011 1001
Ó 0010 0110 1001 1001 0110
Ś 0010 0111 1100 0011 1110
Ź 001 111 001 100 111
Ż 010 111 001 100 111
0 111 101 101 101 111
1 01 11 01 01 01
2 110 001 010 100 111
3 110 001 010 001 110
4 101 101 111 001 001
5 111 100 110 001 110
6 011 100 111 101 111
7 111 001 010 010 010
8 111 101 111 101 111
9 111 101 111 001 110
. 0 0 0 0 1
, 00 00 00 01 10
! 1 1 1 0 1
? 110 001 010 000 010
: 0 1 0 1 0
; 00 01 00 01 10
- 000 000 111 000 000
_ 000 000 000 000 111
+ 000 010 111 010 000
= 000 111 000 111 000
* 101 010 101 000 000
/ 001 001 010 100 100
\ 100 100 010 001 001
( 01 10 10 10 01
) 10 01 01 01 10
[ 11 10 10 10 11
] 11 01 01 01 11
< 001 010 100 010 001
> 100 010 001 010 100
' 1 1 0 0 0
" 101 101 000 000 000
# 01010 11111 01010 11111 01010
@ 0110 1011 1011 1000 0110
& 0100 1010 0101 1010 0101
% 101 001 010 100 101
♥ 01010 11111 11111 01110 00100`.split('\n').forEach(l => { const [c, ...rows] = l.split(' '); FONT[c] = rows; });

export function glyphRows(ch) {
  const up = ch.toUpperCase();
  if (/\s/.test(ch)) return ['00', '00', '00', '00', '00'];
  return FONT[up] || FONT[up.normalize('NFD')[0]] || FONT['?'];
}

const SPACING = 2; // dark keys between two letters; with one they run together on real keys

/**
 * text: {s, color, color2, paint: one|two|rainbow, back: hex|null} -> {w, h, rgba} without the background.
 * One pixel is one key. The key rows are shifted by about a quarter key each, so upright strokes would
 * zigzag; the layout gives every key a column such that strokes follow the keys with a slight lean.
 */
export function textPixels(t) {
  const glyphs = Array.from(t.s || ' ').map(glyphRows);
  const w = Math.max(1, glyphs.reduce((s, g) => s + g[0].length + SPACING, -SPACING)), h = TEXT_BOARD.h;
  const rgba = new Uint8ClampedArray(w * h * 4), a = toRgb(t.color), b = toRgb(t.color2);
  let x = 0;
  for (const g of glyphs) {
    for (let r = 0; r < 5; r++) for (let c = 0; c < g[0].length; c++) {
      if (g[r][c] !== '1') continue;
      const f = w > 1 ? (x + c) / (w - 1) : 0;
      const rgb = t.paint === 'rainbow' ? hsv(f * Math.max(1, Math.round(w / 24)), 1) : t.paint === 'two' ? a.map((v, i) => v + (b[i] - v) * f) : a;
      rgba.set([...rgb, 255], (r * w + x + c) * 4);
    }
    x += g[0].length + SPACING;
  }
  return { w, h, rgba };
}

/** Seconds per loop: longer if the text would otherwise pass faster than one can read it. */
export function readableLoop(recipe) {
  const { motion } = recipe, keys = textPixels(recipe.text).w + motion.gap;
  if (!['left', 'right'].includes(motion.type) || keys / motion.loop <= 4) return motion.loop;
  return LOOPS.find(s => s >= keys / 3.5) || LOOPS[LOOPS.length - 1];
}

/* ---------- built-in pictures ---------- */

function hsv(h, v) {
  return [5, 3, 1].map(n => { const k = mod(n + h * 6, 6); return 255 * v * (1 - Math.max(0, Math.min(k, 4 - k, 1))); });
}

/** Pictures made by a formula: each repeats without a seam in the direction it is meant to move. */
export function generate(name) {
  const w = name === 'pulse' ? 114 : 76, h = 28, rgba = new Uint8ClampedArray(w * h * 4), T = 2 * Math.PI;
  const fn = {
    rainbow: (x, y) => hsv(x, 0.85 + 0.15 * Math.cos(T * y)),
    flames: (x, y) => {
      const n = 0.5 + 0.22 * Math.sin(T * (x * 3 + Math.sin(T * y) * 0.3)) + 0.18 * Math.sin(T * (x * 5 + y * 2)) + 0.18 * Math.sin(T * (x * 2 - y * 3));
      const v = clamp(n * 1.15, 0, 1);
      return [255 * Math.min(1, v * 1.7), 190 * v ** 2.2, 20 * v ** 6];
    },
    stars: (x, y, i, j) => {
      const c = Math.floor(i / 4), r = Math.floor(j / 4), n = mod(Math.sin(c * 127.1 + r * 311.7) * 43758.5453, 1);
      return n > 0.86 ? hsv(0.5 + (n - 0.86) * 2.4, 1).map(v => 90 + v * 0.65) : [3, 4, 26];
    },
    flag: (x, y) => (Math.abs(y - 0.5) < 0.1 || Math.abs(x - 0.36) < 0.055 ? [255, 190, 0] : [0, 50, 230]),
    aurora: (x, y) => {
      const a = 0.5 + 0.5 * Math.sin(T * (x + 0.35 * Math.sin(T * y))), b = 0.5 + 0.5 * Math.sin(T * (2 * x - y));
      return [150 * a * b * b, 230 * (1 - a) + 25 * b, 90 + 160 * a];
    },
    scanner: x => (Math.abs(x - 0.5) < 0.16 ? [255 * Math.exp(-(((x - 0.5) * 11) ** 2)), 0, 0] : null),
    heart: (x, y) => {
      const u = (x - 0.5) * 6.2, v = (0.56 - y) * 2.6, q = u * u + v * v - 1;
      return q ** 3 - u * u * v ** 3 < 0 ? [255, 0, 40] : null;
    },
    pulse: (x, y) => {
      const k = [[0, 0.6], [0.3, 0.6], [0.36, 0.45], [0.42, 0.6], [0.48, 0.6], [0.52, 0.08], [0.58, 0.82], [0.62, 0.6], [0.74, 0.42], [0.82, 0.6], [1, 0.6]];
      let d = 9;
      for (let i = 1; i < k.length; i++) { // distance to the line, in picture heights
        const ax = k[i - 1][0] * w / h, ay = k[i - 1][1], dx = k[i][0] * w / h - ax, dy = k[i][1] - ay, px = x * w / h - ax;
        const t = clamp((px * dx + (y - ay) * dy) / (dx * dx + dy * dy), 0, 1);
        d = Math.min(d, Math.hypot(px - t * dx, y - ay - t * dy));
      }
      return d < 0.075 ? [0, 255, 70] : [0, 14, 6];
    },
  }[name];
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const c = fn((i + 0.5) / w, (j + 0.5) / h, i, j);
    if (c) rgba.set([...c, 255], (j * w + i) * 4);
  }
  return { w, h, rgba };
}

/* ---------- recipes ---------- */

export function newRecipe(kind) {
  return {
    v: 1, kind, fps: 12,
    motion: { type: kind === 'frames' ? 'still' : 'left', loop: kind === 'text' ? 8 : 6, gap: kind === 'text' ? 6 : 0, reverse: false },
    view: { fit: kind === 'frames' ? 'stretch' : 'cover', zoom: 1, pan: [0, 0] },
    adj: kind === 'picture' ? { ...NEUTRAL, saturation: 140, black: 4 } : { ...NEUTRAL },
    ...(kind === 'picture' ? { pic: null } : kind === 'text'
      ? { text: { s: 'HEJ!', color: '#00d0ff', color2: '#ff00a0', paint: 'one', back: null } } : { frames: [] }),
  };
}

const num = (v, a, b, d) => (typeof v === 'number' && Number.isFinite(v) ? clamp(v, a, b) : d);

/** Anything read back from storage passes through here: wrong values become defaults, null = not editable. */
export function cleanRecipe(r, keys) {
  const kind = ['picture', 'text', 'frames'].includes(r?.kind) ? r.kind : null;
  if (!kind) return null;
  const o = newRecipe(kind), m = r.motion || {}, v = r.view || {}, a = r.adj || {};
  o.fps = Math.round(num(r.fps, 1, MAX_FPS, o.fps));
  o.motion = {
    type: Object.hasOwn(MOTIONS, m.type) ? m.type : o.motion.type, loop: num(m.loop, 0.5, 120, o.motion.loop),
    gap: num(m.gap, 0, 40, o.motion.gap), reverse: !!m.reverse,
  };
  o.view = {
    fit: ['cover', 'contain', 'stretch'].includes(v.fit) ? v.fit : o.view.fit, zoom: num(v.zoom, 0.2, 8, 1),
    pan: [num(v.pan?.[0], -200, 200, 0), num(v.pan?.[1], -200, 200, 0)],
  };
  o.adj = { brightness: num(a.brightness, 0, 300, o.adj.brightness), contrast: num(a.contrast, 0, 300, o.adj.contrast),
    saturation: num(a.saturation, 0, 300, o.adj.saturation), hue: num(a.hue, -180, 180, 0), black: num(a.black, 0, 100, o.adj.black) };
  if (kind === 'picture') {
    const p = r.pic || {};
    if (GENERATORS.includes(p.gen)) o.pic = { gen: p.gen };
    else if (typeof p.src === 'string' && /^data:image\/(png|webp|jpeg);base64,[A-Za-z0-9+/=]+$/.test(p.src)) {
      const times = Array.isArray(p.times) ? p.times.slice(0, 200).map(t => num(t, 0.02, 10, 0.1)) : [];
      o.pic = { src: p.src, times: times.length ? times : [1], across: Math.round(num(p.across, 1, 200, 1)) };
    } else return null;
  } else if (kind === 'text') {
    const t = r.text || {};
    o.text = { s: typeof t.s === 'string' ? t.s.slice(0, 200) : '', color: isHex(t.color) ? t.color : '#ffffff', color2: isHex(t.color2) ? t.color2 : '#ff00a0',
      paint: ['one', 'two', 'rainbow'].includes(t.paint) ? t.paint : 'one', back: isHex(t.back) ? t.back : null };
  } else {
    const size = keys * 4; // base64 of 3 bytes per key
    o.frames = (Array.isArray(r.frames) ? r.frames : []).slice(0, MAX_PAINTED)
      .filter(f => typeof f?.c === 'string' && f.c.length === size && /^[A-Za-z0-9+/]+$/.test(f.c))
      .map(f => ({ c: f.c, hold: num(f.hold, 0.05, 10, 0.5), fade: num(f.fade, 0, 10, 0) }));
    if (!o.frames.length) return null;
  }
  return o;
}

export function readyMade() {
  const gen = (name, type, loop, fit = 'stretch', zoom = 1) => ({
    ...newRecipe('picture'), pic: { gen: name }, adj: { ...NEUTRAL }, view: { fit, zoom, pan: [0, 0] }, motion: { type, loop, gap: 0, reverse: false },
  });
  const hello = newRecipe('text');
  Object.assign(hello.text, { s: 'HEJ ♥ CZEŚĆ ♥ HELLO', paint: 'rainbow' });
  hello.motion.loop = readableLoop(hello);
  return {
    rainbow: gen('rainbow', 'left', 6), flames: gen('flames', 'up', 2), aurora: gen('aurora', 'right', 15),
    'flag in the wind': gen('flag', 'wave', 3), heartbeat: gen('heart', 'zoom', 1.5, 'stretch', 0.75),
    scanner: gen('scanner', 'bounce', 2), starfield: gen('stars', 'left', 10), pulse: gen('pulse', 'left', 3, 'cover'),
    'hello text': hello,
  };
}

/* ---------- files ---------- */

/** Size from the file header, read before decoding, so that a huge picture is refused early. */
export function imageSize(b) {
  const be = o => (b[o] << 8) | b[o + 1], le = o => b[o] | (b[o + 1] << 8), tag = (o, s) => [...s].every((c, i) => b[o + i] === c.charCodeAt(0));
  if (tag(1, 'PNG')) return { w: be(16) * 65536 + be(18), h: be(20) * 65536 + be(22) };
  if (tag(0, 'GIF8')) return { w: le(6), h: le(8) };
  if (tag(0, 'RIFF') && tag(8, 'WEBP')) {
    if (tag(12, 'VP8X')) return { w: 1 + b[24] + b[25] * 256 + b[26] * 65536, h: 1 + b[27] + b[28] * 256 + b[29] * 65536 };
    if (tag(12, 'VP8L')) { const n = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24); return { w: (n & 0x3fff) + 1, h: ((n >>> 14) & 0x3fff) + 1 }; }
    if (tag(12, 'VP8 ')) return { w: le(26) & 0x3fff, h: le(28) & 0x3fff };
  }
  if (b[0] === 0xff && b[1] === 0xd8)
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { w: be(i + 7), h: be(i + 5) };
      i += m === 0xff ? 1 : m === 1 || (m >= 0xd0 && m <= 0xd9) ? 2 : 2 + be(i + 2);
    }
  return null;
}

/** Shrink RGBA bytes by area average in linear light. */
export function shrink(w, h, rgba, W, H) {
  if (W >= w && H >= h) return { w, h, rgba };
  W = Math.min(w, W); H = Math.min(h, H);
  const sum = new Float64Array(W * H * 4), out = new Uint8ClampedArray(W * H * 4);
  const spread = (n, N) => Array.from({ length: n }, (_, i) => { // source pixel -> one or two targets
    const a = i * N / n, b = (i + 1) * N / n, k = Math.min(N - 1, Math.floor(a + 1e-9)), e = Math.min(b, k + 1) - a;
    return [[k, e], [k + 1, k + 1 < N ? b - a - e : 0]].filter(x => x[1] > 1e-9);
  });
  const X = spread(w, W), Y = spread(h, H);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, a = rgba[i + 3] / 255;
    if (!a) continue;
    const r = LIN[rgba[i]] * a, g = LIN[rgba[i + 1]] * a, b = LIN[rgba[i + 2]] * a;
    for (const [yy, wy] of Y[y]) for (const [xx, wx] of X[x]) {
      const k = wx * wy, o = (yy * W + xx) * 4;
      sum[o] += r * k; sum[o + 1] += g * k; sum[o + 2] += b * k; sum[o + 3] += a * k;
    }
  }
  for (let o = 0; o < out.length; o += 4) {
    const a = sum[o + 3];
    if (a <= 0) continue;
    for (let c = 0; c < 3; c++) out[o + c] = Math.round(255 * fromLinear(Math.min(1, sum[o + c] / a)));
    out[o + 3] = Math.round(255 * Math.min(1, a));
  }
  return { w: W, h: H, rgba: out };
}
