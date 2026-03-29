# Design Document: RepoMind 
**Version:** 1.0  
**Type:** Model Context Protocol (MCP) Server / AI Context Engine  

## 1. Executive Summary & Problem Statement
Current AI coding agents (Cursor, Claude Code, Copilot) rely on context window brute-forcing and stateless retrieval (RAG). This leads to the **"AI Death Loop"**: the AI encounters a bug, attempts a fix, fails, forgets it failed, and attempts the exact same fix again later. It loses track of overarching architectural constraints and wastes tokens reading massive, irrelevant files.

**The Solution:** RepoMind is a local, lightweight MCP server that gives AI agents a traversable, persistent memory. It maps the codebase structurally and semantically, while maintaining a strict "State Ledger" of bugs, roadmaps, and failed attempts. It actively compresses context to save tokens and prevent looping.

---

## 2. Product Requirements (PRD)

### User Personas
1.  **The AI Agent (Primary User):** Interacts with RepoMind purely through MCP function calling (JSON tool execution). Needs low-latency, highly structured data.
2.  **The Developer (Secondary User):** Installs the tool locally. Interacts via a lightweight local dashboard to manually oversee or correct the AI’s "memory."

### Core Use Cases to Solve
* **Preventing Hallucinated Loops:** If an agent fails to fix a bug 3 times, RepoMind must block the 4th attempt with a summarized rule (e.g., *"Do not modify `auth.ts`; CORS issues must be fixed in the API gateway"*).
* **Targeted Retrieval:** The agent must be able to load a single 20-line function and its exact dependencies, rather than loading three 1,000-line files.
* **State Persistence:** Memory must survive the developer hitting "Clear Chat" in their IDE.

### Feature Prioritization

| Priority | Feature | Description |
| :--- | :--- | :--- |
| **P0** | **The Tripartite Database** | AST-based Graph Map, Vector Semantic Store, and SQLite State Ledger. |
| **P0** | **MCP Interface** | Exposing the database to Claude/Cursor via standardized tools. |
| **P0** | **File Watcher** | Real-time updating of the databases on file save. |
| **P1** | **Active Compression** | Background task that summarizes and prunes failed approaches. |
| **P2** | **Local Web UI** | A `localhost:3000` dashboard for developers to view/edit the ledger. |

---

## 3. System Architecture

The system runs entirely locally to ensure zero latency and complete privacy. It acts as a middleware server between the developer's codebase and their AI IDE.

### Component 1: The Observer (File System Watcher)
Uses native OS file watching (e.g., `chokidar` in Node.js) to monitor the workspace. 
* On file save, it triggers a lightweight AST re-parse only for the modified file (Dirty-Flag system).

### Component 2: The Tripartite Brain (Data Layer)
To keep setup frictionless, avoid heavy standalone databases (like Neo4j or Postgres). Everything runs in embedded, serverless databases.
1.  **Structural Graph (`sqlite-graph` or lightweight NetworkX equivalent):** * Parses code via **Tree-sitter**.
    * Stores Nodes (Files, Classes, Functions) and Edges (Imports, Calls, Inherits).
2.  **Semantic Vector Store (Local `ChromaDB` or `sqlite-vss`):**
    * Embeds function docstrings and summaries using a fast, local embedding model (e.g., `all-MiniLM-L6-v2` via ONNX).
3.  **The State Ledger (`SQLite`):**
    * Stores `Issues`, `Attempted_Solutions` (foreign key to Issues), and `Architectural_Rules`.

### Component 3: The Model Context Protocol (MCP) Server
This is the API layer. It translates the AI's requests into database queries and returns perfectly formatted, token-optimized context.

---

## 4. Implementation Details: The MCP Tools (API)

These are the exact tools exposed to the AI via JSON Schema.

* `get_architecture_map(target_node: string)`
    * **Action:** Queries the GraphDB.
    * **Returns:** A skeleton view. Example: *"File `user_service.ts` contains class `UserService`. It imports `redis_client`. It contains functions: `login()`, `logout()`. DO NOT load full file unless editing."*
* `query_state_ledger(issue_keyword: string)`
    * **Action:** Semantic search on the SQLite State Ledger.
    * **Returns:** Current status, known constraints, and summarized failed approaches.
* `record_attempt(issue_id: string, approach: string, result: string)`
    * **Action:** The AI is strictly prompted to call this *every time* it runs a test or saves a file to fix a bug. It writes its outcome to the ledger.
* `request_code_block(file_path: string, function_name: string)`
    * **Action:** Uses Tree-sitter to slice out and return *only* the requested function, saving thousands of tokens.

---

## 5. Active Context Compression (The Secret Sauce)

To prevent the State Ledger from bloating and consuming too many tokens itself, implement a background pruning algorithm.

1.  **The Threshold:** When an `Issue` in the ledger accrues more than 3 `Attempted_Solutions` with a `result == "failed"`.
2.  **The Trigger:** RepoMind uses a local LLM call (or a fast API call via the developer's existing key) to summarize the raw diffs and error logs.
3.  **The Prune:** * *Input:* "Attempt 1: changed X, failed with error Y. Attempt 2: changed Z, failed with error Y."
    * *Output Rule:* "Modifying X and Z causes Error Y. This approach is invalid."
    * The raw attempts are deleted from the database, replaced by the single Output Rule.

---

## 6. Trade-offs and Constraints

* **Trade-off: Setup Friction vs. Power.** * *Constraint:* Developers hate installing dependencies (Python, Docker, DBs) just to run a plugin. 
    * *Solution:* The entire application must be compiled into a single executable binary (using tools like `pkg` or Go) containing the embedded SQLite databases. Zero configuration required.
* **Trade-off: Real-time parsing vs. CPU Load.**
    * *Constraint:* Re-parsing the AST on every keystroke will drain laptop batteries and cause IDE lag.
    * *Solution:* Debounce file parsing. Only run the Tree-sitter updates and embedding generation 2 seconds after the user (or AI) *saves* the file, never on active typing.
* **Trade-off: AI Compliance.**
    * *Constraint:* The AI might ignore the tools and try to guess the code anyway.
    * *Solution:* The MCP server passes a strict system prompt override: *"You are integrated with RepoMind. You MUST call `query_state_ledger` before writing any code. You MUST call `record_attempt` after testing."*

---

## 7. Go-To-Market & Setup Architecture

1.  **Core Framework:** Build the MCP Server using the official TypeScript MCP SDK.
2.  **Local Setup:** * Developer runs `npx repomind init` in their project directory.
    * This creates a hidden `.repomind/` folder containing the SQLite databases.
    * Developer adds the RepoMind command to their `claude_desktop_config.json` or Cursor MCP settings.
3.  **Onboarding the AI:** * The first time the AI connects, RepoMind triggers a background indexing process, reading the AST and building the baseline graph.