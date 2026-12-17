// SPDX-License-Identifier: GPL-2.0-or-later
// Link to the server: optimistic edits, one PATCH in flight, event stream. No timers.

const STALE_MS = 2000; // after this an unconfirmed edit yields to what the server says

export class Store {
  constructor({ onChange, onNet, onError }) {
    Object.assign(this, { onChange, onNet, onError });
    this.snap = null; // last server answer
    this.S = null; // server state with our unconfirmed edits on top
    this.overlay = new Map(); // path -> {value, acked}
    this.pending = new Map(); // path -> value, not sent yet
    this.inflight = null;
    this.frame = 0;
    this.offline = false;
    document.addEventListener('visibilitychange', () => (document.hidden ? this.sleep() : this.connect()));
    addEventListener('pagehide', () => this.sleep());
    addEventListener('pageshow', e => { if (e.persisted) this.connect(); });
  }

  connect() {
    if (this.es || document.hidden) return;
    const es = this.es = new EventSource('/api/events');
    es.onopen = () => { this.net(false); this.schedule(); };
    es.onmessage = e => { this.net(false); this.accept(JSON.parse(e.data)); };
    es.onerror = () => {
      const closed = es.readyState === EventSource.CLOSED; // the browser will not retry by itself
      if (closed && this.es === es) this.es = null;
      this.net(true, closed);
    };
  }

  sleep() {
    this.send(); // do not lose the last stroke
    this.es?.close();
    this.es = null;
  }

  net(offline, closed = false) {
    if (this.offline === offline && this.closed === closed) return;
    Object.assign(this, { offline, closed });
    this.onNet(offline, closed);
  }

  accept(snap) {
    if (!snap || !snap.state) return;
    this.snap = snap;
    const now = performance.now();
    for (const [path, o] of this.overlay) {
      if (this.pending.has(path) || this.inflight?.has(path)) continue;
      const v = getPath(snap.state, path);
      if (same(v ?? null, o.value) || (o.acked && now - o.acked > STALE_MS)) this.overlay.delete(path);
    }
    this.rebuild();
  }

  rebuild() {
    if (!this.snap) return;
    const s = { ...this.snap.state };
    for (const k of ['colors', 'glyphs', 'effect', 'lightbar', 'led_overrides', 'animation']) s[k] = { ...s[k] };
    for (const [path, o] of this.overlay) setPath(s, path, o.value);
    this.S = s;
    this.onChange();
  }

  /** changes: [[path, value], ...]; null deletes a per-key entry. */
  set(changes) {
    if (!this.snap) return;
    for (const [path, value] of changes) {
      this.overlay.set(path, { value, acked: 0 });
      this.pending.set(path, value);
    }
    this.rebuild();
    this.schedule();
  }

  schedule() {
    if (!this.pending.size || this.inflight || this.frame) return;
    if (document.hidden) { this.send(); return; }
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.send(); });
  }

  async send() {
    if (this.frame) { cancelAnimationFrame(this.frame); this.frame = 0; }
    if (!this.pending.size || this.inflight) return;
    const batch = this.inflight = this.pending;
    this.pending = new Map();
    const body = {};
    for (const [path, value] of batch) setPath(body, path, value, true);
    let answer = null, error = null, lost = false;
    try {
      answer = await this.api('PATCH', '/api/state', body);
    } catch (e) {
      error = e.message;
      lost = !e.status;
    }
    this.inflight = null;
    const now = performance.now();
    if (lost) { // keep the edits; they go out when the event stream is back
      for (const [path, value] of batch) if (!this.pending.has(path)) this.pending.set(path, value);
      this.net(true, this.closed || !this.es);
      return;
    }
    for (const path of batch.keys()) {
      if (this.pending.has(path)) continue;
      if (error) this.overlay.delete(path);
      else { const o = this.overlay.get(path); if (o) o.acked = now; }
    }
    if (error) { this.onError(error); this.rebuild(); } else this.accept(answer);
    this.schedule();
  }

  async api(method, url, body) {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const r = await fetch(url, {
      // keepalive lets the last stroke survive closing the page, but browsers refuse it above 64 KiB.
      method, keepalive: method !== 'GET' && (text?.length || 0) < 20000,
      headers: { 'Content-Type': 'application/json' },
      body: text,
    });
    let j = null;
    try { j = await r.json(); } catch { /* not JSON */ }
    if (!r.ok) throw Object.assign(new Error(j?.error || `${r.status} ${r.statusText}`), { status: r.status });
    return j;
  }

  /** Any other call whose answer may be a new snapshot. */
  async call(method, url, body) {
    const j = await this.api(method, url, body);
    this.accept(j);
    return j;
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function getPath(o, path) {
  const i = path.indexOf('.');
  return i < 0 ? o[path] : o[path.slice(0, i)]?.[path.slice(i + 1)];
}

function setPath(o, path, value, keepNull = false) {
  const i = path.indexOf('.');
  if (i < 0) { o[path] = value; return; }
  const top = path.slice(0, i), key = path.slice(i + 1);
  o[top] ||= {};
  if (value === null && !keepNull) delete o[top][key]; else o[top][key] = value;
}
