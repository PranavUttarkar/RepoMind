import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { GraphStore } from "./db/graph.js";
import { parseFile, isSupportedFile } from "./parser/index.js";
import type { ParsedSymbol } from "./parser/types.js";
import type { EmbeddingService } from "./embeddings/embedding-service.js";

export class Indexer {
  private graph: GraphStore;

  constructor(
    private db: Database.Database,
    private workspacePath: string,
    private embeddings?: EmbeddingService
  ) {
    this.graph = new GraphStore(db);
  }

  indexFile(filePath: string, force = false): void {
    const absPath = path.isAbsolute(filePath)
      ? filePath
      : path.join(this.workspacePath, filePath);

    if (!fs.existsSync(absPath)) {
      const rel = this.relativePath(absPath);
      this.graph.clearFileNodes(rel);
      this.db.prepare(`DELETE FROM tracked_files WHERE path = ?`).run(rel);
      this.embeddings?.clearFile(rel);
      return;
    }

    const content = fs.readFileSync(absPath, "utf-8");
    const hash = crypto.createHash("sha256").update(content).digest("hex");
    const relPath = this.relativePath(absPath);

    const tracked = this.db
      .prepare(`SELECT content_hash FROM tracked_files WHERE path = ?`)
      .get(relPath) as { content_hash: string } | undefined;

    if (!force && tracked && tracked.content_hash === hash) return;

    const result = parseFile(content, absPath);
    if (!result) return;

    const indexTransaction = this.db.transaction(() => {
      this.graph.clearFileNodes(relPath);

      const fileNodeId = this.graph.upsertNode({
        file_path: relPath,
        name: path.basename(relPath),
        type: "file",
        start_line: 1,
        end_line: content.split("\n").length,
      });

      const nodeIdMap = new Map<string, number>();

      for (const sym of result.symbols) {
        const nodeId = this.insertSymbolRecursive(sym, relPath, fileNodeId);
        nodeIdMap.set(sym.name, nodeId);
      }

      for (const imp of result.imports) {
        const resolvedSource = this.resolveImportSource(imp.source, absPath);
        const targetFileNode = this.graph.getNodesByFile(resolvedSource).find(
          (n) => n.type === "file"
        );

        if (targetFileNode) {
          this.graph.addEdge({
            source_id: fileNodeId,
            target_id: targetFileNode.id,
            type: "imports",
            metadata: JSON.stringify(imp.specifiers),
          });

          for (const spec of imp.specifiers) {
            const targetSymbol = this.graph.getNodesByFile(resolvedSource).find(
              (n) => n.name === spec
            );
            if (targetSymbol) {
              this.graph.addEdge({
                source_id: fileNodeId,
                target_id: targetSymbol.id,
                type: "imports",
              });
            }
          }
        }
      }

      this.db
        .prepare(
          `INSERT OR REPLACE INTO tracked_files (path, content_hash, last_parsed_at)
         VALUES (?, ?, unixepoch())`
        )
        .run(relPath, hash);
    });

    indexTransaction();

    this.embeddings?.scheduleFileSymbols(relPath, result.symbols);
  }

  private insertSymbolRecursive(
    sym: ParsedSymbol,
    filePath: string,
    parentId: number
  ): number {
    const nodeId = this.graph.upsertNode({
      file_path: filePath,
      name: sym.name,
      type: sym.type,
      start_line: sym.startLine,
      end_line: sym.endLine,
      signature: sym.signature,
      docstring: sym.docstring,
    });

    this.graph.addEdge({
      source_id: parentId,
      target_id: nodeId,
      type: "contains",
    });

    if (sym.children) {
      for (const child of sym.children) {
        this.insertSymbolRecursive(child, filePath, nodeId);
      }
    }

    return nodeId;
  }

  indexWorkspace(force = false): { indexed: number; skipped: number } {
    let indexed = 0;
    let skipped = 0;

    const walk = (dir: string) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
          if (this.shouldSkipDir(entry.name)) {
            skipped++;
            continue;
          }
          walk(fullPath);
        } else if (entry.isFile() && isSupportedFile(entry.name)) {
          try {
            this.indexFile(fullPath, force);
            indexed++;
          } catch {
            skipped++;
          }
        }
      }
    };

    walk(this.workspacePath);
    return { indexed, skipped };
  }

  private shouldSkipDir(name: string): boolean {
    const skip = new Set([
      "node_modules", ".git", ".repomind", "dist", "build",
      ".next", ".nuxt", "__pycache__", ".venv", "venv",
      ".tox", "coverage", ".nyc_output", ".cache",
      "vendor", "target",
    ]);
    return skip.has(name) || name.startsWith(".");
  }

  private relativePath(absPath: string): string {
    return path.relative(this.workspacePath, absPath).replace(/\\/g, "/");
  }

  private resolveImportSource(source: string, fromFile: string): string {
    if (source.startsWith(".")) {
      const dir = path.dirname(fromFile);
      const resolved = path.resolve(dir, source);
      const relResolved = this.relativePath(resolved);

      const extensions = [
        ".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".py",
        ".go", ".rs", ".java", "",
      ];
      for (const ext of extensions) {
        const candidate = relResolved + ext;
        const tracked = this.db
          .prepare(`SELECT path FROM tracked_files WHERE path = ?`)
          .get(candidate) as { path: string } | undefined;
        if (tracked) return tracked.path;
      }

      for (const ext of extensions) {
        const candidate = relResolved + "/index" + ext;
        const tracked = this.db
          .prepare(`SELECT path FROM tracked_files WHERE path = ?`)
          .get(candidate) as { path: string } | undefined;
        if (tracked) return tracked.path;
      }

      return relResolved;
    }
    return source;
  }
}
