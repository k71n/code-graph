# Ask AI: research and design

Status: built 2026-12-19, following option B (see `src/ai/`, `web/chat.js`). Researched the same day.

Differences from the proposal below: links are `calls`, `uses`, `same function`, `text` or `unverified` (see README); `get_symbol` and `read_lines` cap at 200 lines; `claude -p` reaches the tools through
a small MCP endpoint in `src/ai/claude.mjs`, so `@modelcontextprotocol/sdk` was not needed; the chat cannot be resized.

## Recommendation in one paragraph

Add an **Ask AI** view to the rail. Write CodeGlobe's knowledge (symbols, language server, files) **once, as read-only tools**, and run them under two engines: **LangChain `createAgent`** (which runs on LangGraph) for Anthropic, Google and OpenAI API keys, and **`claude -p`** for a Claude subscription, reaching the same tools over MCP. A flow is a tool call, `show_flow`, where **the model picks line ranges and explains them, and CodeGlobe supplies the code and checks each link**. The chat renders it as a card of stacked code boxes. The canvas only highlights and centres.

## 1. The problem, split up

| # | Question | Answer | Confidence |
|---|---|---|---|
| 1 | Who runs the agent loop? | LangChain for API keys, Claude Code for the subscription | High (tested) |
| 2 | How does the model learn about the code? | Read-only tools over the existing graph and language server | High |
| 3 | How is memory kept? | Per chat, in the server process | High |
| 4 | How is a flow built without invented code? | Model sends references, server fills in code and checks links | High |
| 5 | How does a flow reach the UI? | One declarative component, A2UI-shaped, our own renderer | Medium |

## 2. What was checked

**Tested on this machine** (Claude Code 2.1.353, a throwaway MCP server with one fake tool, Haiku):

- `claude -p` with `--tools "" --strict-mcp-config --mcp-config … --setting-sources ""` saw **only** our tool: no Bash, Read or Edit.
- It ran on the subscription (`apiKeySource: none`), called the tool, and streamed partial text.
- `--resume <session id>` remembered the earlier turn.
- Wall time was about 2.3 s with a tool call and 1.5 s without.
- `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` turns off Claude Code's own memory.
- The tool call and its arguments appear in the `stream-json` output, so CodeGlobe can render from them.

**From documentation:**

- `claude -p` run inside a folder executes that project's hooks and `.mcp.json` servers with no trust prompt ([headless docs](https://code.claude.com/docs/en/headless)). **It must never run inside the analysed repo.**
- `--bare` does not use the subscription login, and the docs say it will become the default for `-p` later. Do not use it, and pin the behaviour with a startup check.
- Third-party developers may not offer claude.ai login or route requests through subscription credentials for their users; a user signing in to the unmodified Claude Code binary is allowed ([legal page](https://code.claude.com/docs/en/legal-and-compliance)).
- `@langchain/google` is the current Gemini package; `@langchain/google-genai` is legacy.
- LangChain's `createAgent` takes a checkpointer keyed by `thread_id`, and tools can stream custom events through `config.writer`.
- [A2UI 1.0](https://a2ui.org/specification/v1.0-a2ui/) is a catalog-based protocol for agent-driven UI with several message types.

Current npm versions: `langchain` 1.6.13, `@langchain/langgraph` 1.8.1, `@langchain/anthropic` 1.6.10, `@langchain/openai` 1.9.0, `@langchain/google` 0.2.22, `@langchain/mcp-adapters` 2.0.3.

## 3. Options compared

### How to support the subscription

Scores 1 to 5 are my judgement, weighted by what matters here.

| Criterion (weight) | A. Wrap `claude -p` as a LangChain chat model | B. Two engines, shared tools | C. Everything through `claude -p` |
|---|---|---|---|
| Works reliably (3) | 2 | 5 | 5 |
| Meets "use LangChain" (3) | 5 | 4 | 1 |
| Meets all four providers (3) | 5 | 5 | 1 |
| Little code to maintain (2) | 2 | 3 | 5 |
| Speed (1) | 2 | 4 | 4 |
| **Weighted total** | **42** | **52** | **35** |

**A** looks tidiest but `claude -p` is an agent, not a chat model. Tool calling would have to be faked with JSON output, a new process started for every step, and the history re-sent each time.
**B** costs a second small adapter. Both adapters emit the same events, so the UI cannot tell them apart.

B wins unless you require every provider to go through LangGraph. In that case choose A.

### Graph shape

A custom `StateGraph` (plan, gather, verify, present) would force the steps in order. It is more code and only helps the LangChain engine. Start with `createAgent` and put the checking **inside the `show_flow` tool**, so both engines get it. Move to a custom graph only if answers show the model skipping investigation.

## 4. Design

```
browser: chat view ──POST /api/chat (streamed events)──► server
                                                          │
                              ┌───────────────────────────┴──────────────┐
                              │ LangChain createAgent     claude -p      │
                              │ (Anthropic/Google/OpenAI) (subscription) │
                              └───────────┬───────────────────┬──────────┘
                                 direct call              MCP over HTTP
                                          └──── src/ai/tools.mjs ────┘
                                                   │
                                   graph + language server (analyze.mjs)
```

Events to the browser: `text`, `tool` (name and short argument, shown as "looking at callers of `useBoard`"), `flow`, `done`, `error`.

### Tools

| Tool | Returns | Built on |
|---|---|---|
| `search_symbols(query)` | ids, kind, file, line | graph symbols |
| `get_symbol(id)` | source and signature | graph, file lines |
| `call_graph(id, direction, depth ≤ 3)` | callers or callees with call lines | existing `query()` |
| `inspect(file, line, name)` | type, definition, references | existing `inspect()` |
| `search_text(pattern)` | matching lines, capped | file lines |
| `read_lines(file, start, end)` | code, capped | file lines |
| `file_imports(file)` | imports in and out | graph imports |
| `show_flow(title, steps)` | accepted, or what is wrong | new |

All are read-only and limited to the loaded folder. Each message also carries the current selection, so "how does **this** work?" works.

`search_text` matters: the call graph misses HTTP requests, events, callbacks passed as props and database triggers.

### The flow

The model sends only references:

```json
{ "title": "Creating an issue",
  "steps": [
    { "id": "1", "file": "src/ui/ProjectPage.tsx", "start": 174, "end": 180,
      "title": "User submits the form", "why": "…",
      "next": [{ "to": "2", "label": "on submit" }] }
  ] }
```

The server then:

1. rejects unknown files, bad ranges, more than 12 steps or more than 30 lines per step;
2. attaches the real code from disk, so the model cannot invent any;
3. marks each link **verified** (the language server confirms the call) or **inferred** (the model's reading);
4. returns errors to the model so it can fix them.

In the chat:

```
Creating an issue                                    4 steps
┌ 1  User submits the form        ProjectPage.tsx:174 ┐
│  <NewIssueDialog … />                               │
└─────────────────────────────────────────────────────┘
        │ calls · verified
┌ 2  Mutation is prepared               hooks.ts:41 ┐
│  …                                                 │
└─────────────────────────────────────────────────────┘
        ┆ HTTP request · inferred
┌ 3  …
```

(Lines and names above are illustrative.)

- Clicking a step centres the canvas on it and highlights its lines. The other steps get a faint numbered outline.
- `↑` and `↓` move between steps.
- Branches are listed under a step with their labels. No second graph is drawn inside the chat.
- While a flow is open, the details panel closes to leave room for the map.

### A2UI

Use its idea, not the whole protocol: the agent sends a **declarative component** (`{ "component": "CodeFlow", … }`), never HTML, and the client renders it. There is one component and one client, so the full protocol (surfaces, data model, catalogs, function calls) adds work with no benefit now. The shape maps onto an A2UI custom catalog later if other clients need it.

### Memory

One chat, one thread. LangChain: `MemorySaver`. Claude: the session id plus `--resume`. The server also keeps the displayed messages, so a page reload or Refresh restores the chat. It is lost when the server stops, which is fine while sessions are out of scope. Switching provider starts a new chat.

After Refresh, symbol ids change. A flow keeps file, lines and the code it showed, and says **stale** if those lines no longer match.

### Settings

- Provider: Claude subscription, Anthropic API, Google, OpenAI.
- Model: a text field with a per-provider default.
- API key per provider, saved by the server in `~/.config/codeglobe/config.json` (mode 0600). The browser can set or clear it but never read it back. Environment variables work too.
- "Claude subscription" shows whether `claude` is installed and signed in.

### Running `claude -p` safely

- Working directory: an empty temporary folder, never the repo.
- Flags: `--tools "" --strict-mcp-config --setting-sources "" --permission-mode dontAsk`, with only CodeGlobe's tools allowed.
- Environment: disable auto-memory, and remove `ANTHROPIC_API_KEY` so it uses the subscription rather than billing a key.
- The message goes in on stdin, never through a shell string.

## 5. What could go wrong

| Risk | Effect | Guard |
|---|---|---|
| Code is sent to a model provider | Private code leaves the machine | Say so when the provider is first set up |
| Text in the repo instructs the model | Wrong answers | Read-only tools, no shell, no web; render escaped text only |
| Confident but wrong flow | You trust a false picture | Real code only, verified/inferred labels, click to check |
| A long agent loop | Slow, costly | Cap tool rounds and result sizes, Stop button |
| `claude -p` flags change | Subscription engine breaks | Check the `init` event lists only our tools, else refuse |
| Distributing CodeGlobe with the subscription option | Terms problem | Fine for your own use as I read it; ask Anthropic before publishing. Not legal advice |
| Model output as HTML | Script injection into a server that reads your disk | Small markdown renderer that escapes everything; check `Origin` on POST |

## 6. Build order

Each step is usable on its own.

1. **Tools and the Claude subscription engine**, with a plain streaming chat view. No key needed.
2. **`show_flow`**, the flow card and canvas highlights.
3. **LangChain engine** with Anthropic, Google and OpenAI, plus the Settings fields.
4. **Polish:** selection context, Stop, stale flows, resizable chat width.

Testing: tool functions against a small fixture project; a fake model for the server stream; one manual question per real provider.

New dependencies: `langchain`, `@langchain/core`, `@langchain/langgraph`, `@langchain/anthropic`, `@langchain/openai`, `@langchain/google`, `@modelcontextprotocol/sdk`, `zod`.

## 7. Decisions for you

1. **Subscription engine:** B (recommended, outside LangGraph) or A (inside it, slower and more fragile).
2. **"Claude SDK":** I read it as the Anthropic API with your key. If you meant the Claude Agent SDK, say so.
3. **Chat placement:** in the left side panel, widened to about 440 px (recommended), or taking over the right panel.
