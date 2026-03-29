import type Database from "better-sqlite3";

export interface GraphNode {
  id?: number;
  file_path: string;
  name: string;
  type: string;
  start_line?: number;
  end_line?: number;
  signature?: string;
  docstring?: string;
}

export interface GraphEdge {
  source_id: number;
  target_id: number;
  type: string;
  metadata?: string;
}

export class GraphStore {
  constructor(private db: Database.Database) {}

  upsertNode(node: GraphNode): number {
    const existing = this.db
      .prepare(
        `SELECT id FROM nodes WHERE file_path = ? AND name = ? AND type = ?`
      )
      .get(node.file_path, node.name, node.type) as
      | { id: number }
      | undefined;

    if (existing) {
      this.db
        .prepare(
          `UPDATE nodes SET start_line = ?, end_line = ?, signature = ?, docstring = ?, updated_at = unixepoch()
         WHERE id = ?`
        )
        .run(
          node.start_line ?? null,
          node.end_line ?? null,
          node.signature ?? null,
          node.docstring ?? null,
          existing.id
        );
      return existing.id;
    }

    const result = this.db
      .prepare(
        `INSERT INTO nodes (file_path, name, type, start_line, end_line, signature, docstring)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        node.file_path,
        node.name,
        node.type,
        node.start_line ?? null,
        node.end_line ?? null,
        node.signature ?? null,
        node.docstring ?? null
      );
    return Number(result.lastInsertRowid);
  }

  addEdge(edge: GraphEdge): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO edges (source_id, target_id, type, metadata) VALUES (?, ?, ?, ?)`
      )
      .run(edge.source_id, edge.target_id, edge.type, edge.metadata ?? null);
  }

  clearFileNodes(filePath: string): void {
    this.db.prepare(`DELETE FROM nodes WHERE file_path = ?`).run(filePath);
  }

  getNodesByFile(filePath: string): (GraphNode & { id: number })[] {
    return this.db
      .prepare(`SELECT * FROM nodes WHERE file_path = ? ORDER BY start_line`)
      .all(filePath) as (GraphNode & { id: number })[];
  }

  getNodeByName(name: string): (GraphNode & { id: number }) | undefined {
    return this.db
      .prepare(`SELECT * FROM nodes WHERE name = ? LIMIT 1`)
      .get(name) as (GraphNode & { id: number }) | undefined;
  }

  findNodes(query: string): (GraphNode & { id: number })[] {
    return this.db
      .prepare(`SELECT * FROM nodes WHERE name LIKE ? OR file_path LIKE ?`)
      .all(`%${query}%`, `%${query}%`) as (GraphNode & { id: number })[];
  }

  getEdgesFrom(nodeId: number): (GraphEdge & { target_name: string; target_type: string; target_file: string })[] {
    return this.db
      .prepare(
        `SELECT e.*, n.name as target_name, n.type as target_type, n.file_path as target_file
       FROM edges e JOIN nodes n ON e.target_id = n.id
       WHERE e.source_id = ?`
      )
      .all(nodeId) as any[];
  }

  getEdgesTo(nodeId: number): (GraphEdge & { source_name: string; source_type: string; source_file: string })[] {
    return this.db
      .prepare(
        `SELECT e.*, n.name as source_name, n.type as source_type, n.file_path as source_file
       FROM edges e JOIN nodes n ON e.source_id = n.id
       WHERE e.target_id = ?`
      )
      .all(nodeId) as any[];
  }

  getArchitectureMap(targetNode: string): string {
    const nodes = this.findNodes(targetNode);
    if (nodes.length === 0) {
      return `No nodes found matching "${targetNode}".`;
    }

    const lines: string[] = [];
    for (const node of nodes) {
      lines.push(`📄 ${node.type.toUpperCase()}: ${node.name}`);
      lines.push(`   File: ${node.file_path}`);
      if (node.signature) lines.push(`   Signature: ${node.signature}`);
      if (node.start_line && node.end_line) {
        lines.push(`   Lines: ${node.start_line}-${node.end_line}`);
      }

      const children = this.db
        .prepare(
          `SELECT n.* FROM nodes n JOIN edges e ON n.id = e.target_id
         WHERE e.source_id = ? AND e.type = 'contains'`
        )
        .all(node.id) as (GraphNode & { id: number })[];

      if (children.length > 0) {
        lines.push(`   Contains:`);
        for (const child of children) {
          const sig = child.signature ? ` — ${child.signature}` : "";
          lines.push(`     • ${child.type} ${child.name}${sig}`);
        }
      }

      const imports = this.getEdgesFrom(node.id).filter(
        (e) => e.type === "imports"
      );
      if (imports.length > 0) {
        lines.push(`   Imports:`);
        for (const imp of imports) {
          lines.push(`     ← ${imp.target_name} (${imp.target_file})`);
        }
      }

      const callers = this.getEdgesTo(node.id).filter(
        (e) => e.type === "calls"
      );
      if (callers.length > 0) {
        lines.push(`   Called by:`);
        for (const c of callers) {
          lines.push(`     ← ${c.source_name} (${c.source_file})`);
        }
      }

      lines.push("");
    }

    lines.push(
      `⚠️  DO NOT load full files unless editing. Use request_code_block for targeted retrieval.`
    );
    return lines.join("\n");
  }

  getStats(): { nodes: number; edges: number; files: number } {
    const nodes = (
      this.db.prepare(`SELECT COUNT(*) as c FROM nodes`).get() as any
    ).c;
    const edges = (
      this.db.prepare(`SELECT COUNT(*) as c FROM edges`).get() as any
    ).c;
    const files = (
      this.db
        .prepare(`SELECT COUNT(DISTINCT file_path) as c FROM nodes`)
        .get() as any
    ).c;
    return { nodes, edges, files };
  }
}
