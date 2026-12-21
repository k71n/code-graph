// The Claude subscription engine: the user's own `claude` program runs the agent loop and reaches our tools over MCP.
// It is given no other tools, no project settings and an empty working folder, so nothing in the analysed repo can run.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { z } from 'zod';
import { SYSTEM } from './tools.mjs';

const TURN_LIMIT_MS = 5 * 60_000;
const turns = new Map(); // bearer token -> tools of a running turn
let workdir = null;

export const claudeInstalled = () => (process.env.PATH || '').split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, 'claude')));

export function claudeTurn({ text, model, session, port, tools, emit, signal }) {
  workdir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'codeglobe-ai-'));
  const token = randomUUID(), config = path.join(workdir, `mcp-${token}.json`);
  turns.set(token, tools);
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { codeglobe: { type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }), { mode: 0o600 });
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--tools', '', '--strict-mcp-config', '--mcp-config', config, '--setting-sources', '', '--permission-mode', 'dontAsk',
    '--allowedTools', tools.list.map((t) => `mcp__codeglobe__${t.name}`).join(','), '--system-prompt', SYSTEM];
  if (model) args.push('--model', model);
  if (session) args.push('--resume', session);
  const env = { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  // with a key in the environment the call would be billed to it instead of the subscription
  delete env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_AUTH_TOKEN; delete env.CLAUDECODE;

  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, { cwd: workdir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let id = session, failure = null, stderr = '', wrote = false;
    const stop = () => child.kill('SIGINT');
    const timer = setTimeout(() => { failure = 'Claude took too long and was stopped'; stop(); }, TURN_LIMIT_MS);
    signal.addEventListener('abort', stop, { once: true });
    const done = (err) => {
      clearTimeout(timer); signal.removeEventListener('abort', stop); turns.delete(token); fs.rmSync(config, { force: true });
      err ? reject(err) : resolve({ session: id });
    };
    child.on('error', (e) => done(new Error(e.code === 'ENOENT' ? 'The `claude` program is not installed or not on PATH.' : e.message)));
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let e; try { e = JSON.parse(line); } catch { return; }
      if (e.session_id) id = e.session_id;
      if (e.type === 'system' && e.subtype === 'init') {
        const other = (e.tools || []).filter((t) => !t.startsWith('mcp__codeglobe__'));
        if (other.length) { failure = `Stopped: claude offered tools CodeGlobe did not ask for (${other.join(', ')}).`; stop(); }
        else if (!e.mcp_servers?.some((s) => s.name === 'codeglobe' && s.status === 'connected')) { failure = 'claude could not connect to CodeGlobe’s tools.'; stop(); }
      } else if (e.type === 'stream_event' && !e.parent_tool_use_id) {
        const ev = e.event;
        if (ev.type === 'content_block_start' && ev.content_block.type === 'text' && wrote) emit({ type: 'text', text: '\n\n' });
        if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') { wrote = true; emit({ type: 'text', text: ev.delta.text }); }
      } else if (e.type === 'result' && e.is_error) failure = e.result || e.subtype;
    });
    child.on('close', (code) => {
      if (signal.aborted) return done();
      done(failure || code ? new Error(failure || stderr.trim() || `claude exited with code ${code}`) : null);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  });
}

// The MCP endpoint `claude` calls back into (streamable HTTP, plain JSON replies).
export async function mcpRequest(authorization, message) {
  const tools = turns.get(String(authorization || '').replace(/^Bearer /, ''));
  if (!tools) return { status: 401 };
  if (message.id === undefined) return { status: 202 }; // a notification
  const reply = (result) => ({ status: 200, body: { jsonrpc: '2.0', id: message.id, result } });
  if (message.method === 'initialize') return reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'codeglobe', version: '0.1.0' } });
  if (message.method === 'ping') return reply({});
  if (message.method === 'tools/list') return reply({ tools: tools.list.map((t) => ({ name: t.name, description: t.description, inputSchema: z.toJSONSchema(t.schema) })) });
  if (message.method === 'tools/call') {
    const r = await tools.call(message.params.name, message.params.arguments || {});
    return reply({ content: [{ type: 'text', text: r.text }], isError: r.error });
  }
  return { status: 200, body: { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } } };
}
