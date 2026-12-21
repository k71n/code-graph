// Turns a folder of source code into a graph: files, symbols, imports, and call edges.
// Symbols come from LSP textDocument/documentSymbol; call edges from LSP call hierarchy.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { LspClient, toUri, fromUri } from './lsp.mjs';
import { serverById, languageOf, locate } from './servers.mjs';
import { terraformLinks } from './terraform.mjs';
import { analyzeCalls } from './facts.mjs';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'coverage', '.turbo', '.cache', '.svn', '.vercel', '__pycache__', '.terraform', 'target', 'vendor', 'venv', 'Pods']);
const MAX_FILE_BYTES = 300_000;

const SK = { Module: 2, Namespace: 3, Class: 5, Method: 6, Property: 7, Field: 8, Constructor: 9, Enum: 10, Interface: 11, Function: 12, Variable: 13, Constant: 14, Object: 19, Struct: 23 };

export function discoverFiles(root, maxFiles = Infinity) {
  const out = [];
  (function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name.startsWith('.') && e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(full); }
      else if (e.isFile() && languageOf(e.name) && !/\.d\.[cm]?ts$/.test(e.name)) {
        try { if (fs.statSync(full).size <= MAX_FILE_BYTES) out.push(full); } catch {}
        if (out.length > maxFiles) throw new Error(`More than ${maxFiles} code files under ${root}; pick a smaller folder`);
      }
    }
  })(root);
  return out;
}

async function pool(items, limit, fn) {
  let i = 0, done = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; await fn(items[idx], idx); done++; }
  });
  await Promise.all(workers);
  return done;
}

const before = (a, b) => a.line < b.line || (a.line === b.line && a.character <= b.character); // a <= b

export async function analyze(rootArg, { log = () => {}, concurrency = 24, eager = false, maxFiles = Infinity, disabled = new Set(), lspOnly = false } = {}) {
  const root = path.resolve(rootArg);
  const absFiles = discoverFiles(root, maxFiles);
  if (!absFiles.length) throw new Error(`No source files found under ${root}`);
  log(`found ${absFiles.length} files`);

  const files = absFiles.map((abs) => {
    const raw = fs.readFileSync(abs, 'utf8');
    return { abs, ...languageOf(abs), rel: path.relative(root, abs).split(path.sep).join('/'), raw, text: raw.replace(/\t/g, '  ').replace(/\r\n?/g, '\n') };
  });
  const byAbs = new Map(files.map((f, i) => [f.abs, i]));
  files.forEach((f) => { f.syms = []; f.lineCount = f.text.split('\n').length; });

  // ---- language servers: one per language found in the folder ---------------------
  const sessions = new Map(); // server id -> LspClient
  const errors = {};          // server id -> why it is not running
  const symbols = [];
  const edges = new Map(); // "from>to" -> count
  const present = [...new Set(files.map((f) => f.server))];
  const clientOf = (f) => {
    const c = sessions.get(f.server);
    if (!c || c.exited) throw new Error(`The ${serverById.get(f.server).name} language server is not running`);
    return c;
  };
  const request = (f, method, params) => clientOf(f).request(method, params);
  const stop = async (id) => { const c = sessions.get(id); sessions.delete(id); await c?.shutdown(); };
  const close = () => Promise.all([...sessions.keys()].map(stop));
  const within = (promise, ms) => { let t; return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timed out')), ms); })]).finally(() => clearTimeout(t)); };

  let query = async () => ({ callers: [], callees: [], supported: false });
  let inspect = async () => ({ hover: '', defs: [], impls: [], refs: [], external: 0, ms: 0 });
  let define = async () => []; // only where a name is defined, for checking the links of a flow
  let implementations = async () => []; // the symbols that implement an interface or abstract member
  try {
    for (const id of present) {
      const spec = serverById.get(id), cmd = !disabled.has(id) && locate(id);
      if (!cmd) { log(`${spec.name}: ${disabled.has(id) ? 'stopped' : 'language server not installed'}; its files are shown without symbols`); continue; }
      log(`starting the ${spec.name} language server…`);
      const settings = spec.settings?.(root) || {};
      if (settings.python) log(`Python packages from ${settings.python.pythonPath}`);
      const client = new LspClient(cmd[0], cmd[1], { cwd: root, settings });
      try {
        await within(client.initialize(root, spec.options?.()), 60_000);
        for (const f of files) {
          if (f.server === id) client.notify('textDocument/didOpen', { textDocument: { uri: toUri(f.abs), languageId: f.languageId, version: 1, text: f.raw } });
        }
        sessions.set(id, client);
      } catch (e) {
        errors[id] = String(e.message || e).split('\n')[0];
        log(`${spec.name}: could not start (${errors[id]})`);
        await client.shutdown();
      }
    }

    // ---- symbols --------------------------------------------------------
    log('reading symbols…');
    const textOf = (f, range) => {
      const lines = f.text.split('\n');
      return lines.slice(range.start.line, Math.min(range.end.line, range.start.line + 3) + 1).join('\n');
    };
    const refineKind = (s, f) => {
      if (f.server !== 'typescript') {
        if (s.kind === SK.Struct || s.kind === SK.Class) return 'class';
        if (s.kind === SK.Interface) return 'interface';
        if (s.kind === SK.Enum) return 'enum';
        if (s.kind === SK.Method || s.kind === SK.Constructor) return 'method';
        return s.kind === SK.Function ? 'function' : 'variable';
      }
      const head = textOf(f, s.range);
      const afterExport = head.replace(/^\s*(export\s+(default\s+)?|declare\s+)+/, '');
      if (s.kind === SK.Class) return 'class';
      if (s.kind === SK.Interface) return 'interface';
      if (s.kind === SK.Enum) return 'enum';
      if (s.kind === SK.Constructor) return 'method';
      if (s.kind === SK.Method) return 'method';
      if (s.kind === SK.Function) return 'function';
      if (/^type\s/.test(afterExport)) return 'type';
      if (/^(const|let|var)\s+[\w$]+\s*(:[^=]*)?=\s*(async\s*)?(\(|function\b|[\w$]+\s*=>|<[^>]*>\s*\()/.test(afterExport) ||
          /^[\w$]+\s*(:[^=]*)?=\s*(async\s*)?(\(|function\b|[\w$]+\s*=>)/.test(afterExport)) return 'function';
      return 'variable';
    };
    const visit = (f, fi, list, parent, depth) => {
      for (const s of list || []) {
        const lineSpan = s.range.end.line - s.range.start.line + 1;
        const head = textOf(f, s.range);
        const exported = /^\s*export\b/.test(head);
        let kind = null;
        if ([SK.Class, SK.Struct, SK.Interface, SK.Enum, SK.Function, SK.Method, SK.Constructor].includes(s.kind)) kind = refineKind(s, f);
        else if ((s.kind === SK.Variable || s.kind === SK.Constant) && depth === 0) {
          kind = refineKind(s, f);
          if (kind === 'variable' && !exported && lineSpan < 2) kind = null;
        } else if ((s.kind === SK.Property || s.kind === SK.Field) && parent >= 0 && symbols[parent].kind === 'class') {
          if (/=\s*(async\s*)?(\(|function\b|[\w$]+\s*=>)/.test(head.split('\n').slice(0, 2).join(' '))) kind = 'method';
        }
        let idx = -1;
        if (kind) {
          idx = symbols.length;
          symbols.push({ name: s.name.replace(/^["']|["']$/g, ''), kind, file: fi, range: s.range, sel: s.selectionRange.start, parent, exported });
          f.syms.push(idx);
        }
        if ([SK.Class, SK.Struct, SK.Object, SK.Interface, SK.Module, SK.Namespace].includes(s.kind)) visit(f, fi, s.children, idx >= 0 ? idx : parent, depth + 1);
      }
    };
    await pool(files, concurrency, async (f, fi) => {
      let res;
      try { res = await within(request(f, 'textDocument/documentSymbol', { textDocument: { uri: toUri(f.abs) } }), 60_000); } catch { return; }
      if (!Array.isArray(res) || !res.length) return;
      // some servers answer with a flat list of locations instead of a tree
      if (!res[0].range) res = res.map((s) => ({ ...s, range: s.location.range, selectionRange: s.location.range }));
      visit(f, fi, res, -1, 0);
    });
    // deterministic order
    const order = symbols.map((_, i) => i).sort((a, b) => symbols[a].file - symbols[b].file || symbols[a].range.start.line - symbols[b].range.start.line || symbols[a].range.start.character - symbols[b].range.start.character);
    const remap = new Map(order.map((old, ni) => [old, ni]));
    const sorted = order.map((old) => ({ ...symbols[old], parent: symbols[old].parent >= 0 ? remap.get(symbols[old].parent) : -1 }));
    symbols.length = 0; symbols.push(...sorted);
    files.forEach((f) => { f.syms = []; });
    symbols.forEach((s, i) => files[s.file].syms.push(i));
    log(`${symbols.length} symbols`);

    // innermost symbol containing a position, else null
    const symAt = (fi, pos) => {
      let best = -1, bestSpan = Infinity;
      for (const i of files[fi].syms) {
        const r = symbols[i].range;
        if (before(r.start, pos) && before(pos, r.end)) {
          const span = (r.end.line - r.start.line) * 10000 + (r.end.character - r.start.character);
          if (span < bestSpan) { best = i; bestSpan = span; }
        }
      }
      return best >= 0 ? best : null;
    };
    const moduleSym = new Map();
    const moduleOf = (fi) => {
      if (!moduleSym.has(fi)) {
        const idx = symbols.length;
        symbols.push({ name: '(top level)', kind: 'module', file: fi, range: { start: { line: 0, character: 0 }, end: { line: files[fi].lineCount - 1, character: 0 } }, sel: { line: 0, character: 0 }, parent: -1, exported: false });
        moduleSym.set(fi, idx);
      }
      return moduleSym.get(fi);
    };
    files.forEach((_, fi) => moduleOf(fi)); // every file gets a (top level) pseudo-symbol so live queries can name top-level callers
    // call-site lines (0-based, in the *caller's* file) let the map point at the exact line that makes each call
    const addEdge = (from, to, line) => {
      if (from === to) return;
      const k = from + '>' + to; let e = edges.get(k);
      if (!e) edges.set(k, (e = { n: 0, lines: new Set() }));
      e.n++; if (line !== undefined) e.lines.add(line);
    };
    const eachSite = (c, fn) => { const rs = c.fromRanges?.length ? c.fromRanges : [null]; for (const r of rs) fn(r ? r.start.line : undefined); };
    const fileIdxOfUri = (u) => { try { return byAbs.get(fromUri(u)); } catch { return undefined; } };

    // A server with no call hierarchy (Terraform): the links are read from the text (src/terraform.mjs)
    const worked = symbols.map((_, i) => i).filter((i) => symbols[i].kind !== 'module' && serverById.get(files[symbols[i].file].server)?.refs);
    if (worked.length) terraformLinks(files, symbols, worked, addEdge);
    // Edges for every symbol up front are slow on big projects (one language-server request per function), so by
    // default they are looked up lazily when you click a symbol. --eager precomputes them all.
    if (eager) {
      // ---- outgoing calls (cheap) ---------------------------------------
      const callable = [];
      symbols.forEach((s, i) => { if (s.kind === 'function' || s.kind === 'method') callable.push(i); });
      log(`call hierarchy: ${callable.length} callable symbols…`);
      let n = 0;
      await pool(callable, concurrency, async (si) => {
        const s = symbols[si], f = files[s.file];
        try {
          const items = await request(f, 'textDocument/prepareCallHierarchy', { textDocument: { uri: toUri(f.abs) }, position: s.sel });
          if (!items || !items.length) return;
          const out = await request(f, 'callHierarchy/outgoingCalls', { item: items[0] });
          for (const c of out || []) {
            const tf = fileIdxOfUri(c.to.uri);
            if (tf === undefined) continue; // library / outside the project
            const target = symAt(tf, c.to.selectionRange.start);
            if (target === null) continue;
            eachSite(c, (line) => addEdge(si, target, line));
          }
        } catch {}
        if (++n % 200 === 0) log(`  outgoing ${n}/${callable.length}`);
      });

      // ---- incoming calls, only for symbols nothing calls yet ------------
      // Catches callers living in top-level code (e.g. `main()` at the bottom of a file).
      const hasCaller = new Set([...edges.keys()].map((k) => Number(k.split('>')[1])));
      const orphans = callable.filter((i) => !hasCaller.has(i));
      log(`incoming calls for ${orphans.length} symbols with no known caller…`);
      n = 0;
      await pool(orphans, concurrency, async (si) => {
        const s = symbols[si], f = files[s.file];
        try {
          const items = await request(f, 'textDocument/prepareCallHierarchy', { textDocument: { uri: toUri(f.abs) }, position: s.sel });
          if (!items || !items.length) return;
          const inc = await request(f, 'callHierarchy/incomingCalls', { item: items[0] });
          for (const c of inc || []) {
            const ff = fileIdxOfUri(c.from.uri);
            if (ff === undefined) continue;
            const caller = symAt(ff, c.from.selectionRange.start) ?? moduleOf(ff);
            eachSite(c, (line) => addEdge(caller, si, line));
          }
        } catch {}
        if (++n % 200 === 0) log(`  incoming ${n}/${orphans.length}`);
      });
    } else log('call edges: lazy (looked up when you click a symbol; use --eager to precompute)');

    // ---- live query: ask the language server about one symbol, both directions ------------
    query = async (si) => {
      const s = symbols[si];
      if (!s || s.kind === 'module') return { callers: [], callees: [], supported: false, ms: 0 };
      const f = files[s.file], t0 = Date.now();
      if (serverById.get(f.server)?.refs) { // links were found up front
        const pick = (side) => [...edges].filter(([k]) => Number(k.split('>')[side]) === si).map(([k, e]) => [Number(k.split('>')[1 - side]), e.n, [...e.lines].slice(0, 8)]);
        return { callers: pick(1), callees: pick(0), self: 0, supported: true, ms: 0 };
      }
      const items = await request(f, 'textDocument/prepareCallHierarchy', { textDocument: { uri: toUri(f.abs) }, position: s.sel });
      if (!items || !items.length) return { callers: [], callees: [], supported: false, ms: Date.now() - t0 };
      const [out, inc] = await Promise.all([
        request(f, 'callHierarchy/outgoingCalls', { item: items[0] }).catch(() => []),
        request(f, 'callHierarchy/incomingCalls', { item: items[0] }).catch(() => []),
      ]);
      const callees = new Map(), callers = new Map(); let self = 0;
      const add = (m, id, c) => { let e = m.get(id); if (!e) m.set(id, (e = { n: 0, lines: new Set() })); eachSite(c, (line) => { e.n++; if (line !== undefined) e.lines.add(line); }); };
      for (const c of out || []) {
        const tf = fileIdxOfUri(c.to.uri); if (tf === undefined) continue;
        const target = symAt(tf, c.to.selectionRange.start);
        if (target === null) continue;
        if (target === si) { self += Math.max(1, c.fromRanges?.length || 1); continue; } // inner helpers / recursion
        add(callees, target, c);
      }
      for (const c of inc || []) {
        const ff = fileIdxOfUri(c.from.uri); if (ff === undefined) continue;
        const caller = symAt(ff, c.from.selectionRange.start) ?? moduleOf(ff);
        if (caller === si) continue;
        add(callers, caller, c);
      }
      const flat = (m) => [...m].map(([id, e]) => [id, e.n, [...e.lines].slice(0, 8)]);
      return { callers: flat(callers), callees: flat(callees), self, supported: true, ms: Date.now() - t0 };
    };

    // ---- any identifier: its type, where it is defined, where it is used -----------------
    // The map shows tabs as two spaces; the language server counts a tab as one character.
    const rawLines = (f) => (f.rawLines ||= f.raw.split(/\r\n?|\n/));
    const toRaw = (f, line, col) => { const l = rawLines(f)[line] || ''; let i = 0; for (let w = 0; i < l.length && w < col; i++) w += l[i] === '\t' ? 2 : 1; return i; };
    const toShown = (f, line, ch) => ch + ((rawLines(f)[line] || '').slice(0, ch).split('\t').length - 1);
    const place = (uri, sel, full = sel) => {
      const fi = fileIdxOfUri(uri), { line, character } = sel.start;
      const len = sel.end.line === line ? sel.end.character - character : 1;
      const start = full.start.line, end = full.end.line;
      if (fi !== undefined) {
        const col = toShown(files[fi], line, character);
        const sym = files[fi].syms.find((i) => symbols[i].kind !== 'module' && symbols[i].sel.line === line && symbols[i].sel.character === character);
        return { file: fi, line, col, len, start, end, sym: sym ?? null };
      }
      // outside the project (a library): send a short piece of its source along
      let abs, code = '';
      try {
        abs = fromUri(uri);
        const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
        let last = end;
        // Python's server points at the name only: take the indented block under it
        if (/\.pyi?$/.test(abs) && end === start && /^\s*(async\s+)?(def|class)\b/.test(lines[start])) {
          const indent = (l) => l.length - l.trimStart().length;
          for (let i = start + 1; i < Math.min(lines.length, start + 40); i++) {
            if (lines[i].trim() && indent(lines[i]) <= indent(lines[start]) && !/^\s*[)\]]/.test(lines[i])) break;
            last = i;
          }
        }
        code = lines.slice(start, Math.min(last + 1, start + 40)).join('\n');
      } catch {}
      const shown = abs ? abs.split(path.sep).join('/').replace(/^.*\/(node_modules|site-packages)\//, '') : uri;
      return { file: null, path: shown, line, start, end, code };
    };
    const places = (res) => [res].flat().filter(Boolean).map((l) => (l.targetUri ? place(l.targetUri, l.targetSelectionRange, l.targetRange) : place(l.uri, l.range)));
    const hoverText = (h) => [h?.contents ?? []].flat().map((c) => (typeof c === 'string' ? c : c.language ? '```\n' + c.value + '\n```' : c.value)).join('\n');

    define = async (fi, line, col) => {
      const f = files[fi];
      return places(await clientOf(f).request('textDocument/definition', { textDocument: { uri: toUri(f.abs) }, position: { line, character: toRaw(f, line, col) } }));
    };

    implementations = async (si) => {
      const s = symbols[si], f = files[s.file];
      const found = places(await clientOf(f).request('textDocument/implementation', { textDocument: { uri: toUri(f.abs) }, position: s.sel }));
      return found.map((p) => p.sym).filter((i) => i !== null && i !== undefined && i !== si);
    };

    inspect = async (fi, line, col) => {
      const f = files[fi], t0 = Date.now();
      const at = { textDocument: { uri: toUri(f.abs) }, position: { line, character: toRaw(f, line, col) } };
      const client = clientOf(f); // throws a readable error when the server is stopped or missing
      const ask = (method, extra) => client.request(method, { ...at, ...extra }).catch(() => null);
      const [hover, def, refs, impl] = await Promise.all([
        ask('textDocument/hover'),
        ask('textDocument/definition'),
        ask('textDocument/references', { context: { includeDeclaration: true } }),
        ask('textDocument/implementation'),
      ]);
      const defs = places(def);
      const same = (a, b) => a.file === b.file && a.line === b.line && a.col === b.col;
      const uses = [];
      let external = 0;
      for (const r of refs || []) {
        const p = place(r.uri, r.range);
        if (p.file === null) { external++; continue; }
        const inside = symAt(p.file, r.range.start);
        uses.push([p.file, p.line, p.col, p.len, defs.some((d) => same(d, p)) ? 1 : 0, inside ?? -1]);
      }
      uses.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
      // implementations only matter when they differ from the definition (interface or abstract members)
      const impls = places(impl).filter((p) => p.file !== null && !defs.some((d) => d.file === p.file && d.line === p.line));
      return { hover: hoverText(hover), defs, impls, refs: uses.slice(0, 500), total: uses.length, external, ms: Date.now() - t0 };
    };
  } catch (e) {
    await close();
    throw e;
  }

  // ---- file imports (TypeScript module resolution) ---------------------
  log('resolving imports…');
  let options = { allowJs: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ESNext, jsx: ts.JsxEmit.Preserve };
  const cfgPath = ts.findConfigFile(root, ts.sys.fileExists);
  if (cfgPath) {
    const cfg = ts.readConfigFile(cfgPath, ts.sys.readFile);
    if (!cfg.error) {
      const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, path.dirname(cfgPath));
      options = { ...options, ...parsed.options, allowJs: true, noEmit: true };
    }
  }
  const importSet = new Set();
  const byRel = new Map(files.map((f, i) => [f.rel, i]));
  // a path as written in the source: relative to the importing file, then to the root, then any unique suffix
  const findFile = (from, wanted) => {
    for (const p of [path.posix.join(path.posix.dirname(from), wanted), path.posix.normalize(wanted)]) if (byRel.has(p)) return byRel.get(p);
    const hits = files.filter((f) => f.rel.endsWith('/' + wanted));
    return hits.length === 1 ? byRel.get(hits[0].rel) : undefined;
  };
  const addImport = (a, b) => { if (b !== undefined && a !== b) importSet.add(a + '>' + b); };
  files.forEach((f, fi) => {
    if (f.server === 'python') {
      for (const m of f.text.matchAll(/^[ \t]*(?:from[ \t]+([.\w]+)[ \t]+import[ \t]+(\([^)]*\)|[^\n#]+)|import[ \t]+([\w.]+(?:[ \t]*,[ \t]*[\w.]+)*))/gm)) {
        const module = (name) => {
          const dots = name.match(/^\.*/)[0].length, rest = name.slice(dots).split('.').filter(Boolean).join('/');
          const base = dots ? path.posix.join(path.posix.dirname(f.rel), '../'.repeat(dots - 1), rest) : rest;
          return findFile(dots ? '_' : f.rel, base + '.py') ?? findFile(dots ? '_' : f.rel, path.posix.join(base, '__init__.py'));
        };
        if (m[3]) { for (const name of m[3].split(',')) addImport(fi, module(name.trim())); continue; }
        // "from pkg import thing": thing may be a module of its own
        const subs = m[2].replace(/[()]/g, '').split(',').map((s) => s.trim().split(/\s/)[0]).filter(Boolean).map((n) => module(m[1].replace(/\.?$/, m[1].endsWith('.') ? '.' : '.') + n));
        subs.forEach((t) => addImport(fi, t));
        if (subs.some((t) => t === undefined)) addImport(fi, module(m[1]));
      }
      return;
    }
    if (['c', 'cpp', 'objc'].includes(f.server)) {
      for (const m of f.text.matchAll(/^[ \t]*#[ \t]*(?:include|import)[ \t]+"([^"]+)"/gm)) addImport(fi, findFile(f.rel, m[1]));
      return;
    }
    if (f.server !== 'typescript') return;
    const info = ts.preProcessFile(f.raw, true, true);
    for (const imp of info.importedFiles) {
      const r = ts.resolveModuleName(imp.fileName, f.abs, options, ts.sys).resolvedModule;
      if (!r) continue;
      let ti = byAbs.get(path.normalize(r.resolvedFileName));
      if (ti === undefined) continue;
      if (ti !== fi) importSet.add(fi + '>' + ti);
    }
  });

  // ---- TypeScript and JavaScript: CodeGlobe's own call graph replaces the language server's (src/facts.mjs) ----
  const typed = files.map((f, fi) => ({ abs: f.abs, fi, server: f.server })).filter((f) => f.server === 'typescript');
  let subtypes = () => [], setup = () => [], ownCalls = [], stops = {};
  if (typed.length && !lspOnly) try {
    log('building the call graph…');
    const t0 = Date.now();
    const at = new Map(), modules = new Map();
    symbols.forEach((s, i) => { if (s.kind === 'module') modules.set(s.file, i); else at.set(`${s.file}:${s.sel.line}:${s.sel.character}`, i); });
    const facts = analyzeCalls({ files: typed, options, symbolAt: (fi, line, ch) => at.get(`${fi}:${line}:${ch}`), moduleOf: (fi) => modules.get(fi) });
    const byServer = query;
    query = async (si) => (files[symbols[si]?.file]?.server === 'typescript' && symbols[si].kind !== 'module' ? facts.query(si) : byServer(si));
    subtypes = facts.subtypes;
    setup = facts.setup;
    ownCalls = facts.edges();
    stops = facts.stops();
    log(`call graph: ${ownCalls.length} links in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } catch (e) { log(`call graph failed, using the language server instead: ${e.message}`); }
  const otherLanguages = !ownCalls.length || files.some((f) => f.server !== 'typescript');

  const graph = {
    version: 1,
    lazy: !eager && otherLanguages,
    rootName: path.basename(root),
    rootAbs: root,
    files: files.map((f) => ({ p: f.rel, t: f.text, n: f.lineCount, lang: f.server })),
    syms: symbols.map((s) => ({ n: s.name, k: s.kind, f: s.file, s: s.range.start.line, e: s.range.end.line, p: s.parent, x: s.exported ? 1 : 0, c: s.sel.character, l: s.sel.line })),
    imports: [...importSet].map((k) => k.split('>').map(Number)),
    calls: [...[...edges].map(([k, e]) => [...k.split('>').map(Number), e.n, [...e.lines].slice(0, 8)]).filter(([a]) => !ownCalls.length || files[symbols[a].file].server !== 'typescript'), ...ownCalls],
    stops,
  };
  const running = (id) => sessions.has(id) && !sessions.get(id).exited;
  return { graph, query: (si) => query(si), inspect: (...at) => inspect(...at), define: (...at) => define(...at), implementations: (si) => implementations(si), subtypes: (si) => subtypes(si), setup: (si) => setup(si), close, stop, running, errors };
}
