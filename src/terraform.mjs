// Links between Terraform blocks, read from the text. terraform-ls has no call hierarchy and its references mix up
// blocks of one kind, while Terraform's own scoping is plain: a folder is a module, and a block is named
// var.x, local.x, module.x, data.type.name or type.name. A block that mentions another one "calls" it.
import path from 'node:path';

const HEAD = /^\s*(resource|data|module|variable|output|provider|locals|terraform)\b((?:\s+"[^"]*")*)/;
const NAME = '[A-Za-z_][\\w-]*';

// Top-level attribute names of a block, with the line of each (depth 1 of its braces).
function attributes(lines, from, to) {
  const found = []; let depth = 0;
  for (let i = from; i <= to; i++) {
    const text = lines[i].replace(/"(?:[^"\\]|\\.)*"/g, '""');
    const m = depth === 1 && new RegExp(`^\\s*(${NAME})\\s*=`).exec(text);
    if (m) found.push([m[1], i]);
    for (const c of text.replace(/\s(#|\/\/).*$/, '')) depth += c === '{' || c === '[' || c === '(' ? 1 : c === '}' || c === ']' || c === ')' ? -1 : 0;
  }
  return found;
}
const code = (line) => { // drop a trailing comment that is not inside a string
  const m = /(^|\s)(#|\/\/)/.exec(line);
  return m && (line.slice(0, m.index).split('"').length - 1) % 2 === 0 ? line.slice(0, m.index) : line;
};

// files: [{ rel, text }], symbols: [{ file, range, kind }], addEdge(from, to, line)
export function terraformLinks(files, symbols, only, addEdge) {
  const lines = files.map((f) => f.text.split('\n'));
  const at = new Map(); // "dir|var|name" -> symbol
  const blocks = [];
  for (const si of only) {
    const s = symbols[si], f = files[s.file], m = HEAD.exec(lines[s.file][s.range.start.line] || '');
    if (!m) continue;
    const [kind, labels] = [m[1], [...m[2].matchAll(/"([^"]*)"/g)].map((x) => x[1])], dir = path.posix.dirname(f.rel);
    const put = (key) => at.set(`${dir}|${key}`, si);
    if (kind === 'resource') put(labels.join('.'));
    else if (kind === 'data') put('data.' + labels.join('.'));
    else if (kind === 'variable') put('var.' + labels[0]);
    else if (kind === 'output') put('out.' + labels[0]);
    else if (kind === 'module') put('module.' + labels[0]);
    else if (kind === 'locals') for (const [name] of attributes(lines[s.file], s.range.start.line, s.range.end.line)) put('local.' + name);
    blocks.push({ si, kind, dir, label: labels[0], file: s.file, from: s.range.start.line, to: s.range.end.line });
  }
  const find = (dir, key) => at.get(`${dir}|${key}`);
  const moduleSource = new Map(); // "dir|name" -> folder of the module it calls, when that is inside the project
  for (const b of blocks) {
    if (b.kind !== 'module') continue;
    for (let i = b.from; i <= b.to; i++) {
      const m = /^\s*source\s*=\s*"(\.\.?\/[^"]*)"/.exec(lines[b.file][i]);
      if (m) moduleSource.set(`${b.dir}|${b.label}`, b.source = path.posix.normalize(path.posix.join(b.dir, m[1])));
    }
  }
  for (const b of blocks) {
    const text = lines[b.file], link = (key, line, dir = b.dir) => { const t = find(dir, key); if (t !== undefined && t !== b.si) addEdge(b.si, t, line); };
    for (let i = b.from; i <= b.to; i++) {
      const line = code(text[i]);
      for (const m of line.matchAll(new RegExp(`(?<![\\w.-])var\\.(${NAME})`, 'g'))) link('var.' + m[1], i);
      for (const m of line.matchAll(new RegExp(`(?<![\\w.-])local\\.(${NAME})`, 'g'))) link('local.' + m[1], i);
      for (const m of line.matchAll(new RegExp(`(?<![\\w.-])module\\.(${NAME})(?:\\.(${NAME}))?`, 'g'))) {
        link('module.' + m[1], i);
        const child = moduleSource.get(`${b.dir}|${m[1]}`);
        if (child && m[2]) link('out.' + m[2], i, child);
      }
      for (const m of line.matchAll(new RegExp(`(?<![\\w.-])data\\.(${NAME})\\.(${NAME})`, 'g'))) link(`data.${m[1]}.${m[2]}`, i);
      for (const m of line.matchAll(new RegExp(`(?<![\\w.-])([a-z][a-z0-9]*_[a-z0-9_]+)\\.(${NAME})`, 'g'))) link(`${m[1]}.${m[2]}`, i);
    }
    if (b.source) for (const [name, line] of attributes(text, b.from, b.to)) link('var.' + name, line, b.source); // what the call hands to the module's variables
  }
}
