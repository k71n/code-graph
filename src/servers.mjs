// The language servers CodeGlobe knows about, and how to find each one on this machine.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const bundledBin = (name) => path.join(path.dirname(fileURLToPath(new URL('../package.json', import.meta.url))), 'node_modules', '.bin', name);

// The project's own interpreter: a .venv / venv in the folder, one level below it, or just above it.
export function findVenvPython(root) {
  let below = [];
  try { below = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map((e) => path.join(root, e.name)); } catch {}
  const dirs = [root, path.dirname(root), path.dirname(path.dirname(root)), ...below];
  return dirs.flatMap((d) => ['.venv', 'venv'].map((v) => path.join(d, v, 'bin', 'python'))).find((p) => fs.existsSync(p)) || null;
}

// ext: extension -> LSP languageId. try: [command, args] candidates, first one that works wins.
export const SERVERS = [
  { id: 'typescript', name: 'TypeScript', icon: 'TS', color: '#3178c6', bundled: true,
    ext: { ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescriptreact', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascriptreact' },
    try: [[bundledBin('typescript-language-server'), ['--stdio']]],
    options: () => ({ tsserver: { path: path.dirname(require.resolve('typescript/lib/tsserver.js')) } }) },
  { id: 'python', name: 'Python', icon: 'Py', color: '#ffd43b', bundled: true, ext: { py: 'python', pyi: 'python' },
    // without this, packages installed in the project's virtual environment resolve as "Unknown"
    settings: (root) => { const python = findVenvPython(root); return python ? { python: { pythonPath: python } } : {}; },
    try: [[bundledBin('pyright-langserver'), ['--stdio']]] },
  { id: 'rust', name: 'Rust', icon: 'Rs', color: '#dea584', ext: { rs: 'rust' }, try: [['rust-analyzer', []]], install: 'rustup component add rust-analyzer' },
  { id: 'go', name: 'Go', icon: 'Go', color: '#00add8', ext: { go: 'go' }, try: [['gopls', []]], probe: ['version'], install: 'go install golang.org/x/tools/gopls@latest' },
  { id: 'c', name: 'C', icon: 'C', color: '#a8b9cc', ext: { c: 'c', h: 'c' }, try: [['clangd', []]], install: 'sudo apt install clangd' },
  { id: 'cpp', name: 'C++', icon: 'C+', color: '#659ad2', ext: { cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp' }, try: [['clangd', []]], install: 'sudo apt install clangd' },
  { id: 'objc', name: 'Objective-C', icon: 'OC', color: '#7aa2f7', ext: { m: 'objective-c', mm: 'objective-cpp' }, try: [['clangd', []]], install: 'sudo apt install clangd' },
  { id: 'java', name: 'Java', icon: 'Jv', color: '#e76f51', ext: { java: 'java' }, try: [['jdtls', []]], probe: ['--help'], install: 'Install Eclipse JDT LS (needs Java 21+) and put "jdtls" on your PATH:\nhttps://github.com/eclipse-jdtls/eclipse.jdt.ls' },
  { id: 'swift', name: 'Swift', icon: 'Sw', color: '#f05138', ext: { swift: 'swift' }, try: [['sourcekit-lsp', []]], probe: ['--help'], install: 'Comes with the Swift toolchain: https://www.swift.org/install' },
  { id: 'php', name: 'PHP', icon: 'PH', color: '#a78bfa', ext: { php: 'php' }, try: [['intelephense', ['--stdio']], ['phpactor', ['language-server']]], install: 'npm install -g intelephense' },
  { id: 'csharp', name: 'C#', icon: 'C#', color: '#c084fc', ext: { cs: 'csharp' }, try: [['csharp-ls', []]], install: 'dotnet tool install --global csharp-ls' },
  { id: 'terraform', name: 'Terraform', icon: 'Tf', color: '#8c6cf0', ext: { tf: 'terraform', tfvars: 'terraform-vars' }, try: [['terraform-ls', ['serve']]], probe: ['-v'], refs: true, // no call hierarchy: links are read from the text (src/terraform.mjs)
    install: 'Download terraform-ls from https://releases.hashicorp.com/terraform-ls/ and put it on your PATH, or: brew install hashicorp/tap/terraform-ls' },
  { id: 'ruby', name: 'Ruby', icon: 'Rb', color: '#f87171', ext: { rb: 'ruby' }, try: [['ruby-lsp', []], ['solargraph', ['stdio']]], install: 'gem install ruby-lsp' },
];

export const serverById = new Map(SERVERS.map((s) => [s.id, s]));
const byExt = new Map(SERVERS.flatMap((s) => Object.entries(s.ext).map(([ext, languageId]) => [ext, { server: s.id, languageId }])));
export const languageOf = (file) => byExt.get(path.extname(file).slice(1).toLowerCase()) || null;

// PATH plus the places language toolchains install to without always adding them to it
const searchDirs = () => [...(process.env.PATH || '').split(path.delimiter), ...['.cargo/bin', 'go/bin', '.local/bin', '.dotnet/tools'].map((d) => path.join(os.homedir(), d))].filter(Boolean);
const onDisk = (cmd) => (path.isAbsolute(cmd) ? [cmd] : searchDirs().map((d) => path.join(d, cmd))).find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } });

const found = new Map(); // id -> { at, hit }
// [command, args] for a server, or null when it is not installed.
export function locate(id) {
  const cached = found.get(id);
  if (cached && Date.now() - cached.at < 10_000) return cached.hit;
  const s = serverById.get(id);
  let hit = null;
  for (const [cmd, args] of s.try) {
    const file = onDisk(cmd);
    if (!file) continue;
    // rustup (and friends) leave a stub behind for tools that are not really installed, so run it once
    if (!s.bundled && spawnSync(file, s.probe || ['--version'], { timeout: 8000, stdio: 'ignore' }).status !== 0) continue;
    hit = [file, args];
    break;
  }
  found.set(id, { at: Date.now(), hit });
  return hit;
}
