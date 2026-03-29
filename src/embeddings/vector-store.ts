import type Database from "better-sqlite3";

export interface EmbeddingRow {
  file_path: string;
  symbol_name: string;
  kind: string;
  text_content: string;
  score: number;
}

function blobToFloat32(blob: Buffer): Float32Array {
  return new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
}

function float32ToBlob(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

export class VectorStore {
  constructor(private db: Database.Database) {}

  deleteByFilePath(filePath: string): void {
    this.db.prepare(`DELETE FROM code_embeddings WHERE file_path = ?`).run(filePath);
  }

  upsert(row: {
    file_path: string;
    symbol_name: string;
    kind: string;
    text_content: string;
    vector: Float32Array;
  }): void {
    const dim = row.vector.length;
    const blob = float32ToBlob(row.vector);
    this.db
      .prepare(
        `INSERT INTO code_embeddings (file_path, symbol_name, kind, text_content, dim, vector, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, unixepoch())
         ON CONFLICT(file_path, symbol_name, kind) DO UPDATE SET
           text_content = excluded.text_content,
           dim = excluded.dim,
           vector = excluded.vector,
           updated_at = unixepoch()`
      )
      .run(row.file_path, row.symbol_name, row.kind, row.text_content, dim, blob);
  }

  /**
   * Cosine similarity search (vectors stored normalized; dot product = cosine).
   */
  search(query: Float32Array, topK: number): EmbeddingRow[] {
    const rows = this.db
      .prepare(`SELECT file_path, symbol_name, kind, text_content, vector FROM code_embeddings`)
      .all() as {
      file_path: string;
      symbol_name: string;
      kind: string;
      text_content: string;
      vector: Buffer;
    }[];

    const scored = rows.map((r) => {
      const vec = blobToFloat32(r.vector);
      const score = dot(query, vec);
      return {
        file_path: r.file_path,
        symbol_name: r.symbol_name,
        kind: r.kind,
        text_content: r.text_content,
        score,
      };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  count(): number {
    return (this.db.prepare(`SELECT COUNT(*) as c FROM code_embeddings`).get() as { c: number })
      .c;
  }
}
