// codemap front end: an infinite zoom canvas. Folders -> files -> symbols -> readable code.
import { mountServers } from './servers.js';
import { mountChat } from './chat.js';
const $ = (s) => document.querySelector(s);
const cv = $('#c'), ctx = cv.getContext('2d');
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';
const SANS = 'Inter, system-ui, -apple-system, "Segoe UI", sans-serif';
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const KIND_COLOR = { function: '#7aa2f7', method: '#4fd6be', class: '#bb9af7', interface: '#e0af68', type: '#e0af68', enum: '#ff9e64', variable: '#9aa5b1', module: '#6b7280' };
const C_IN = '#4fd6be', C_OUT = '#ff9e64';
const C_USE = '#ffd166', C_DEF = '#7aa2f7';

// ---------------------------------------------------------------- geometry constants
const FS = 14, LH = 21, PAD = 26, CLIP = 140;
ctx.font = `${FS}px ${MONO}`;
const CW = ctx.measureText('M'.repeat(100)).width / 100;
const GUT = CW * 5;

let G, S, root, fileNodes = [], W = 0, H = 0, dpr = 1;
const view = { tx: 0, ty: 0, z: 1 };
let selT0 = 0;
let dirty = true, sel = null, hover = null, history = [], tween = null;
let panelOpen = false;
let panelHidden = localStorage.getItem('codemap.hideDetails') === '1';

// ---------------------------------------------------------------- load + build model
const res = await fetch('/graph.json');
if (!res.ok) { location.replace('/'); await new Promise(() => {}); } // nothing loaded: back to the homepage
G = await res.json();
$('#loading').hidden = true;

S = G.syms.map((s, i) => ({ ...s, i, callers: new Map(), callees: new Map(), depth: 0 }));
for (const s of S) { let p = s.p, d = 0; while (p >= 0) { d++; p = S[p].p; } s.depth = d; }
const edgeSites = new Map(); // 'caller>callee' -> lines (in the caller's file) where the call happens
const edgeHow = new Map(); // 'caller>callee' -> how it could happen, for links that are not certain
for (const [a, b, c, ls, how] of G.calls) { if (how) edgeHow.set(a + '>' + b, how); }
for (const [a, b, c, ls] of G.calls) { S[a].callees.set(b, (S[a].callees.get(b) || 0) + c); S[b].callers.set(a, (S[b].callers.get(a) || 0) + c); if (ls && ls.length) edgeSites.set(a + '>' + b, ls); }
const fileSyms = G.files.map(() => []);
for (const s of S) fileSyms[s.f].push(s);
const importsOut = G.files.map(() => []), importsIn = G.files.map(() => []);
for (const [a, b] of G.imports) { importsOut[a].push(b); importsIn[b].push(a); }

function buildTree() {
  root = { type: 'dir', name: G.rootName, path: '', children: [], parent: null, edges: new Map(), depth: 0 };
  const dirs = new Map([['', root]]);
  G.files.forEach((f, fi) => {
    const parts = f.p.split('/');
    let cur = root, p = '';
    for (let i = 0; i < parts.length - 1; i++) {
      p = p ? p + '/' + parts[i] : parts[i];
      let d = dirs.get(p);
      if (!d) { d = { type: 'dir', name: parts[i], path: p, children: [], parent: cur, edges: new Map() }; dirs.set(p, d); cur.children.push(d); }
      cur = d;
    }
    f.lines = f.t.split('\n'); f.checked = true;
    const n = { type: 'file', name: parts[parts.length - 1], path: f.p, parent: cur, f, fi };
    cur.children.push(n); fileNodes[fi] = n;
  });
  // fold chains of single-child folders: src/app/lib -> "src/app/lib"
  (function fold(d) {
    for (let i = 0; i < d.children.length; i++) {
      let c = d.children[i];
      while (c.type === 'dir' && c.children.length === 1 && c.children[0].type === 'dir') {
        const k = c.children[0]; k.name = c.name + '/' + k.name; k.parent = d; d.children[i] = k; c = k;
      }
    }
    d.children.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    d.children.forEach((c) => c.type === 'dir' && fold(c));
  })(root);
  (function init(n, d) {
    n.depth = d; n.vis = true; n.shown = false; n.a = 0;
    const a = []; for (let x = n; x; x = x.parent) a.unshift(x); n.anc = a;
    if (n.children) n.children.forEach((c) => init(c, d + 1));
  })(root, 0);
}

// ---------------------------------------------------------------- visibility (driven by the explorer's checkboxes)
function recomputeVis() {
  (function f(n) {
    if (n.type === 'file') return (n.vis = n.f.checked);
    let any = false; for (const c of n.children) if (f(c)) any = true;
    return (n.vis = any);
  })(root);
}
// Aggregate imports between *visible* files onto the folder where both sides become siblings.
function rebuildEdges() {
  (function clear(n) { if (n.children) { n.edges = new Map(); n.children.forEach(clear); } })(root);
  for (const [a, b] of G.imports) {
    const fa = fileNodes[a], fb = fileNodes[b];
    if (!fa.vis || !fb.vis) continue;
    const ca = fa.anc, cb = fb.anc;
    let k = 0; while (k < ca.length && k < cb.length && ca[k] === cb[k]) k++;
    if (k >= ca.length || k >= cb.length) continue;
    const lca = ca[k - 1], sa = ca[k], sb = cb[k];
    const key = sa.name + '\0' + sb.name;
    const e = lca.edges.get(key);
    if (e) e.n++; else lca.edges.set(key, { a: sa, b: sb, n: 1 });
  }
  (function pick(d) { if (d.children) { restLines(d); d.children.forEach(pick); } })(root);
  hoverCache = null;
}

// What is drawn for a folder with nothing selected. Placement already says who imports whom (left to right), so only
// lines that add something are kept: two-way imports, then the strongest few of the rest. Lines into what most
// siblings import become a "used by N" note, and lines a longer path already implies are left out.
const MAX_REST = 8;
function restLines(d) {
  const kids = d.children.filter((c) => c.vis).length, all = [...d.edges.values()];
  const from = new Map(), pairs = new Set(all.map((e) => e.a.name + '\0' + e.b.name));
  for (const e of all) from.set(e.b, (from.get(e.b) || 0) + 1);
  d.usedBy = new Map([...from].filter(([, n]) => n >= 3 && n >= (kids - 1) / 2));
  const mutual = [], plain = [];
  for (const e of all) {
    if (!pairs.has(e.b.name + '\0' + e.a.name)) { if (!d.usedBy.has(e.b)) plain.push(e); }
    else if (e.a.name < e.b.name) mutual.push({ ...e, mutual: true });
  }
  const next = new Map();
  for (const e of plain) { if (!next.has(e.a)) next.set(e.a, []); next.get(e.a).push(e.b); }
  const reaches = (a, b, skip) => { // is there a path from a to b other than the direct line
    const seen = new Set(), todo = [a];
    while (todo.length) {
      const x = todo.pop();
      for (const y of next.get(x) || []) {
        if (skip && x === a && y === b) continue;
        if (y === b) return true;
        if (!seen.has(y)) { seen.add(y); todo.push(y); }
      }
    }
    return false;
  };
  // inside a cycle every line "implies" the others, so those are all kept
  const needed = plain.filter((e) => reaches(e.b, e.a) || !reaches(e.a, e.b, true));
  d.rest = [...mutual, ...needed.sort((x, y) => y.n - x.n).slice(0, MAX_REST)];
}

// The folder being read: the deepest one that fills much of the view. Only its lines are drawn.
let focusDir = null, hoverNode = null, hoverCache = null;
function findFocus() {
  const x = (cxView() - view.tx) / view.z, y = (H / 2 - view.ty) / view.z, big = 0.6 * Math.max(availW(), H) / view.z;
  let d = root;
  for (;;) {
    const kids = d.children.filter((c) => c.vis);
    // a child that is most of its folder is where the reading starts, however small it is on screen
    const into = kids.find((c) => c.w * c.h > 0.6 * d.w * d.h) || kids.find((c) => x >= c.ax && x <= c.ax + c.w && y >= c.ay && y <= c.ay + c.h && Math.max(c.w, c.h) >= big);
    if (!into || into.type !== 'dir' || into.w * view.z < 110) return d; // its contents are not drawn yet
    d = into;
  }
}
// the smallest box under the pointer that is big enough to point at; not the folder being read, or one around it
function itemAt(x, y) {
  let n = root;
  while (n.children && (n === root || n.w * view.z >= 110)) { // narrower than this, a folder's contents are not drawn
    const c = n.children.find((c) => c.vis && x >= c.ax && x <= c.ax + c.w && y >= c.ay && y <= c.ay + c.h && Math.max(c.w, c.h) * view.z >= 16);
    if (!c) break;
    n = c;
  }
  return n === root || n === focusDir || focusDir?.anc.includes(n) ? null : n;
}

// Everything one item imports, and everything that imports it, each drawn to the box beside it at that level.
function linesOf(h) {
  if (hoverCache?.h === h) return hoverCache.lines;
  const inside = (f) => f === h || f.anc.includes(h), found = new Map();
  for (const [a, b] of G.imports) {
    const fa = fileNodes[a], fb = fileNodes[b];
    if (!fa.vis || !fb.vis || inside(fa) === inside(fb)) continue;
    const out = inside(fa), far = out ? fb : fa, chain = [...far.anc, far];
    const other = chain.find((n, k) => n !== h.anc[k]), key = (out ? '>' : '<') + (other.path ?? other.name);
    const e = found.get(key);
    if (e) e.n++; else found.set(key, { other, out, n: 1 });
  }
  hoverCache = { h, lines: [...found.values()] };
  return hoverCache.lines;
}
const hoverLines = () => (hoverNode && !sel && !flowMarks && hoverNode.vis && linesOf(hoverNode).length ? linesOf(hoverNode) : null);

function drawHover() {
  const lines = hoverLines();
  if (!lines) return;
  const z = view.z, r = nodeRect(hoverNode);
  ctx.save(); ctx.fillStyle = 'rgba(6,8,13,0.55)'; ctx.beginPath();
  ctx.rect(vis.x0 - 5, vis.y0 - 5, vis.x1 - vis.x0 + 10, vis.y1 - vis.y0 + 10);
  for (const n of [hoverNode, ...new Set(lines.map((l) => l.other))]) ctx.rect(n.ax, n.ay, n.w, n.h);
  ctx.fill('evenodd'); ctx.restore();
  ctx.strokeStyle = '#e6ebf2'; ctx.lineWidth = px(2); rr(r.x, r.y, r.w, r.h, 14); ctx.stroke();
  pill(hoverNode.name, r.x + px(4), r.y - px(6), px(12), '#e6ebf2');
  for (const { other, out, n } of lines) {
    const ro = nodeRect(other), col = out ? C_OUT : C_IN;
    const [x1, y1] = rectEdge(r, ro.x + ro.w / 2, ro.y + ro.h / 2), [x2, y2] = rectEdge(ro, r.x + r.w / 2, r.y + r.h / 2);
    const width = px(1.4 + Math.min(3, Math.sqrt(n) * 0.4));
    if (out) curve(x1, y1, x2, y2, col, width, px(11), 0.08); else curve(x2, y2, x1, y1, col, width, px(11), 0.08);
    ctx.strokeStyle = col; ctx.lineWidth = px(1.8); rr(ro.x, ro.y, ro.w, ro.h, 14); ctx.stroke();
    if (Math.max(ro.w, ro.h) * z > 40) pill(other.name, ro.x + px(4), ro.y - px(6), px(12), col);
  }
}

function drawRest(d) {
  const z = view.z, vp = Math.max(W, H);
  for (const e of d.rest) {
    const ma = Math.max(e.a.w, e.a.h) * z, mb = Math.max(e.b.w, e.b.h) * z;
    if (Math.max(ma, mb) < 24) continue;
    const fade = 1 - clamp((Math.max(ma, mb) / vp - 0.5) / 0.9, 0, 1);
    if (fade <= 0.02) continue;
    const ra = nodeRect(e.a), rb = nodeRect(e.b);
    if (!rectsTouch(ra, rb, vis)) continue;
    const [x1, y1] = rectEdge(ra, rb.x + rb.w / 2, rb.y + rb.h / 2), [x2, y2] = rectEdge(rb, ra.x + ra.w / 2, ra.y + ra.h / 2);
    const color = e.mutual ? '#f7768e' : '#8fa0bd', width = px(1) + px(Math.min(4, Math.sqrt(e.n) * 0.5)), head = px(7 + Math.min(e.n, 5));
    ctx.globalAlpha = fade * (e.mutual ? 0.85 : clamp(0.4 + e.n * 0.03, 0, 0.75)) * curA * Math.min(e.a.a, e.b.a);
    curve(x1, y1, x2, y2, color, width, head);
    if (e.mutual) { const cx = (x1 + x2) / 2 - (y2 - y1) * 0.12, cy = (y1 + y2) / 2 + (x2 - x1) * 0.12; arrowHead(x1, y1, Math.atan2(y1 - cy, x1 - cx), head); }
    ctx.globalAlpha = curA;
  }
  for (const [n, count] of d.usedBy) {
    if (n.w * z < 70 || n.h * z < 40 || Math.max(n.w, n.h) * z > vp) continue;
    pill(`used by ${count}`, n.ax + px(8), n.ay + n.h - px(8), px(11), '#aab6c9', Math.min(1, n.a));
  }
}
const visFile = (j) => fileNodes[j].vis;
const symVis = (j) => fileNodes[S[j].f].vis;

// ---------------------------------------------------------------- layout (writes lw/lh + relative x/y; never touches what is drawn)
function sizeFile(n) {
  let maxc = 20;
  for (const l of n.f.lines) if (l.length > maxc) maxc = l.length;
  n.cols = Math.min(CLIP, maxc);
  n.lw = PAD * 2 + GUT + n.cols * CW;
  const bodyH = n.f.n * LH + PAD * 2;
  n.header = 44; // room for the (screen-space) name tag
  n.bodyTop = n.header + PAD;
  n.lh = n.header + bodyH;
  if (n.w === undefined) { n.w = n.lw; n.h = n.lh; }
}

function tarjan(n, out) {
  let index = 0; const idx = Array(n).fill(-1), low = Array(n).fill(0), on = Array(n).fill(false), comp = Array(n).fill(-1), st = [];
  let nc = 0;
  const strong = (v) => {
    idx[v] = low[v] = index++; st.push(v); on[v] = true;
    for (const w of out[v]) {
      if (idx[w] < 0) { strong(w); low[v] = Math.min(low[v], low[w]); } else if (on[w]) low[v] = Math.min(low[v], idx[w]);
    }
    if (low[v] === idx[v]) { let w; do { w = st.pop(); on[w] = false; comp[w] = nc; } while (w !== v); nc++; }
  };
  for (let v = 0; v < n; v++) if (idx[v] < 0) strong(v);
  return { comp, nc };
}

// Imports decide placement: importers sit left of what they import, cycles share a column, unconnected
// items are shelf-packed below. Everything is centred: columns on the vertical axis, shelf rows on the horizontal one.
function placeChildren(d) {
  const kids = d.children.filter((c) => c.vis), n = kids.length;
  kids.forEach((k, i) => (k.i = i));
  if (!n) return { cw: 0, ch: 0 };
  const gap = Math.max(60, 0.035 * Math.sqrt(kids.reduce((s, k) => s + k.lw * k.lh, 0)));
  const out = kids.map(() => new Set()), inn = kids.map(() => new Set());
  for (const e of d.edges.values()) { out[e.a.i].add(e.b.i); inn[e.b.i].add(e.a.i); }
  const { comp, nc } = tarjan(n, out.map((s) => [...s]));
  const cout = Array.from({ length: nc }, () => new Set()), indeg = Array(nc).fill(0);
  for (let i = 0; i < n; i++) for (const j of out[i]) if (comp[i] !== comp[j] && !cout[comp[i]].has(comp[j])) { cout[comp[i]].add(comp[j]); indeg[comp[j]]++; }
  const rank = Array(nc).fill(0), q = [];
  for (let c = 0; c < nc; c++) if (!indeg[c]) q.push(c);
  while (q.length) { const u = q.shift(); for (const v of cout[u]) { rank[v] = Math.max(rank[v], rank[u] + 1); if (--indeg[v] === 0) q.push(v); } }
  const layerOf = (i) => rank[comp[i]];
  const connected = [], isolated = [];
  kids.forEach((k, i) => (out[i].size || inn[i].size ? connected : isolated).push(i));

  const layers = [];
  for (const i of connected) (layers[layerOf(i)] ||= []).push(i);
  for (let l = 0; l < layers.length; l++) layers[l] ||= [];
  const pos = Array(n).fill(0);
  layers.forEach((L) => L.forEach((i, p) => (pos[i] = p)));
  const sweep = (l, dir) => {
    const L = layers[l];
    const key = (i) => { const nb = [...out[i], ...inn[i]].filter((j) => (dir < 0 ? layerOf(j) < l : layerOf(j) > l)); return nb.length ? nb.reduce((s, j) => s + pos[j], 0) / nb.length : pos[i]; };
    const ks = new Map(L.map((i) => [i, key(i)]));
    L.sort((a, b) => ks.get(a) - ks.get(b));
    L.forEach((i, p) => (pos[i] = p));
  };
  for (let it = 0; it < 4; it++) {
    for (let l = 1; l < layers.length; l++) sweep(l, -1);
    for (let l = layers.length - 2; l >= 0; l--) sweep(l, 1);
  }
  const connArea = connected.reduce((s, i) => s + kids[i].lw * kids[i].lh, 0);
  const maxKidH = connected.reduce((m, i) => Math.max(m, kids[i].lh), 0);
  const maxColH = Math.max(maxKidH, Math.sqrt(connArea) * 1.5);
  const gapX = gap * 1.6;
  const cols = []; let x = 0, cw = 0, ch = 0;
  for (const L of layers) {
    if (!L.length) continue;
    let col = { x, items: [], h: 0, w: 0 }, curY = 0; cols.push(col);
    for (const i of L) {
      const k = kids[i];
      if (col.items.length && curY + k.lh > maxColH) { x = col.x + col.w + gap; col = { x, items: [], h: 0, w: 0 }; cols.push(col); curY = 0; }
      k.x = col.x; k.y = curY; col.items.push(k); curY += k.lh + gap; col.h = curY - gap; col.w = Math.max(col.w, k.lw);
    }
    x = col.x + col.w + gapX;
  }
  if (connected.length) { cw = x - gapX; ch = cols.reduce((m, c) => Math.max(m, c.h), 0); }
  for (const c of cols) { const off = (ch - c.h) / 2; for (const k of c.items) { k.y += off; k.x += (c.w - k.lw) / 2; } }

  if (isolated.length) {
    const area = isolated.reduce((s, i) => s + kids[i].lw * kids[i].lh, 0);
    const maxW = isolated.reduce((m, i) => Math.max(m, kids[i].lw), 0);
    const targetW = Math.max(cw, Math.sqrt(area) * 1.35, maxW);
    const sorted = isolated.slice().sort((a, b) => kids[b].lh - kids[a].lh);
    const rows = []; let row = { items: [], w: 0, h: 0 };
    for (const i of sorted) {
      const k = kids[i];
      if (row.items.length && row.w + gap + k.lw > targetW) { rows.push(row); row = { items: [], w: 0, h: 0 }; }
      row.w += (row.items.length ? gap : 0) + k.lw; row.h = Math.max(row.h, k.lh); row.items.push(k);
    }
    rows.push(row);
    const usedW = rows.reduce((m, r) => Math.max(m, r.w), 0);
    const totalW = Math.max(cw, usedW);
    let sy = ch ? ch + gap * 2 : 0;
    for (const r of rows) {
      let sx = (totalW - r.w) / 2;
      for (const k of r.items) { k.x = sx; k.y = sy + (r.h - k.lh) / 2; sx += k.lw + gap; }
      sy += r.h + gap;
    }
    cw = totalW; ch = sy - gap;
  }
  return { cw, ch };
}

function layoutDir(d) {
  for (const c of d.children) if (c.vis) c.type === 'dir' ? layoutDir(c) : sizeFile(c);
  const { cw, ch } = placeChildren(d);
  d.header = Math.max(44, 0.05 * Math.sqrt(cw * ch));
  d.pad = Math.max(50, 0.03 * Math.sqrt(cw * ch));
  d.lw = cw + d.pad * 2;
  d.lh = ch + d.header + d.pad;
}
function setTargets(n, ax, ay) {
  n.tax = ax; n.tay = ay; n.tw = n.lw; n.th = n.lh;
  if (n.children) for (const c of n.children) if (c.vis) setTargets(c, ax + n.pad + c.x, ay + n.header + c.y);
}

// ---------------------------------------------------------------- animated relayout
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
let anim = null, rootCenter = null, curA = 1;
const lerp = (a, b, t) => a + (b - a) * t;
const easeInOut = (k) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);

// Decide where every node starts and ends. Nodes that appear start where they'd be had they travelled with their
// parent; nodes that disappear keep travelling with their parent while they fade out.
function plan(n, p, first) {
  const dx = p ? p.tax - p.oax : 0, dy = p ? p.tay - p.oay : 0;
  if (n.vis) {
    if (first || !n.shown) { n.oax = first ? n.tax : n.tax - dx; n.oay = first ? n.tay : n.tay - dy; n.ow = n.tw; n.oh = n.th; n.oa = first ? 1 : 0; }
    else { n.oax = n.ax; n.oay = n.ay; n.ow = n.w; n.oh = n.h; n.oa = n.a; }
    n.ta = 1;
  } else {
    n.oax = n.ax ?? 0; n.oay = n.ay ?? 0; n.ow = n.w ?? 0; n.oh = n.h ?? 0; n.oa = first ? 0 : n.a;
    n.tax = n.oax + dx; n.tay = n.oay + dy; n.tw = n.ow; n.th = n.oh; n.ta = 0;
  }
  n.shown = n.vis;
  if (first) { n.ax = n.oax; n.ay = n.oay; n.w = n.ow; n.h = n.oh; n.a = n.oa; }
  if (n.children) for (const c of n.children) plan(c, n, first);
}
function applyAnim(e) {
  (function f(n) {
    n.ax = lerp(n.oax, n.tax, e); n.ay = lerp(n.oay, n.tay, e); n.w = lerp(n.ow, n.tw, e); n.h = lerp(n.oh, n.th, e); n.a = lerp(n.oa, n.ta, e);
    if (n.children) n.children.forEach(f);
  })(root);
}
function stepAnim() {
  const k = clamp((performance.now() - anim.t0) / anim.ms, 0, 1);
  applyAnim(easeInOut(k));
  if (anim.anchor) { // keep whatever was in the middle of the screen in the middle of the screen
    const a = anim.anchor;
    view.tx = anim.sx - (a.ax + a.w / 2) * view.z; view.ty = anim.sy - (a.ay + a.h / 2) * view.z;
  }
  dirty = true;
  if (k >= 1) anim = null;
}

function relayout({ first = false } = {}) {
  recomputeVis(); rebuildEdges();
  let anchor = null, sx = 0, sy = 0;
  if (!first && root.shown) {
    const [wx, wy] = toWorld(cxView(), H / 2 + 20);
    anchor = pick(wx, wy, true).chain.filter((n) => n.vis && n.shown).pop() || null;
    if (anchor) { sx = (anchor.ax + anchor.w / 2) * view.z + view.tx; sy = (anchor.ay + anchor.h / 2) * view.z + view.ty; }
  }
  if (root.vis) {
    layoutDir(root);
    rootCenter ||= { x: root.lw / 2, y: root.lh / 2 }; // the map stays centred on the same point
    setTargets(root, rootCenter.x - root.lw / 2, rootCenter.y - root.lh / 2);
  }
  plan(root, null, first);
  $('#empty').hidden = root.vis;
  if (sel && !(sel.kind === 'sym' ? symVis(sel.i) : sel.kind === 'ref' ? visFile(sel.fi) : sel.n.vis)) { sel = null; renderPanel(); }
  else if (sel && !first) { const keep = panel.scrollTop; renderPanel(); panel.scrollTop = keep; }
  if (first) return;
  if (reduceMotion.matches) { applyAnim(1); anim = null; dirty = true; return; }
  anim = { t0: performance.now(), ms: 560, anchor, sx, sy };
}

// ---------------------------------------------------------------- symbol geometry
function symRect(s) {
  const fn = fileNodes[s.f], inset = 6 + s.depth * 9;
  return { x: fn.ax + inset, y: fn.ay + fn.bodyTop + s.s * LH, w: fn.w - inset * 2, h: (s.e - s.s + 1) * LH };
}
const symIsContainer = (s) => fileSyms[s.f].some((c) => c.p === s.i);
const nodeRect = (n) => ({ x: n.ax, y: n.ay, w: n.w, h: n.h });
const fileLabel = (s) => G.files[s.f].p;

// ---------------------------------------------------------------- syntax highlighting (tiny, line based)
const KW = new Set('abstract as async await break case catch class const continue debugger declare default delete do else enum export extends finally for from function get if implements import in instanceof interface is keyof let namespace new of private protected public readonly return satisfies set static super switch throw try type typeof var void while yield'.split(' '));
const LIT = new Set(['true', 'false', 'null', 'undefined', 'this', 'NaN', 'None', 'True', 'False', 'nil']);
const words = (s) => new Set(s.split(' '));
const KW_BY = {
  typescript: KW,
  python: words('and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case'),
  go: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var'),
  rust: words('as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return static struct super trait type unsafe use where while'),
  ruby: words('alias and begin break case class def do else elsif end ensure for if in module next not or redo rescue retry return super then undef unless until when while yield'),
};
const KW_OTHER = words('abstract auto break case catch class const continue default delete do else enum extends extern final finally for foreach func function guard if implements import include inline interface internal let namespace new override package private protected public readonly return sealed sizeof static struct super switch template throw throws try typedef typename union using var virtual void volatile while');
const kwOf = (f) => KW_BY[f.lang] || KW_OTHER;
const COL = ['#d0d7e0', '#ff8b84', '#a5d6ff', '#79c0ff', '#8d9aad', '#d2a8ff', '#ffa657']; // 0 txt 1 kw 2 str 3 num 4 comment 5 fn 6 type
function tokenize(f) {
  const out = []; let inBlock = false;
  const hash = f.lang === 'python' || f.lang === 'ruby', slash = !hash, kw = kwOf(f);
  for (const line of f.lines) {
    const t = [], L = Math.min(line.length, CLIP); let i = 0;
    while (i < L) {
      if (inBlock) { const e = line.indexOf('*/', i); if (e < 0 || e + 2 > L) { t.push(i, L, 4); i = L; } else { t.push(i, e + 2, 4); i = e + 2; inBlock = false; } continue; }
      const c = line[i];
      if ((slash && c === '/' && line[i + 1] === '/') || (c === '#' && (hash || f.lang === 'php'))) { t.push(i, L, 4); i = L; }
      else if (slash && c === '/' && line[i + 1] === '*') { const e = line.indexOf('*/', i + 2); if (e < 0) { t.push(i, L, 4); inBlock = true; i = L; } else { t.push(i, e + 2, 4); i = e + 2; } }
      else if (c === '"' || c === "'" || c === '`') { let j = i + 1; while (j < L && line[j] !== c) j += line[j] === '\\' ? 2 : 1; j = Math.min(j + 1, L); t.push(i, j, 2); i = j; }
      else if (c >= '0' && c <= '9') { let j = i + 1; while (j < L && /[\w.]/.test(line[j])) j++; t.push(i, j, 3); i = j; }
      else if (/[A-Za-z_$]/.test(c)) {
        let j = i + 1; while (j < L && /[\w$]/.test(line[j])) j++;
        const w = line.slice(i, j);
        if (kw.has(w)) t.push(i, j, 1); else if (LIT.has(w)) t.push(i, j, 3);
        else { let k = j; while (line[k] === ' ') k++; if (line[k] === '(' || (line[k] === '<' && /[A-Za-z]/.test(line[k + 1] || ''))) t.push(i, j, 5); else if (c >= 'A' && c <= 'Z') t.push(i, j, 6); }
        i = j;
      } else i++;
    }
    out.push(t);
  }
  return out;
}

// ---------------------------------------------------------------- drawing helpers
const px = (n) => n / view.z;
function rr(x, y, w, h, r) { ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h); }
function rectEdge(r, tx, ty) {
  const cx = r.x + r.w / 2, cy = r.y + r.h / 2, dx = tx - cx, dy = ty - cy;
  if (!dx && !dy) return [cx, cy];
  const s = Math.min(dx ? (r.w / 2) / Math.abs(dx) : Infinity, dy ? (r.h / 2) / Math.abs(dy) : Infinity);
  return [cx + dx * s, cy + dy * s];
}
function arrowHead(x, y, ang, size) {
  ctx.beginPath(); ctx.moveTo(x, y);
  ctx.lineTo(x - size * Math.cos(ang - 0.4), y - size * Math.sin(ang - 0.4));
  ctx.lineTo(x - size * Math.cos(ang + 0.4), y - size * Math.sin(ang + 0.4)); ctx.closePath(); ctx.fill();
}
function curve(x1, y1, x2, y2, color, width, head, bow = 0.12) {
  const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1;
  const cx = (x1 + x2) / 2 - (dy / len) * len * bow, cy = (y1 + y2) / 2 + (dx / len) * len * bow;
  ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = width;
  ctx.beginPath(); ctx.moveTo(x1, y1); ctx.quadraticCurveTo(cx, cy, x2, y2); ctx.stroke();
  arrowHead(x2, y2, Math.atan2(y2 - cy, x2 - cx), head);
}
function pill(text, x, y, size, color, alpha = 1) {
  ctx.font = `600 ${size}px ${MONO}`;
  const w = ctx.measureText(text).width, ph = size * 0.35;
  ctx.globalAlpha = alpha * curA;
  ctx.fillStyle = '#0b0e14dd'; rr(x - ph, y - size * 0.95, w + ph * 2, size * 1.4, size * 0.3); ctx.fill();
  ctx.fillStyle = color; ctx.textBaseline = 'alphabetic'; ctx.fillText(text, x, y);
  ctx.globalAlpha = curA;
}

// ---------------------------------------------------------------- drawing
let vis; // visible world rect
const tokCache = new WeakMap();

function drawNode(n) {
  if (n.a < 0.01) return; // fully faded out
  if (n.ax > vis.x1 || n.ay > vis.y1 || n.ax + n.w < vis.x0 || n.ay + n.h < vis.y0) return;
  const z = view.z, sw = n.w * z, sh = n.h * z;
  if (sw < 1.2 && sh < 1.2) return;
  const prev = curA; curA = prev * n.a; ctx.globalAlpha = curA;
  if (n.type === 'dir') drawDir(n, sw); else drawFile(n, sw, sh);
  curA = prev; ctx.globalAlpha = curA;
}

// Names are small tags in screen space: constant font size, shown or hidden by how big the box is on screen.
// Folder and file tags carry a "–" button that hides them (same as unticking them in the explorer).
let labels = [], symTags = [], tagHits = [];
const drawLabel = (n) => labels.push({ n, a: curA });
function drawLabels() {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.font = `600 12px ${SANS}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  const z = view.z; tagHits = [];
  for (const { n, a: pa } of labels) {
    const sw = n.w * z, sh = n.h * z;
    const a = clamp((sw - 60) / 40, 0, 1) * clamp((sh - 32) / 20, 0, 1) * pa;
    if (a < 0.02) continue;
    const x = n.ax * z + view.tx + 6, y = n.ay * z + view.ty + 6;
    if (x > W || y > H || x + sw < 0 || y + 22 < 0) continue;
    const hideable = n !== root;
    let t = n.type === 'dir' ? (n === root ? n.name : n.name + '/') : n.name;
    const maxW = sw - 12 - 14 - (hideable ? 22 : 0);
    let tw = ctx.measureText(t).width;
    if (tw > maxW) {
      const keep = Math.floor((maxW / tw) * t.length) - 1;
      if (keep < 3) continue;
      t = t.slice(0, keep) + '…'; tw = ctx.measureText(t).width;
    }
    const bw = tw + 14 + (hideable ? 22 : 0);
    ctx.globalAlpha = a;
    ctx.fillStyle = n.type === 'dir' ? '#1d2636' : '#0b0e14'; ctx.strokeStyle = '#7d889c'; ctx.lineWidth = 1;
    rr(x + 0.5, y + 0.5, bw, 22, 5); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#e6ebf2'; ctx.fillText(t, x + 7.5, y + 12);
    if (hideable) {
      ctx.fillStyle = '#a3adbd'; ctx.fillText('–', x + bw - 14, y + 11.5);
      if (a > 0.6) tagHits.push({ x: x + bw - 22, y, w: 22, h: 22, n });
    }
    ctx.globalAlpha = 1;
  }
  // symbol tags: same idea, monospace; hidden once code lines are big enough to read the name there
  const fade = 1 - clamp((LH * z - 5) / 3, 0, 1);
  if (fade > 0.02) {
    ctx.font = `600 11.5px ${MONO}`;
    for (const { s, r, col, isSel, a: pa } of symTags) {
      const sw = r.w * z, sh = r.h * z;
      const a = clamp((sh - 18) / 12, 0, 1) * clamp((sw - 70) / 40, 0, 1) * fade * pa;
      if (a < 0.02) continue;
      const x = r.x * z + view.tx + 6, y = r.y * z + view.ty + 4;
      if (x > W || y > H || x + sw < 0 || y + 20 < 0) continue;
      let t = s.n, tw = ctx.measureText(t).width;
      const maxW = sw - 12 - 14;
      if (tw > maxW) { const keep = Math.floor((maxW / tw) * t.length) - 1; if (keep < 3) continue; t = t.slice(0, keep) + '…'; tw = ctx.measureText(t).width; }
      ctx.globalAlpha = a;
      ctx.fillStyle = '#0b0e14'; ctx.strokeStyle = col; ctx.lineWidth = isSel ? 2 : 1;
      rr(x + 0.5, y + 0.5, tw + 14, 20, 5); ctx.fill(); ctx.stroke();
      ctx.fillStyle = col; ctx.fillText(t, x + 7.5, y + 10.5);
      ctx.globalAlpha = 1;
    }
  }
  ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * view.tx, dpr * view.ty);
}

function drawDir(d, sw) {
  const z = view.z;
  ctx.fillStyle = d === root ? 'transparent' : `rgba(120,140,180,${0.035 + (d.depth % 2) * 0.02})`;
  ctx.strokeStyle = '#4a5568'; ctx.lineWidth = px(1.2);
  if (d !== root) { rr(d.ax, d.ay, d.w, d.h, 24); ctx.fill(); ctx.stroke(); }
  drawLabel(d);
  if (sw < 110) return; // too small to show contents: just the box and its name
  for (const c of d.children) drawNode(c);
  if (d === focusDir && !hoverLines()) drawRest(d);
}
function rectsTouch(a, b, v) {
  const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x + a.w, b.x + b.w), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y + a.h, b.y + b.h);
  return !(x0 > v.x1 || x1 < v.x0 || y0 > v.y1 || y1 < v.y0);
}

function drawFile(n, sw, sh) {
  const z = view.z, f = n.f;
  ctx.fillStyle = '#141a24'; ctx.strokeStyle = sel && sel.kind === 'file' && sel.n === n ? '#7aa2f7' : '#566075';
  ctx.lineWidth = px(sel && sel.kind === 'file' && sel.n === n ? 2.5 : 1);
  rr(n.ax, n.ay, n.w, n.h, 14); ctx.fill(); ctx.stroke();
  drawLabel(n);
  if (sw < 50) { // card mode: show the file's size as a faint bar texture
    return;
  }
  const lh = LH * z;
  const x0 = n.ax + PAD + GUT, y0 = n.ay + n.bodyTop;
  // symbol outlines
  for (const s of fileSyms[n.fi]) {
    if (s.k === 'module') continue;
    const r = symRect(s);
    if (r.x > vis.x1 || r.y > vis.y1 || r.x + r.w < vis.x0 || r.y + r.h < vis.y0) continue;
    if (r.h * z < 3) continue;
    const col = KIND_COLOR[s.k] || '#999';
    const isSel = sel && sel.kind === 'sym' && sel.i === s.i;
    const rel = sel && sel.kind === 'sym' && (S[sel.i].callees.has(s.i) || S[sel.i].callers.has(s.i));
    const isHover = hover && hover.sym === s;
    ctx.fillStyle = col + (isSel ? '33' : rel ? '2a' : isHover ? '22' : '12');
    ctx.strokeStyle = col + (isSel || rel ? 'ff' : isHover ? 'cc' : '66');
    ctx.lineWidth = px(isSel ? 3 : rel ? 2.5 : 1.2);
    rr(r.x, r.y, r.w, r.h, 8); ctx.fill(); ctx.stroke();
    // name tag (drawn later in screen space). A container whose first child starts right below it yields to the child's tag.
    const closeChild = symIsContainer(s) && fileSyms[s.f].some((c) => c.p === s.i && (c.s - s.s) * LH * z < 24);
    if (!closeChild) symTags.push({ s, r, col, isSel, a: curA });
  }
  // code
  if (lh < 1.3) return;
  const first = Math.max(0, Math.floor((vis.y0 - y0) / LH)), last = Math.min(f.n - 1, Math.ceil((vis.y1 - y0) / LH));
  if (last < first) return;
  if (lh < 4.5) { // "texture" level: thin bars suggesting code shape
    ctx.globalAlpha = (1 - clamp((lh - 3) / 1.5, 0, 1) * 0.8) * curA;
    ctx.fillStyle = 'rgba(160,175,200,0.35)';
    ctx.beginPath();
    const step = Math.max(1, Math.floor(1.5 / lh));
    for (let i = first; i <= last; i += step) {
      const line = f.lines[i], len = Math.min(CLIP, line.length);
      if (!len) continue;
      const lead = line.length - line.trimStart().length;
      ctx.rect(x0 + lead * CW, y0 + i * LH + LH * 0.2, Math.max(1, (len - lead) * CW), LH * 0.55);
    }
    ctx.fill(); ctx.globalAlpha = curA;
  }
  if (lh >= 3) {
    let toks = tokCache.get(f); if (!toks) { toks = tokenize(f); tokCache.set(f, toks); }
    ctx.globalAlpha = clamp((lh - 3) / 3, 0, 1) * curA;
    ctx.font = `${FS}px ${MONO}`; ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
    for (let i = first; i <= last; i++) {
      const line = f.lines[i]; if (!line) continue;
      const by = y0 + (i + 1) * LH - 6, t = toks[i];
      let p = 0;
      for (let k = 0; k < t.length; k += 3) {
        if (t[k] > p) { ctx.fillStyle = COL[0]; ctx.fillText(line.slice(p, t[k]), x0 + p * CW, by); }
        ctx.fillStyle = COL[t[k + 2]]; ctx.fillText(line.slice(t[k], t[k + 1]), x0 + t[k] * CW, by); p = t[k + 1];
      }
      const end = Math.min(line.length, CLIP);
      if (p < end) { ctx.fillStyle = COL[0]; ctx.fillText(line.slice(p, end), x0 + p * CW, by); }
      if (line.length > CLIP) { ctx.fillStyle = COL[4]; ctx.fillText('…', x0 + CLIP * CW, by); }
    }
    if (lh >= 6) {
      ctx.fillStyle = '#8190a3'; ctx.textAlign = 'right';
      for (let i = first; i <= last; i++) ctx.fillText(String(i + 1), x0 - CW * 1.5, y0 + (i + 1) * LH - 6);
      ctx.textAlign = 'left';
    }
    ctx.globalAlpha = curA;
  }
}

// ---- spotlight on the selected symbol: dim the rest, point from the exact call line to the called function's signature
const siteLines = (a, b) => edgeSites.get(a + '>' + b) || [];
const lineBand = (fn, line) => ({ x: fn.ax + 4, y: fn.ay + fn.bodyTop + line * LH, w: fn.w - 8, h: LH });
const MAX_REL = 40;

function drawSymSelection() {
  const z = view.z, s = S[sel.i], r = symRect(s), col = KIND_COLOR[s.k] || '#7aa2f7';
  let rels = [];
  const pending = G.lazy && !['done', 'error'].includes(liveState.get(s.i)); // don't draw half-known edges
  if (!pending) for (const [j] of s.callees) if (j !== s.i && symVis(j)) rels.push({ dir: 'out', caller: s, callee: S[j], other: S[j] });
  if (!pending) for (const [j] of s.callers) if (j !== s.i && symVis(j)) rels.push({ dir: 'in', caller: S[j], callee: s, other: S[j] });
  const mid = (rc) => Math.hypot(rc.x + rc.w / 2 - (r.x + r.w / 2), rc.y + rc.h / 2 - (r.y + r.h / 2));
  for (const rl of rels) {
    rl.ro = symRect(rl.other); rl.col = rl.dir === 'out' ? C_OUT : C_IN;
    rl.sites = siteLines(rl.caller.i, rl.callee.i).slice(); if (!rl.sites.length) rl.sites = [rl.caller.s];
  }
  rels.sort((a, b) => mid(a.ro) - mid(b.ro));
  const hidden = Math.max(0, rels.length - MAX_REL); rels = rels.slice(0, MAX_REL);
  const many = rels.length > 10;

  // 1. spotlight: dim everything except the selected symbol, its related symbols and the lines where calls happen
  const holes = [[r.x, r.y, r.w, r.h]];
  for (const rl of rels) {
    if (rl.other.k === 'module' || rl.dir === 'in') { // callers: light the call lines (and the whole function unless it is top-level code)
      if (rl.other.k !== 'module') holes.push([rl.ro.x, rl.ro.y, rl.ro.w, rl.ro.h]);
      else for (const ln of rl.sites) { const b = lineBand(fileNodes[rl.caller.f], ln); holes.push([b.x, b.y, b.w, b.h]); }
    } else holes.push([rl.ro.x, rl.ro.y, rl.ro.w, rl.ro.h]);
  }
  const inside = (a, b) => a[0] >= b[0] - 1 && a[1] >= b[1] - 1 && a[0] + a[2] <= b[0] + b[2] + 1 && a[1] + a[3] <= b[1] + b[3] + 1;
  const hs = holes.filter((h, i) => !holes.some((o, k) => k !== i && inside(h, o) && (!inside(o, h) || k < i)));
  const pad = 4 / z;
  ctx.save();
  ctx.fillStyle = 'rgba(6,8,13,0.64)'; ctx.beginPath();
  ctx.rect(vis.x0 - 5, vis.y0 - 5, vis.x1 - vis.x0 + 10, vis.y1 - vis.y0 + 10);
  for (const h of hs) ctx.rect(h[0] - pad, h[1] - pad, h[2] + pad * 2, h[3] + pad * 2);
  ctx.fill('evenodd'); ctx.restore();

  // 2. related symbols: tinted + outlined; call lines: coloured bands
  for (const rl of rels) {
    if (rl.other.k !== 'module') {
      ctx.fillStyle = rl.col + '14'; ctx.strokeStyle = rl.col; ctx.lineWidth = px(2.5);
      rr(rl.ro.x, rl.ro.y, rl.ro.w, rl.ro.h, 8); ctx.fill(); ctx.stroke();
    }
    for (const ln of rl.sites) {
      const b = lineBand(fileNodes[rl.caller.f], ln);
      ctx.fillStyle = rl.col + '30'; ctx.fillRect(b.x, b.y, b.w, b.h);
      ctx.fillStyle = rl.col; ctx.fillRect(b.x, b.y, px(4), b.h);
    }
  }
  // 3. the selected symbol: glow + pulse
  ctx.save();
  ctx.fillStyle = col + '1f'; rr(r.x, r.y, r.w, r.h, 8); ctx.fill();
  ctx.shadowColor = col; ctx.shadowBlur = 26 * dpr; ctx.strokeStyle = col; ctx.lineWidth = px(3.5);
  rr(r.x, r.y, r.w, r.h, 8); ctx.stroke(); ctx.stroke();
  ctx.restore();
  const age = performance.now() - selT0;
  if (age < 900 && !reduceMotion.matches) {
    const t = age / 900, g = px(8 + 70 * t);
    ctx.globalAlpha = (1 - t) * 0.85; ctx.strokeStyle = col; ctx.lineWidth = px(3 * (1 - t) + 1);
    rr(r.x - g, r.y - g, r.w + g * 2, r.h + g * 2, 8 + g); ctx.stroke(); ctx.globalAlpha = 1;
  }

  // 4. arrows: from the dot on the call line to the signature line of the function being called
  const alpha = many ? 0.8 : 1;
  const callPts = []; // for off-screen chips
  for (const rl of rels) {
    const fnC = fileNodes[rl.caller.f], tgt = rl.callee, tr = symRect(tgt), fnT = fileNodes[tgt.f];
    const ey = tr.y + Math.min(LH / 2, tr.h / 2), cC = fnC.ax + fnC.w / 2, cT = fnT.ax + fnT.w / 2;
    const bracket = fnC === fnT || Math.abs(cT - cC) < 0.6 * Math.max(fnC.w, fnT.w);
    const dirX = bracket ? 1 : cT > cC ? 1 : -1;
    const sx = dirX > 0 ? fnC.ax + fnC.w : fnC.ax;
    const ex = bracket ? tr.x + tr.w : dirX > 0 ? tr.x : tr.x + tr.w;
    const sites = rl.sites.slice(0, many ? 1 : 3);
    for (const ln of sites) {
      const sy = fnC.ay + fnC.bodyTop + ln * LH + LH / 2;
      const d = bracket ? 54 / z + 0.1 * Math.abs(ey - sy) : Math.max(70 / z, 0.42 * Math.abs(ex - sx));
      const p1x = sx + dirX * d, p2x = bracket ? ex + d : ex - dirX * d;
      ctx.globalAlpha = alpha;
      ctx.lineCap = 'round';
      ctx.strokeStyle = '#06080dcc'; ctx.lineWidth = px(5.5); // dark casing so the line stays legible over code
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.bezierCurveTo(p1x, sy, p2x, ey, ex, ey); ctx.stroke();
      ctx.strokeStyle = rl.col; ctx.lineWidth = px(2.6);
      ctx.setLineDash(edgeHow.has(rl.caller.i + '>' + rl.callee.i) ? [px(8), px(6)] : []); // dashed: only one of the possibilities
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.bezierCurveTo(p1x, sy, p2x, ey, ex, ey); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = rl.col; arrowHead(ex, ey, Math.atan2(0, ex - p2x), px(13));
      ctx.beginPath(); ctx.arc(sx, sy, px(5.5), 0, 7); ctx.fill();
      ctx.strokeStyle = '#06080d'; ctx.lineWidth = px(1.5); ctx.stroke();
      ctx.globalAlpha = 1;
    }
    callPts.push({ rl, x: rl.dir === 'out' ? tr.x + tr.w / 2 : sx, y: rl.dir === 'out' ? ey : fnC.ay + fnC.bodyTop + rl.sites[0] * LH });
    // name tag on the far end so you can read where each arrow goes
    const label = rl.other.k === 'module' ? fileLabel(rl.other) + ' (top level)' : rl.other.n;
    if (rl.dir === 'out') pill(label, tr.x + px(6), tr.y - px(8), px(12), rl.col);
    else if (rl.other.k === 'module') { const b = lineBand(fnC, rl.sites[0]); pill(label, b.x + px(10), b.y - px(6), px(12), rl.col); }
    else pill(label, rl.ro.x + px(6), rl.ro.y - px(8), px(12), rl.col);
  }
  ctx.lineCap = 'butt';

  // 5. screen-space extras: title chip above the selection, and edge chips for related code that is off-screen
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.font = `700 13px ${MONO}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  const title = `${s.k === 'module' ? '(top level)' : s.n}`, tw = ctx.measureText(title).width;
  const tx0 = r.x * z + view.tx, ty0 = Math.max(r.y * z + view.ty - 32, 8);
  if (tx0 < W && tx0 + tw + 30 > 0 && r.y * z + view.ty + r.h * z > 8) {
    ctx.fillStyle = col; rr(tx0, ty0, tw + 24, 26, 7); ctx.fill();
    ctx.fillStyle = '#06080d'; ctx.fillText('▶', tx0 + 7, ty0 + 13.5); ctx.fillText(title, tx0 + 20, ty0 + 13.5);
  }
  const L = leftInset() + 14, T = 14, R = W - (panelOpen ? PANEL_W : 0) - 14, B = H - 40, cx = (L + R) / 2, cy = (T + B) / 2;
  const placed = []; let shown = 0;
  ctx.font = `600 12px ${SANS}`;
  for (const { rl, x, y } of callPts) {
    const px_ = x * z + view.tx, py_ = y * z + view.ty;
    if (px_ >= L && px_ <= R && py_ >= T && py_ <= B) continue;
    if (shown++ >= 10) break;
    const dx = px_ - cx, dy = py_ - cy, k = Math.min((R - L) / 2 / Math.abs(dx || 1e-9), (B - T) / 2 / Math.abs(dy || 1e-9));
    const arrow = Math.abs(dx) / (R - L) > Math.abs(dy) / (B - T) ? (dx > 0 ? '→' : '←') : (dy > 0 ? '↓' : '↑');
    const name = rl.other.k === 'module' ? fileLabel(rl.other) + ' (top level)' : rl.other.n;
    const text = rl.dir === 'out' ? `${arrow} calls ${name}` : `${arrow} called by ${name}`;
    const w = ctx.measureText(text).width + 18;
    let ex = clamp(cx + dx * Math.min(k, 1) - (dx > 0 ? w : 0), L, R - w), ey = clamp(cy + dy * Math.min(k, 1) - 11, T, B - 24);
    for (let t = 0; t < 12 && placed.some((p) => Math.abs(p.x - ex) < Math.max(w, p.w) && Math.abs(p.y - ey) < 28); t++) ey = clamp(ey + 28, T, B - 24);
    placed.push({ x: ex, y: ey, w });
    ctx.fillStyle = '#0b0e14f2'; ctx.strokeStyle = rl.col; ctx.lineWidth = 1.5; rr(ex + 0.5, ey + 0.5, w, 24, 12); ctx.fill(); ctx.stroke();
    ctx.fillStyle = rl.col; ctx.fillText(text, ex + 9, ey + 12.5);
  }
  if (hidden) {
    ctx.font = `600 12px ${SANS}`; const t = `+${hidden} more related symbols — see the panel`, w = ctx.measureText(t).width + 18;
    ctx.fillStyle = '#0b0e14f2'; ctx.strokeStyle = '#7d889c'; ctx.lineWidth = 1; rr(L + 0.5, B - 22.5, w, 24, 12); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#d0d7e0'; ctx.fillText(t, L + 9, B - 10);
  }
  ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * view.tx, dpr * view.ty);
}

// Call / import connections for the current selection, drawn above everything.
function drawSelection() {
  if (!sel) return;
  const z = view.z;
  if (sel.kind === 'ref') drawRefSelection();
  else if (sel.kind === 'sym') {
    drawSymSelection();
  } else if (sel.kind === 'file') {
    const n = sel.n, r = nodeRect(n);
    for (const [list, col, dir] of [[importsOut[n.fi], C_OUT, 'out'], [importsIn[n.fi], C_IN, 'in']]) {
      for (const j of list) {
        if (!fileNodes[j].vis) continue;
        const o = fileNodes[j], ro = nodeRect(o);
        const [x1, y1] = rectEdge(r, ro.x + ro.w / 2, ro.y + ro.h / 2), [x2, y2] = rectEdge(ro, r.x + r.w / 2, r.y + r.h / 2);
        ctx.globalAlpha = 0.85;
        if (dir === 'out') curve(x1, y1, x2, y2, col, px(2.2), px(11), 0.08); else curve(x2, y2, x1, y1, col, px(2.2), px(11), 0.08);
        ctx.strokeStyle = col; ctx.lineWidth = px(2.5); rr(ro.x, ro.y, ro.w, ro.h, 14); ctx.stroke();
        if (Math.min(ro.w, ro.h) * z < 500) pill(o.name, ro.x + px(4), ro.y - px(6), px(12), col);
        ctx.globalAlpha = 1;
      }
    }
  }
}

function frame() {
  dirty = false;
  const z = view.z;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * view.tx, dpr * view.ty);
  vis = { x0: -view.tx / z, y0: -view.ty / z, x1: (W - view.tx) / z, y1: (H - view.ty) / z };
  labels = []; symTags = []; curA = 1;
  focusDir = findFocus();
  drawNode(root);
  drawHover();
  drawLabels();
  if (hoverWord && fileNodes[hoverWord.fi].vis && LH * z >= 6) { // underline the name that a click would inspect
    const n = fileNodes[hoverWord.fi];
    ctx.fillStyle = '#e6ebf2';
    ctx.fillRect(n.ax + PAD + GUT + hoverWord.col * CW, n.ay + n.bodyTop + (hoverWord.line + 1) * LH - 3, hoverWord.len * CW, px(1.5));
  }
  drawSelection();
  if (flowMarks) drawFlow();
  updateCrumbs();
}
function loop() { if (tween) stepTween(); if (anim) stepAnim(); if (sel && sel.kind === 'sym' && performance.now() - selT0 < 1000) dirty = true; if (dirty) frame(); requestAnimationFrame(loop); }

// ---------------------------------------------------------------- camera
function resize() {
  dpr = window.devicePixelRatio || 1; W = innerWidth; H = innerHeight;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); dirty = true;
}
addEventListener('resize', resize);
let explorerOpen = true;
let view_ = localStorage.getItem('codemap.view') || 'files';
// rail plus side panel; the narrow layout has a narrower panel (see style.css)
const leftInset = () => 48 + (explorerOpen ? exPanelWidth() : 0);
// the chat needs more room for code; same numbers as style.css
const exPanelWidth = () => (innerWidth <= 800 ? 240 : view_ === 'chat' ? Math.min(440, Math.round(innerWidth * 0.42)) : 280);
const availW = () => W - leftInset() - (panelOpen ? PANEL_W : 0);
const cxView = () => leftInset() + availW() / 2;

function fitRect(r, { pad = 1.15, maxZ = 2.4, minZ = 0 } = {}) {
  const aw = availW(), z = clamp(Math.min(aw / (r.w * pad), (H - 70) / (r.h * pad)), minZ, maxZ);
  return { z, tx: cxView() - (r.x + r.w / 2) * z, ty: H / 2 + 20 - (r.y + r.h / 2) * z };
}
function flyTo(target, ms = 800) {
  if (anim) anim.anchor = null;
  if (reduceMotion.matches) { Object.assign(view, target); tween = null; dirty = true; return; }
  const from = { ...view };
  const dist = Math.hypot((target.tx - from.tx) / Math.max(from.z, target.z), (target.ty - from.ty) / Math.max(from.z, target.z));
  const dip = Math.min(1.4, Math.log1p(dist / Math.max(W, H)) * 0.9);
  tween = { from, to: target, t0: performance.now(), ms, dip };
}
function stepTween() {
  const k = clamp((performance.now() - tween.t0) / tween.ms, 0, 1), e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
  const { from, to, dip } = tween;
  // interpolate the world point under the screen center + log zoom (with a zoom-out dip for long hops)
  const cx = cxView(), cy = H / 2 + 20;
  const fw = { x: (cx - from.tx) / from.z, y: (cy - from.ty) / from.z }, tw = { x: (cx - to.tx) / to.z, y: (cy - to.ty) / to.z };
  const lz = Math.log(from.z) + (Math.log(to.z) - Math.log(from.z)) * e - dip * Math.sin(Math.PI * e);
  view.z = Math.exp(lz);
  const wx = fw.x + (tw.x - fw.x) * e, wy = fw.y + (tw.y - fw.y) * e;
  view.tx = cx - wx * view.z; view.ty = cy - wy * view.z;
  dirty = true;
  if (k >= 1) { Object.assign(view, to); tween = null; }
}
const homeView = () => fitRect(nodeRect(root), { pad: 1.12, maxZ: 1 });
let minZ = 0.001;
function goHome() { flyTo(homeView()); }

// ---------------------------------------------------------------- picking
function pick(wx, wy, any = false) {
  const chain = [];
  let n = root;
  if ((!any && !root.vis) || !(wx >= n.ax && wx <= n.ax + n.w && wy >= n.ay && wy <= n.ay + n.h)) return { chain, node: null, sym: null };
  chain.push(n);
  for (;;) {
    const c = n.children && n.children.find((k) => (any || k.vis) && wx >= k.ax && wx <= k.ax + k.w && wy >= k.ay && wy <= k.ay + k.h);
    if (!c) break; chain.push(c); n = c;
  }
  let sym = null;
  if (n.type === 'file') {
    let best = Infinity;
    for (const s of fileSyms[n.fi]) {
      if (s.k === 'module') continue;
      const r = symRect(s);
      if (wx >= r.x && wx <= r.x + r.w && wy >= r.y && wy <= r.y + r.h && r.h < best) { best = r.h; sym = s; }
    }
  }
  return { chain, node: n, sym };
}
const toWorld = (sx, sy) => [(sx - view.tx) / view.z, (sy - view.ty) / view.z];

// ---------------------------------------------------------------- selection + panel
const panel = $('#panel');
const live = $('#live');
function announce() {
  if (!sel) { live.textContent = 'Selection cleared'; return; }
  if (sel.kind === 'ref') { live.textContent = `${sel.name} selected. Details panel opened.`; return; }
  if (sel.kind === 'sym') { const s = S[sel.i]; live.textContent = `${s.k} ${s.n} in ${G.files[s.f].p}. ${[...s.callers.keys()].filter((j) => j !== s.i && symVis(j)).length} callers, ${[...s.callees.keys()].filter((j) => j !== s.i && symVis(j)).length} calls. Details panel opened.`; }
  else live.textContent = `${sel.kind} ${sel.n.name} selected. Details panel opened.`;
}
// ---- live language-server lookup for the selected symbol -------------------------------------------
const liveState = new Map(); // symbol id -> 'loading' | 'done' | 'error'
const statusEl = $('#status'); let statusTimer = 0;
function showStatus(text, loading, hideAfter = 0) {
  clearTimeout(statusTimer);
  $('#statust').textContent = text; statusEl.classList.toggle('loading', loading); statusEl.hidden = false;
  if (hideAfter) statusTimer = setTimeout(() => (statusEl.hidden = true), hideAfter);
}
const callCounts = (s) => [[...s.callers.keys()].filter((j) => j !== s.i && symVis(j)).length, [...s.callees.keys()].filter((j) => j !== s.i && symVis(j)).length];
async function loadCalls(i) {
  const s = S[i], st = liveState.get(i);
  if (!s || s.k === 'module' || st === 'loading' || st === 'done') return;
  liveState.set(i, 'loading');
  showStatus(`${s.n}: looking up its calls…`, true);
  if (sel && sel.kind === 'sym' && sel.i === i) renderPanel(true);
  try {
    const r = await fetch(`/api/calls?id=${i}&v=${G.gen}`), d = await r.json();
    if (!r.ok) throw new Error(d.error || r.statusText);
    for (const [j, c, ls, how] of d.callees) if (S[j]) { if (how) edgeHow.set(i + '>' + j, how); s.callees.set(j, c); S[j].callers.set(i, c); if (ls.length) edgeSites.set(i + '>' + j, ls); }
    for (const [j, c, ls, how] of d.callers) if (S[j]) { if (how) edgeHow.set(j + '>' + i, how); s.callers.set(j, c); S[j].callees.set(i, c); if (ls.length) edgeSites.set(j + '>' + i, ls); }
    s.liveMs = d.ms; s.liveSupported = d.supported; s.liveSelf = d.self || 0; liveState.set(i, 'done');
    const [a, b] = callCounts(s);
    showStatus(`${s.n}: ${a} caller${a === 1 ? '' : 's'} · ${b} call${b === 1 ? '' : 's'} · ${d.ms} ms`, false, 2600);
    live.textContent = `Calls of ${s.n}: ${a} callers, ${b} calls.`;
  } catch (e) {
    liveState.set(i, 'error');
    showStatus(`${s.n}: call lookup failed — showing the analysis snapshot`, false, 5000);
  }
  dirty = true;
  if (sel && sel.kind === 'sym' && sel.i === i) { const keep = panel.scrollTop; renderPanel(true); panel.scrollTop = keep; }
}

function select(next, { fly = false, push = true } = {}) {
  if (push && sel) { history.push({ sel, view: { ...view } }); if (history.length > 50) history.shift(); }
  sel = next; renderPanel(); announce(); dirty = true;
  selT0 = performance.now();
  if (sel && sel.kind === 'sym') loadCalls(sel.i);
  if (fly && sel) {
    if (sel.kind === 'sym') { const s = S[sel.i]; flyTo(fitRect(symRect(s), { pad: 1.5, maxZ: 2.2 })); }
    else flyTo(fitRect(nodeRect(sel.n), { pad: 1.15, maxZ: 2.2 }));
  }
}
// `want`: there is something to show. A hidden panel stays hidden until you bring it back.
function setPanelOpen(want) {
  const v = want && !panelHidden;
  $('#showright').hidden = !(want && panelHidden);
  if (panelOpen !== v) { panelOpen = v; panel.hidden = !v; dirty = true; }
}
function hidePanel(hide) {
  panelHidden = hide; localStorage.setItem('codemap.hideDetails', hide ? '1' : '0'); $('#setdetails').checked = !hide;
  setPanelOpen(!!sel);
}
$('#showright').onclick = () => hidePanel(false);

function liveLine(i) {
  const st = liveState.get(i), s = S[i];
  if (st === 'loading') return '<div class="live loading" role="status"><div class="bar"></div><span>Looking up calls…</span></div>';
  if (st === 'done' && !s.liveSupported) return '<div class="empty">There is no call information for this symbol.</div>';
  if (st === 'error') return '<div class="live err"><div class="bar err"></div><span>The lookup failed; showing the analysis snapshot.</span></div>';
  return '';
}
const kindDot = (k) => `<span class="dot" style="background:${KIND_COLOR[k] || '#999'}"></span>`;
// ---- panel building blocks ---------------------------------------------------------------------------
const PANEL_W = 360; // canvas width the panel covers, margins included
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
// A boxed section of the panel: title bar (with count and colour), then its rows.
const card = (title, body, { count = '', aside = '', color = '' } = {}) => `<section class="card"${color ? ` style="--c:${color}"` : ''}><h3><span>${title}</span>${count === '' ? '' : `<b>${count}</b>`}${aside ? `<em>${aside}</em>` : ''}</h3>${body}</section>`;
// One place inside a card: the function (or file) a few lines belong to.
const group = (name, file, rows) => `<div class="g"><div class="where">${name}<span>${esc(file)}</span></div>${rows}</div>`;
const headHtml = (name, kind, nav) => `<header><h2>${esc(name)}</h2><span class="kind">${esc(kind)}</span>${nav}</header>`;

// One source line, syntax-coloured, indentation dropped, with [col, len] ranges highlighted.
function lineHtml(f, i, marks = []) {
  let toks = tokCache.get(f); if (!toks) { toks = tokenize(f); tokCache.set(f, toks); }
  const line = f.lines[i] ?? '', t = toks[i] || [];
  let from = line.length - line.trimStart().length, to = line.trimEnd().length;
  let pre = '', post = '';
  // rows are one line tall, so start close enough to the name that it stays in sight
  if (marks.length && marks[0][0] - from > 24) { from = marks[0][0] - 16; pre = '…'; }
  if (to - from > 160) { to = from + 160; post = '…'; }
  const cuts = new Set([from, to]);
  for (let k = 0; k < t.length; k += 3) cuts.add(t[k]).add(t[k + 1]);
  for (const [c, n] of marks) cuts.add(c).add(c + n);
  const at = [...cuts].filter((x) => x >= from && x <= to).sort((a, b) => a - b);
  let html = '', k = 0, open = false;
  for (let n = 0; n + 1 < at.length; n++) {
    const a = at[n], b = at[n + 1], marked = marks.some(([c, len]) => a >= c && a < c + len);
    while (k < t.length && t[k + 1] <= a) k += 3;
    const part = esc(line.slice(a, b));
    if (marked !== open) { html += marked ? '<mark>' : '</mark>'; open = marked; }
    html += k < t.length && t[k] <= a ? `<span style="color:${COL[t[k + 2]]}">${part}</span>` : part;
  }
  return pre + html + (open ? '</mark>' : '') + post;
}
// A clickable code line. `attr` says what clicking does.
const rowHtml = (attr, n, code, cls = '', tag = '') => `<button class="r${cls}" ${attr}><i>${n}</i><span>${code}${tag ? `<em class="tag">${tag}</em>` : ''}</span></button>`;

// The places that call a symbol, one block per caller.
function callerGroups(s) {
  const rows = [...s.callers].filter(([j]) => j !== s.i && symVis(j)).sort((a, b) => (S[a[0]].f - S[b[0]].f) || (S[a[0]].s - S[b[0]].s));
  return rows.map(([j]) => {
    const o = S[j], f = G.files[o.f];
    const link = `<button class="who" data-sym="${j}">${esc(o.k === 'module' ? 'top level' : o.n)}</button>${edgeHow.has(j + '>' + s.i) ? '<em class="maybe" title="One of several possible targets">possible</em>' : ''}`;
    return group(link, baseName(f.p), [...new Set(siteLines(j, s.i))].sort((a, b) => a - b).map((l) => {
      const marks = [...(f.lines[l] ?? '').matchAll(new RegExp(`(?<![\\w$])${s.n.replace(/\$/g, '\\$')}(?![\\w$])`, 'g'))].map((m) => [m.index, s.n.length]);
      return rowHtml(`data-at="${o.f}:${l}:${marks[0]?.[0] ?? 0}"`, l + 1, lineHtml(f, l, marks));
    }).join(''));
  }).join('');
}

// What the code between two lines relies on: imported names, this file's own top-level names, and (for a symbol) its
// calls, grouped by where each comes from.
function usesOf(fi, from, to, self, sym) {
  const f = G.files[fi], found = new Map(); // name -> { from, at, sym, n }
  let toks = tokCache.get(f); if (!toks) { toks = tokenize(f); tokCache.set(f, toks); }
  const own = new Map(fileSyms[fi].filter((x) => x.k !== 'module' && x.p < 0).map((x) => [x.n, x]));
  const imports = new Map(), importFor = (n) => { if (!imports.has(n)) imports.set(n, importOf(f, n)); return imports.get(n); };
  for (let i = from; i <= Math.min(to, f.n - 1); i++) {
    const text = f.lines[i] ?? '', t = toks[i] || [];
    for (const m of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
      const name = m[0], before = text.slice(0, m.index);
      if (name === self || kwOf(f).has(name) || /(^|[^.])\.$/.test(before) || /\d$/.test(before)) continue;
      let quiet = false;
      for (let k = 0; k < t.length; k += 3) if (m.index >= t[k] && m.index < t[k + 1]) quiet = t[k + 2] === 4 || (t[k + 2] === 2 && !before.slice(t[k]).includes('${'));
      if (quiet) continue;
      if (found.has(name)) { found.get(name).n++; continue; }
      const hit = importFor(name);
      if (hit) { if (i < hit.line || i > hit.end) found.set(name, { from: hit.from || name, at: `${fi}:${i}:${m.index}`, n: 1 }); }
      else if (own.has(name) && (own.get(name).s < from || own.get(name).s > to)) found.set(name, { from: 'this file', sym: own.get(name).i, n: 1 });
    }
  }
  if (sym) for (const [j] of sym.callees) {
    if (j === sym.i || !symVis(j) || S[j].n === self) continue;
    const o = S[j], known = found.get(o.n);
    if (known) known.sym = j;
    else found.set(o.n, { from: o.f === fi ? 'this file' : baseName(G.files[o.f].p), sym: j, n: 1 });
  }
  return found;
}
function usesCard(found) {
  const by = new Map();
  for (const [name, u] of found) { if (!by.has(u.from)) by.set(u.from, []); by.get(u.from).push([name, u]); }
  const rows = [...by].map(([source, list]) => `<div class="src"><span title="${esc(source)}">${esc(/^([.#]|[@~]\/)/.test(source) ? baseName(source) : source)}</span><div>${list.map(([name, u]) =>
    `<button class="chip" ${u.sym === undefined ? `data-at="${u.at}"` : `data-sym="${u.sym}" style="color:${KIND_COLOR[S[u.sym].k]}"`}>${esc(name)}${u.n > 1 ? `<i>×${u.n}</i>` : ''}</button>`).join('')}</div></div>`).join('');
  return card('Uses', rows || '<div class="empty">nothing from elsewhere</div>', { count: found.size, color: C_OUT });
}
// where this function itself can throw, and when
function stopsCard(s) {
  const list = G.stops?.[s.i] || [];
  if (!list.length) return '';
  const f = G.files[s.f];
  return card('Can stop here', list.map((x) => rowHtml(`data-at="${x.fi}:${x.line}:0"`, x.line + 1, x.when ? `if ${esc(x.when)}` : lineHtml(f, x.line), '', esc(x.what))).join(''), { count: list.length, color: '#ff9e64' });
}
function fileList(arr) {
  if (!arr.length) return '<div class="empty">none</div>';
  return arr.slice().sort((a, b) => G.files[a].p.localeCompare(G.files[b].p)).map((j) => `<button class="item" data-file="${j}"><span class="n">${esc(G.files[j].p)}</span></button>`).join('');
}
function editorLink(file, line) { return `${localStorage.getItem('codemap.editor') || 'vscode'}://file/${encodeURI(G.rootAbs + '/' + file)}:${line}`; }

function renderPanel(keepScroll = false) {
  if (!sel) { setPanelOpen(false); return; }
  setPanelOpen(true);
  const back = history.length ? '<button data-back title="Back (Alt+←)" aria-label="Back to previous selection">←</button>' : '';
  const close = '<button data-close aria-label="Close details">✕</button>';
  const nav = `<nav>${back}${close}</nav>`;
  let html = '';
  if (sel.kind === 'ref') html += refHtml(nav);
  else if (sel.kind === 'sym') {
    const s = S[sel.i], f = G.files[s.f];
    const pend = G.lazy && !['done', 'error'].includes(liveState.get(sel.i));
    const size = s.e - s.s + 1;
    const used = [...s.callers.keys()].filter((j) => j !== s.i && symVis(j)).length;
    const asking = '<div class="empty">looking up calls…</div>';
    html += headHtml(s.k === 'module' ? '(top level)' : s.n, s.x ? `${s.k} · exported` : s.k, nav) + liveLine(sel.i)
      + card('Declared', rowHtml(`data-at="${s.f}:${s.s}:0"`, s.s + 1, lineHtml(f, s.s), ' def') + (size > 1 ? bodyHtml(f, s.s, s.e, -1) : ''),
        { aside: `<a href="${editorLink(f.p, s.s + 1)}" title="${esc(f.p)} · open in editor">${esc(baseName(f.p))}</a>` })
      + stopsCard(s)
      + card('Used in', pend ? asking : callerGroups(s) || '<div class="empty">nothing in this project</div>', { count: pend ? '' : used, color: C_IN })
      + usesCard(usesOf(s.f, s.s, s.e, s.n, s))
      + (s.liveSelf ? `<div class="empty">+ ${s.liveSelf} call${s.liveSelf === 1 ? '' : 's'} to functions defined inside it (or to itself)</div>` : '');
  } else if (sel.kind === 'file') {
    const n = sel.n, f = n.f, syms = fileSyms[n.fi].filter((s) => s.k !== 'module');
    const iin = importsIn[n.fi].filter(visFile), iout = importsOut[n.fi].filter(visFile);
    html += `${headHtml(n.name, 'file', nav)}<div class="sub"><a href="${editorLink(f.p, 1)}">${esc(f.p)}</a> · ${f.n} lines</div>
      <h3>Symbols (${syms.length})</h3>${syms.map((s) => `<button class="item" data-sym="${s.i}" style="padding-left:${8 + s.depth * 14}px"><span class="n" style="color:${KIND_COLOR[s.k]}">${esc(s.n)}</span><span class="x">${s.k}</span></button>`).join('') || '<div class="empty">none</div>'}
      <h3><span class="dot" style="background:${C_IN}"></span>Imported by (${iin.length})</h3>${fileList(iin)}
      <h3><span class="dot" style="background:${C_OUT}"></span>Imports (${iout.length})</h3>${fileList(iout)}`;
  } else {
    const d = sel.n; let files = 0, lines = 0;
    (function c(x) { if (x.type === 'file') { if (x.vis) { files++; lines += x.f.n; } } else x.children.forEach(c); })(d);
    html += `${headHtml(d.name + '/', 'folder', nav)}<div class="sub">${esc(d.path || '.')} · ${files} files · ${lines.toLocaleString()} lines</div>
      <h3>Contains</h3>${d.children.map((c, i) => `<button class="item" data-node="${i}"><span class="n">${esc(c.name)}${c.type === 'dir' ? '/' : ''}</span></button>`).join('')}`;
  }
  panel.innerHTML = html; if (!keepScroll) panel.scrollTop = 0;
}
panel.addEventListener('toggle', (e) => { if (sel && e.target.isConnected) sel.bodyOpen = e.target.open; }, true);
panel.addEventListener('click', (e) => {
  const t = e.target.closest('[data-sym],[data-file],[data-node],[data-back],[data-close],[data-at]');
  if (!t) return;
  if (t.dataset.at) { goToLine(...t.dataset.at.split(':').map(Number)); return; }
  if ('close' in t.dataset) { history = []; select(null, { push: false }); return; }
  if ('back' in t.dataset) { const h = history.pop(); if (h) { sel = h.sel; renderPanel(); flyTo(h.view); } return; }
  if (t.dataset.sym) select({ kind: 'sym', i: +t.dataset.sym }, { fly: true });
  else if (t.dataset.file) select({ kind: 'file', n: fileNodes[+t.dataset.file] }, { fly: true });
  else if (t.dataset.node) { const c = sel.n.children[+t.dataset.node]; select(c.type === 'dir' ? { kind: 'dir', n: c } : { kind: 'file', n: c }, { fly: true }); }
});

// ---------------------------------------------------------------- identifiers: click any name in the code
// The word under a world position, once the code is big enough to read. Comments, plain strings and keywords don't count.
function wordAt(wx, wy, node) {
  if (!node || node.type !== 'file' || LH * view.z < 6) return null;
  const line = Math.floor((wy - node.ay - node.bodyTop) / LH), col = Math.floor((wx - node.ax - PAD - GUT) / CW);
  const text = node.f.lines[line];
  if (text === undefined || col < 0 || col >= Math.min(text.length, CLIP)) return null;
  for (const m of text.matchAll(/#?[A-Za-z_$][\w$]*/g)) {
    if (col < m.index || col >= m.index + m[0].length) continue;
    if (kwOf(node.f).has(m[0]) || (LIT.has(m[0]) && m[0] !== 'this') || /\d/.test(text[m.index - 1] || '')) return null;
    let toks = tokCache.get(node.f); if (!toks) { toks = tokenize(node.f); tokCache.set(node.f, toks); }
    const t = toks[line];
    for (let k = 0; k < t.length; k += 3) {
      if (col < t[k] || col >= t[k + 1]) continue;
      if (t[k + 2] === 4) return null;
      const before = text.slice(t[k], m.index); // names interpolated into a template or f-string still count
      const interpolated = (text[t[k]] === '`' && before.includes('${')) || (node.f.lang === 'python' && /f/i.test(text[t[k] - 1] || '') && before.lastIndexOf('{') > before.lastIndexOf('}'));
      if (t[k + 2] === 2 && !interpolated) return null;
    }
    return { fi: node.fi, line, col: m.index, len: m[0].length, name: m[0] };
  }
  return null;
}

async function inspectWord(w, { jump = false } = {}) {
  const ref = { kind: 'ref', ...w, data: null, error: null };
  select(ref);
  try {
    const r = await fetch(`/api/inspect?v=${G.gen}&f=${w.fi}&l=${w.line}&c=${w.col}`), d = await r.json();
    if (!r.ok) throw new Error(d.error || r.statusText);
    ref.data = d;
  } catch (e) { ref.error = e.message; }
  if (sel !== ref) return;
  renderPanel(); dirty = true;
  const d = ref.data;
  live.textContent = d ? `${w.name}: used in ${d.total} places.` : `${w.name}: ${ref.error}`;
  const def = d?.defs.find((x) => x.file !== null);
  if (jump && def) goToLine(def.file, def.line, def.col);
}

function goToLine(fi, line, col = 0) {
  const n = fileNodes[fi];
  if (!n.vis) setChecked(n, true);
  const x = n.tax + PAD + GUT + Math.max(0, col - 40) * CW - GUT;
  flyTo(fitRect({ x: Math.max(n.tax, x), y: n.tay + n.bodyTop + (line - 7) * LH, w: Math.min(n.tw, 84 * CW), h: 15 * LH }, { pad: 1.05, maxZ: 1.6 }));
}

// The import statement that brought `name` into this file: works even when the package itself can't be found.
function importOf(f, name) {
  const lines = f.lines, word = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
  for (let i = 0; i < lines.length; i++) {
    const py = f.lang === 'python';
    if (!(py ? /^\s*(from|import)\s/ : /^\s*(import\b|export\s.*\bfrom\b|use\s|using\s|#include|require\b|(const|let|var)\s.*\brequire\()/).test(lines[i])) continue;
    let end = i, text = lines[i];
    const open = () => (text.split(/[({]/).length > text.split(/[)}]/).length) || text.endsWith('\\');
    while (open() && end < Math.min(lines.length - 1, i + 40)) text += '\n' + lines[++end];
    let from = null, names = text;
    let m;
    if (py && (m = text.match(/^\s*from\s+([.\w]+)\s+import\s+([\s\S]*)/))) { from = m[1]; names = m[2].replace(/#.*$/gm, '').replace(/\b\w+\s+as\s+/g, ''); }
    else if (py) { m = text.match(/^\s*import\s+(.*)/); const hit = m?.[1].split(',').map((p) => p.trim().split(/\s+as\s+/)).find(([mod, as]) => (as || mod.split('.')[0]) === name); if (hit) return { from: hit[0], line: i, end }; continue; }
    else { from = text.match(/(?:from\s+|require\(\s*|^\s*import\s+)['"]([^'"]+)['"]/)?.[1] ?? null; names = text.replace(/['"][^'"]*['"]/g, '').replace(/\b[\w$]+\s+as\s+/g, ''); }
    if (word.test(names)) return { from, line: i, end };
    i = end;
  }
  return null;
}

function importHtml(d) {
  const f = G.files[sel.fi];
  let name = sel.name, hit = importOf(f, name), via = '';
  if (!hit) { // module.thing: say where "module" came from
    const owner = f.lines[sel.line].slice(0, sel.col).match(/([A-Za-z_$][\w$]*)\.$/)?.[1];
    if (owner && (hit = importOf(f, owner))) via = `<div class="empty">through <b>${esc(owner)}</b></div>`;
  }
  if (!hit) return null;
  // nothing but the import itself: the package was not found
  const missing = d.defs.every((x) => x.file === sel.fi && x.line >= hit.line && x.line <= hit.end) ? `<div class="empty">Its source wasn't found. Is the package installed for this project?</div>` : '';
  sel.imp = hit;
  let rows = '';
  for (let i = hit.line; i <= hit.end; i++) rows += rowHtml(`data-at="${sel.fi}:${i}:0"`, i + 1, lineHtml(f, i, i === sel.line ? [[sel.col, sel.len]] : []), ' def', i === sel.line ? 'you clicked this' : '');
  return { from: hit.from || '', body: via + rows + missing };
}

// syntax-coloured HTML for a few lines of a file (line numbers on the left)
function codeHtml(f, from, to, mark) {
  let toks = tokCache.get(f); if (!toks) { toks = tokenize(f); tokCache.set(f, toks); }
  const out = [];
  for (let i = from; i <= to; i++) {
    const line = f.lines[i] ?? '', t = toks[i] || [];
    let html = '', p = 0;
    for (let k = 0; k < t.length; k += 3) {
      html += esc(line.slice(p, t[k])) + `<span style="color:${COL[t[k + 2]]}">${esc(line.slice(t[k], t[k + 1]))}</span>`; p = t[k + 1];
    }
    html += esc(line.slice(p, CLIP));
    out.push(`<div class="cl${i === mark ? ' on' : ''}"><i>${i + 1}</i>${html || ' '}</div>`);
  }
  return `<div class="code" tabindex="0">${out.join('')}</div>`;
}

// The rest of a declaration, folded away until asked for.
function bodyHtml(f, from, to, mark) {
  const end = Math.min(to, from + 79, f.n - 1);
  return `<details${sel.bodyOpen ? ' open' : ''}><summary>Show all ${to - from + 1} lines</summary>${codeHtml(f, from, end, mark)}${to > end ? `<div class="empty">… ${to - end} more lines</div>` : ''}</details>`;
}
// Innermost named thing around a line, other than the name itself.
function enclosing(fi, line, name) {
  let best = null;
  for (const s of fileSyms[fi]) if (s.k !== 'module' && s.s <= line && s.e >= line && !(s.s === line && s.n === name) && (!best || s.e - s.s < best.e - best.s)) best = s;
  return best;
}

function defHtml(d, imported) {
  if (d.file === null) {
    const lines = d.code.split('\n'), source = `<div class="code" tabindex="0">${lines.map((l) => `<div class="cl">${esc(l) || ' '}</div>`).join('')}</div>`;
    const where = `${esc(baseName(d.path))}:${d.line + 1}`;
    const folded = `<details><summary>Show library source (${where})</summary>${source}</details>`;
    return imported ? folded : card('Declared', folded, { aside: 'library' });
  }
  // some servers (Python, Go) point at the name only: take the whole body from the symbol
  const body = d.sym !== null ? S[d.sym] : null, from = body ? Math.min(d.start, body.s) : d.start, to = body ? Math.max(d.end, body.e) : d.end;
  const f = G.files[d.file], here = d.file === sel.fi, outer = enclosing(d.file, d.line, sel.name);
  const clicked = here && d.line === sel.line && d.col === sel.col;
  return card('Declared', rowHtml(`data-at="${d.file}:${d.line}:${d.col}"`, d.line + 1, lineHtml(f, d.line, [[d.col, d.len]]), ' def', clicked ? 'you clicked this' : '')
    + (to > from ? bodyHtml(f, from, to, d.line) : '')
    + (d.sym !== null && ['function', 'method', 'class'].includes(S[d.sym].k) ? `<button class="graph" data-sym="${d.sym}">Show callers &amp; calls on the map</button>` : ''),
    { aside: `<span title="${esc(f.p)}">${outer ? `in ${esc(outer.n)} · ` : ''}${here ? 'this file' : esc(baseName(f.p))}</span>` });
}

// Split a language server's hover into what the name is and its type. Unknown shapes are shown as they are.
function describe(code, name) {
  let text = code.replace(/\nimport [\s\S]*$/, '').trim(), kind = '';
  let m = text.match(/^\(([a-z][a-z ]*)\)\s+/);
  if (m) { kind = m[1] === 'alias' ? '' : m[1]; text = text.slice(m[0].length); }
  m = text.match(/^(const|let|var|function|def|class|interface|type|enum|namespace|module|import)\s+/);
  if (m) { kind ||= { const: 'constant', let: 'variable', var: 'variable', def: 'function', import: 'import' }[m[1]] || m[1]; text = text.slice(m[0].length); }
  const n = name.replace(/\$/g, '\\$');
  m = text.match(new RegExp(`^(?:[\\w$.]+(?:<[^()]*?>)?\\.)?${n}\\??(?=$|[:(<=\\s])`));
  if (m) text = text.slice(m[0].length).replace(/^\s*[:=]\s*/, '');
  text = text.replace(/\bReact\./g, '');
  if (!kind && m && /^[(<]/.test(text)) kind = 'function';
  if (/^set[A-Z]/.test(name) && /^Dispatch<SetStateAction</.test(text)) kind = 'state setter';
  return { kind, type: text };
}

// Every use, grouped by file and then by the function it sits in.
function usesHtml(d) {
  // import lines only bring the name into a file: they are not uses
  const imports = new Map(), isImport = ([fi, line]) => {
    if (!imports.has(fi)) imports.set(fi, importOf(G.files[fi], sel.name));
    const hit = imports.get(fi); return !!hit && line >= hit.line && line <= hit.end;
  };
  const uses = d.refs.filter((r) => !r[4] && !isImport(r)), total = d.total - (d.refs.length - uses.length);
  const rows = []; // one per line, however many times the name is on it
  for (const [fi, line, col, len, , inside] of uses) {
    const last = rows[rows.length - 1];
    if (last && last.fi === fi && last.line === line) last.marks.push([col, len]);
    else rows.push({ fi, line, inside, marks: [[col, len]] });
  }
  const blocks = [];
  for (const r of rows) {
    const where = r.inside >= 0 && S[r.inside].k !== 'module' ? r.inside : -1, last = blocks[blocks.length - 1];
    if (last && last.fi === r.fi && last.where === where) last.rows.push(r);
    else blocks.push({ fi: r.fi, where, rows: [r] });
  }
  let body = blocks.map((b) => {
    const f = G.files[b.fi];
    const name = b.where < 0 ? 'top level' : `<button class="who" data-sym="${b.where}">${esc(S[b.where].n)}</button>`;
    return group(name, b.fi === sel.fi ? 'this file' : baseName(f.p), b.rows.map((r) => {
      const clicked = r.fi === sel.fi && r.line === sel.line && r.marks.some(([c]) => c === sel.col);
      return rowHtml(`data-at="${r.fi}:${r.line}:${r.marks[0][0]}"`, r.line + 1, lineHtml(f, r.line, r.marks), clicked ? ' here' : '');
    }).join(''));
  }).join('');
  if (!rows.length) body = '<div class="empty">not used anywhere else in this project</div>';
  if (d.total > d.refs.length) body += `<div class="empty">showing the first ${d.refs.length}</div>`;
  if (d.external) body += `<div class="empty">+ ${d.external} in libraries</div>`;
  return card('Used in', body, { count: total, color: C_USE });
}

function refHtml(nav) {
  const d = sel.data;
  if (!d) return headHtml(sel.name, '', nav) + (sel.error ? `<div class="live err">${esc(sel.error)}</div>` : '<div class="live loading" role="status"><div class="bar"></div><span>Asking the language server…</span></div>');
  const code = [...d.hover.matchAll(/```[\w-]*\n([\s\S]*?)```/g)].map((m) => m[1].trim()).join('\n');
  const doc = d.hover.replace(/```[\w-]*\n[\s\S]*?```/g, '').replace(/&nbsp;/g, ' ').replace(/\\([_*[\]()#.`-])/g, '$1').replace(/^---\s*/gm, '').split(/^\*@/m)[0].trim(); // prose only, not the @tags
  const { kind, type } = describe(code, sel.name);
  sel.imp = null;
  const imported = importHtml(d);
  let html = headHtml(sel.name, kind, nav);
  if (type) html += `<div class="type">${esc(type)}</div>`;
  if (doc) html += `<div class="doc">${esc(doc.slice(0, 600))}</div>`;
  // what comes from where: library source folds into the import block
  const libs = imported ? d.defs.filter((x) => x.file === null).map((x) => defHtml(x, true)).join('') : '';
  if (imported) html += card('Comes from', imported.body + libs, { aside: esc(imported.from) });
  if (!d.defs.length && !d.total) return html + '<div class="empty">The language server has no definition for this.</div>';
  // the import line is already shown under "Comes from"
  const defs = d.defs.filter((x) => !(sel.imp && x.file === sel.fi && x.line >= sel.imp.line && x.line <= sel.imp.end));
  html += defs.filter((x) => !(imported && x.file === null)).map((x) => defHtml(x)).join('') || (imported ? '' : card('Declared', '<div class="empty">none found</div>'));
  if (d.impls.length) html += `<div class="sub">Implementations (${d.impls.length})</div>` + d.impls.map((x) => defHtml(x)).join('');
  html += usesHtml(d);
  const def = defs.find((x) => x.file !== null);
  if (def) {
    const own = def.sym !== null ? S[def.sym] : null;
    html += usesCard(usesOf(def.file, own ? Math.min(def.start, own.s) : def.start, own ? Math.max(def.end, own.e) : def.end, sel.name, null));
  }
  return html;
}

// Mark the definition and every use of the selected name on the map.
function drawRefSelection() {
  const mark = (fi, line, col, len, color, strong) => {
    const n = fileNodes[fi];
    if (!n.vis || col >= CLIP) return;
    const x = n.ax + PAD + GUT + col * CW, y = n.ay + n.bodyTop + line * LH;
    const w = Math.max(len * CW, px(6)), h = Math.max(LH, px(4));
    ctx.fillStyle = color + '38'; ctx.strokeStyle = color; ctx.lineWidth = px(strong ? 2.5 : 1.2);
    rr(x - 2, y + 1, w + 4, h - 2, 4); ctx.fill(); ctx.stroke();
  };
  for (const [fi, line, col, len, isDef] of sel.data?.refs || []) mark(fi, line, col, len, isDef ? C_DEF : C_USE, !!isDef);
  for (const d of sel.data?.defs || []) if (d.file !== null) mark(d.file, d.line, d.col, d.len, C_DEF, true);
  mark(sel.fi, sel.line, sel.col, sel.len, '#ffffff', true);
}

// ---------------------------------------------------------------- a flow from the chat: its steps are outlined on the map
let flowMarks = null; // { flow, steps: [{ id, fi, from, to, n, next }], on }
const PROVEN = new Set(['calls', 'uses', 'same function', 'returns', 'sequence']);
const stepBox = (s) => {
  const n = fileNodes[s.fi];
  return n?.vis ? { x: n.ax + PAD, y: n.ay + n.bodyTop + s.from * LH, w: n.tw - PAD * 2, h: Math.max((s.to - s.from + 1) * LH, px(5)) } : null;
};
// an arrow from a step to the next: dashed when the link is not proven. Widths stay the same on screen at any zoom.
function drawLink(a, b, proven) {
  const ay = a.y + a.h / 2, by = b.y + b.h / 2;
  let x0, x1, c0, c1;
  if (b.x > a.x + a.w) { x0 = a.x + a.w; x1 = b.x; c0 = x0 + (x1 - x0) / 2; c1 = c0; }
  else if (a.x > b.x + b.w) { x0 = a.x; x1 = b.x + b.w; c0 = x0 + (x1 - x0) / 2; c1 = c0; }
  else { x0 = a.x; x1 = b.x; c0 = c1 = Math.min(x0, x1) - px(56); } // one above the other: bow out to the left
  ctx.strokeStyle = C_USE; ctx.lineWidth = px(2); ctx.setLineDash(proven ? [] : [px(7), px(5)]);
  ctx.beginPath(); ctx.moveTo(x0, ay); ctx.bezierCurveTo(c0, ay, c1, by, x1, by); ctx.stroke(); ctx.setLineDash([]);
  const to = Math.sign(x1 - c1) || 1;
  ctx.fillStyle = C_USE; ctx.beginPath(); ctx.moveTo(x1, by); ctx.lineTo(x1 - to * px(10), by - px(5)); ctx.lineTo(x1 - to * px(10), by + px(5)); ctx.closePath(); ctx.fill();
}
function drawFlow() {
  const boxes = new Map(flowMarks.steps.map((s) => [s.id, stepBox(s)]));
  for (const s of flowMarks.steps) for (const nx of s.next) {
    if (!boxes.get(s.id) || !boxes.get(nx.to)) continue;
    // a call that goes through other functions is drawn through them
    const through = (nx.hops || []).filter((h, i, all) => all[i + 1]?.name !== h.name).map((h) => stepBox({ fi: fileByPath.get(h.file), from: h.line, to: h.line })).filter(Boolean);
    const path = [boxes.get(s.id), ...through, boxes.get(nx.to)];
    for (let i = 1; i < path.length; i++) drawLink(path[i - 1], path[i], PROVEN.has(nx.kind));
    ctx.fillStyle = C_USE;
    for (const h of through) { ctx.beginPath(); ctx.arc(h.x, h.y + h.h / 2, px(3.5), 0, 7); ctx.fill(); }
  }
  const tags = []; // numbers that would sit on top of each other share one tag
  for (const [i, s] of flowMarks.steps.entries()) {
    const box = boxes.get(s.id);
    if (!box) continue;
    const on = i === flowMarks.on, { x, y, w, h } = box;
    ctx.fillStyle = on ? '#ffd1662b' : '#ffd1660d'; ctx.strokeStyle = on ? C_USE : '#ffd16680'; ctx.lineWidth = px(on ? 2.5 : 1);
    rr(x, y, w, h, 4); ctx.fill(); ctx.stroke();
    const near = tags.find((t) => Math.abs(t.x - x) < px(20) && Math.abs(t.y - y) < px(20));
    if (near) { near.ns.push(s.n); near.on ||= on; } else tags.push({ x, y, ns: [s.n], on });
  }
  ctx.font = `700 ${px(12)}px ${SANS}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
  for (const t of tags) {
    const run = t.ns.length > 2 && t.ns.every((n, i) => !i || n === t.ns[i - 1] + 1);
    const text = run ? `${t.ns[0]}–${t.ns.at(-1)}` : t.ns.join(', ');
    const w = Math.max(px(18), ctx.measureText(text).width + px(10));
    ctx.fillStyle = t.on ? C_USE : '#c9a752'; rr(t.x - w / 2, t.y - px(9), w, px(18), px(9)); ctx.fill();
    ctx.fillStyle = '#06080d'; ctx.fillText(text, t.x, t.y);
  }
  ctx.textAlign = 'left';
}
const fileByPath = new Map(G.files.map((f, i) => [f.p, i]));
// a step's code as it is now; if the file changed since, the lines the model saw, unhighlighted
function stepCode(step) {
  const f = G.files[fileByPath.get(step.file)];
  if (f && step.code.every((l, i) => f.lines[step.from + i] === l)) return { stale: false, html: codeHtml(f, step.from, step.to, -1) };
  return { stale: true, html: `<div class="code">${step.code.map((l, i) => `<div class="cl"><i>${step.from + i + 1}</i>${esc(l) || ' '}</div>`).join('')}</div>` };
}
// the flow on the map stays there when another view is open; the status bar says so and can remove it
function setFlow(marks) {
  flowMarks = marks;
  const chip = $('#flowchip');
  chip.hidden = !marks;
  if (marks) chip.querySelector('span').textContent = marks.flow.title;
  chat.marked(marks?.flow ?? null);
  dirty = true;
}
function showPath(flow, on) {
  setFlow({ flow, on, steps: flow.steps.map((s) => ({ id: s.id, fi: fileByPath.get(s.file), from: s.from, to: s.to, n: s.n, next: s.next })) });
  for (const s of flowMarks.steps) if (fileNodes[s.fi] && !fileNodes[s.fi].vis) setChecked(fileNodes[s.fi], true);
}
function showStep(flow, index) {
  showPath(flow, index);
  history = []; select(null, { push: false }); // the map needs the room
  const s = flowMarks.steps[index], n = fileNodes[s.fi];
  if (!n) return;
  const lines = Math.max(s.to - s.from + 9, 16);
  flyTo(fitRect({ x: n.tax, y: n.tay + n.bodyTop + ((s.from + s.to + 1) / 2) * LH - (lines / 2) * LH, w: Math.min(n.tw, 80 * CW), h: lines * LH }, { pad: 1.05, maxZ: 1.6 }));
}
const clearFlow = () => setFlow(null);
const showHop = (file, line) => { const fi = fileByPath.get(file); if (fileNodes[fi]) goToLine(fi, line); };
$('#flowchip').onclick = clearFlow;
// what the user is looking at, sent along with a question so "this" means something
function onScreen() {
  if (sel?.kind === 'ref') return `the name "${sel.name}" at ${G.files[sel.fi].p}:${sel.line + 1}`;
  if (sel?.kind === 'sym') { const x = S[sel.i]; return `${x.k} ${x.n}, ${G.files[x.f].p}:${x.s + 1}-${x.e + 1}`; }
  if (sel) return `${sel.kind} ${sel.n.path || sel.n.name}`;
  const c = chat.current(), x = c?.flow.steps[c.step];
  return x ? `step ${x.n} "${x.title}" of the flow "${c.flow.title}", ${x.file}:${x.from + 1}-${x.to + 1}` : '';
}
const chat = mountChat({ context: onScreen, stepCode, showStep, showPath, showHop, clearFlow });

// ---------------------------------------------------------------- breadcrumbs
const crumbs = $('#crumbs'); let lastCrumb = '';
let crumbNodes = [];
function updateCrumbs() {
  const [wx, wy] = toWorld(cxView(), H / 2 + 20);
  const { chain, sym } = pick(wx, wy);
  const items = chain.map((n) => ({ label: n === root ? G.rootName : n.name, node: n }));
  if (sym) { let s = sym; const ss = []; while (s) { ss.unshift(s); s = s.p >= 0 ? S[s.p] : null; } ss.forEach((x) => items.push({ label: x.n, sym: x })); }
  const key = items.map((i) => i.label).join('/');
  if (key === lastCrumb) return;
  lastCrumb = key; crumbNodes = items;
  crumbs.innerHTML = items.map((it, i) => `${i ? '<i aria-hidden="true">›</i>' : ''}<button data-i="${i}" class="${i === items.length - 1 ? 'last' : ''}"${i === items.length - 1 ? ' aria-current="location"' : ''}>${esc(it.label)}</button>`).join('');
}
crumbs.addEventListener('click', (e) => {
  const t = e.target.closest('button[data-i]'); if (!t) return;
  const it = crumbNodes[+t.dataset.i];
  if (it.sym) select({ kind: 'sym', i: it.sym.i }, { fly: true });
  else flyTo(fitRect(nodeRect(it.node), { pad: 1.1, maxZ: 2.2 }));
});

// ---------------------------------------------------------------- pointer input
let drag = null, hoverWord = null;
const tagAt = (x, y) => tagHits.find((t) => x >= t.x && x <= t.x + t.w && y >= t.y && y <= t.y + t.h);
cv.addEventListener('pointerdown', (e) => {
  cv.setPointerCapture(e.pointerId); tween = null; if (anim) anim.anchor = null;
  drag = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty, moved: false };
});
cv.addEventListener('pointermove', (e) => {
  if (drag) {
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
    if (drag.moved) { view.tx = drag.tx + dx; view.ty = drag.ty + dy; cv.classList.add('dragging'); dirty = true; }
    return;
  }
  const [wx, wy] = toWorld(e.clientX, e.clientY);
  const p = pick(wx, wy);
  const overTag = !!tagAt(e.clientX, e.clientY);
  const changed = (hover && hover.sym) !== p.sym;
  hover = p.sym ? { sym: p.sym } : null;
  cv.classList.toggle('pointer', !!p.node || overTag);
  const item = itemAt(wx, wy);
  if (item !== hoverNode) { hoverNode = item; dirty = true; }
  const word = overTag ? null : wordAt(wx, wy, p.node);
  if (word?.fi !== hoverWord?.fi || word?.line !== hoverWord?.line || word?.col !== hoverWord?.col) { hoverWord = word; dirty = true; }
  const tip = $('#tip');
  if (p.node?.type === 'file' && LH * view.z >= 6) tip.hidden = true; // reading code: no box in the way
  else if (item?.type === 'dir') { // what is under the pointer is not drawn at this size: name the box
    tip.textContent = `${item.path}/`; tip.hidden = false; tip.style.left = Math.min(e.clientX + 14, W - 360) + 'px'; tip.style.top = e.clientY + 14 + 'px';
  } else if (p.sym && p.sym.k !== 'module') {
    const s = p.sym;
    const known = !G.lazy || liveState.get(s.i) === 'done';
    tip.innerHTML = `<b style="color:${KIND_COLOR[s.k]}">${esc(s.n)}</b> <span style="color:var(--dim)">${s.k}</span><br>` + (known ? `<span style="color:${C_IN}">${callCounts(s)[0]} callers</span> · <span style="color:${C_OUT}">${callCounts(s)[1]} calls</span>` : '<span style="color:var(--dim)">click to look up callers &amp; calls</span>');
    tip.hidden = false; tip.style.left = Math.min(e.clientX + 14, W - 360) + 'px'; tip.style.top = e.clientY + 14 + 'px';
  } else if (p.node && p.node.type === 'file' && p.chain.length) {
    tip.textContent = p.node.path; tip.hidden = false; tip.style.left = Math.min(e.clientX + 14, W - 360) + 'px'; tip.style.top = e.clientY + 14 + 'px';
  } else tip.hidden = true;
  if (changed) dirty = true;
});
cv.addEventListener('pointerleave', () => { $('#tip').hidden = true; if (hoverNode) { hoverNode = null; dirty = true; } });
cv.addEventListener('pointerup', (e) => {
  const wasDrag = drag && drag.moved; drag = null; cv.classList.remove('dragging');
  if (wasDrag) return;
  const hit = tagAt(e.clientX, e.clientY);
  if (hit) { setChecked(hit.n, false); return; }
  const [wx, wy] = toWorld(e.clientX, e.clientY);
  const p = pick(wx, wy);
  if (!p.node) { select(null); return; }
  const word = wordAt(wx, wy, p.node);
  if (word) inspectWord(word, { jump: e.ctrlKey || e.metaKey });
  else if (p.sym) select({ kind: 'sym', i: p.sym.i });
  else if (p.node.type === 'file') select({ kind: 'file', n: p.node });
  else if (p.node !== root) select({ kind: 'dir', n: p.node });
  else select(null);
});
cv.addEventListener('dblclick', (e) => {
  const [wx, wy] = toWorld(e.clientX, e.clientY);
  const p = pick(wx, wy);
  if (!p.node || wordAt(wx, wy, p.node)) return;
  const target = p.sym ? symRect(p.sym) : nodeRect(p.node);
  flyTo(fitRect(target, { pad: 1.2, maxZ: 2.4 }));
});
cv.addEventListener('wheel', (e) => {
  e.preventDefault(); tween = null; if (anim) anim.anchor = null;
  const dy = e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY;
  const f = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0016));
  const nz = clamp(view.z * f, minZ, 60), r = nz / view.z;
  view.tx = e.clientX - (e.clientX - view.tx) * r; view.ty = e.clientY - (e.clientY - view.ty) * r; view.z = nz;
  dirty = true;
}, { passive: false });

// ---------------------------------------------------------------- search
const q = $('#q'), results = $('#results'); let hits = [], hitIdx = 0;
function search(text) {
  text = text.trim().toLowerCase();
  if (!text) { results.hidden = true; hits = []; q.setAttribute('aria-expanded', 'false'); return; }
  const scored = [];
  for (const s of S) {
    if (s.k === 'module' || !fileNodes[s.f].vis) continue;
    const n = s.n.toLowerCase(), i = n.indexOf(text);
    if (i >= 0) scored.push({ score: (i === 0 ? 0 : 10) + n.length / 100 + (s.x ? -0.5 : 0), sym: s });
  }
  for (const n of fileNodes) {
    if (!n.vis) continue;
    const p = n.path.toLowerCase(), i = p.indexOf(text);
    if (i >= 0) scored.push({ score: 5 + (p.endsWith('/' + text) || p === text ? -5 : 0) + p.length / 200, file: n });
  }
  scored.sort((a, b) => a.score - b.score);
  hits = scored.slice(0, 14); hitIdx = 0;
  results.innerHTML = hits.map((h, i) => h.sym
    ? `<div class="res ${i ? '' : 'on'}" role="option" id="opt${i}" aria-selected="${!i}" data-i="${i}"><span style="color:${KIND_COLOR[h.sym.k]};font-family:var(--mono)">${esc(h.sym.n)}</span><span class="chip">${h.sym.k}</span><span class="p">${esc(fileLabel(h.sym))}</span></div>`
    : `<div class="res ${i ? '' : 'on'}" role="option" id="opt${i}" aria-selected="${!i}" data-i="${i}"><span style="font-family:var(--mono)">${esc(h.file.name)}</span><span class="chip">file</span><span class="p">${esc(h.file.path)}</span></div>`).join('') || '<div class="res" role="option" aria-disabled="true"><span style="color:var(--dim)">no matches</span></div>';
  results.hidden = false; q.setAttribute('aria-expanded', 'true'); q.setAttribute('aria-activedescendant', hits.length ? 'opt0' : '');
}
function chooseHit(i) {
  const h = hits[i]; if (!h) return;
  q.blur();
  select(h.sym ? { kind: 'sym', i: h.sym.i } : { kind: 'file', n: h.file }, { fly: true });
}
q.addEventListener('input', () => search(q.value));
q.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') chooseHit(hitIdx);
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault(); hitIdx = clamp(hitIdx + (e.key === 'ArrowDown' ? 1 : -1), 0, hits.length - 1);
    [...results.children].forEach((c, i) => { c.classList.toggle('on', i === hitIdx); c.setAttribute('aria-selected', i === hitIdx); });
    q.setAttribute('aria-activedescendant', 'opt' + hitIdx);
  } else if (e.key === 'Escape') q.blur();
});
results.addEventListener('mousedown', (e) => { const t = e.target.closest('.res[data-i]'); if (t) chooseHit(+t.dataset.i); });

function zoomBy(f) { const nz = clamp(view.z * f, minZ, 60), cx = cxView(), cy = H / 2, r = nz / view.z; view.tx = cx - (cx - view.tx) * r; view.ty = cy - (cy - view.ty) * r; view.z = nz; tween = null; dirty = true; }
cv.addEventListener('keydown', (e) => {
  const step = 80;
  const k = e.key;
  if (k === 'ArrowLeft' && !e.altKey) view.tx += step; else if (k === 'ArrowRight') view.tx -= step;
  else if (k === 'ArrowUp') view.ty += step; else if (k === 'ArrowDown') view.ty -= step;
  else if (k === '+' || k === '=') zoomBy(1.3); else if (k === '-' || k === '_') zoomBy(1 / 1.3);
  else return;
  e.preventDefault(); tween = null; dirty = true;
});
addEventListener('keydown', (e) => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName) || e.ctrlKey || e.metaKey) return;
  if (e.key === 'e') toggleExplorer();
  else if (e.key === 'a') { e.preventDefault(); showView('chat'); chat.focus(); }
  else if (e.key === ']') hidePanel(!panelHidden);
  else if (e.key === 'r' && !e.ctrlKey && !e.metaKey && !e.altKey) refresh();
  else if (e.key === '/') { e.preventDefault(); showView('search'); q.focus(); q.select(); }
  else if (e.key === '0') goHome();
  else if (e.key === 'Escape') { history = []; select(null, { push: false }); clearFlow(); chat.forget(); }
  else if (e.key === 'ArrowLeft' && e.altKey) { const h = history.pop(); if (h) { sel = h.sel; renderPanel(); flyTo(h.view); } }
});
$('#home').onclick = goHome;

// ---------------------------------------------------------------- explorer (tri-state checkboxes drive what is on the map)
const exTree = $('#extree'), exPanel = $('#explorer');
const nodeOf = []; let nid = 0;
function buildExplorer() {
  const out = [];
  (function rec(n, depth) {
    n.id = nid++; nodeOf[n.id] = n; n.key = n.path.toLowerCase();
    const open = depth < 1;
    if (n.type === 'file') {
      out.push(`<li data-id="${n.id}"><div class="row" style="--d:${depth}"><span class="sp"></span><input type="checkbox" id="ex${n.id}" aria-label="Show ${esc(n.path)} on the map"><button class="nm" data-go="${n.id}" title="${esc(n.path)}">${esc(n.name)}</button></div></li>`);
    } else {
      out.push(`<li data-id="${n.id}"><div class="row" style="--d:${depth}"><button class="tg" data-tg="${n.id}" aria-expanded="${open}" aria-label="${open ? 'Collapse' : 'Expand'} ${esc(n.name)}"><span aria-hidden="true">▸</span></button><input type="checkbox" id="ex${n.id}" aria-label="Show folder ${esc(n.path || n.name)} and everything in it"><button class="nm dir" data-go="${n.id}" title="${esc(n.path || n.name)}">${esc(n.name)}</button><span class="ct" id="ct${n.id}"></span></div><ul${open ? '' : ' hidden'}>`);
      n.children.forEach((c) => rec(c, depth + 1));
      out.push('</ul></li>');
    }
  })(root, 0);
  exTree.innerHTML = '<ul>' + out.join('') + '</ul>';
}
function syncExplorer() {
  (function count(n) {
    if (n.type === 'file') { n.cTot = 1; n.cOn = n.f.checked ? 1 : 0; return; }
    n.cTot = 0; n.cOn = 0;
    for (const c of n.children) { count(c); n.cTot += c.cTot; n.cOn += c.cOn; }
  })(root);
  for (const n of nodeOf) {
    const cb = document.getElementById('ex' + n.id);
    cb.checked = n.cOn === n.cTot; cb.indeterminate = n.cOn > 0 && n.cOn < n.cTot;
    cb.closest('li').classList.toggle('off', n.cOn === 0);
    if (n.type === 'dir') document.getElementById('ct' + n.id).textContent = n.cOn === n.cTot ? n.cTot : `${n.cOn}/${n.cTot}`;
  }
  $('#exsum').textContent = `${root.cOn} of ${root.cTot} files shown`;
}
function setChecked(n, v) {
  (function f(x) { if (x.type === 'file') x.f.checked = v; else x.children.forEach(f); })(n);
  syncExplorer(); relayout();
  live.textContent = `${n.type === 'dir' ? 'Folder' : 'File'} ${n.name} ${v ? 'shown' : 'hidden'}. ${root.cOn} of ${root.cTot} files shown.`;
}
exTree.addEventListener('change', (e) => { const li = e.target.closest('li'); if (li) setChecked(nodeOf[+li.dataset.id], e.target.checked); });
exTree.addEventListener('click', (e) => {
  const tg = e.target.closest('[data-tg]'), go = e.target.closest('[data-go]');
  if (tg) {
    const ul = tg.closest('li').querySelector(':scope > ul'), open = ul.hidden;
    ul.hidden = !open; tg.setAttribute('aria-expanded', open); tg.setAttribute('aria-label', (open ? 'Collapse ' : 'Expand ') + nodeOf[+tg.dataset.tg].name);
  } else if (go) {
    const n = nodeOf[+go.dataset.go];
    if (!n.vis) setChecked(n, true);
    select(n.type === 'file' ? { kind: 'file', n } : { kind: 'dir', n }, { push: true });
    flyTo(fitRect({ x: n.tax, y: n.tay, w: n.tw, h: n.th }, { pad: 1.15, maxZ: 2.2 }));
  }
});
$('#exall').onclick = () => setChecked(root, true);
$('#exnone').onclick = () => setChecked(root, false);
$('#exq').addEventListener('input', (e) => {
  const q = e.target.value.trim().toLowerCase();
  (function f(n) {
    const li = document.querySelector(`#extree li[data-id="${n.id}"]`);
    let match = !q || n.key.includes(q);
    if (n.type === 'dir') {
      let kid = false; for (const c of n.children) if (f(c)) kid = true;
      match = match || kid;
      if (q && kid) { const ul = li.querySelector(':scope > ul'); ul.hidden = false; li.querySelector('.tg').setAttribute('aria-expanded', 'true'); }
    }
    li.hidden = !match; return match;
  })(root);
});
// ---- the side panel shows one view at a time, picked on the rail
function showView(name, open = true) {
  view_ = name; explorerOpen = open; exPanel.hidden = !open; exPanel.classList.toggle('wide', name === 'chat'); dirty = true;
  for (const b of document.querySelectorAll('[data-view]')) b.setAttribute('aria-pressed', open && b.dataset.view === name);
  for (const p of document.querySelectorAll('[data-pane]')) p.hidden = p.dataset.pane !== name;
  if (name === 'settings') $('#setdetails').checked = !panelHidden;
  localStorage.setItem('codemap.view', name); localStorage.setItem('codemap.hideSidebar', open ? '0' : '1');
}
// picking the view that is already open closes the panel
const toggleView = (name) => showView(name, !(explorerOpen && view_ === name));
const toggleExplorer = () => toggleView('files');
for (const b of document.querySelectorAll('[data-view]')) b.onclick = () => { toggleView(b.dataset.view); if (explorerOpen && b.dataset.view === 'search') q.focus(); if (explorerOpen && b.dataset.view === 'chat') chat.focus(); };
mountServers($('#servers'));

// ---- settings, kept in this browser
for (const [box, key, target] of [['#setcrumbs', 'codemap.hideCrumbs', '#crumbs']]) {
  const apply = () => { $(target).classList.toggle('off', !$(box).checked); };
  $(box).checked = localStorage.getItem(key) !== '1'; apply();
  $(box).onchange = () => { localStorage.setItem(key, $(box).checked ? '0' : '1'); apply(); };
}
$('#setdetails').onchange = (e) => hidePanel(!e.target.checked);
$('#seteditor').value = localStorage.getItem('codemap.editor') || 'vscode';
$('#seteditor').onchange = (e) => { localStorage.setItem('codemap.editor', e.target.value); if (sel) renderPanel(true); };

// ---------------------------------------------------------------- refresh: re-read the folder, come back to the same place
const RESTORE = 'codemap.restore';
let refreshing = false;
function rememberPlace() {
  const [wx, wy] = toWorld(cxView(), H / 2 + 20);
  const n = pick(wx, wy).chain.pop(); // the file or folder in the middle of the screen
  sessionStorage.setItem(RESTORE, JSON.stringify({
    root: G.rootAbs, view: { ...view }, hidden: G.files.filter((f) => !f.checked).map((f) => f.p),
    at: n && { type: n.type, path: n.path, dx: wx - n.ax, dy: wy - n.ay },
  }));
}
function savedPlace() {
  const s = JSON.parse(sessionStorage.getItem(RESTORE) || 'null');
  sessionStorage.removeItem(RESTORE);
  return s?.root === G.rootAbs ? s : null;
}
function returnTo({ view: old, at }) {
  Object.assign(view, old);
  const find = (n) => (n.type === at.type && n.path === at.path ? n : n.children?.reduce((hit, c) => hit || find(c), null));
  const n = at && find(root);
  if (n) { view.tx = cxView() - (n.ax + at.dx) * view.z; view.ty = H / 2 + 20 - (n.ay + at.dy) * view.z; }
}
async function refresh() {
  if (refreshing) return;
  refreshing = true; $('#refresh').disabled = true;
  showStatus('Re-reading the folder…', true);
  const api = async (url, opts) => { const r = await fetch(url, opts), d = await r.json(); if (!r.ok) throw new Error(d.error || r.statusText); return d; };
  try {
    await api('/api/load', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: G.rootAbs }) });
    for (;;) {
      const s = await api('/api/status');
      if (!s.loading) { if (s.error) throw new Error(s.error); break; }
      showStatus(s.message, true);
      await new Promise((r) => setTimeout(r, 300));
    }
    rememberPlace();
    location.reload();
  } catch (e) {
    showStatus(`Refresh failed: ${e.message}`, false, 6000);
    refreshing = false; $('#refresh').disabled = false;
  }
}
$('#refresh').onclick = refresh;

// ---------------------------------------------------------------- go
buildTree();
const place = savedPlace();
if (place) { const hidden = new Set(place.hidden); for (const file of G.files) file.checked = !hidden.has(file.p); }
relayout({ first: true });
buildExplorer(); syncExplorer();
showView(view_, localStorage.getItem('codemap.hideSidebar') !== '1');
resize();
Object.assign(view, homeView());
minZ = view.z * 0.5;
if (place) returnTo(place);
window.__codemap = { view, S, G, root, select, relayout, setChecked, get anim() { return anim; }, get tagHits() { return tagHits; }, flyTo, fitRect, symRect, fileNodes, get sel() { return sel; } }; // handy for debugging
requestAnimationFrame(loop);
