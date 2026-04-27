# RepoMind

**RepoMind** is a local [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server built for **cybersecurity-oriented code workflows**. It gives coding agents **persistent, structured security memory** of a repository: a navigable code graph for attack-surface mapping, a durable **state ledger** of findings and remediation attempts, and optional **semantic search** over indexed symbols for threat hunting and secure code review.

It is designed to mitigate repeated failed fixes and token-inefficient file loading while improving security triage quality by keeping state on disk across sessions and exposing it through a small, well-defined tool API.

This document describes the system’s behavior, architecture, and usage.

---

## 1. Motivation

Large language model agents in IDEs typically rely on a limited context window and ephemeral chat history. In security analysis and incident-response style debugging, this can lead to repeated dead ends: the model may forget prior mitigation attempts, re-apply ineffective patches, or read entire files when only a vulnerable function is relevant. RepoMind addresses this by:

1. **Structural retrieval** — Summaries of files, types, and symbols with relationships (imports, containment), so agents can map potential risk paths before loading code.
2. **Ledger-backed memory** — Security issues, remediation attempts, and guardrail rules stored in SQLite, surviving “clear chat” or new sessions.
3. **Targeted code slices** — Returning only the requested function or line range for focused vulnerability analysis.
4. **Semantic retrieval (optional)** — Local embeddings over symbol text for natural-language security queries when keyword search is insufficient.

Everything runs **on the developer’s machine**; no cloud index is required for core operation, helping teams keep sensitive source and findings local.

---

## 2. System overview

RepoMind runs as a **Node.js** process that speaks MCP over **stdio** (JSON-RPC). The host (Cursor, Claude Desktop, or other MCP clients) connects to `repomind serve` and invokes tools by name. A separate **HTTP dashboard** can be started for human inspection and editing of the ledger.

At a high level:

```
┌─────────────────────────────────────────────────────────────────────┐
│                        MCP host (IDE / Claude)                      │
└───────────────────────────────┬─────────────────────────────────────┘
                                │ stdio (MCP)
┌───────────────────────────────▼─────────────────────────────────────┐
│  RepoMind process                                                   │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────────────┐   │
│  │ MCP server   │  │ Indexer      │  │ File watcher (chokidar)  │   │
│  │ (tools)      │──│ parsers      │  │ debounced re-index       │   │
│  └──────┬───────┘  └──────┬───────┘  └──────────────────────────┘   │
│         │                 │                                         │
│         │         ┌───────▼───────────────────────────────────────┐ │
│         │         │ Embedding service (optional, background)      │ │
│         │         │ @xenova/transformers — MiniLM vectors         │ │
│         │         └───────┬───────────────────────────────────────┘ │
│         │                 │                                         │
│         └────────┬────────┘                                         |
│                  │                                                  |
│                  ▼                                                  |
│         ┌────────────────────────────────────────┐                  |
│         │ SQLite (WAL) — .repomind/repomind.db   │                  |
│         │ • Graph (nodes/edges)                  │                  |
│         │ • Ledger (issues, attempts, rules)     │                  |
│         │ • FTS5 (ledger search)                 │                  |
│         │ • code_embeddings (vectors)            │                  |
│         └────────────────────────────────────────┘                  |
└─────────────────────────────────────────────────────────────────────┘
```

---

## 3. Architecture

### 3.1 Tripartite data layer

The implementation uses a **single SQLite database** rather than separate graph or vector servers, to minimize operational footprint.


| Subsystem            | Role                                                                                                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Structural graph** | Tables for **nodes** (files, classes, functions, methods, interfaces, etc.) and **edges** (imports, calls, `contains`, etc.). Populated by language-specific parsers.                                         |
| **State ledger**     | **Security issues**, **remediation attempts** (with outcomes), and **defensive architectural rules**. FTS5 backs keyword search over ledger text; issues support short-ID resolution for convenience.          |
| **Semantic index**   | Table **code_embeddings** stores normalized embedding vectors (BLOB) per symbol chunk, computed asynchronously after a successful parse. Search uses cosine similarity via dot product on normalized vectors. |


Foreign keys and WAL mode keep updates consistent; the ledger FTS index is maintained when entities are inserted or removed.

### 3.2 Parsing model

Parsers implement a common interface and are registered by file extension. They use **deterministic, line-oriented extraction** (brace counting, indentation, regex) rather than shipping native grammar binaries—trading perfect AST fidelity for portability and zero extra native build steps beyond `better-sqlite3`.

Supported extensions include JavaScript/TypeScript, Python, Go, Rust, and Java (see §7).

### 3.3 Indexing pipeline

1. **Initial / full index** — Walks the workspace (skipping common directories such as `node_modules`, `.git`, `dist`, virtualenvs, etc.).
2. **Per-file** — Content is hashed (SHA-256). Unchanged files skip re-parsing.
3. **Graph update** — Nodes and edges for that file are replaced transactionally.
4. **Embeddings** — Unless disabled, symbol chunks are queued for background embedding and written to `code_embeddings`.

### 3.4 File watcher

**chokidar** watches the workspace with **debouncing** (default two seconds after save-related events) so parsing does not run on every keystroke. Saves trigger incremental re-indexing of touched files.

### 3.5 Active context compression

When an issue accumulates **three or more failed remediation attempts**, a **compression pass** can collapse raw attempts into a **single defensive rule** and mark the issue blocked (implementation details in `src/compression.ts`). The default rule text is **deterministic**; a commented path is provided to swap in **LLM-generated** summaries (e.g. OpenAI-compatible APIs) for richer prose—see source comments for the exact switch-over steps.

### 3.6 MCP surface

Tools are registered with the official TypeScript MCP SDK (`@modelcontextprotocol/sdk`). Arguments are validated with **Zod** schemas. Responses are plain text optimized for agent consumption.

---

## 4. MCP tools reference


| Tool                   | Description                                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_architecture_map` | Resolve a symbol or file name to a **skeleton**: file, type, lines, contained symbols, import edges where modeled. Useful for attack-surface mapping. |
| `query_state_ledger`   | **FTS-backed** search over security issues, remediation attempts, and rules by keyword or phrase.                                                     |
| `record_attempt`       | Append a remediation attempt to an issue (create issue if needed); triggers compression checks; may **block** further failed attempts after repeats. |
| `request_code_block`   | Return a **symbol slice** or explicit line range from a file path (workspace-relative or absolute) for targeted review.                             |
| `create_issue`         | Create a tracked security issue with optional description and related file paths.                                                                     |
| `add_rule`             | Insert a durable security or architecture rule surfaced in ledger queries.                                                                            |
| `reindex`              | Full workspace re-index; reports graph and embedding counts (embeddings may still be processing in the background).                                 |
| `semantic_search_code` | Natural-language search over **indexed symbol embeddings** for threat-oriented code discovery (disabled when `REPOMIND_DISABLE_EMBEDDINGS=1`).       |
| `get_status`           | Summary: graph stats, embedding count, open issues, rules.                                                                                          |


**Recommended agent protocol (conceptual):** query the ledger before substantive edits; use `get_architecture_map` / `semantic_search_code` to narrow scope; use `request_code_block` for edits; record outcomes with `record_attempt` after verification.

---

## 5. Installation and build

**Requirements:** Node.js **≥ 18**.

```bash
git clone <repository-url>
cd RepoMind
npm install
npm run build
```

The CLI entry point is `dist/index.js` (see `package.json` `bin`).

---

## 5.1 Step-by-step quickstart (Cursor, local machine)

If you want a single checklist from "fresh clone" to "usable in Cursor", follow this sequence.

1. **Clone and install**

   ```bash
   git clone <repository-url>
   cd RepoMind
   npm install
   ```

2. **Build the project**

   ```bash
   npm run build
   ```

   What this does:
   - Compiles TypeScript into `dist/`.
   - Produces `dist/index.js` (the CLI + MCP entry point).

   Quick verification:
   - Confirm the file exists: `dist/index.js`.

3. **Initialize RepoMind database for your target workspace**

   For this repository itself:

   ```bash
   node dist/index.js init --path "C:/Users/prana/OneDrive/Desktop/RepoMind"
   ```

   What this does:
   - Creates `.repomind/repomind.db` inside the workspace.
   - Runs the first full index.

   Quick verification:
   - `.repomind/repomind.db` exists in the target workspace.
   - Command output reports indexing finished.

4. **Add MCP server config in Cursor**

   Put this in `~/.cursor/mcp.json` (Windows example shown):

   ```json
   {
     "mcpServers": {
       "repomind": {
         "command": "node",
         "args": [
           "C:/Users/prana/OneDrive/Desktop/RepoMind/dist/index.js",
           "serve",
           "--path",
           "C:/Users/prana/OneDrive/Desktop/RepoMind"
         ]
       }
     }
   }
   ```

   Important:
   - First path must be the actual built `dist/index.js`.
   - `--path` must be the workspace root that contains `.repomind/`.

5. **Reload Cursor so MCP config is picked up**

   - Close and reopen Cursor (or use the command to reload window).
   - Open your project workspace again.

6. **Confirm RepoMind is available**

   In Cursor agent chat, ask for a RepoMind tool call such as:
   - "Run `get_status` from RepoMind"
   - "Run `get_architecture_map` for symbol `<your symbol>`"

   If this succeeds, MCP wiring is complete.

7. **First useful workflow after setup**

   - Before changing code: query history/rules with `query_state_ledger`.
   - Narrow scope with `get_architecture_map` or `semantic_search_code`.
   - Pull only the needed code with `request_code_block`.
   - After trying a fix and testing: store outcome with `record_attempt`.

8. **When code changes, re-index**

   - Incremental updates happen while serving (watcher).
   - If things feel stale, force refresh:

   ```bash
   node dist/index.js reindex --path "C:/Users/prana/OneDrive/Desktop/RepoMind"
   ```

9. **Optional: run dashboard for manual inspection**

   ```bash
   node dist/index.js dashboard --path "C:/Users/prana/OneDrive/Desktop/RepoMind" --port 3000
   ```

   Then open `http://127.0.0.1:3000`.

10. **Common setup mistakes**
    - Running `serve` before `npm run build` (missing `dist/index.js`).
    - Wrong `--path` (points to a different folder than intended).
    - Editing `mcp.json` but not reloading Cursor.
    - No `.repomind/repomind.db` because `init` was never run.

---

## 6. CLI commands


| Command                                          | Purpose                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------- |
| `repomind init [--path <dir>]`                   | Create `.repomind/`, run first full index, print sample MCP config. |
| `repomind serve [--path <dir>]`                  | Start the **MCP server** on stdio (use this in IDE MCP settings).   |
| `repomind status [--path <dir>]`                 | Print graph statistics and open ledger items.                       |
| `repomind dashboard [--path <dir>] [--port <n>]` | Start the **local web UI** (default `http://127.0.0.1:3000`).       |


Examples:

```bash
node dist/index.js init --path /path/to/your/project
node dist/index.js serve --path /path/to/your/project
node dist/index.js dashboard --path /path/to/your/project --port 3000
```

---

## 7. Connecting MCP clients

### Cursor

Add to `.cursor/mcp.json` (or the project-level equivalent):

```json
{
  "mcpServers": {
    "repomind": {
      "command": "node",
      "args": [
        "/absolute/path/to/RepoMind/dist/index.js",
        "serve",
        "--path",
        "/absolute/path/to/your/workspace"
      ]
    }
  }
}
```

### Claude Desktop

Merge the same `command` / `args` structure into `claude_desktop_config.json` under `mcpServers.repomind`.

The `**--path**` argument must point at the **root of the project** you want indexed (the directory containing `.repomind` after `init`).

---

## 8. Configuration and environment


| Variable                        | Effect                                                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `REPOMIND_DISABLE_EMBEDDINGS=1` | Skips embedding generation and semantic search; graph and ledger unchanged. Useful for CI or constrained environments. |
| `REPOMIND_EMBEDDING_MODEL`      | Override the default `Xenova/all-MiniLM-L6-v2` transformer model id for `@xenova/transformers`.                        |


Embedding models are downloaded on first use to the local Hugging Face cache (typical size on the order of tens of megabytes for MiniLM).

For **LLM-based compression** (optional, off by default), see inline documentation in `src/compression.ts`—including `OPENAI_API_KEY` / `REPOMIND_OPENAI_API_KEY` style configuration.

---

## 9. On-disk layout

```
workspace/
├── .repomind/
│   └── repomind.db      # SQLite database (WAL files may appear alongside)
└── …                     # Your source tree
```

Add `.repomind/` to `.gitignore` if the ledger should not be committed (default `init` may append this when a `.gitignore` exists).

---

## 10. Web dashboard

The dashboard exposes read-only and simple mutating operations over HTTP: **summary**, **security issues** (including status updates), **rules** (create/delete), and **semantic search** against the same database as the MCP server. Run it only on trusted networks; it binds to **127.0.0.1** by default.

---

## 11. Packaging a standalone binary

`npm run package:binary` invokes **pkg** to produce a Windows executable (see `package.json`). Native modules (`better-sqlite3`) and transformer assets are listed under `pkg.assets`. If the binary fails to load SQLite or models, run from Node (`node dist/index.js …`) or adjust asset paths per [pkg documentation](https://github.com/vercel/pkg).

---

## 12. Limitations and caveats

- **Parsers are heuristic** — Edge cases in complex macros, generated code, or unusual syntax may not appear in the graph.
- **Call graph completeness** — Static resolution of imports and calls is best-effort; dynamic imports and reflection are not fully modeled.
- **Semantic search** — Coverage is limited to indexed symbol text; very large repos may incur noticeable embedding time on first index.
- **Agent compliance** — Tools cannot force an LLM to call them; project instructions should reinforce ledger and retrieval usage.

---

## 13. Repository layout (source)

```
src/
├── index.ts              # CLI: init, serve, status, dashboard
├── server.ts             # MCP tool registration
├── indexer.ts            # Indexing and graph updates
├── watcher.ts            # Filesystem watcher
├── compression.ts        # Ledger compression (deterministic + LLM hook comments)
├── db/                   # SQLite schema, graph store, ledger
├── embeddings/           # Transformers.js embedder, vector store, queue
├── parser/               # Language parsers and registry
└── web/                  # Express dashboard
```

---

## 14. License

MIT — see repository metadata.

---

## 15. Citing or referencing

If you describe RepoMind in documentation or papers, you may refer to it as a **local MCP server for cybersecurity-focused repository memory**, combining **structural code indexing**, a **SQLite security ledger**, and **optional neural embeddings** for semantic symbol retrieval.