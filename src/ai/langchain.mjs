// The API-key engine: LangChain's createAgent (a LangGraph graph) with memory per chat thread.
import { createAgent, tool } from 'langchain';
import { MemorySaver } from '@langchain/langgraph';
import { SYSTEM } from './tools.mjs';

const memory = new MemorySaver(); // lives as long as the server: sessions are not saved yet

const MODELS = {
  anthropic: async (model, apiKey) => new (await import('@langchain/anthropic')).ChatAnthropic({ model, apiKey, maxTokens: 16000, maxRetries: 2 }),
  openai: async (model, apiKey) => new (await import('@langchain/openai')).ChatOpenAI({ model, apiKey, maxRetries: 2 }),
  google: async (model, apiKey) => new (await import('@langchain/google/node')).ChatGoogle({ model, apiKey, maxRetries: 2 }),
};

export async function langchainTurn({ text, provider, model, apiKey, thread, tools, emit, signal }) {
  const agent = createAgent({
    model: await MODELS[provider](model, apiKey),
    tools: tools.list.map((t) => tool(async (args) => (await tools.call(t.name, args)).text, { name: t.name, description: t.description, schema: t.schema })),
    systemPrompt: SYSTEM,
    checkpointer: memory,
  });
  const stream = await agent.stream({ messages: [{ role: 'user', content: text }] },
    { streamMode: 'messages', configurable: { thread_id: thread }, recursionLimit: 40, signal });
  let last = null, wrote = false;
  for await (const [chunk] of stream) {
    if (chunk.getType() !== 'ai' || !chunk.text) continue;
    if (wrote && chunk.id !== last) emit({ type: 'text', text: '\n\n' });
    last = chunk.id; wrote = true;
    emit({ type: 'text', text: chunk.text });
  }
}
