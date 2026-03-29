import { watch, type FSWatcher } from "chokidar";
import path from "node:path";
import { isSupportedFile } from "./parser/index.js";
import { Indexer } from "./indexer.js";

const DEBOUNCE_MS = 2000;

export class FileWatcher {
  private watcher: FSWatcher | null = null;
  private debounceTimers = new Map<string, NodeJS.Timeout>();
  private log: (msg: string) => void;

  constructor(
    private indexer: Indexer,
    private workspacePath: string,
    logger?: (msg: string) => void
  ) {
    this.log = logger ?? (() => {});
  }

  start(): void {
    const ignored = [
      "**/node_modules/**", "**/.git/**", "**/.repomind/**",
      "**/dist/**", "**/build/**", "**/__pycache__/**",
      "**/.next/**", "**/.nuxt/**", "**/coverage/**",
    ];

    this.watcher = watch(this.workspacePath, {
      ignored,
      persistent: true,
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
    });

    this.watcher.on("change", (filePath) => this.handleChange(filePath));
    this.watcher.on("add", (filePath) => this.handleChange(filePath));
    this.watcher.on("unlink", (filePath) => this.handleDelete(filePath));

    this.log(`File watcher started on ${this.workspacePath}`);
  }

  stop(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.log("File watcher stopped");
  }

  private handleChange(filePath: string): void {
    if (!isSupportedFile(filePath)) return;

    const existing = this.debounceTimers.get(filePath);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.debounceTimers.delete(filePath);
      try {
        this.indexer.indexFile(filePath);
        this.log(`Re-indexed: ${path.relative(this.workspacePath, filePath)}`);
      } catch (err) {
        this.log(`Index error for ${filePath}: ${err}`);
      }
    }, DEBOUNCE_MS);

    this.debounceTimers.set(filePath, timer);
  }

  private handleDelete(filePath: string): void {
    if (!isSupportedFile(filePath)) return;
    try {
      this.indexer.indexFile(filePath);
      this.log(`Removed from index: ${path.relative(this.workspacePath, filePath)}`);
    } catch (err) {
      this.log(`Delete index error for ${filePath}: ${err}`);
    }
  }
}
