import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { GraphStore } from "./db/graph.js";
import { StateLedger } from "./db/ledger.js";
import { Indexer } from "./indexer.js";
import { CompressionEngine } from "./compression.js";
import { parseFile } from "./parser/index.js";
import type { EmbeddingService } from "./embeddings/embedding-service.js";

export function createServer(
  db: Database.Database,
  workspacePath: string,
  embeddings?: EmbeddingService
): McpServer {
  const server = new McpServer({
    name: "repomind",
    version: "1.0.0",
  });

  const graph = new GraphStore(db);
  const ledger = new StateLedger(db);
  const indexer = new Indexer(db, workspacePath, embeddings);
  const compression = new CompressionEngine(db);

  // ── Tool 1: get_architecture_map ───────────────────────────────
  server.tool(
    "get_architecture_map",
    "Query the structural graph to get a skeleton view of a file, class, or function and its dependencies. Use this BEFORE loading any full file.",
    { target_node: z.string().describe("File name, class name, or function name to look up") },
    async ({ target_node }) => {
      const map = graph.getArchitectureMap(target_node);
      const stats = graph.getStats();
      const footer = `\n--- Graph: ${stats.nodes} nodes, ${stats.edges} edges across ${stats.files} files ---`;
      return {
        content: [{ type: "text", text: map + footer }],
      };
    }
  );

  // ── Tool 2: query_state_ledger ─────────────────────────────────
  server.tool(
    "query_state_ledger",
    "Search the persistent state ledger for known issues, failed approaches, and architectural rules. You MUST call this before writing any code to fix a bug.",
    { issue_keyword: z.string().describe("Keyword or phrase describing the issue to search for") },
    async ({ issue_keyword }) => {
      const response = ledger.formatLedgerResponse(issue_keyword);
      return {
        content: [{ type: "text", text: response }],
      };
    }
  );

  // ── Tool 3: record_attempt ─────────────────────────────────────
  server.tool(
    "record_attempt",
    "Record the outcome of a bug fix attempt. You MUST call this every time you test a fix. If the issue doesn't exist yet, it will be created.",
    {
      issue_id: z.string().optional().describe("ID of an existing issue, or omit to create a new one"),
      issue_title: z.string().optional().describe("Title for a new issue (required if issue_id is omitted)"),
      approach: z.string().describe("Description of what you tried"),
      result: z.enum(["success", "failed", "partial"]).describe("Outcome of the attempt"),
      error_log: z.string().optional().describe("Error message or log output if failed"),
      diff_summary: z.string().optional().describe("Summary of code changes made"),
      related_files: z.array(z.string()).optional().describe("Files involved in this attempt"),
    },
    async ({ issue_id, issue_title, approach, result, error_log, diff_summary, related_files }) => {
      let targetIssueId = issue_id;

      if (!targetIssueId) {
        if (!issue_title) {
          return {
            content: [{ type: "text", text: "Error: Either issue_id or issue_title is required." }],
          };
        }
        const issue = ledger.createIssue(issue_title, undefined, related_files);
        targetIssueId = issue.id;
      }

      const issue = ledger.getIssue(targetIssueId);
      if (!issue) {
        return {
          content: [{ type: "text", text: `Error: Issue ${targetIssueId} not found.` }],
        };
      }

      const blockMessage = ledger.checkFailureBlock(targetIssueId);
      if (blockMessage && result !== "success") {
        return {
          content: [{ type: "text", text: blockMessage }],
        };
      }

      const attempt = ledger.recordAttempt(
        targetIssueId,
        approach,
        result,
        error_log,
        diff_summary
      );

      if (result === "success") {
        ledger.updateIssueStatus(targetIssueId, "resolved");
      }

      compression.runCompressionPass();

      const failCount = ledger.getFailedAttemptCount(targetIssueId);
      let response = `Recorded: ${result.toUpperCase()} for issue "${issue.title}" (${targetIssueId.slice(0, 8)})`;
      if (failCount >= 2 && result === "failed") {
        response += `\n⚠️ Warning: ${failCount} failed attempts. Consider a different approach.`;
      }

      return {
        content: [{ type: "text", text: response }],
      };
    }
  );

  // ── Tool 4: request_code_block ─────────────────────────────────
  server.tool(
    "request_code_block",
    "Retrieve only a specific function or class from a file — saves thousands of tokens versus loading the entire file.",
    {
      file_path: z.string().describe("Relative path to the file"),
      symbol_name: z.string().optional().describe("Name of the function, class, or method to extract"),
      start_line: z.number().optional().describe("Start line (1-indexed) for a custom range"),
      end_line: z.number().optional().describe("End line (1-indexed) for a custom range"),
    },
    async ({ file_path, symbol_name, start_line, end_line }) => {
      const absPath = path.isAbsolute(file_path)
        ? file_path
        : path.join(workspacePath, file_path);

      if (!fs.existsSync(absPath)) {
        return {
          content: [{ type: "text", text: `Error: File not found: ${file_path}` }],
        };
      }

      const content = fs.readFileSync(absPath, "utf-8");
      const lines = content.split("\n");

      if (start_line && end_line) {
        const slice = lines
          .slice(start_line - 1, end_line)
          .map((l, i) => `${start_line + i}| ${l}`)
          .join("\n");
        return {
          content: [{ type: "text", text: `📄 ${file_path} [lines ${start_line}-${end_line}]\n\n${slice}` }],
        };
      }

      if (symbol_name) {
        const nodes = graph.getNodesByFile(
          path.relative(workspacePath, absPath).replace(/\\/g, "/")
        );
        const node = nodes.find(
          (n) => n.name === symbol_name && n.start_line && n.end_line
        );

        if (node && node.start_line && node.end_line) {
          const slice = lines
            .slice(node.start_line - 1, node.end_line)
            .map((l, i) => `${node.start_line! + i}| ${l}`)
            .join("\n");

          return {
            content: [{
              type: "text",
              text: `📄 ${file_path} → ${node.type} ${node.name} [lines ${node.start_line}-${node.end_line}]\n${node.signature ? `Signature: ${node.signature}\n` : ""}\n${slice}`,
            }],
          };
        }

        const parsed = parseFile(content, absPath);
        if (parsed) {
          const findSymbol = (syms: typeof parsed.symbols): typeof parsed.symbols[0] | undefined => {
            for (const s of syms) {
              if (s.name === symbol_name) return s;
              if (s.children) {
                const found = findSymbol(s.children);
                if (found) return found;
              }
            }
            return undefined;
          };

          const sym = findSymbol(parsed.symbols);
          if (sym) {
            const slice = lines
              .slice(sym.startLine - 1, sym.endLine)
              .map((l, i) => `${sym.startLine + i}| ${l}`)
              .join("\n");

            return {
              content: [{
                type: "text",
                text: `📄 ${file_path} → ${sym.type} ${sym.name} [lines ${sym.startLine}-${sym.endLine}]\n\n${slice}`,
              }],
            };
          }
        }

        return {
          content: [{ type: "text", text: `Symbol "${symbol_name}" not found in ${file_path}. Available symbols:\n${graph.getNodesByFile(path.relative(workspacePath, absPath).replace(/\\/g, "/")).map((n) => `  • ${n.type} ${n.name} (lines ${n.start_line}-${n.end_line})`).join("\n") || "  (file not yet indexed — run indexing first)"}` }],
        };
      }

      if (lines.length <= 50) {
        const numbered = lines.map((l, i) => `${i + 1}| ${l}`).join("\n");
        return {
          content: [{ type: "text", text: `📄 ${file_path} (${lines.length} lines — small file, returning full content)\n\n${numbered}` }],
        };
      }

      const relPath = path.relative(workspacePath, absPath).replace(/\\/g, "/");
      const nodes = graph.getNodesByFile(relPath);
      const summary = nodes
        .filter((n) => n.type !== "file")
        .map((n) => `  • ${n.type} ${n.name} (lines ${n.start_line}-${n.end_line})`)
        .join("\n");

      return {
        content: [{
          type: "text",
          text: `📄 ${file_path} (${lines.length} lines — too large to return fully)\nProvide symbol_name or start_line/end_line to extract specific code.\n\nAvailable symbols:\n${summary || "  (file not yet indexed)"}`,
        }],
      };
    }
  );

  // ── Tool 5: create_issue ───────────────────────────────────────
  server.tool(
    "create_issue",
    "Create a new tracked issue in the state ledger.",
    {
      title: z.string().describe("Short title for the issue"),
      description: z.string().optional().describe("Detailed description"),
      related_files: z.array(z.string()).optional().describe("Files related to this issue"),
    },
    async ({ title, description, related_files }) => {
      const issue = ledger.createIssue(title, description, related_files);
      return {
        content: [{
          type: "text",
          text: `Created issue: "${issue.title}" (${issue.id.slice(0, 8)})\nUse this ID when calling record_attempt.`,
        }],
      };
    }
  );

  // ── Tool 6: add_rule ───────────────────────────────────────────
  server.tool(
    "add_rule",
    "Add an architectural rule to the state ledger. Rules are returned in every query_state_ledger response.",
    {
      content: z.string().describe("The rule text, e.g. 'CORS issues must be fixed in the API gateway, not in auth.ts'"),
      source_issue_id: z.string().optional().describe("Link this rule to an existing issue"),
    },
    async ({ content, source_issue_id }) => {
      const rule = ledger.addRule(content, source_issue_id);
      return {
        content: [{ type: "text", text: `Rule added: "${rule.content}" (${rule.id.slice(0, 8)})` }],
      };
    }
  );

  // ── Tool 7: reindex ────────────────────────────────────────────
  server.tool(
    "reindex",
    "Trigger a full re-index of the workspace. Use after major refactors or if the graph seems stale.",
    {},
    async () => {
      const result = indexer.indexWorkspace();
      const stats = graph.getStats();
      const emb = embeddings?.embeddingCount() ?? 0;
      return {
        content: [{
          type: "text",
          text: `Reindex complete: ${result.indexed} files indexed, ${result.skipped} skipped.\nGraph: ${stats.nodes} nodes, ${stats.edges} edges across ${stats.files} files.\nEmbeddings: ${emb} symbol vectors (background job may still be running).`,
        }],
      };
    }
  );

  // ── Tool: semantic_search_code ───────────────────────────────────
  server.tool(
    "semantic_search_code",
    "Search indexed code symbols by natural-language meaning using local embeddings (MiniLM). Use when keyword search is not enough.",
    {
      query: z.string().describe("Natural language description of what you are looking for"),
      top_k: z.number().optional().describe("Number of results (default 8, max 20)"),
    },
    async ({ query, top_k }) => {
      if (!embeddings || embeddings.isDisabled()) {
        return {
          content: [{
            type: "text",
            text: "Semantic search is disabled (REPOMIND_DISABLE_EMBEDDINGS=1) or not initialized.",
          }],
        };
      }
      const k = Math.min(20, Math.max(1, top_k ?? 8));
      const results = await embeddings.searchNaturalLanguage(query, k);
      if (results.length === 0) {
        return {
          content: [{
            type: "text",
            text: "No embedding matches. Run reindex after indexing files, or wait for background embedding to finish.",
          }],
        };
      }
      const lines = results.map(
        (r, i) =>
          `${i + 1}. [${r.score.toFixed(4)}] ${r.file_path} — ${r.kind} ${r.symbol_name}\n   ${r.text_content.slice(0, 200)}`
      );
      return {
        content: [{ type: "text", text: lines.join("\n\n") }],
      };
    }
  );

  // ── Tool 8: get_status ─────────────────────────────────────────
  server.tool(
    "get_status",
    "Get an overview of RepoMind's current state: graph stats, open issues, and active rules.",
    {},
    async () => {
      const stats = graph.getStats();
      const openIssues = db
        .prepare(`SELECT id, title, status FROM issues WHERE status != 'resolved' ORDER BY updated_at DESC LIMIT 10`)
        .all() as { id: string; title: string; status: string }[];
      const rules = ledger.getAllRules();

      const emb = embeddings?.embeddingCount() ?? 0;
      const lines: string[] = [
        `📊 RepoMind Status`,
        `   Graph: ${stats.nodes} nodes, ${stats.edges} edges, ${stats.files} files`,
        `   Embeddings: ${emb} symbol vectors`,
        "",
      ];

      if (rules.length > 0) {
        lines.push(`🔒 Active Rules (${rules.length}):`);
        for (const rule of rules) {
          lines.push(`   • ${rule.content}`);
        }
        lines.push("");
      }

      if (openIssues.length > 0) {
        lines.push(`📋 Open Issues (${openIssues.length}):`);
        for (const issue of openIssues) {
          lines.push(`   [${issue.status}] ${issue.title} (${issue.id.slice(0, 8)})`);
        }
      } else {
        lines.push(`No open issues.`);
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }
  );

  return server;
}
