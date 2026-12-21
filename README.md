# CodeGlobe

Point it at a folder, get an infinite-zoom map of the code.

Folders contain files, files contain their real code. Zoom from folder names to file names, symbol
names and syntax-highlighted code, follow who calls what, and ask an AI how something works and see the answer drawn
on the map.

## Quick start

Needs Node.js 22.22.2 or newer.

    npm install
    npm start

Open http://localhost:4747 and open a folder (or reopen a recent one). The map lives at `/map`; **Open folder** (`o`)
switches to another one.

You can also pass the folder on the command line:

    node bin/codeglobe.mjs [folder] [--port 4747] [--json graph.json] [--eager]

| Option | Effect |
|---|---|
| `--port` | Port to listen on (default 4747) |
| `--json` | Also write the analysed graph to a file |
| `--eager` | Look up all language-server call edges at load time instead of on click |

## Using the map

- **Zoom** for more detail: folder names → file names → symbol names → code.
- **Click a symbol** to see its callers (teal) and callees (orange), on the canvas and in the side panel.
  Click an entry to fly there.
- **Click any name in the code** to see its type, definition and every use. Ctrl/Cmd+click jumps to the definition.
  Library names show the library's source (Python packages are read from the project's `.venv`/`venv`).
- **Can stop here**, in the details panel, lists where a TypeScript/JavaScript function throws and under which condition.
- **Explorer**: untick folders or files to remove them from the map; the rest re-lays out around what you were looking at.

The icon rail on the left switches between **Explorer**, **Search**, **Ask AI**, **Languages** and **Settings**.
Settings also picks which editor file links open in (VS Code, VSCodium, Cursor or Windsurf).

### Keys and mouse

| Input | Action |
|---|---|
| Scroll / drag | Zoom / pan |
| Arrows, `+`, `-` | Pan, zoom (map focused) |
| Double-click | Zoom into anything |
| `/` | Search |
| `a` | Ask AI |
| `e` | Hide or show the side panel |
| `]` | Hide or show details |
| `o` | Open folder |
| `r` | Re-read the code, keeping your place |
| `0` | Fit all |
| `Enter` | Open the file, function or folder in the middle of the screen |
| Alt+← | Back |
| Esc | Deselect and remove the flow |

## Ask AI

A chat about the loaded folder. The model investigates with read-only tools (symbol and text search, callers and
callees, subtypes, what can throw, type and definition, file lines, imports). Ask how something works and it draws a
**flow**: the steps as code boxes in the chat, numbered on the map. The code in each box is read from your files, not
written by the model. **Show path on map** draws arrows between the steps.

Each link between two steps says how CodeGlobe checked it:

| Label | Meaning |
|---|---|
| calls · checked | A call, direct or through up to five other functions |
| may call · one of several | The code allows several targets |
| returns to its caller · checked | The flow goes back up to the caller |
| calls one, then the other · checked | A third function calls the two steps in order |
| linked by `name` · checked | A name used in one step is defined in the other |
| same function | Both steps are in one function |
| both mention `x` · not proof | The same route, event or similar string appears in both |
| link not checked | Only the model says so (dashed arrow) |

Pick a provider in **Settings**:

- **Claude subscription** (default): runs your installed, signed-in `claude` program, with no other tools, no project
  settings and an empty working folder. Meant for your own use; ask Anthropic before shipping it to others.
- **Anthropic API**, **Google**, **OpenAI**: uses your API key, entered in Settings (stored in
  `~/.config/codeglobe/config.json`, mode 0600) or set as `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY` / `GEMINI_API_KEY`,
  or `OPENAI_API_KEY`.

**The code the model reads is sent to that provider.** There is one conversation at a time, kept until **New chat**,
a change of folder, provider or model, or a server restart. `claude` keeps its own transcript of subscription chats
under `~/.claude`.

## Languages

TypeScript/JavaScript and Python language servers are bundled. The others are used when installed on your machine;
the ⓘ button in the **Languages** view shows how.

| Language | Server |
|---|---|
| TypeScript, JavaScript | `typescript-language-server` (bundled) |
| Python | `pyright` (bundled) |
| Rust | `rust-analyzer` |
| Go | `gopls` |
| C, C++, Objective-C | `clangd` |
| Java | `jdtls` |
| Swift | `sourcekit-lsp` |
| PHP | `intelephense` or `phpactor` |
| C# | `csharp-ls` |
| Ruby | `ruby-lsp` or `solargraph` |
| Terraform (`.tf`, `.tfvars`) | `terraform-ls` for the blocks as symbols; the links between them (`var.x`, `local.x`, `module.x.y`, `data.t.n`, `type.name`, and a module call's inputs and outputs) are read from the text, within a folder, since a folder is a module |

Files of a language without a running server still appear on the map, without symbols.

## How it works

- **Symbols** come from a real language server, spoken to over stdio.
- **TypeScript and JavaScript call graph** is CodeGlobe's own, built on the TypeScript compiler. It follows direct calls,
  `new`, getters, setters and JSX, sends calls on interfaces and base classes to every override, and follows callbacks,
  props and handler tables as values. Uncertain links are drawn dashed.
- **Other languages** use the language server's call hierarchy, looked up when you click a symbol.
- **One side panel.** Details of what you click replace the explorer or search while open (`‹ Search` goes back); beside the chat they sit on the right. Callers are counted and grouped by folder, and a caller's line shows when you point at it. Past a few links, arrows are bundled per closed folder or unreadable file, with a count, and split as you zoom in. Search with nothing typed lists where the program starts and the most used functions.
- Compiled output beside its source (`lib/` next to `src/`) starts hidden; the explorer says how many files and lets you show them. `Enter` opens what is in the middle of the screen. The map never leaves you with nothing in view.
- **Following a link without losing your place.** Point at a caller or callee in the panel and a small card shows the other end while the other arrows fade. Click one and the map flies there with your starting function still outlined ("start: …"), and the panel shows `↩ name · caller 2 of 4 ‹ ›` to try the next one or go back (`Esc`, or the `↩` button).
- **Import arrows** exist for TypeScript/JavaScript (honouring tsconfig paths), Python and C-family `#include`.
- **The map**: folders are folder shapes, placed by who imports whom, and each file is one continuous column (files over
  600 lines are cut into several). A closed
  folder shows its name, file count and a faint outline of what is inside, and code fades in as you zoom.

The server listens on `127.0.0.1` only and rejects requests from other hosts and origins. Note that the page can open
any folder your user can read.

## Known limits (v0.1)

- Framework wiring, events, HTTP and SQL are not in the call graph. Firebase `httpsCallable('name')` is followed by name.
- Files over 300 KB are skipped, as are `node_modules`, `dist`, `build`, `target`, `vendor`, `venv` and hidden folders.
- Opening a folder from the browser stops at 10,000 code files.
- Lines are clipped at 140 columns.
- Analysis takes about 30 s per 1,700 files.

## Development

    npm test

See [CLAUDE.md](CLAUDE.md) for the code layout and conventions, and [docs/ai-chat-design.md](docs/ai-chat-design.md)
for the design behind Ask AI.
