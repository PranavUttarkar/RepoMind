#!/usr/bin/env node
/**
 * Single-binary distribution: `npm run package:binary` runs `pkg` on `dist/index.js`.
 * `better-sqlite3` ships a native `.node` addon; `package.json` lists `pkg.assets` so `pkg` can bundle it.
 * If SQLite fails to load from the packaged exe, run via `node dist/index.js` instead, or adjust assets per
 * https://github.com/vercel/pkg#config
 */

import { Command } from "commander";
import path from "node:path";
import fs from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer as createHttpServer } from "node:http";
import { getDb, closeDb } from "./db/database.js";
import { createServer } from "./server.js";
import { Indexer } from "./indexer.js";
import { FileWatcher } from "./watcher.js";
import { EmbeddingService } from "./embeddings/embedding-service.js";
import { createDashboardApp } from "./web/dashboard.js";

const program = new Command();

program
  .name("repomind")
  .description("Local MCP server giving AI agents persistent memory about your codebase")
  .version("1.0.0");

program
  .command("init")
  .description("Initialize RepoMind in the current project directory")
  .option("-p, --path <path>", "Workspace path", process.cwd())
  .action(async (opts) => {
    const workspacePath = path.resolve(opts.path);
    const repomindDir = path.join(workspacePath, ".repomind");

    if (fs.existsSync(repomindDir)) {
      console.log(`RepoMind already initialized in ${workspacePath}`);
      console.log("Re-running initial index...\n");
    } else {
      fs.mkdirSync(repomindDir, { recursive: true });
      console.log(`Created .repomind/ in ${workspacePath}\n`);
    }

    const gitignorePath = path.join(workspacePath, ".gitignore");
    if (fs.existsSync(gitignorePath)) {
      const content = fs.readFileSync(gitignorePath, "utf-8");
      if (!content.includes(".repomind")) {
        fs.appendFileSync(gitignorePath, "\n.repomind/\n");
        console.log("Added .repomind/ to .gitignore");
      }
    }

    console.log("Running initial index...");
    const db = getDb(workspacePath);
    const embeddings = new EmbeddingService(db);
    const indexer = new Indexer(db, workspacePath, embeddings);
    const result = indexer.indexWorkspace(true);
    console.log(`Indexed ${result.indexed} files (${result.skipped} skipped)\n`);

    const { GraphStore } = await import("./db/graph.js");
    const graph = new GraphStore(db);
    const stats = graph.getStats();
    console.log(`Graph built: ${stats.nodes} nodes, ${stats.edges} edges across ${stats.files} files`);

    await embeddings.shutdown();
    closeDb();

    console.log("\n✅ RepoMind initialized!\n");
    console.log("To connect to Cursor, add to your MCP settings:\n");
    console.log(JSON.stringify({
      mcpServers: {
        repomind: {
          command: "node",
          args: [path.join(workspacePath, "dist", "index.js"), "serve", "--path", workspacePath],
        }
      }
    }, null, 2));
    console.log("\nOr run directly: repomind serve --path " + workspacePath);
  });

program
  .command("serve")
  .description("Start the MCP server (stdio transport)")
  .option("-p, --path <path>", "Workspace path", process.cwd())
  .action(async (opts) => {
    const workspacePath = path.resolve(opts.path);
    const repomindDir = path.join(workspacePath, ".repomind");

    if (!fs.existsSync(repomindDir)) {
      fs.mkdirSync(repomindDir, { recursive: true });
    }

    const db = getDb(workspacePath);
    const embeddings = new EmbeddingService(db);
    const indexer = new Indexer(db, workspacePath, embeddings);
    const server = createServer(db, workspacePath, embeddings);

    const { GraphStore } = await import("./db/graph.js");
    const graph = new GraphStore(db);
    const stats = graph.getStats();

    if (stats.files === 0) {
      const log = (msg: string) => process.stderr.write(`[repomind] ${msg}\n`);
      log("No indexed files found. Running initial index...");
      const result = indexer.indexWorkspace();
      log(`Indexed ${result.indexed} files (${result.skipped} skipped)`);
    }

    const watcher = new FileWatcher(indexer, workspacePath, (msg) =>
      process.stderr.write(`[repomind] ${msg}\n`)
    );
    watcher.start();

    const transport = new StdioServerTransport();
    await server.connect(transport);

    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      watcher.stop();
      await embeddings.shutdown(true);
      closeDb();
      process.exit(0);
    };

    process.on("SIGINT", () => {
      void shutdown();
    });

    process.on("SIGTERM", () => {
      void shutdown();
    });
  });

program
  .command("status")
  .description("Show current RepoMind state")
  .option("-p, --path <path>", "Workspace path", process.cwd())
  .action(async (opts) => {
    const workspacePath = path.resolve(opts.path);
    const db = getDb(workspacePath);

    const { GraphStore } = await import("./db/graph.js");
    const { StateLedger } = await import("./db/ledger.js");

    const graph = new GraphStore(db);
    const ledger = new StateLedger(db);
    const stats = graph.getStats();

    console.log("\n📊 RepoMind Status");
    console.log(`   Workspace: ${workspacePath}`);
    console.log(`   Graph: ${stats.nodes} nodes, ${stats.edges} edges, ${stats.files} files`);

    const rules = ledger.getAllRules();
    if (rules.length > 0) {
      console.log(`\n🔒 Active Rules (${rules.length}):`);
      for (const rule of rules) {
        const tag = rule.auto_generated ? " [auto]" : "";
        console.log(`   • ${rule.content}${tag}`);
      }
    }

    const openIssues = db
      .prepare(`SELECT id, title, status FROM issues WHERE status != 'resolved' ORDER BY updated_at DESC`)
      .all() as { id: string; title: string; status: string }[];

    if (openIssues.length > 0) {
      console.log(`\n📋 Open Issues (${openIssues.length}):`);
      for (const issue of openIssues) {
        console.log(`   [${issue.status}] ${issue.title} (${issue.id.slice(0, 8)})`);
      }
    } else {
      console.log("\n   No open issues.");
    }

    closeDb();
  });

program
  .command("reindex")
  .description("Force a full workspace re-index")
  .option("-p, --path <path>", "Workspace path", process.cwd())
  .action(async (opts) => {
    const workspacePath = path.resolve(opts.path);
    const db = getDb(workspacePath);
    const embeddings = new EmbeddingService(db);
    const indexer = new Indexer(db, workspacePath, embeddings);

    console.log("Running full re-index...");
    const result = indexer.indexWorkspace(true);
    console.log(`Indexed ${result.indexed} files (${result.skipped} skipped)\n`);

    const { GraphStore } = await import("./db/graph.js");
    const graph = new GraphStore(db);
    const stats = graph.getStats();
    console.log(`Graph now: ${stats.nodes} nodes, ${stats.edges} edges across ${stats.files} files`);

    await embeddings.shutdown();
    closeDb();
    console.log("\n✅ Re-index complete.");
  });

program
  .command("dashboard")
  .description("Local web UI for the state ledger and semantic search (default http://127.0.0.1:3000)")
  .option("-p, --path <path>", "Workspace path", process.cwd())
  .option("--port <n>", "HTTP port", "3000")
  .action(async (opts) => {
    const workspacePath = path.resolve(opts.path);
    const port = parseInt(String(opts.port), 10) || 3000;
    const db = getDb(workspacePath);
    const embeddings = new EmbeddingService(db);
    const app = createDashboardApp(db, workspacePath, embeddings);
    const httpServer = createHttpServer(app);
    httpServer.listen(port, "127.0.0.1", () => {
      console.log(`RepoMind dashboard: http://127.0.0.1:${port}`);
    });
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      httpServer.close();
      await embeddings.shutdown(true);
      closeDb();
      process.exit(0);
    };
    process.on("SIGINT", () => {
      void shutdown();
    });
    process.on("SIGTERM", () => {
      void shutdown();
    });
  });

program.parse();
