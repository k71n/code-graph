// CodeGlobe front end: an infinite zoom canvas. Folders -> files -> symbols -> readable code.
import { mountServers } from './servers.js';
import { mountChat } from './chat.js';
import { startFiles, fileCount, HUES } from './levels.js';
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
const SPLIT = 600; // lines: a longer file is cut into columns, as one column would be a thin sliver on the map
ctx.font = `${FS}px ${MONO}`;
const CW = ctx.measureText('M'.repeat(100)).width / 100;
const GUT = CW * 5;
// The map has one view, the overview: folder shapes, each file one column. The older Boxes view is hidden, not removed;
// set BOXES to true to see it.
const BOXES = false;
const OVERVIEW = !BOXES;
const READABLE = 6; // overview: line height on screen from which functions can be pointed at
const OPEN_AT = OVERVIEW ? 24 : 110; // screen width from which a folder's contents are drawn

let G, S, root, fileNodes = [], W = 0, H = 0, dpr = 1;
const view = { tx: 0, ty: 0, z: 1 };
let selT0 = 0;
let dirty = true, sel = null, hover = null, history = [], tween = null;
// Walking from one function to its callers (or callees): where you started, the others to try, and what the pointer is on
let trail = null, peek = null;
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

// Output of a build left beside its source (lib/x.js next to src/x.ts) would show every function twice.
function compiledFiles() {
  const stem = (path, from) => path.slice(from.length + 1).replace(/(\.d)?\.[cm]?[jt]sx?$/, '');
  const found = [], under = (d) => d.children.flatMap((c) => (c.type === 'file' ? [c] : under(c)));
  (function walk(d) {
    const src = d.children.find((c) => c.type === 'dir' && c.name === 'src');
    for (const out of d.children) {
      if (!src || out.type !== 'dir' || !/^(lib|out|dist-.*|compiled)$/.test(out.name)) continue;
      const sources = new Set(under(src).filter((n) => /(?<!\.d)\.[cm]?tsx?$/.test(n.name)).map((n) => stem(n.path, src.path)));
      const files = under(out), built = files.filter((n) => /(\.d\.ts|\.[cm]?js)$/.test(n.name) && sources.has(stem(n.path, out.path)));
      if (built.length > files.length * 0.8) found.push(...built);
    }
    for (const c of d.children) if (c.type === 'dir') walk(c);
  })(root);
  return found.map((n) => n.f);
}

// ---------------------------------------------------------------- visibility (driven by the explorer's checkboxes)
function recomputeVis() {
  (function f(n) {
    if (n.type === 'file') return (n.vis = n.f.checked);
    let any = false; for (const c of n.children) if (f(c)) any = true;
    return (n.vis = any);
  })(root);
}
// Which file uses which. The overview also counts calls, so folders that only talk by name (a frontend and its
// cloud functions) still show a link.
let linkList = null;
function links() {
  if (!OVERVIEW) return G.imports;
  if (linkList) return linkList;
  const found = new Map(G.imports.map((p) => [p[0] + '>' + p[1], p]));
  for (const [a, b, , , how] of G.calls) if ((!how || how === 'name') && S[a].f !== S[b].f) found.set(S[a].f + '>' + S[b].f, [S[a].f, S[b].f]);
  return (linkList = [...found.values()]);
}

// Aggregate imports between *visible* files onto the folder where both sides become siblings.
function rebuildEdges() {
  (function clear(n) { if (n.children) { n.edges = new Map(); n.children.forEach(clear); } })(root);
  for (const [a, b] of links()) {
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
    if (!into || into.type !== 'dir' || into.w * view.z < OPEN_AT || !openness(into)) return d; // its contents are not drawn yet
    d = into;
  }
}
// the smallest box under the pointer that is big enough to point at; not the folder being read, or one around it
function itemAt(x, y) {
  let n = root;
  while (n.children && (n === root || (n.w * view.z >= OPEN_AT && openness(n) > 0.5))) { // narrower than this, a folder's contents are not drawn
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
  for (const [a, b] of links()) {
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
  n.cols = Math.min(CLIP, Math.max(OVERVIEW ? 60 : 0, maxc));
  const one = PAD * 2 + GUT + n.cols * CW;
  n.pc = n.f.n > SPLIT ? Math.ceil(Math.sqrt((n.f.n * LH) / (one * 1.2))) : 1; // columns, of `ph` lines each
  n.ph = Math.ceil(n.f.n / n.pc); n.colW = GUT + (n.cols + 3) * CW;
  n.lw = one + (n.pc - 1) * n.colW;
  const bodyH = n.ph * LH + PAD * 2;
  n.header = 44; // room for the (screen-space) name tag
  n.bodyTop = n.header + PAD;
  n.s = 1; n.left = PAD; // drawn at natural size
  n.lh = n.header + bodyH;
  if (OVERVIEW) n.lh = Math.max(n.lh, n.lw * 0.4); // a few lines still make a card big enough to name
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

// The overview packs a folder into rows, those that use others first, each row centred and its items centred on each
// other, so that nothing is lost in empty space. `placeChildren` above spreads them out by import depth instead.
function packChildren(d) {
  const kids = d.children.filter((c) => c.vis);
  if (!kids.length) return { cw: 0, ch: 0 };
  const lean = new Map();
  for (const e of d.edges.values()) { lean.set(e.a, (lean.get(e.a) || 0) + e.n); lean.set(e.b, (lean.get(e.b) || 0) - e.n); }
  const side = (c) => -Math.sign(lean.get(c) || 0);
  const sorted = [...kids].sort((a, b) => side(a) - side(b) || (a.type === b.type ? b.lh - a.lh : a.type === 'dir' ? -1 : 1));
  const area = kids.reduce((t, k) => t + k.lw * k.lh, 0), gap = Math.max(100, (d === root ? 0.06 : 0.035) * Math.sqrt(area));
  const target = Math.max(Math.sqrt(area * 1.9), ...kids.map((k) => k.lw));
  const rows = []; let row = null;
  for (const k of sorted) {
    if (!row || row.w + gap + k.lw > target) rows.push((row = { items: [], w: -gap, h: 0 }));
    row.items.push(k); row.w += gap + k.lw; row.h = Math.max(row.h, k.lh);
  }
  const cw = Math.max(...rows.map((r) => r.w)); let y = 0;
  for (const r of rows) {
    let x = (cw - r.w) / 2;
    for (const k of r.items) { k.x = x; k.y = y + (r.h - k.lh) / 2; x += k.lw + gap; }
    y += r.h + gap;
  }
  return { cw, ch: y - gap };
}

function layoutDir(d) {
  for (const c of d.children) if (c.vis) c.type === 'dir' ? layoutDir(c) : sizeFile(c);
  const { cw, ch } = OVERVIEW ? packChildren(d) : placeChildren(d);
  d.header = Math.max(OVERVIEW ? 60 : 44, (OVERVIEW ? 0.08 : 0.05) * Math.sqrt(cw * ch));
  d.pad = Math.max(50, 0.03 * Math.sqrt(cw * ch));
  d.lh = ch + d.header + d.pad;
  d.lw = Math.max(cw + d.pad * 2, OVERVIEW ? d.lh * 0.45 : 0);
  const off = (d.lw - cw - d.pad * 2) / 2;
  if (off) for (const c of d.children) if (c.vis) c.x += off;
}
function setTargets(n, ax, ay) {
  n.tax = ax; n.tay = ay; n.tw = n.lw; n.th = n.lh;
  if (n.children) for (const c of n.children) if (c.vis) setTargets(c, ax + n.pad + c.x, ay + n.header + c.y);
}

// the two top folder levels get a colour from their name, everything inside keeps it
function paint(d) {
  if (d === root) d.hue = HUES[0];
  for (const c of d.children) {
    c.hue = c.type === 'dir' && c.depth <= 2 ? HUES[[...c.path].reduce((h, x) => (h * 31 + x.charCodeAt(0)) >>> 0, 7) % HUES.length] : d.hue;
    if (c.children) paint(c);
  }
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
    if (OVERVIEW) paint(root);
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
// Where a line of a file is
const colOf = (n, line) => Math.min(n.pc - 1, Math.floor(line / n.ph));
function lineXY(n, line) {
  const c = colOf(n, line);
  return { x: n.ax + n.left + (c * n.colW + GUT) * n.s, y: n.ay + n.bodyTop + (line - c * n.ph) * LH * n.s };
}
// lines from..to as rectangles, one for each column they run through
function spanRects(n, from, to, inset) {
  const out = [], last = colOf(n, to), width = n.w - (n.pc - 1) * n.colW * n.s;
  for (let c = colOf(n, from); c <= last; c++) {
    const a = Math.max(from, c * n.ph), b = c === last ? to : (c + 1) * n.ph - 1;
    out.push({ x: n.ax + c * n.colW * n.s + inset, y: n.ay + n.bodyTop + (a - c * n.ph) * LH * n.s, w: Math.max(1, width - inset * 2), h: (b - a + 1) * LH * n.s });
  }
  return out;
}
const within = (r, x, y) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
const bounds = (rs) => {
  const x = Math.min(...rs.map((r) => r.x)), y = Math.min(...rs.map((r) => r.y));
  return { x, y, w: Math.max(...rs.map((r) => r.x + r.w)) - x, h: Math.max(...rs.map((r) => r.y + r.h)) - y };
};
const symRects = (s) => spanRects(fileNodes[s.f], s.s, s.e, 6 + s.depth * 9);
const symRect = (s) => symRects(s)[0]; // where it starts: what arrows and tags point at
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
  const hash = f.lang === 'python' || f.lang === 'ruby' || f.lang === 'terraform', slash = !hash, kw = kwOf(f);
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
  for (const { n, a: pa, card, tile, haze } of labels) {
    if (haze) { drawHazeName(n, pa); ctx.font = `600 12px ${SANS}`; continue; }
    if (card) { drawCard(n, pa); ctx.font = `600 12px ${SANS}`; continue; }
    if (tile) { drawTile(n, pa); ctx.font = `600 12px ${SANS}`; continue; }
    if (OVERVIEW && n.type === 'dir') { ctx.textBaseline = 'middle'; drawTabName(n, pa); ctx.font = `600 12px ${SANS}`; continue; }
    const sw = n.w * z, sh = n.h * z;
    const a = clamp((sw - 60) / 40, 0, 1) * clamp((sh - 32) / 20, 0, 1) * pa;
    if (a < 0.02) continue;
    // a folder or file shows its tag only once its own top strip can hold it, so tags never pile up
    if (OVERVIEW && n.header * z < 14) continue;
    const x = n.ax * z + view.tx + 6, y = n.ay * z + view.ty + (OVERVIEW ? Math.max(1, Math.min(6, (n.header * z - 22) / 2)) : 6);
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
  if (symTags.length) {
    ctx.font = `600 11.5px ${MONO}`;
    for (const { s, r, col, isSel, a: pa } of symTags) {
      const sw = r.w * z, sh = r.h * z, fade = 1 - clamp((LH * fileNodes[s.f].s * z - 5) / 3, 0, 1);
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

// a folder's outline: a tab on the top left that holds its name, then the body
const tabWidth = (d) => Math.min(d.w * 0.9, d.header * (0.38 * (d.name.length + 1) + 2.4));
function folderPath(d) {
  const { ax: x, ay: y, w, h } = d, top = y + d.header, tab = tabWidth(d), r = Math.min(px(9), d.header * 0.35);
  ctx.beginPath();
  ctx.moveTo(x, y + r); ctx.arcTo(x, y, x + r, y, r);
  ctx.lineTo(x + tab - d.header * 0.8, y);
  ctx.bezierCurveTo(x + tab - d.header * 0.35, y, x + tab - d.header * 0.45, top, x + tab, top);
  ctx.arcTo(x + w, top, x + w, top + r, r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.closePath();
}
// the name written in the tab, growing with the folder up to a comfortable size
function drawTabName(n, alpha) {
  const z = view.z, tabH = n.header * z, size = Math.min(17, tabH * 0.66);
  if (size < 8.5) return;
  const x = n.ax * z + view.tx, y = n.ay * z + view.ty, tab = tabWidth(n) * z;
  if (x > W || y > H || x + tab < 0 || y + tabH < 0) return;
  const hideable = n !== root && size >= 11;
  const room = tab - tabH * 0.8 - (hideable ? size * 1.6 : 0);
  let t = n === root ? n.name : n.name + '/';
  ctx.font = `600 ${size}px ${SANS}`;
  let tw = ctx.measureText(t).width;
  if (tw > room) {
    const keep = Math.floor((room / tw) * t.length) - 1;
    if (keep < 3) return;
    t = t.slice(0, keep) + '…'; tw = ctx.measureText(t).width;
  }
  const left = x + Math.min(12, tabH * 0.35), mid = y + tabH / 2 + 1;
  ctx.globalAlpha = alpha; ctx.fillStyle = `hsl(${n.hue} 60% 90%)`; ctx.fillText(t, left, mid);
  if (hideable) {
    ctx.fillStyle = `hsl(${n.hue} 30% 70%)`; ctx.fillText('–', left + tw + size * 0.8, mid);
    tagHits.push({ x: left + tw + size * 0.4, y, w: size * 1.4, h: tabH, n });
  }
  ctx.globalAlpha = 1;
}
// How far a folder has opened in the overview, 0 to 1: its folders and files show once it is big enough to hold them.
function openness(d) {
  if (!OVERVIEW || d === root) return 1;
  return clamp((Math.sqrt(d.w * d.h) * view.z / 320 - 0.8) / 0.35, 0, 1); // the haze and the real thing sit in the same place, so it can be slow
}
// what is inside a folder that has not opened yet: the shapes and names of its folders and files, faintly
function drawHaze(d, alpha) {
  const prev = ctx.globalAlpha;
  for (const c of d.children) {
    if (!c.vis || c.a < 0.01 || Math.max(c.w, c.h) * view.z < 3 || c.ax > vis.x1 || c.ay > vis.y1 || c.ax + c.w < vis.x0 || c.ay + c.h < vis.y0) continue;
    ctx.globalAlpha = curA * alpha * c.a;
    if (c.type === 'dir') { ctx.fillStyle = `hsla(${c.hue}, 45%, 75%, 0.09)`; folderPath(c); }
    else { ctx.fillStyle = 'rgba(8, 11, 17, 0.4)'; rr(c.ax, c.ay, c.w, c.h, Math.min(px(4), c.w * 0.1)); }
    ctx.fill();
    labels.push({ n: c, a: curA * alpha * c.a, haze: true });
  }
  ctx.globalAlpha = prev;
}
function drawHazeName(n, alpha) {
  const z = view.z, x = n.ax * z + view.tx, y = n.ay * z + view.ty, w = n.w * z, h = n.h * z;
  if (x > W || y > H || x + w < 0 || y + h < 0 || w < 44 || h < 18) return;
  const size = clamp(w / 14, 10, 12.5);
  ctx.font = `500 ${size}px ${SANS}`;
  let t = n.type === 'dir' ? n.name + '/' : n.name;
  while (t.length > 4 && ctx.measureText(t).width > w - 10) t = t.slice(0, -2) + '…';
  if (ctx.measureText(t).width > w - 10) return;
  ctx.globalAlpha = alpha * 0.6; ctx.fillStyle = '#e6ebf2'; ctx.fillText(t, x + 6, y + Math.min(h / 2, size)); ctx.globalAlpha = 1;
}
// what a closed folder says about itself, at its foot
function drawCard(n, alpha) {
  const z = view.z, x = n.ax * z + view.tx, y = n.ay * z + view.ty, w = n.w * z, h = n.h * z;
  if (x > W || y > H || x + w < 0 || y + h < 0 || w < 60 || h < 40) return;
  const size = clamp(w / 16, 11, 14), left = x + Math.max(8, w * 0.07), room = x + w - left - 6;
  const starts = startFiles(n, (fi) => importsOut[fi].length && !importsIn[fi].length).slice(0, 1);
  const tabbed = n.header * z * 0.66 >= 8.5; // is the name already in the tab?
  let at = y + h - 8 - size * 1.4 * (starts.length + (tabbed ? 0 : 1));
  const line = (text, color) => {
    ctx.font = `500 ${size}px ${SANS}`;
    let t = text;
    while (t.length > 4 && ctx.measureText(t).width > room) t = t.slice(0, -2) + '…';
    if (at - size * 0.6 < y || ctx.measureText(t).width > room) return;
    ctx.fillStyle = 'rgba(8, 11, 17, 0.75)'; rr(left - 4, at - size * 0.7, ctx.measureText(t).width + 8, size * 1.4, 4); ctx.fill();
    ctx.fillStyle = color; ctx.fillText(t, left, at); at += size * 1.4;
  };
  ctx.globalAlpha = alpha;
  if (!tabbed) line(n.name + '/', `hsl(${n.hue} 60% 90%)`);
  const files = fileCount(n);
  line(`${files} file${files === 1 ? '' : 's'}`, `hsl(${n.hue} 25% 72%)`);
  for (const s of starts) line(`starts at ${s.name}`, '#ffd166');
  ctx.globalAlpha = 1;
}
// a file too far to read is a card with its name
function drawTile(n, alpha) {
  const z = view.z, x = n.ax * z + view.tx, y = n.ay * z + view.ty, w = n.w * z, h = n.h * z;
  if (x > W || y > H || x + w < 0 || y + h < 0 || w < 36 || h < 16) return;
  const size = clamp(w / 13, 9, 14);
  ctx.font = `500 ${size}px ${SANS}`;
  let t = n.name;
  while (t.length > 3 && ctx.measureText(t).width > w - 16) t = t.slice(0, -2) + '…';
  if (ctx.measureText(t).width > w - 16) return;
  const write = (text, color, at) => {
    ctx.fillStyle = 'rgba(8, 11, 17, 0.8)'; rr(x + 4, at - size * 0.75, ctx.measureText(text).width + 8, size * 1.45, 4); ctx.fill();
    ctx.fillStyle = color; ctx.fillText(text, x + 8, at);
  };
  ctx.globalAlpha = alpha; write(t, '#e6ebf2', y + Math.min(h / 2, size * 1.3));
  if (h > size * 4) { ctx.font = `400 ${size - 1}px ${SANS}`; write(`${n.f.n} lines`, '#8190a3', y + size * 2.9); }
  ctx.globalAlpha = 1;
}
// the strongest links between the children of the folder being read, each as one line
function drawLinks(d) {
  const pairs = new Map();
  for (const e of d.edges.values()) {
    const back = pairs.get(e.b.name + '\0' + e.a.name);
    if (back) { back.both = true; if (e.n > back.n) { [back.a, back.b] = [e.a, e.b]; } back.n += e.n; } else pairs.set(e.a.name + '\0' + e.b.name, { ...e });
  }
  for (const { a, b, n } of [...pairs.values()].sort((x, y) => y.n - x.n).slice(0, 6)) {
    const ra = nodeRect(a), rb = nodeRect(b);
    const [x1, y1] = rectEdge(ra, rb.x + rb.w / 2, rb.y + rb.h / 2), [x2, y2] = rectEdge(rb, ra.x + ra.w / 2, ra.y + ra.h / 2);
    const width = 1.5 + Math.min(7, Math.log2(1 + n));
    ctx.globalAlpha = 0.75 * curA;
    curve(x1, y1, x2, y2, '#c9d4e6', px(width), px(8 + width), 0.1);
    pill(String(n), (x1 + x2) / 2 - px(8), (y1 + y2) / 2 - px(width + 10), px(12), '#e6ebf2');
    ctx.globalAlpha = curA;
  }
}
function drawDir(d, sw) {
  const z = view.z;
  if (OVERVIEW) { // a folder in its area's colour
    // a faint tint that stacks up as folders nest
    ctx.fillStyle = `hsla(${d.hue} 45% 62% / ${d === root ? 0.05 : 0.065})`;
    folderPath(d); ctx.fill();
    ctx.strokeStyle = `hsla(${d.hue} 45% 70% / 0.22)`; ctx.lineWidth = px(1); ctx.stroke();
  } else {
    ctx.fillStyle = d === root ? 'transparent' : `rgba(120,140,180,${0.035 + (d.depth % 2) * 0.02})`;
    ctx.strokeStyle = '#4a5568'; ctx.lineWidth = px(1.2);
    if (d !== root) { rr(d.ax, d.ay, d.w, d.h, 24); ctx.fill(); ctx.stroke(); }
  }
  drawLabel(d);
  if (sw < OPEN_AT) return; // too small to show contents: just the box and its name
  const open = openness(d);
  if (open < 1) { drawHaze(d, 1 - open); if (open < 0.5) labels.push({ n: d, a: curA * clamp(1 - 3 * open, 0, 1), card: true }); }
  if (!open) return;
  const prev = curA; curA = prev * open; ctx.globalAlpha = curA;
  for (const c of d.children) drawNode(c);
  curA = prev; ctx.globalAlpha = curA;
  if (!OVERVIEW && d === focusDir && !hoverLines()) drawRest(d);
}
function rectsTouch(a, b, v) {
  const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x + a.w, b.x + b.w), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y + a.h, b.y + b.h);
  return !(x0 > v.x1 || x1 < v.x0 || y0 > v.y1 || y1 < v.y0);
}

function drawFile(n, sw, sh) {
  const z = view.z, f = n.f;
  const picked = sel && sel.kind === 'file' && sel.n === n;
  ctx.fillStyle = OVERVIEW ? `hsl(${n.parent.hue} 20% 9%)` : '#141a24';
  ctx.strokeStyle = picked ? '#7aa2f7' : '#566075';
  ctx.lineWidth = px(picked ? 2.5 : 1);
  rr(n.ax, n.ay, n.w, n.h, OVERVIEW ? Math.min(px(5), 14 * n.s) : 14); ctx.fill();
  if (!OVERVIEW || picked) ctx.stroke();
  const lh = LH * n.s * z;
  // overview: as a file grows on screen, the shape of its code appears faintly, then sharpens into text (drawCode),
  // and its outlines come last; nothing switches on at once
  const near = OVERVIEW ? clamp((sw - 60) / 220, 0, 1) : 1, outlines = OVERVIEW ? clamp((lh - 3.5) / 3.5, 0, 1) : 1;
  if (OVERVIEW) {
    ctx.strokeStyle = picked ? '#7aa2f7' : `hsl(${n.parent.hue} 25% 45%)`; ctx.stroke();
    const far = 1 - clamp((lh - 2) / 1.8, 0, 1); // the big name is gone before the function names arrive
    if (far) labels.push({ n, a: curA * far, tile: true });
    if (far === 1) { // too far for tags and outlines: only the code, hazy
      if (near && lh >= 0.12) { const prev = curA; curA = prev * near; drawBody(n, f, lh); curA = prev; ctx.globalAlpha = curA; }
      return;
    }
  }
  drawLabel(n);
  if (sw < (OVERVIEW ? 14 : 50)) return; // too small for anything inside
  // symbol outlines
  const full = curA;
  curA = full * outlines; ctx.globalAlpha = curA;
  for (const s of outlines ? fileSyms[n.fi] : []) {
    if (s.k === 'module') continue;
    const parts = symRects(s), r = parts[0], all = bounds(parts);
    if (all.x > vis.x1 || all.y > vis.y1 || all.x + all.w < vis.x0 || all.y + all.h < vis.y0) continue;
    if (all.h * z < 3 || (OVERVIEW && sw < 160)) continue; // on a small file the outlines are only noise
    const col = KIND_COLOR[s.k] || '#999';
    const isSel = sel && sel.kind === 'sym' && sel.i === s.i;
    const rel = sel && sel.kind === 'sym' && (S[sel.i].callees.has(s.i) || S[sel.i].callers.has(s.i));
    const isHover = hover && hover.sym === s;
    ctx.fillStyle = col + (isSel ? '33' : rel ? '2a' : isHover ? '22' : '12');
    ctx.strokeStyle = col + (isSel || rel ? 'ff' : isHover ? 'cc' : '66');
    ctx.lineWidth = px(isSel ? 3 : rel ? 2.5 : 1.2);
    for (const q of parts) { rr(q.x, q.y, q.w, q.h, 8 * n.s); ctx.fill(); ctx.stroke(); }
    // name tag (drawn later in screen space). A container whose first child starts right below it yields to the child's tag.
    const closeChild = symIsContainer(s) && fileSyms[s.f].some((c) => c.p === s.i && (c.s - s.s) * lh < 24);
    if (!closeChild) symTags.push({ s, r, col, isSel, a: curA });
  }
  // code
  curA = full; ctx.globalAlpha = curA;
  if (lh < (OVERVIEW ? 0.12 : 1.3)) return;
  curA = full * near; drawBody(n, f, lh); curA = full; ctx.globalAlpha = curA;
}
function drawBody(n, f, lh) {
  const y0 = n.ay + n.bodyTop;
  for (let c = 0; c < n.pc; c++) {
    const x = n.ax + n.left + (c * n.colW + GUT) * n.s, top = c * n.ph;
    if (x > vis.x1 || x + n.cols * CW * n.s < vis.x0) continue;
    const first = top + Math.max(0, Math.floor((vis.y0 - y0) / (LH * n.s)));
    const last = Math.min(f.n - 1, top + n.ph - 1, top + Math.ceil((vis.y1 - y0) / (LH * n.s)));
    if (last < first) continue;
    ctx.save(); ctx.translate(x, y0 - top * LH * n.s); ctx.scale(n.s, n.s);
    drawCode(f, first, last, lh, n.cols);
    ctx.restore();
  }
}
// lines first..last of a file, at natural size with line 0 at the origin; `clip` characters wide
function drawCode(f, first, last, lh, clip) {
  if (lh < 4.5) { // "texture" level: thin bars suggesting code shape
    ctx.globalAlpha = (1 - clamp((lh - 3) / 1.5, 0, 1) * 0.8) * curA;
    ctx.fillStyle = 'rgba(160,175,200,0.35)';
    ctx.beginPath();
    const step = Math.max(1, Math.floor((OVERVIEW ? 2.2 : 1.5) / lh));
    for (let i = first; i <= last; i += step) {
      const line = f.lines[i], len = Math.min(clip, line.length);
      if (!len) continue;
      const lead = Math.min(clip, line.length - line.trimStart().length);
      ctx.rect(lead * CW, i * LH + LH * 0.2, Math.max(1, (len - lead) * CW), LH * (OVERVIEW ? Math.max(0.55, 0.7 / lh) : 0.55));
    }
    ctx.fill(); ctx.globalAlpha = curA;
  }
  if (lh >= 3) {
    let toks = tokCache.get(f); if (!toks) { toks = tokenize(f); tokCache.set(f, toks); }
    ctx.globalAlpha = clamp((lh - 3) / 3, 0, 1) * curA;
    ctx.font = `${FS}px ${MONO}`; ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
    for (let i = first; i <= last; i++) {
      const line = f.lines[i]; if (!line) continue;
      const by = (i + 1) * LH - 6, t = toks[i], end = Math.min(line.length, clip);
      let p = 0;
      for (let k = 0; k < t.length && t[k] < clip; k += 3) {
        if (t[k] > p) { ctx.fillStyle = COL[0]; ctx.fillText(line.slice(p, t[k]), p * CW, by); }
        const to = Math.min(t[k + 1], clip);
        ctx.fillStyle = COL[t[k + 2]]; ctx.fillText(line.slice(t[k], to), t[k] * CW, by); p = to;
      }
      if (p < end) { ctx.fillStyle = COL[0]; ctx.fillText(line.slice(p, end), p * CW, by); }
      if (line.length > clip) { ctx.fillStyle = COL[4]; ctx.fillText('…', clip * CW, by); }
    }
    if (lh >= 6) {
      ctx.fillStyle = '#8190a3'; ctx.textAlign = 'right';
      for (let i = first; i <= last; i++) ctx.fillText(String(i + 1), -CW * 1.5, (i + 1) * LH - 6);
      ctx.textAlign = 'left';
    }
    ctx.globalAlpha = curA;
  }
}

// ---- spotlight on the selected symbol: dim the rest, point from the exact call line to the called function's signature
const siteLines = (a, b) => edgeSites.get(a + '>' + b) || [];
const lineBand = (fn, line) => spanRects(fn, line, line, 4)[0];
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
  // past a handful, links to the same closed folder or unreadable file become one line with a count
  const bundles = new Map();
  if (rels.length > FEW_CALLERS) {
    const selected = fileNodes[s.f];
    rels = rels.filter((rl) => {
      const file = fileNodes[rl.other.f];
      if (file === selected) return true;
      const node = file.anc.concat(file).find((n) => !selected.anc.includes(n) && (n === file || openness(n) < 0.5));
      if (node === file && LH * file.s * z >= READABLE) return true;
      const key = rl.dir + node.path, b = bundles.get(key);
      if (b) b.n++; else bundles.set(key, { node, dir: rl.dir, col: rl.col, n: 1 });
      return false;
    });
  }
  const hidden = Math.max(0, rels.length - MAX_REL); rels = rels.slice(0, MAX_REL);
  const many = rels.length > 10, named = rels.length <= FEW_CALLERS && !bundles.size;

  // 1. spotlight: dim everything except the selected symbol, its related symbols and the lines where calls happen
  const own = symRects(s), box = (q) => [q.x, q.y, q.w, q.h];
  const holes = own.map(box);
  for (const rl of rels) {
    if (rl.other.k === 'module' && rl.dir === 'in') for (const ln of rl.sites) holes.push(box(lineBand(fileNodes[rl.caller.f], ln))); // top-level code: just the call lines
    else holes.push(...symRects(rl.other).map(box));
  }
  for (const b of bundles.values()) holes.push(box(nodeRect(b.node)));
  const start = trail && trail.origin !== s.i && S[trail.origin];
  if (start) holes.push(...symRects(start).map(box));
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
      for (const q of symRects(rl.other)) { rr(q.x, q.y, q.w, q.h, 8); ctx.fill(); ctx.stroke(); }
    }
    for (const ln of rl.sites) {
      const b = lineBand(fileNodes[rl.caller.f], ln);
      ctx.fillStyle = rl.col + '30'; ctx.fillRect(b.x, b.y, b.w, b.h);
      ctx.fillStyle = rl.col; ctx.fillRect(b.x, b.y, px(4), b.h);
    }
  }
  // 3. the selected symbol: glow + pulse
  ctx.save();
  ctx.shadowColor = col; ctx.strokeStyle = col; ctx.lineWidth = px(3.5);
  for (const q of own) {
    ctx.shadowBlur = 0; ctx.fillStyle = col + '1f'; rr(q.x, q.y, q.w, q.h, 8); ctx.fill();
    ctx.shadowBlur = 26 * dpr; ctx.stroke(); ctx.stroke();
  }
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
    const from = spanRects(fnC, rl.sites[0], rl.sites[0], 0)[0], into = spanRects(fnT, tgt.s, tgt.s, 0)[0];
    const ey = tr.y + Math.min((LH * fnT.s) / 2, tr.h / 2), cC = from.x + from.w / 2, cT = into.x + into.w / 2;
    const bracket = Math.abs(cT - cC) < 0.6 * Math.max(from.w, into.w);
    const dirX = bracket ? 1 : cT > cC ? 1 : -1;
    const ex = bracket ? tr.x + tr.w : dirX > 0 ? tr.x : tr.x + tr.w;
    const sites = rl.sites.slice(0, many ? 1 : 3);
    for (const ln of sites) {
      const at = spanRects(fnC, ln, ln, 0)[0], sx = dirX > 0 ? at.x + at.w : at.x, sy = lineXY(fnC, ln).y + (LH * fnC.s) / 2;
      const d = bracket ? 54 / z + 0.1 * Math.abs(ey - sy) : Math.max(70 / z, 0.42 * Math.abs(ex - sx));
      const p1x = sx + dirX * d, p2x = bracket ? ex + d : ex - dirX * d;
      ctx.globalAlpha = alpha * (peek && rl.other.i !== peek.sym ? 0.25 : 1);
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
    callPts.push({ rl, x: rl.dir === 'out' ? tr.x + tr.w / 2 : dirX > 0 ? from.x + from.w : from.x, y: rl.dir === 'out' ? ey : lineXY(fnC, rl.sites[0]).y });
    // name tag on the far end so you can read where each arrow goes
    const label = rl.other.k === 'module' ? fileLabel(rl.other) + ' (top level)' : rl.other.n;
    if (!named && hover?.sym !== rl.other && peek?.sym !== rl.other.i) continue;
    if (rl.dir === 'out') pill(label, tr.x + px(6), tr.y - px(8), px(12), rl.col);
    else if (rl.other.k === 'module') { const b = lineBand(fnC, rl.sites[0]); pill(label, b.x + px(10), b.y - px(6), px(12), rl.col); }
    else pill(label, rl.ro.x + px(6), rl.ro.y - px(8), px(12), rl.col);
  }
  ctx.lineCap = 'butt';
  for (const b of bundles.values()) {
    const rb = nodeRect(b.node), [x1, y1] = rectEdge(r, rb.x + rb.w / 2, rb.y + rb.h / 2), [x2, y2] = rectEdge(rb, r.x + r.w / 2, r.y + r.h / 2);
    const width = 1.5 + Math.min(6, Math.log2(b.n) * 1.4);
    if (b.dir === 'out') curve(x1, y1, x2, y2, b.col, px(width), px(9 + width), 0.1); else curve(x2, y2, x1, y1, b.col, px(width), px(9 + width), 0.1);
    ctx.strokeStyle = b.col; ctx.lineWidth = px(1.5); rr(rb.x, rb.y, rb.w, rb.h, px(5)); ctx.stroke();
    pill(String(b.n), x2 - px(8), y2 - px(10), px(12), b.col);
  }

  if (start) { // where you started, still marked
    const q = symRect(start);
    ctx.save(); ctx.strokeStyle = '#e6ebf2'; ctx.lineWidth = px(2); ctx.setLineDash([px(10), px(7)]); rr(q.x - px(6), q.y - px(6), q.w + px(12), q.h + px(12), 12); ctx.stroke(); ctx.restore();
    pill('start: ' + start.n, q.x + px(6), q.y - px(14), px(12), '#e6ebf2');
  }
  // 5. screen-space extras: title chip above the selection, and edge chips for related code that is off-screen
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.font = `700 13px ${MONO}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  const title = `${s.k === 'module' ? '(top level)' : s.n}`, tw = ctx.measureText(title).width;
  const tx0 = r.x * z + view.tx, ty0 = Math.max(r.y * z + view.ty - 32, 8);
  if (tx0 < W && tx0 + tw + 30 > 0 && r.y * z + view.ty + r.h * z > 8) {
    ctx.fillStyle = col; rr(tx0, ty0, tw + 24, 26, 7); ctx.fill();
    ctx.fillStyle = '#06080d'; ctx.fillText('▶', tx0 + 7, ty0 + 13.5); ctx.fillText(title, tx0 + 20, ty0 + 13.5);
  }
  const L = leftInset() + 14, T = 14, R = W - rightInset() - 14, B = H - 40, cx = (L + R) / 2, cy = (T + B) / 2;
  const placed = []; let shown = 0, more = 0;
  ctx.font = `600 12px ${SANS}`;
  for (const { rl, x, y } of callPts) {
    const px_ = x * z + view.tx, py_ = y * z + view.ty;
    if (px_ >= L && px_ <= R && py_ >= T && py_ <= B) continue;
    if (shown >= OFF_CHIPS) { more++; continue; }
    shown++;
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
  if (more) { ctx.fillStyle = '#aab6c9'; ctx.fillText(`+${more} more off screen, listed in the panel`, L, B - 8); }
  ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * view.tx, dpr * view.ty);
}

// A small card with the other end of the link the pointer is on in the panel: the calling lines, or the callee's start.
function drawPeek() {
  const s = S[sel.i], p = S[peek.sym], f = G.files[p.f], call = peek.rel === 'in';
  const at = call ? (siteLines(p.i, s.i)[0] ?? p.s) : p.s, from = Math.max(0, at - (call ? 3 : 0)), rows = [];
  for (let l = from; l < f.lines.length && rows.length < 7; l++) rows.push(l);
  const col = call ? C_IN : C_OUT, x = leftInset() + 16, w = Math.min(640, availW() - 32);
  if (w < 200) return;
  const lh = 17, h = 30 + rows.length * lh + 8, y = H - 28 - 14 - h;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0b0e14f5'; ctx.strokeStyle = col; ctx.lineWidth = 1.5; rr(x, y, w, h, 8); ctx.fill(); ctx.stroke();
  ctx.save(); ctx.beginPath(); ctx.rect(x + 1, y + 1, w - 2, h - 2); ctx.clip();
  ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  const head = (call ? 'called by ' : 'calls ') + (p.k === 'module' ? '(top level)' : p.n);
  ctx.font = `700 12px ${MONO}`; ctx.fillStyle = col; ctx.fillText(head, x + 12, y + 15);
  const hw = ctx.measureText(head).width;
  ctx.font = `400 11.5px ${SANS}`; ctx.fillStyle = '#8190a3'; ctx.fillText(`${f.p}:${at + 1}`, x + 24 + hw, y + 15);
  ctx.font = `12px ${MONO}`;
  rows.forEach((l, i) => {
    const ry = y + 30 + i * lh;
    if (l === at && call) { ctx.fillStyle = col + '33'; ctx.fillRect(x + 1, ry, w - 2, lh); }
    ctx.fillStyle = '#566275'; ctx.fillText(String(l + 1).padStart(4), x + 8, ry + lh / 2);
    ctx.fillStyle = '#c9d4e6'; ctx.fillText(f.lines[l].replace(/\t/g, '  ').slice(0, 140), x + 52, ry + lh / 2);
  });
  ctx.restore();
  ctx.setTransform(dpr * view.z, 0, 0, dpr * view.z, dpr * view.tx, dpr * view.ty);
}

// Call / import connections for the current selection, drawn above everything.
function drawSelection() {
  if (!sel) return;
  const z = view.z;
  if (sel.kind === 'ref') drawRefSelection();
  else if (sel.kind === 'sym') {
    drawSymSelection();
    if (peek) drawPeek();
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
  if (OVERVIEW && focusDir === root && !sel && !flowMarks && !hoverLines()) drawLinks(root);
  drawHover();
  drawLabels();
  const hw = hoverWord && fileNodes[hoverWord.fi];
  if (hw && hw.vis && LH * hw.s * z >= 6) { // underline the name that a click would inspect
    const at = lineXY(hw, hoverWord.line);
    ctx.fillStyle = '#e6ebf2';
    ctx.fillRect(at.x + hoverWord.col * CW * hw.s, at.y + (LH - 3) * hw.s, hoverWord.len * CW * hw.s, px(1.5));
  }
  drawSelection();
  if (flowMarks) drawFlow();
  updateCrumbs();
}
function loop() { if (tween) stepTween(); if (anim) stepAnim(); if (sel && sel.kind === 'sym' && performance.now() - selT0 < 1000) dirty = true; if (dirty) frame(); requestAnimationFrame(loop); }

// ---------------------------------------------------------------- camera
function resize() {
  const oldW = W, oldH = H, fitted = root?.shown && sameView(view, homeView());
  dpr = window.devicePixelRatio || 1; W = innerWidth; H = innerHeight;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); dirty = true;
  if (fitted) Object.assign(view, homeView());
  else if (oldW) { view.tx += (W - oldW) / 2; view.ty += (H - oldH) / 2; }
}
const sameView = (a, b) => Math.abs(a.z - b.z) < b.z * 0.01 && Math.abs(a.tx - b.tx) < 3 && Math.abs(a.ty - b.ty) < 3;
addEventListener('resize', resize);
let explorerOpen = true;
let view_ = localStorage.getItem('codemap.view') || 'files';
// rail plus one side panel: the details take the explorer's or search's place, and sit on the right only beside the
// chat. A narrow window shows them as a sheet at the bottom (see style.css).
const narrow = () => innerWidth <= 800;
const panelRight = () => view_ === 'chat' && explorerOpen;
const PANEL_W = 340;
const exPanelWidth = () => (narrow() ? 240 : view_ === 'chat' ? Math.min(440, Math.round(innerWidth * 0.42)) : 280);
const leftInset = () => 48 + (panelOpen && !panelRight() && !narrow() ? PANEL_W : explorerOpen ? exPanelWidth() : 0);
const rightInset = () => (panelOpen && panelRight() && !narrow() ? PANEL_W : 0);
const availW = () => W - leftInset() - rightInset();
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

// After the user moves the map, something must stay on screen: if no file or closed folder is in view, bring the
// nearest one back to the edge of it, by the shortest way. A drag is never fought: it is only checked on release
// (`released`), and then only when nothing at all is left on screen.
function keepInView(released = false) {
  if (!root.vis || anim) return;
  // the middle of the window: a file or closed folder must fill a good part of it, or reach well into it
  const aw = availW(), x0 = leftInset() + aw * 0.3, x1 = leftInset() + aw * 0.7, y0 = H * 0.3, y1 = H * 0.7, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  let best = null;
  (function walk(n) {
    if (!n.vis || best?.dist === 0) return;
    if (n.type === 'dir' && openness(n) > 0.5) { n.children.forEach(walk); return; }
    const l = n.ax * view.z + view.tx, t = n.ay * view.z + view.ty, w = n.w * view.z, h = n.h * view.z;
    const ox = Math.min(l + w, x1) - Math.max(l, x0), oy = Math.min(t + h, y1) - Math.max(t, y0);
    const seen = released && Math.min(l + w, leftInset() + aw) - Math.max(l, leftInset()) >= Math.min(w, 40) && Math.min(t + h, H) - Math.max(t, 0) >= Math.min(h, 40);
    const rx = 0.5 * Math.min(w, x1 - x0), ry = 0.5 * Math.min(h, y1 - y0); // how much of it must be in the middle
    if (seen || (ox >= rx && oy >= ry)) { best = { dist: 0 }; return; }
    // otherwise: the one that needs the smallest move
    const dx = clamp(l, x0 + rx - w, x1 - rx) - l, dy = clamp(t, y0 + ry - h, y1 - ry) - t, far = Math.hypot(dx, dy);
    if (!best || far < best.far) best = { dist: 1, far, dx, dy };
  })(root);
  if (!best?.dist) return;
  if (released) flyTo({ z: view.z, tx: view.tx + best.dx, ty: view.ty + best.dy }, 300);
  else { view.tx += best.dx; view.ty += best.dy; }
}

// ---------------------------------------------------------------- picking
function pick(wx, wy, any = false) {
  const chain = [];
  let n = root;
  if ((!any && !root.vis) || !(wx >= n.ax && wx <= n.ax + n.w && wy >= n.ay && wy <= n.ay + n.h)) return { chain, node: null, sym: null };
  chain.push(n);
  for (;;) {
    const c = n.children && (any || openness(n) > 0.5) && n.children.find((k) => (any || k.vis) && wx >= k.ax && wx <= k.ax + k.w && wy >= k.ay && wy <= k.ay + k.h);
    if (!c) break; chain.push(c); n = c;
  }
  let sym = null;
  if (n.type === 'file' && (!OVERVIEW || LH * n.s * view.z >= READABLE)) {
    let best = Infinity;
    for (const s of fileSyms[n.fi]) {
      if (s.k === 'module') continue;
      const size = s.e - s.s;
      if (size < best && symRects(s).some((r) => within(r, wx, wy))) { best = size; sym = s; }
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

function select(next, { fly = false, push = true, keepTrail = false } = {}) {
  if (!keepTrail) trail = null;
  peek = null;
  if (push && sel) { history.push({ sel, view: { ...view } }); if (history.length > 50) history.shift(); }
  sel = next; renderPanel(); announce(); dirty = true;
  selT0 = performance.now();
  if (sel && sel.kind === 'sym') loadCalls(sel.i);
  if (fly && sel) {
    if (sel.kind === 'sym') {
      const s = S[sel.i], alone = fitRect(bounds(symRects(s)), { pad: 1.5, maxZ: 2.2 / fileNodes[s.f].s });
      // on a trail, keep the start in view when both still fit at a size worth reading
      const o = trail && trail.origin !== s.i && S[trail.origin], both = o && fitRect(bounds([...symRects(s), ...symRects(o)]), { pad: 1.3, maxZ: 2.2 / fileNodes[s.f].s });
      flyTo(both && both.z >= alone.z * 0.4 ? both : alone);
    }
    else flyTo(fitRect(nodeRect(sel.n), { pad: 1.15, maxZ: 2.2 }));
  }
}
const trailOrder = (s, rel) => [...(rel === 'in' ? s.callers : s.callees).keys()].filter((j) => j !== s.i && symVis(j)).sort((a, b) => (S[a].f - S[b].f) || (S[a].s - S[b].s));
function walkTo(j, rel) { // from the selected function to one of its callers or callees
  const from = sel.i, list = trailOrder(S[from], rel);
  const mine = trail && trail.list[trail.idx] === from;
  trail = mine && trail.rel === rel && trail.list.includes(j) ? trail : { origin: from, rel, list, idx: 0 };
  trail.idx = Math.max(0, trail.list.indexOf(j));
  select({ kind: 'sym', i: j }, { fly: true, keepTrail: true, push: !mine });
}
function stepTrail(by) {
  trail.idx = (trail.idx + by + trail.list.length) % trail.list.length;
  select({ kind: 'sym', i: trail.list[trail.idx] }, { fly: true, keepTrail: true, push: false });
}
function backToOrigin() {
  const o = trail.origin; let k = history.length - 1;
  while (k >= 0 && !(history[k].sel.kind === 'sym' && history[k].sel.i === o)) k--;
  trail = null; peek = null;
  if (k < 0) { select({ kind: 'sym', i: o }, { fly: true, push: false }); return; }
  const h = history[k]; history.length = k;
  sel = h.sel; selT0 = performance.now(); renderPanel(); announce(); dirty = true; flyTo(h.view);
}
const dropTrail = () => { if (trail && !(sel?.kind === 'sym' && trail.list[trail.idx] === sel.i)) trail = null; };
// `want`: there is something to show. A hidden panel stays hidden until you bring it back.
function setPanelOpen(want) {
  const v = want && !panelHidden;
  $('#showright').hidden = !(want && panelHidden);
  panel.classList.toggle('right', panelRight());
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

// The places that call a symbol. A few show their calling lines; many are grouped by folder, one line each, and the
// calling line shows when pointed at.
const FEW_CALLERS = 4;
const OFF_CHIPS = 6; // most labels at the screen edge for links that end off screen
function callerGroups(s) {
  const rows = [...s.callers].filter(([j]) => j !== s.i && symVis(j)).sort((a, b) => (S[a[0]].f - S[b[0]].f) || (S[a[0]].s - S[b[0]].s));
  const word = new RegExp(`(?<![\\w$])${s.n.replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
  const one = ([j]) => {
    const o = S[j], f = G.files[o.f];
    const how = edgeHow.get(j + '>' + s.i) === 'name' ? '<em class="maybe" title="Called by its name, as cloud functions are">by name</em>' : edgeHow.has(j + '>' + s.i) ? '<em class="maybe" title="One of several possible targets">possible</em>' : '';
    const sites = [...new Set(siteLines(j, s.i))].sort((a, b) => a - b).map((l) => {
      const marks = [...(f.lines[l] ?? '').matchAll(word)].map((m) => [m.index, s.n.length]);
      return rowHtml(`data-at="${o.f}:${l}:${marks[0]?.[0] ?? 0}"`, l + 1, lineHtml(f, l, marks));
    }).join('');
    return { j, f, name: o.k === 'module' ? 'top level' : o.n, how, sites };
  };
  const all = rows.map(one);
  if (all.length <= FEW_CALLERS) return all.map((c) => group(`<button class="who" data-sym="${c.j}" data-rel="in">${esc(c.name)}</button>${c.how}`, baseName(c.f.p), c.sites)).join('');
  const folders = new Map();
  for (const c of all) { const dir = c.f.p.slice(0, c.f.p.lastIndexOf('/')) || '.'; if (!folders.has(dir)) folders.set(dir, []); folders.get(dir).push(c); }
  return [...folders].sort((a, b) => b[1].length - a[1].length).map(([dir, list]) =>
    `<details class="folder"${folders.size === 1 ? ' open' : ''}><summary><span title="${esc(dir)}">${esc(dir)}/</span><b>${list.length}</b></summary>${list.map((c) =>
      `<div class="caller"><button class="who" data-sym="${c.j}" data-rel="in"><span>${esc(c.name)}</span><em>${esc(baseName(c.f.p))}</em></button>${c.how}<div class="sites">${c.sites}</div></div>`).join('')}</details>`).join('');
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
    `<button class="chip" ${u.sym === undefined ? `data-at="${u.at}"` : `data-sym="${u.sym}" data-rel="out" style="color:${KIND_COLOR[S[u.sym].k]}"`}>${esc(name)}${u.n > 1 ? `<i>×${u.n}</i>` : ''}</button>`).join('')}</div></div>`).join('');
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
  // on the left the details take the side panel's place, so they say what they cover
  let html = panelRight() || !explorerOpen ? '' : `<button class="return" data-close>‹ ${view_ === 'search' ? 'Search' : view_ === 'files' ? 'Explorer' : 'Close'}</button>`;
  dropTrail();
  if (trail && sel.kind === 'sym') {
    const o = S[trail.origin];
    html += `<div class="trail"><button data-trail="back" title="Back to where you started (Esc)">↩ ${esc(o.n)}</button><span>${trail.rel === 'in' ? 'caller' : 'callee'} ${trail.idx + 1} of ${trail.list.length}</span>${trail.list.length > 1 ? '<button data-trail="prev" aria-label="Previous" title="Previous">‹</button><button data-trail="next" aria-label="Next" title="Next">›</button>' : ''}</div>`;
  }
  if (sel.kind === 'ref') html += refHtml(nav);
  else if (sel.kind === 'sym') {
    const s = S[sel.i], f = G.files[s.f];
    const pend = G.lazy && !['done', 'error'].includes(liveState.get(sel.i));
    const used = [...s.callers.keys()].filter((j) => j !== s.i && symVis(j)).length;
    const asking = '<div class="empty">looking up calls…</div>';
    html += headHtml(s.k === 'module' ? '(top level)' : s.n, s.x ? `${s.k} · exported` : s.k, nav)
      + `<div class="sub"><a href="${editorLink(f.p, s.s + 1)}" title="Open in editor">${esc(f.p)}:${s.s + 1}</a></div>` + liveLine(sel.i)
      + stopsCard(s)
      + card('Used in', pend ? asking : callerGroups(s) || '<div class="empty">No callers found. It may still be called by name or by a framework.</div>', { count: pend ? '' : used, color: C_IN })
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
const peekOf = (e) => { const t = e.target.closest?.('[data-rel]'); return t && sel?.kind === 'sym' ? { sym: +t.dataset.sym, rel: t.dataset.rel } : null; };
const setPeek = (v) => { if (v?.sym !== peek?.sym) { peek = v; dirty = true; } };
panel.addEventListener('mouseover', (e) => setPeek(peekOf(e)));
panel.addEventListener('focusin', (e) => setPeek(peekOf(e)));
panel.addEventListener('mouseleave', () => setPeek(null));
panel.addEventListener('focusout', () => setPeek(null));
panel.addEventListener('click', (e) => {
  const t = e.target.closest('[data-sym],[data-file],[data-node],[data-back],[data-close],[data-at],[data-trail]');
  if (!t) return;
  if (t.dataset.trail) { if (t.dataset.trail === 'back') backToOrigin(); else stepTrail(t.dataset.trail === 'next' ? 1 : -1); return; }
  if (t.dataset.rel && sel?.kind === 'sym') { walkTo(+t.dataset.sym, t.dataset.rel); return; }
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
  if (!node || node.type !== 'file' || LH * node.s * view.z < 6) return null;
  const x = (wx - node.ax - node.left) / node.s, c = clamp(Math.floor(x / node.colW), 0, node.pc - 1);
  const row = Math.floor((wy - node.ay - node.bodyTop) / (LH * node.s));
  if (row < 0 || row >= node.ph) return null;
  const line = c * node.ph + row, col = Math.floor((x - c * node.colW - GUT) / CW);
  const text = node.f.lines[line];
  if (text === undefined || col < 0 || col >= Math.min(text.length, node.cols)) return null;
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
  const at = lineXY(n, line), x = n.tax + (at.x - n.ax) + (Math.max(0, col - 40) * CW - GUT) * n.s;
  flyTo(fitRect({ x: Math.max(n.tax, x), y: n.tay + (at.y - n.ay) - 7 * LH * n.s, w: Math.min(n.tw, 84 * CW * n.s), h: 15 * LH * n.s }, { pad: 1.05, maxZ: 1.6 / n.s }));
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
    if (!n.vis || col >= n.cols) return;
    const at = lineXY(n, line), x = at.x + col * CW * n.s, y = at.y;
    const w = Math.max(len * CW * n.s, px(6)), h = Math.max(LH * n.s, px(4));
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
  if (!n?.vis) return null;
  const r = spanRects(n, s.from, s.to, PAD)[0];
  return { ...r, h: Math.max(r.h, px(5)) };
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
  const lines = Math.max(s.to - s.from + 9, 16), r = spanRects(n, s.from, s.to, 0)[0];
  const x = n.tax + (r.x - n.ax), y = n.tay + (r.y - n.ay) + r.h / 2 - (lines / 2) * LH * n.s;
  flyTo(fitRect({ x, y, w: Math.min(n.tw, 80 * CW * n.s), h: lines * LH * n.s }, { pad: 1.05, maxZ: 1.6 / n.s }));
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
  if (p.node?.type === 'file' && LH * p.node.s * view.z >= 6) tip.hidden = true; // reading code: no box in the way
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
  if (wasDrag) { keepInView(true); return; }
  const hit = tagAt(e.clientX, e.clientY);
  if (hit) { if (hit.go) flyTo(fitRect(nodeRect(hit.go), { pad: 1.1, maxZ: 2.2 })); else setChecked(hit.n, false); return; }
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
  const target = p.sym ? bounds(symRects(p.sym)) : nodeRect(p.node);
  flyTo(fitRect(target, { pad: 1.2, maxZ: 2.4 / (p.node.s || 1) }));
});
cv.addEventListener('wheel', (e) => {
  e.preventDefault(); tween = null; if (anim) anim.anchor = null;
  const dy = e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY;
  const f = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0016));
  const nz = clamp(view.z * f, minZ, 60), r = nz / view.z;
  view.tx = e.clientX - (e.clientX - view.tx) * r; view.ty = e.clientY - (e.clientY - view.ty) * r; view.z = nz;
  keepInView(); dirty = true;
}, { passive: false });

// ---------------------------------------------------------------- search
const q = $('#q'), results = $('#results'); let hits = [], hitIdx = 0;
function search(text) {
  text = text.trim().toLowerCase();
  if (!text) { startHere(); return; }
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
  results.innerHTML = hits.map(hitHtml).join('') || '<div class="res" role="option" aria-disabled="true"><span style="color:var(--dim)">no matches</span></div>';
  showResults();
}
const hitHtml = (h, i) => `<div class="res ${i ? '' : 'on'}" role="option" id="opt${i}" aria-selected="${!i}" data-i="${i}">${h.sym
  ? `<span style="color:${KIND_COLOR[h.sym.k]};font-family:var(--mono)">${esc(h.sym.n)}</span><span class="chip">${h.note || h.sym.k}</span><span class="p">${esc(fileLabel(h.sym))}</span>`
  : `<span style="font-family:var(--mono)">${esc(h.file.name)}</span><span class="chip">file</span><span class="p">${esc(h.file.path)}</span>`}</div>`;
function showResults() { results.hidden = false; q.setAttribute('aria-expanded', 'true'); q.setAttribute('aria-activedescendant', hits.length ? 'opt0' : ''); }
// the files the program starts in, and the functions most others lean on
function startHere() {
  const starts = startFiles(root, (fi) => importsOut[fi].length && !importsIn[fi].length, 4).map((n) => ({ file: n }));
  const used = S.filter((s) => (s.k === 'function' || s.k === 'method') && symVis(s.i) && s.callers.size > 2)
    .sort((a, b) => b.callers.size - a.callers.size).slice(0, 8).map((s) => ({ sym: s, note: `used in ${s.callers.size}` }));
  hits = [...starts, ...used]; hitIdx = 0;
  const html = hits.map(hitHtml);
  results.innerHTML = (starts.length ? '<div class="group">Starts at</div>' + html.slice(0, starts.length).join('') : '')
    + (used.length ? '<div class="group">Most used</div>' + html.slice(starts.length).join('') : '');
  showResults();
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
    results.querySelectorAll('.res').forEach((c, i) => { c.classList.toggle('on', i === hitIdx); c.setAttribute('aria-selected', i === hitIdx); });
    q.setAttribute('aria-activedescendant', 'opt' + hitIdx);
  } else if (e.key === 'Escape') q.blur();
});
results.addEventListener('mousedown', (e) => { const t = e.target.closest('.res[data-i]'); if (t) chooseHit(+t.dataset.i); });

function zoomBy(f) { const nz = clamp(view.z * f, minZ, 60), cx = cxView(), cy = H / 2, r = nz / view.z; view.tx = cx - (cx - view.tx) * r; view.ty = cy - (cy - view.ty) * r; view.z = nz; tween = null; keepInView(); dirty = true; }
cv.addEventListener('keydown', (e) => {
  const step = 80;
  const k = e.key;
  if (k === 'ArrowLeft' && !e.altKey) view.tx += step; else if (k === 'ArrowRight') view.tx -= step;
  else if (k === 'ArrowUp') view.ty += step; else if (k === 'ArrowDown') view.ty -= step;
  else if (k === '+' || k === '=') zoomBy(1.3); else if (k === '-' || k === '_') zoomBy(1 / 1.3);
  else if (k === 'Enter') openMiddle();
  else return;
  e.preventDefault(); if (k !== 'Enter') { tween = null; keepInView(); } dirty = true;
});
// the function or file in the middle of the screen, or the folder there opened up
function openMiddle() {
  const p = pick(...toWorld(cxView(), H / 2));
  if (p.sym) select({ kind: 'sym', i: p.sym.i }, { fly: true });
  else if (p.node?.type === 'file') select({ kind: 'file', n: p.node }, { fly: true });
  else if (p.node) flyTo(fitRect(nodeRect(p.node), { pad: 1.05, maxZ: 2.2 }));
}
addEventListener('keydown', (e) => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName) || e.ctrlKey || e.metaKey) return;
  if (e.key === 'e') toggleExplorer();
  else if (e.key === 'a') { e.preventDefault(); showView('chat'); chat.focus(); }
  else if (e.key === ']') hidePanel(!panelHidden);
  else if (e.key === 'r' && !e.ctrlKey && !e.metaKey && !e.altKey) refresh();
  else if (e.key === '/') { e.preventDefault(); showView('search'); q.focus(); q.select(); }
  else if (e.key === '0') goHome();
  else if (e.key === 'Escape') { if (trail) { backToOrigin(); return; } history = []; select(null, { push: false }); clearFlow(); chat.forget(); }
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
  const held = compiled.filter((f) => !f.checked).length;
  $('#excompiled').hidden = !held;
  $('#excompiled').textContent = `${held} compiled file${held === 1 ? '' : 's'} hidden · show`;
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
    if (sel) select(null);
    flyTo(fitRect({ x: n.tax, y: n.tay, w: n.tw, h: n.th }, { pad: 1.15, maxZ: 2.2 }));
  }
});
$('#excompiled').onclick = () => { for (const f of compiled) f.checked = true; syncExplorer(); relayout(); };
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
function showView(name, open = true, keep = true) {
  if (open && sel && name !== 'chat' && !(view_ === 'chat')) { history = []; select(null, { push: false }); }
  view_ = name; explorerOpen = open; exPanel.hidden = !open; exPanel.classList.toggle('wide', name === 'chat'); dirty = true;
  for (const b of document.querySelectorAll('[data-view]')) b.setAttribute('aria-pressed', open && b.dataset.view === name);
  for (const p of document.querySelectorAll('[data-pane]')) p.hidden = p.dataset.pane !== name;
  if (sel) renderPanel(true);
  if (name === 'search' && !q.value) search('');
  if (name === 'settings') $('#setdetails').checked = !panelHidden;
  if (keep) { localStorage.setItem('codemap.view', name); localStorage.setItem('codemap.hideSidebar', open ? '0' : '1'); }
}
// picking the view that is already open closes the panel
const toggleView = (name) => showView(name, (sel && !panelRight()) || !(explorerOpen && view_ === name));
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
const compiled = compiledFiles();
if (place) { const hidden = new Set(place.hidden); for (const file of G.files) file.checked = !hidden.has(file.p); }
else for (const file of compiled) file.checked = false;
relayout({ first: true });
buildExplorer(); syncExplorer();
showView(view_, innerWidth > 700 && localStorage.getItem('codemap.hideSidebar') !== '1', innerWidth > 700);
resize();
Object.assign(view, homeView());
minZ = view.z * 0.5;
if (place) returnTo(place);
window.__codeglobe = { view, S, G, root, select, relayout, setChecked, get anim() { return anim; }, get tagHits() { return tagHits; }, flyTo, fitRect, symRect, fileNodes, get sel() { return sel; } }; // handy for debugging
requestAnimationFrame(loop);
