// Minimal LSP client over stdio (JSON-RPC with Content-Length framing).
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

export class LspClient {
  constructor(command, args, { cwd, settings = {} } = {}) {
    this.settings = settings; // answers to workspace/configuration, by section
    this.proc = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.nextId = 1;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.stderr = '';
    this.proc.stdout.on('data', (d) => this.#onData(d));
    this.proc.stderr.on('data', (d) => { this.stderr += d; if (this.stderr.length > 20000) this.stderr = this.stderr.slice(-10000); });
    this.exited = false;
    this.proc.stdin.on('error', () => {}); // writing to a server that died must not crash CodeGlobe
    this.proc.on('error', (e) => { this.stderr += e.message; this.#fail(); });
    this.proc.on('exit', () => this.#fail());
  }

  #fail() {
      this.exited = true;
      for (const { reject } of this.pending.values()) reject(new Error('language server exited\n' + this.stderr.slice(-800)));
      this.pending.clear();
  }

  #onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const headerEnd = this.buf.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const m = /Content-Length: (\d+)/i.exec(this.buf.slice(0, headerEnd).toString());
      if (!m) { this.buf = this.buf.slice(headerEnd + 4); continue; }
      const len = Number(m[1]);
      if (this.buf.length < headerEnd + 4 + len) return;
      const body = this.buf.slice(headerEnd + 4, headerEnd + 4 + len).toString('utf8');
      this.buf = this.buf.slice(headerEnd + 4 + len);
      this.#dispatch(JSON.parse(body));
    }
  }

  #dispatch(msg) {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error) && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.id !== undefined && msg.method) {
      // server -> client request (workspace/configuration etc.): answer with null so it never blocks.
      this.#send({ jsonrpc: '2.0', id: msg.id, result: msg.method === 'workspace/configuration' ? (msg.params.items || []).map((i) => this.settings[i.section] ?? null) : null });
    }
  }

  #send(obj) {
    const json = JSON.stringify(obj);
    this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`);
  }

  request(method, params) {
    if (this.exited) return Promise.reject(new Error('language server exited'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.#send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) { this.#send({ jsonrpc: '2.0', method, params }); }

  async initialize(rootPath, initializationOptions) {
    const res = await this.request('initialize', {
      processId: process.pid,
      rootUri: pathToFileURL(rootPath).href,
      workspaceFolders: [{ uri: pathToFileURL(rootPath).href, name: 'root' }],
      initializationOptions,
      capabilities: {
        textDocument: {
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          callHierarchy: { dynamicRegistration: false },
          definition: { linkSupport: true },
          hover: { contentFormat: ['markdown', 'plaintext'] },
        },
        workspace: { configuration: true },
      },
    });
    this.notify('initialized', {});
    this.notify('workspace/didChangeConfiguration', { settings: this.settings });
    return res;
  }

  async shutdown() {
    try { await Promise.race([this.request('shutdown', null), new Promise((r) => setTimeout(r, 1500))]); this.notify('exit'); } catch {}
    this.proc.kill();
  }
}

export const toUri = (p) => pathToFileURL(p).href;
export const fromUri = (u) => fileURLToPath(u);
