import type Database from "better-sqlite3";
import type { ParsedSymbol } from "../parser/types.js";
import { embedText } from "./embedder.js";
import { VectorStore } from "./vector-store.js";
import { flattenSymbols } from "./symbol-chunks.js";

/**
 * Background embedding queue: indexing stays synchronous; embeddings run async
 * so the file watcher / MCP stay responsive.
 */
export class EmbeddingService {
  private store: VectorStore;
  private queue: Array<{ relPath: string; symbols: ParsedSymbol[] }> = [];
  private draining = false;
  private accepting = true;
  private idleWaiters: Array<() => void> = [];

  constructor(private db: Database.Database) {
    this.store = new VectorStore(db);
  }

  /** Skip all embedding work (e.g. CI) when REPOMIND_DISABLE_EMBEDDINGS=1 */
  isDisabled(): boolean {
    return process.env.REPOMIND_DISABLE_EMBEDDINGS === "1";
  }

  /** Remove vectors when a file is deleted from disk. */
  clearFile(relPath: string): void {
    if (this.isDisabled()) return;
    this.store.deleteByFilePath(relPath);
  }

  scheduleFileSymbols(relPath: string, symbols: ParsedSymbol[]): void {
    if (this.isDisabled()) return;
    if (!this.accepting) return;
    if (symbols.length === 0) return;
    this.queue.push({ relPath, symbols });
    void this.drain();
  }

  async shutdown(discardQueued = false): Promise<void> {
    this.accepting = false;
    if (discardQueued) {
      this.queue = [];
    }
    await this.waitForIdle();
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!;
        await this.indexFile(job.relPath, job.symbols);
      }
    } catch (err) {
      process.stderr.write(
        `[repomind] Embedding error: ${err instanceof Error ? err.message : String(err)}\n`
      );
    } finally {
      this.draining = false;
      this.notifyIdleIfReady();
      if (this.queue.length > 0) void this.drain();
    }
  }

  private async indexFile(relPath: string, symbols: ParsedSymbol[]): Promise<void> {
    this.store.deleteByFilePath(relPath);
    const chunks = flattenSymbols(symbols);
    for (const chunk of chunks) {
      const vec = await embedText(`${relPath} ${chunk.text}`);
      this.store.upsert({
        file_path: relPath,
        symbol_name: chunk.symbol_name,
        kind: chunk.kind,
        text_content: chunk.text,
        vector: vec,
      });
    }
  }

  async searchNaturalLanguage(query: string, topK: number): Promise<
    {
      file_path: string;
      symbol_name: string;
      kind: string;
      text_content: string;
      score: number;
    }[]
  > {
    if (this.store.count() === 0) {
      return [];
    }
    const q = await embedText(query);
    return this.store.search(q, topK);
  }

  embeddingCount(): number {
    return this.store.count();
  }

  private async waitForIdle(): Promise<void> {
    if (!this.draining && this.queue.length === 0) return;
    await new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private notifyIdleIfReady(): void {
    if (this.draining || this.queue.length > 0) return;
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  }
}
