// The chat: one conversation at a time, its settings, and the HTTP routes.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeTools } from './tools.mjs';
import { claudeTurn, claudeInstalled, mcpRequest } from './claude.mjs';

export const PROVIDERS = {
  subscription: { name: 'Claude subscription', model: '' }, // '' = whatever `claude` uses by default
  anthropic: { name: 'Anthropic API', model: 'claude-opus-5-5', env: ['ANTHROPIC_API_KEY'] },
  google: { name: 'Google', model: 'gemini-3.1-pro-preview', env: ['GOOGLE_API_KEY', 'GEMINI_API_KEY'] },
  openai: { name: 'OpenAI', model: 'gpt-6.1-sol', env: ['OPENAI_API_KEY'] },
};

const configFile = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'codeglobe', 'config.json');
const load = () => { try { return { provider: 'subscription', models: {}, keys: {}, ...JSON.parse(fs.readFileSync(configFile, 'utf8')) }; } catch { return { provider: 'subscription', models: {}, keys: {} }; } };
function save(config) {
  fs.mkdirSync(path.dirname(configFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.chmodSync(configFile, 0o600);
}
const keyOf = (config, id) => config.keys[id] || PROVIDERS[id].env?.map((v) => process.env[v]).find(Boolean) || '';
const modelOf = (config, id) => config.models[id] || PROVIDERS[id].model;
// what the browser may see: never a key, only whether there is one
const publicConfig = (config = load()) => ({
  provider: config.provider,
  claude: claudeInstalled(),
  providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, name: p.name, model: config.models[id] || '', fallback: p.model, needsKey: !!p.env, hasKey: !!keyOf(config, id), saved: !!config.keys[id] })),
});

let chat = null, running = null; // running: AbortController of the current turn
const newChat = (root) => ({ id: randomUUID(), root, provider: null, model: null, session: null, messages: [] });

async function send(project, port, { message, context }, write) {
  const config = load(), provider = config.provider, model = modelOf(config, provider);
  const root = project.graph.rootAbs;
  // another folder or another model cannot continue the same memory
  if (!chat || chat.root !== root || (chat.provider && (chat.provider !== provider || chat.model !== model))) { chat = newChat(root); write({ type: 'reset' }); }
  const apiKey = keyOf(config, provider);
  if (PROVIDERS[provider].env && !apiKey) throw new Error(`No API key for ${PROVIDERS[provider].name}. Add one in Settings.`);
  Object.assign(chat, { provider, model });
  const answer = { role: 'assistant', parts: [] };
  chat.messages.push({ role: 'user', parts: [{ type: 'text', text: message }] }, answer);
  const emit = (e) => {
    const last = answer.parts[answer.parts.length - 1];
    if (e.type === 'text' && last?.type === 'text') last.text += e.text; else answer.parts.push({ ...e });
    write(e);
  };
  const tools = makeTools(project, emit), signal = running.signal;
  const text = context ? `${message}\n\n[On screen: ${context}]` : message;
  try {
    if (provider === 'subscription') chat.session = (await claudeTurn({ text, model, session: chat.session, port, tools, emit, signal })).session;
    else await (await import('./langchain.mjs')).langchainTurn({ text, provider, model, apiKey, thread: chat.id, tools, emit, signal });
    if (signal.aborted) emit({ type: 'note', text: 'Stopped.' });
  } catch (e) {
    emit(signal.aborted ? { type: 'note', text: 'Stopped.' } : { type: 'error', text: String(e.message || e).slice(0, 600) });
  }
}

// Returns true when the request was one of ours.
export async function handleAi(req, res, { url, port, project, readBody, json }) {
  const post = async (limit) => {
    if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) throw new Error('POST JSON only');
    return readBody(req, limit);
  };
  try {
    if (url === '/mcp') {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return true; }
      const r = await mcpRequest(req.headers.authorization, await post(1_000_000));
      if (r.body) json(res, r.status, r.body); else { res.writeHead(r.status); res.end(); }
    } else if (url === '/api/ai/config') {
      if (req.method === 'GET') json(res, 200, publicConfig());
      else {
        const { provider, model, key } = await post(), config = load();
        if (!Object.hasOwn(PROVIDERS, provider)) return json(res, 400, { error: 'unknown provider' }), true;
        config.provider = provider;
        if (typeof model === 'string') config.models[provider] = model.trim();
        if (typeof key === 'string') { if (key.trim()) config.keys[provider] = key.trim(); else delete config.keys[provider]; }
        save(config);
        json(res, 200, publicConfig(config));
      }
    } else if (url === '/api/chat' && req.method === 'GET') {
      json(res, 200, { messages: chat && chat.root === project?.graph.rootAbs ? chat.messages : [], busy: !!running });
    } else if (url === '/api/chat') {
      const body = await post(50_000);
      if (!project) return json(res, 409, { error: 'no folder loaded' }), true;
      if (running) return json(res, 409, { error: 'still answering the last question' }), true;
      if (typeof body.message !== 'string' || !body.message.trim()) return json(res, 400, { error: 'empty message' }), true;
      const controller = (running = new AbortController());
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
      res.on('close', () => controller.abort()); // the page was closed or reloaded, or Stop was pressed
      const write = (e) => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(e) + '\n'); };
      try { await send(project, port, body, write); } catch (e) { write({ type: 'error', text: String(e.message || e) }); }
      finally { running = null; }
      write({ type: 'done' });
      res.end();
    } else if (url === '/api/chat/reset') {
      await post();
      running?.abort(); chat = null;
      json(res, 200, {});
    } else return false;
  } catch (e) {
    if (res.headersSent) res.end(); else json(res, 400, { error: String(e.message || e) });
  }
  return true;
}
