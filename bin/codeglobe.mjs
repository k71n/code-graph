#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze } from '../src/analyze.mjs';
import { SERVERS, serverById, locate } from '../src/servers.mjs';
import { handleAi } from '../src/ai/index.mjs';

const args = process.argv.slice(2);
const flag = (name, def) => { const i = args.indexOf(name); if (i < 0) return def; const v = args[i + 1]; args.splice(i, 2); return v; };
const port = Number(flag('--port', 4747));
const jsonOut = flag('--json', null);
const eager = args.includes('--eager'); if (eager) args.splice(args.indexOf('--eager'), 1);
const target = args.find((a) => !a.startsWith('-'));
if (args.includes('-h') || args.includes('--help')) {
  console.log('usage: codeglobe [folder] [--port 4747] [--json graph.json] [--eager]\n\nAnalyzes a project with a real language server and serves an explorable map.\nWithout a folder, pick one in the browser.');
  process.exit(0);
}

const log = (m) => console.error(`[codeglobe] ${m}`);
const MAX_FILES = 10_000; // stops a stray pick of / or your home folder from running forever
const expand = (p) => path.resolve(p.replace(/^~(?=$|\/)/, os.homedir()));
// what a person can act on, instead of the system's own words
const plain = (e) => (e.code === 'ENOENT' ? `Folder not found: ${e.path}` : e.code === 'EACCES' || e.code === 'EPERM' ? `No permission to open: ${e.path}` : e.message);
let current = null; // { graph, body, query, close, gen }
let gen = 0;
const job = { loading: null, message: '', error: null };
const disabled = new Set(); // language servers stopped by hand

// Analyze a folder and swap it in. On failure the previous map stays.
async function load(dir, opts = {}) {
  Object.assign(job, { loading: dir, message: 'scanning…', error: null });
  const t0 = Date.now();
  try {
    await new Promise((r) => setTimeout(r, 50)); // let the HTTP reply leave before the synchronous scan
    const next = await analyze(dir, { eager, disabled, ...opts, log: (m) => { job.message = m; log(m); } });
    const { graph } = next;
    log(`analyzed in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${graph.files.length} files, ${graph.syms.length} symbols, ${graph.imports.length} imports, ${graph.calls.length} call edges`);
    graph.gen = ++gen;
    const body = JSON.stringify(graph);
    if (jsonOut) fs.writeFileSync(jsonOut, body);
    const prev = current;
    current = { ...next, body, gen };
    await prev?.close();
  } catch (e) {
    job.error = String(e.message || e);
    log(job.error);
    throw e;
  } finally { job.loading = null; }
}
if (target) await load(expand(target));

const webDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = async (req, limit = 10_000) => { let s = ''; req.setEncoding('utf8'); for await (const c of req) { s += c; if (s.length > limit) throw new Error('request too large'); } return JSON.parse(s); };
// The server can read any folder, so only answer to our own page: a foreign Host means DNS rebinding.
const hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);

http.createServer(async (req, res) => {
  if (!hosts.has(req.headers.host)) { res.writeHead(403); return res.end('forbidden'); }
  // browsers name the page that sends a POST: only ours may change anything
  if (req.method === 'POST' && req.headers.origin && !hosts.has(req.headers.origin.replace(/^http:\/\//, ''))) { res.writeHead(403); return res.end('forbidden'); }
  const u = new URL(req.url, 'http://x'), url = u.pathname;
  if (await handleAi(req, res, { url, port, project: current, readBody, json })) return;
  if (url === '/api/status') return json(res, 200, { ...job, root: current?.graph.rootAbs ?? null, home: os.homedir() });
  if (url === '/api/servers' && req.method === 'GET') {
    const count = {};
    for (const f of current?.graph.files || []) count[f.lang] = (count[f.lang] || 0) + 1;
    return json(res, 200, SERVERS.map(({ id, name, icon, color, bundled, install }) => ({
      id, name, icon, color, bundled: !!bundled, install: install || '', files: count[id] || 0,
      installed: !!locate(id), running: !!current?.running(id), error: current?.errors[id] || '',
    })));
  }
  if (url === '/api/servers') { // { id, action: 'start' | 'stop' }
    if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) return json(res, 405, { error: 'POST JSON only' });
    try {
      const { id, action } = await readBody(req);
      if (!serverById.has(id) || !['start', 'stop'].includes(action)) return json(res, 400, { error: 'bad request' });
      if (job.loading) return json(res, 409, { error: `busy analyzing ${job.loading}` });
      if (action === 'stop') { disabled.add(id); await current?.stop(id); return json(res, 200, { reload: false }); }
      disabled.delete(id);
      if (!current?.graph.files.some((f) => f.lang === id)) return json(res, 200, { reload: false });
      load(current.graph.rootAbs).catch(() => {}); // re-read the folder so this language gets its symbols
      return json(res, 202, { reload: true });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (url === '/api/browse') {
    try {
      const dir = expand(u.searchParams.get('path') || os.homedir());
      const dirs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map((e) => e.name).sort((a, b) => a.localeCompare(b));
      return json(res, 200, { path: dir, parent: path.dirname(dir) === dir ? null : path.dirname(dir), dirs });
    } catch (e) { return json(res, 400, { error: plain(e) }); }
  }
  if (url === '/api/load') {
    // requiring JSON forces a CORS preflight, so other sites cannot trigger a load
    if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) return json(res, 405, { error: 'POST JSON only' });
    try {
      const { path: p } = await readBody(req);
      if (typeof p !== 'string' || !p) return json(res, 400, { error: 'missing path' });
      if (job.loading) return json(res, 409, { error: `already analyzing ${job.loading}` });
      const dir = expand(p);
      if (!fs.statSync(dir).isDirectory()) return json(res, 400, { error: `not a folder: ${dir}` });
      load(dir, { maxFiles: dir === current?.graph.rootAbs ? Infinity : MAX_FILES }).catch(() => {}); // progress and errors are reported by /api/status
      return json(res, 202, { ok: true });
    } catch (e) { return json(res, 400, { error: plain(e) }); }
  }
  if (url === '/api/inspect') { // hover + definition + references for the identifier at file/line/column
    const [v, fi, line, col] = ['v', 'f', 'l', 'c'].map((k) => Number(u.searchParams.get(k)));
    if (!current || v !== current.gen) return json(res, 409, { error: 'another folder was loaded; reload the page' });
    const file = current.graph.files[fi];
    if (!file || ![line, col].every((n) => Number.isInteger(n) && n >= 0) || line >= file.n) return json(res, 400, { error: 'bad position' });
    try {
      const r = await Promise.race([current.inspect(fi, line, col), new Promise((_, rej) => setTimeout(() => rej(new Error('language server timed out')), 30000))]);
      return json(res, 200, r);
    } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  if (url === '/api/calls') { // live call-hierarchy lookup against the language server
    const id = Number(u.searchParams.get('id'));
    if (!current || Number(u.searchParams.get('v')) !== current.gen) return json(res, 409, { error: 'another folder was loaded; reload the page' });
    if (!Number.isInteger(id) || id < 0 || id >= current.graph.syms.length) return json(res, 400, { error: 'bad symbol id' });
    try {
      const r = await Promise.race([current.query(id), new Promise((_, rej) => setTimeout(() => rej(new Error('language server timed out')), 30000))]);
      return json(res, 200, r);
    } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  if (url === '/graph.json') {
    if (!current) return json(res, 404, { error: 'no folder loaded' });
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(current.body);
  }
  const file = path.join(webDir, url === '/' ? 'home.html' : url === '/map' ? 'index.html' : path.normalize(url).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(webDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}).listen(port, '127.0.0.1', () => console.error(`[codeglobe] open http://localhost:${port}`));

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await current?.close(); process.exit(0); });
