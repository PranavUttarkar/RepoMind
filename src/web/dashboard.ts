import express from "express";
import type { Express } from "express";
import type Database from "better-sqlite3";
import { GraphStore } from "../db/graph.js";
import { StateLedger } from "../db/ledger.js";
import type { EmbeddingService } from "../embeddings/embedding-service.js";

export function createDashboardApp(
  db: Database.Database,
  workspacePath: string,
  embeddings?: EmbeddingService
): Express {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  const graph = new GraphStore(db);
  const ledger = new StateLedger(db);

  // ── Existing endpoints ──────────────────────────────────────────

  app.get("/api/summary", (_req, res) => {
    try {
      const stats = graph.getStats();
      const embCount = embeddings?.embeddingCount() ?? 0;

      const typeDist = db
        .prepare(`SELECT type, COUNT(*) as count FROM nodes GROUP BY type ORDER BY count DESC`)
        .all() as { type: string; count: number }[];

      const edgeDist = db
        .prepare(`SELECT type, COUNT(*) as count FROM edges GROUP BY type ORDER BY count DESC`)
        .all() as { type: string; count: number }[];

      const topFiles = db
        .prepare(
          `SELECT file_path, COUNT(*) as symbol_count FROM nodes WHERE type != 'file' GROUP BY file_path ORDER BY symbol_count DESC LIMIT 15`
        )
        .all() as { file_path: string; symbol_count: number }[];

      res.json({
        workspacePath,
        ...stats,
        embeddings: embCount,
        nodeTypeDistribution: typeDist,
        edgeTypeDistribution: edgeDist,
        topFiles,
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // ── Graph data endpoints ────────────────────────────────────────

  app.get("/api/graph/nodes", (req, res) => {
    try {
      const fileFilter = req.query.file as string | undefined;
      const typeFilter = req.query.type as string | undefined;
      const search = req.query.q as string | undefined;
      const limit = Math.min(5000, parseInt(String(req.query.limit ?? "2000"), 10) || 2000);
      const offset = parseInt(String(req.query.offset ?? "0"), 10) || 0;

      let query = `SELECT * FROM nodes WHERE 1=1`;
      const params: any[] = [];

      if (fileFilter) {
        query += ` AND file_path = ?`;
        params.push(fileFilter);
      }
      if (typeFilter) {
        query += ` AND type = ?`;
        params.push(typeFilter);
      }
      if (search) {
        query += ` AND (name LIKE ? OR file_path LIKE ?)`;
        params.push(`%${search}%`, `%${search}%`);
      }

      const countQuery = query.replace("SELECT *", "SELECT COUNT(*) as total");
      const total = (db.prepare(countQuery).get(...params) as any).total;

      query += ` ORDER BY file_path, start_line LIMIT ? OFFSET ?`;
      params.push(limit, offset);

      const nodes = db.prepare(query).all(...params);
      res.json({ nodes, total, limit, offset });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/graph/edges", (req, res) => {
    try {
      const typeFilter = req.query.type as string | undefined;
      const nodeId = req.query.node_id as string | undefined;
      const limit = Math.min(10000, parseInt(String(req.query.limit ?? "5000"), 10) || 5000);

      let query = `
        SELECT e.*, 
          sn.name as source_name, sn.type as source_type, sn.file_path as source_file,
          tn.name as target_name, tn.type as target_type, tn.file_path as target_file
        FROM edges e
        JOIN nodes sn ON e.source_id = sn.id
        JOIN nodes tn ON e.target_id = tn.id
        WHERE 1=1`;
      const params: any[] = [];

      if (typeFilter) {
        query += ` AND e.type = ?`;
        params.push(typeFilter);
      }
      if (nodeId) {
        query += ` AND (e.source_id = ? OR e.target_id = ?)`;
        params.push(Number(nodeId), Number(nodeId));
      }
      query += ` LIMIT ?`;
      params.push(limit);

      const edges = db.prepare(query).all(...params);
      res.json({ edges });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/graph/visual", (req, res) => {
    try {
      const fileFilter = req.query.file as string | undefined;
      const level = req.query.level as string || "symbol";
      const edgeTypes = (req.query.edge_types as string || "").split(",").filter(Boolean);
      const maxNodes = Math.min(500, parseInt(String(req.query.max_nodes ?? "500"), 10) || 500);
      const search = (req.query.q as string | undefined)?.trim();

      if (level === "file") {
        let fileNodeQuery = `
            SELECT DISTINCT n.id, n.file_path, n.name, n.type,
              (SELECT COUNT(*) FROM nodes n2 WHERE n2.file_path = n.file_path AND n2.type != 'file') as symbol_count
            FROM nodes n WHERE n.type = 'file'`;
        const fParams: any[] = [];
        if (search) {
          fileNodeQuery += ` AND (n.file_path LIKE ? OR n.name LIKE ?)`;
          fParams.push(`%${search}%`, `%${search}%`);
        }
        fileNodeQuery += ` LIMIT ?`;
        fParams.push(maxNodes);
        const fileNodes = db.prepare(fileNodeQuery).all(...fParams) as any[];

        let edgeQuery = `
          SELECT DISTINCT 
            sn.id as source_id, tn.id as target_id, e.type,
            sn.file_path as source_file, tn.file_path as target_file
          FROM edges e
          JOIN nodes sn ON e.source_id = sn.id
          JOIN nodes tn ON e.target_id = tn.id
          WHERE sn.type = 'file' AND tn.type = 'file'`;
        const eParams: any[] = [];
        if (edgeTypes.length > 0) {
          edgeQuery += ` AND e.type IN (${edgeTypes.map(() => "?").join(",")})`;
          eParams.push(...edgeTypes);
        }

        const fileEdges = db.prepare(edgeQuery).all(...eParams) as any[];

        const seenEdges = new Set<string>();
        const dedupedEdges = fileEdges.filter((e: any) => {
          const key = `${e.source_id}-${e.target_id}-${e.type}`;
          if (seenEdges.has(key)) return false;
          seenEdges.add(key);
          return true;
        });

        res.json({
          nodes: fileNodes.map((n: any) => ({
            id: n.id,
            label: n.name,
            file_path: n.file_path,
            type: n.type,
            symbol_count: n.symbol_count,
          })),
          edges: dedupedEdges,
        });
        return;
      }

      let nodeQuery = `SELECT id, file_path, name, type, start_line, end_line, signature FROM nodes WHERE 1=1`;
      const nParams: any[] = [];
      if (fileFilter) {
        nodeQuery += ` AND file_path = ?`;
        nParams.push(fileFilter);
      }
      if (search) {
        nodeQuery += ` AND (name LIKE ? OR file_path LIKE ?)`;
        nParams.push(`%${search}%`, `%${search}%`);
      }
      nodeQuery += ` LIMIT ?`;
      nParams.push(maxNodes);

      const nodes = db.prepare(nodeQuery).all(...nParams) as any[];
      const nodeIds = new Set(nodes.map((n: any) => n.id));

      let edgeQuery = `
        SELECT e.source_id, e.target_id, e.type, e.metadata
        FROM edges e WHERE e.source_id IN (${[...nodeIds].join(",") || "0"})
          OR e.target_id IN (${[...nodeIds].join(",") || "0"})`;
      const edgeParams: any[] = [];
      if (edgeTypes.length > 0) {
        edgeQuery += ` AND e.type IN (${edgeTypes.map(() => "?").join(",")})`;
        edgeParams.push(...edgeTypes);
      }

      const edges = nodeIds.size > 0 ? db.prepare(edgeQuery).all(...edgeParams) as any[] : [];
      const filteredEdges = edges.filter((e: any) => nodeIds.has(e.source_id) && nodeIds.has(e.target_id));

      res.json({
        nodes: nodes.map((n: any) => ({
          id: n.id,
          label: n.name,
          file_path: n.file_path,
          type: n.type,
          start_line: n.start_line,
          end_line: n.end_line,
          signature: n.signature,
        })),
        edges: filteredEdges,
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/graph/node/:id", (req, res) => {
    try {
      const nodeId = parseInt(req.params.id, 10);
      const node = db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(nodeId) as any;
      if (!node) {
        res.status(404).json({ error: "Node not found" });
        return;
      }

      const outEdges = db
        .prepare(
          `SELECT e.*, n.name as target_name, n.type as target_type, n.file_path as target_file, n.signature as target_signature
          FROM edges e JOIN nodes n ON e.target_id = n.id WHERE e.source_id = ?`
        )
        .all(nodeId);

      const inEdges = db
        .prepare(
          `SELECT e.*, n.name as source_name, n.type as source_type, n.file_path as source_file, n.signature as source_signature
          FROM edges e JOIN nodes n ON e.source_id = n.id WHERE e.target_id = ?`
        )
        .all(nodeId);

      const siblings = db
        .prepare(`SELECT id, name, type, start_line, end_line, signature FROM nodes WHERE file_path = ? AND id != ? ORDER BY start_line`)
        .all(node.file_path, nodeId);

      res.json({ node, outEdges, inEdges, siblings });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/files", (req, res) => {
    try {
      const search = req.query.q as string | undefined;
      let query = `
        SELECT n.id, n.file_path, n.name, n.start_line, n.end_line,
          (SELECT COUNT(*) FROM nodes n2 WHERE n2.file_path = n.file_path AND n2.type != 'file') as symbol_count,
          (SELECT GROUP_CONCAT(DISTINCT n3.type) FROM nodes n3 WHERE n3.file_path = n.file_path AND n3.type != 'file') as symbol_types
        FROM nodes n WHERE n.type = 'file'`;
      const params: any[] = [];
      if (search) {
        query += ` AND n.file_path LIKE ?`;
        params.push(`%${search}%`);
      }
      query += ` ORDER BY n.file_path`;
      const files = db.prepare(query).all(...params);
      res.json({ files });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/files/:filePath(*)", (req, res) => {
    try {
      const filePath = (req.params as Record<string, string>)["filePath(*)"] ?? (req.params as any)[0] ?? "";
      const symbols = db
        .prepare(`SELECT * FROM nodes WHERE file_path = ? ORDER BY start_line`)
        .all(filePath);

      const fileNode = symbols.find((s: any) => s.type === "file") as any;
      if (!fileNode) {
        res.status(404).json({ error: "File not found in index" });
        return;
      }

      const imports = db
        .prepare(
          `SELECT e.*, n.name as target_name, n.file_path as target_file
          FROM edges e JOIN nodes n ON e.target_id = n.id
          WHERE e.source_id = ? AND e.type = 'imports'`
        )
        .all(fileNode.id);

      const importedBy = db
        .prepare(
          `SELECT e.*, n.name as source_name, n.file_path as source_file
          FROM edges e JOIN nodes n ON e.source_id = n.id
          WHERE e.target_id = ? AND e.type = 'imports'`
        )
        .all(fileNode.id);

      res.json({ symbols, imports, importedBy });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // ── Existing endpoints ──────────────────────────────────────────

  app.get("/api/issues", (_req, res) => {
    try {
      const issues = ledger.getAllIssues();
      res.json(issues);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/issues/:id/attempts", (req, res) => {
    try {
      const attempts = ledger.getAttemptsForIssue(req.params.id);
      res.json(attempts);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/ledger/overview", (_req, res) => {
    try {
      const attemptStats = db
        .prepare(
          `SELECT result, COUNT(*) as count FROM attempts GROUP BY result`
        )
        .all() as { result: "success" | "failed" | "partial"; count: number }[];

      const issueStatusStats = db
        .prepare(`SELECT status, COUNT(*) as count FROM issues GROUP BY status`)
        .all() as { status: "open" | "resolved" | "blocked"; count: number }[];

      const recentAttempts = db
        .prepare(
          `SELECT a.id, a.issue_id, a.approach, a.result, a.error_log, a.diff_summary, a.created_at,
                  i.title as issue_title, i.status as issue_status
           FROM attempts a
           LEFT JOIN issues i ON i.id = a.issue_id
           ORDER BY a.created_at DESC
           LIMIT 80`
        )
        .all() as any[];

      const topProblemIssues = db
        .prepare(
          `SELECT i.id, i.title, i.status,
                  SUM(CASE WHEN a.result='failed' THEN 1 ELSE 0 END) as failed_count,
                  SUM(CASE WHEN a.result='success' THEN 1 ELSE 0 END) as success_count,
                  SUM(CASE WHEN a.result='partial' THEN 1 ELSE 0 END) as partial_count,
                  COUNT(a.id) as total_attempts
           FROM issues i
           LEFT JOIN attempts a ON a.issue_id = i.id
           GROUP BY i.id
           HAVING total_attempts > 0
           ORDER BY failed_count DESC, total_attempts DESC
           LIMIT 20`
        )
        .all() as any[];

      const dailyTrend = db
        .prepare(
          `SELECT date(datetime(created_at, 'unixepoch')) as day, result, COUNT(*) as count
           FROM attempts
           GROUP BY day, result
           ORDER BY day DESC
           LIMIT 30`
        )
        .all() as { day: string; result: "success" | "failed" | "partial"; count: number }[];

      const totals = {
        issues: (db.prepare(`SELECT COUNT(*) as c FROM issues`).get() as any).c,
        attempts: (db.prepare(`SELECT COUNT(*) as c FROM attempts`).get() as any).c,
        rules: (db.prepare(`SELECT COUNT(*) as c FROM rules`).get() as any).c,
      };

      res.json({
        totals,
        attemptStats,
        issueStatusStats,
        recentAttempts,
        topProblemIssues,
        dailyTrend,
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.patch("/api/issues/:id", (req, res) => {
    try {
      const status = req.body?.status as string | undefined;
      if (!status || !["open", "resolved", "blocked"].includes(status)) {
        res.status(400).json({ error: "Invalid status" });
        return;
      }
      ledger.updateIssueStatus(req.params.id, status as "open" | "resolved" | "blocked");
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/rules", (_req, res) => {
    try {
      res.json(ledger.getAllRules());
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.post("/api/rules", (req, res) => {
    try {
      const content = req.body?.content as string | undefined;
      if (!content?.trim()) {
        res.status(400).json({ error: "content required" });
        return;
      }
      const sourceIssueId = req.body?.source_issue_id as string | undefined;
      const rule = ledger.addRule(content.trim(), sourceIssueId);
      res.json(rule);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.delete("/api/rules/:id", (req, res) => {
    try {
      const ok = ledger.deleteRule(req.params.id);
      if (!ok) {
        res.status(404).json({ error: "not found" });
        return;
      }
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/semantic-search", async (req, res) => {
    try {
      const q = req.query.q as string | undefined;
      const topK = Math.min(20, Math.max(1, parseInt(String(req.query.topK ?? "8"), 10) || 8));
      if (!q?.trim()) {
        res.status(400).json({ error: "q required" });
        return;
      }
      if (!embeddings) {
        res.json({ disabled: true, results: [] });
        return;
      }
      const results = await embeddings.searchNaturalLanguage(q.trim(), topK);
      res.json({ results });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/", (_req, res) => {
    res.type("html").send(DASHBOARD_HTML);
  });

  return app;
}

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>RepoMind Dashboard</title>
  <script src="https://unpkg.com/vis-network@9.1.6/standalone/umd/vis-network.min.js"></script>
  <style>
    :root {
      --bg: #0a0e14;
      --bg2: #0f1419;
      --card: #1a2332;
      --card-hover: #1f2b3d;
      --text: #e7e9ea;
      --muted: #8b98a5;
      --accent: #1d9bf0;
      --accent2: #7c3aed;
      --green: #10b981;
      --amber: #f59e0b;
      --red: #ef4444;
      --pink: #ec4899;
      --cyan: #06b6d4;
      --border: #2f3b4a;
      --border-light: #3d4f63;
      --sidebar-w: 220px;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: 'Inter', ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); height: 100vh; overflow: hidden; display: flex; }

    /* Sidebar */
    .sidebar {
      width: var(--sidebar-w); min-width: var(--sidebar-w); background: var(--bg2); border-right: 1px solid var(--border);
      display: flex; flex-direction: column; height: 100vh;
    }
    .sidebar-header { padding: 1.25rem 1rem; border-bottom: 1px solid var(--border); }
    .sidebar-header h1 { font-size: 1.1rem; font-weight: 700; letter-spacing: -0.02em; }
    .sidebar-header .workspace { font-size: 0.7rem; color: var(--muted); margin-top: 0.25rem; word-break: break-all; font-family: ui-monospace, monospace; }
    .sidebar-nav { flex: 1; padding: 0.5rem 0; overflow-y: auto; }
    .nav-item {
      display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 1rem; cursor: pointer;
      color: var(--muted); font-size: 0.82rem; font-weight: 500; transition: all 0.15s; border-left: 3px solid transparent;
    }
    .nav-item:hover { color: var(--text); background: rgba(29,155,240,0.06); }
    .nav-item.active { color: var(--accent); background: rgba(29,155,240,0.1); border-left-color: var(--accent); }
    .nav-item svg { width: 16px; height: 16px; flex-shrink: 0; }
    .nav-badge { margin-left: auto; font-size: 0.65rem; background: var(--card); padding: 0.1rem 0.4rem; border-radius: 8px; color: var(--muted); }

    /* Main content area */
    .content { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
    .content-header {
      padding: 0.75rem 1.5rem; border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 1rem;
      background: var(--bg2); min-height: 48px;
    }
    .content-header h2 { font-size: 0.95rem; font-weight: 600; }
    .content-body { flex: 1; overflow-y: auto; padding: 1.25rem 1.5rem; }

    /* Tabs content */
    .tab-panel { display: none; }
    .tab-panel.active { display: block; }

    /* Stats grid */
    .stats-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 0.75rem; margin-bottom: 1.5rem; }
    .stat-card {
      background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 1rem 1.1rem;
      transition: border-color 0.2s;
    }
    .stat-card:hover { border-color: var(--border-light); }
    .stat-value { font-size: 1.75rem; font-weight: 700; color: var(--accent); line-height: 1.2; }
    .stat-label { font-size: 0.7rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; margin-top: 0.15rem; }

    /* Charts / Distribution bars */
    .dist-section { margin-bottom: 1.5rem; }
    .dist-title { font-size: 0.82rem; font-weight: 600; color: var(--muted); margin-bottom: 0.6rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .dist-bar-group { display: flex; flex-direction: column; gap: 0.35rem; }
    .dist-bar-row { display: flex; align-items: center; gap: 0.6rem; font-size: 0.8rem; }
    .dist-bar-label { min-width: 90px; text-align: right; color: var(--muted); font-family: ui-monospace, monospace; font-size: 0.75rem; }
    .dist-bar-track { flex: 1; height: 20px; background: var(--bg2); border-radius: 4px; overflow: hidden; }
    .dist-bar-fill { height: 100%; border-radius: 4px; display: flex; align-items: center; padding-left: 6px; font-size: 0.7rem; font-weight: 600; min-width: 28px; color: #fff; transition: width 0.6s; }
    .dist-bar-count { min-width: 40px; text-align: right; font-family: ui-monospace, monospace; font-size: 0.75rem; color: var(--text); }

    /* Two-column layout */
    .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 1.25rem; }
    @media (max-width: 900px) { .two-col { grid-template-columns: 1fr; } }

    /* Top files */
    .top-files { margin-bottom: 1.5rem; }
    .file-row {
      display: flex; align-items: center; gap: 0.6rem; padding: 0.5rem 0.75rem; font-size: 0.8rem;
      border-bottom: 1px solid var(--border); cursor: pointer; transition: background 0.15s;
    }
    .file-row:hover { background: var(--card); }
    .file-row .path { flex: 1; font-family: ui-monospace, monospace; font-size: 0.75rem; color: var(--text); word-break: break-all; }
    .file-row .count { color: var(--accent); font-weight: 600; font-size: 0.8rem; }

    /* Graph container */
    #graphContainer { width: 100%; height: 100%; min-height: 500px; background: var(--bg); border-radius: 8px; border: 1px solid var(--border); }
    .graph-toolbar {
      display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin-bottom: 0.75rem;
    }

    /* Shared form styles */
    select, input, textarea {
      font: inherit; font-size: 0.82rem; background: var(--card); color: var(--text); border: 1px solid var(--border);
      border-radius: 6px; padding: 0.45rem 0.6rem; outline: none; transition: border-color 0.2s;
    }
    select:focus, input:focus, textarea:focus { border-color: var(--accent); }
    button {
      cursor: pointer; font: inherit; font-size: 0.82rem; font-weight: 500;
      background: var(--accent); color: #fff; border: none; border-radius: 6px;
      padding: 0.45rem 0.85rem; transition: opacity 0.2s;
    }
    button:hover { opacity: 0.85; }
    button.secondary { background: var(--card); border: 1px solid var(--border); color: var(--text); }
    button.secondary:hover { background: var(--card-hover); }
    button.danger { background: var(--red); }

    /* Tables */
    .data-table { width: 100%; border-collapse: collapse; font-size: 0.8rem; }
    .data-table th {
      text-align: left; padding: 0.55rem 0.75rem; border-bottom: 2px solid var(--border);
      font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); font-weight: 600;
      position: sticky; top: 0; background: var(--bg);
    }
    .data-table td { padding: 0.5rem 0.75rem; border-bottom: 1px solid var(--border); vertical-align: top; }
    .data-table tr:hover td { background: rgba(29,155,240,0.04); }
    .data-table .mono { font-family: ui-monospace, monospace; font-size: 0.75rem; }
    .data-table .clickable { cursor: pointer; color: var(--accent); }
    .data-table .clickable:hover { text-decoration: underline; }

    /* Type badges */
    .type-badge {
      display: inline-block; font-size: 0.65rem; font-weight: 600; padding: 0.15rem 0.45rem;
      border-radius: 4px; text-transform: uppercase; letter-spacing: 0.03em;
    }
    .type-badge.file { background: #1e3a5f; color: #60a5fa; }
    .type-badge.class { background: #3b1764; color: #c084fc; }
    .type-badge.function { background: #164e3a; color: #34d399; }
    .type-badge.method { background: #2e4a1a; color: #a3e635; }
    .type-badge.interface { background: #4a2c17; color: #fb923c; }
    .type-badge.type_alias { background: #4a1730; color: #f472b6; }
    .type-badge.variable { background: #1a3a4a; color: #67e8f9; }
    .type-badge.export { background: #3d3a17; color: #facc15; }
    .edge-badge {
      display: inline-block; font-size: 0.65rem; font-weight: 600; padding: 0.15rem 0.45rem;
      border-radius: 4px; text-transform: uppercase; letter-spacing: 0.03em;
    }
    .edge-badge.imports { background: #1e3a5f; color: #60a5fa; }
    .edge-badge.calls { background: #164e3a; color: #34d399; }
    .edge-badge.inherits { background: #3b1764; color: #c084fc; }
    .edge-badge.contains { background: #3d3a17; color: #facc15; }
    .edge-badge.exports { background: #4a2c17; color: #fb923c; }
    .edge-badge.implements { background: #4a1730; color: #f472b6; }

    /* Status badges */
    .status-badge { display: inline-block; font-size: 0.65rem; padding: 0.15rem 0.4rem; border-radius: 4px; font-weight: 600; }
    .status-badge.open { background: #1e3a1e; color: #4ade80; }
    .status-badge.resolved { background: #1e293b; color: #94a3b8; }
    .status-badge.blocked { background: #3b1524; color: #f87171; }

    /* Issue cards */
    .issue-card {
      background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 0.85rem 1rem; margin-bottom: 0.5rem;
      display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; justify-content: space-between;
    }
    .issue-card:hover { border-color: var(--border-light); }

    /* Rule cards */
    .rule-card {
      background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 0.85rem 1rem; margin-bottom: 0.5rem;
      display: flex; align-items: center; gap: 0.75rem; justify-content: space-between;
    }
    .rule-card .rule-text { flex: 1; font-family: ui-monospace, monospace; font-size: 0.82rem; line-height: 1.5; }

    /* Search results */
    .search-result {
      background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 0.85rem 1rem; margin-bottom: 0.5rem;
    }
    .search-result:hover { border-color: var(--border-light); }
    .search-result .sr-header { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.35rem; }
    .search-result .sr-file { font-family: ui-monospace, monospace; font-size: 0.75rem; color: var(--accent); }
    .search-result .sr-score { font-size: 0.65rem; color: var(--muted); background: var(--bg2); padding: 0.1rem 0.4rem; border-radius: 4px; }
    .search-result .sr-preview { font-family: ui-monospace, monospace; font-size: 0.75rem; color: var(--muted); line-height: 1.6; white-space: pre-wrap; max-height: 120px; overflow: hidden; }

    /* Node detail panel */
    .detail-panel {
      background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 1.25rem; margin-bottom: 1rem;
    }
    .detail-panel h3 { font-size: 1rem; margin-bottom: 0.5rem; }
    .detail-section { margin-top: 0.75rem; }
    .detail-section h4 { font-size: 0.78rem; color: var(--muted); text-transform: uppercase; margin-bottom: 0.4rem; }
    .detail-meta { display: flex; flex-wrap: wrap; gap: 0.75rem; font-size: 0.8rem; color: var(--muted); margin-bottom: 0.5rem; }
    .detail-sig { font-family: ui-monospace, monospace; font-size: 0.8rem; background: var(--bg2); padding: 0.5rem 0.75rem; border-radius: 6px; margin: 0.35rem 0; line-height: 1.5; word-break: break-all; }
    .detail-doc { font-size: 0.82rem; color: var(--muted); line-height: 1.5; margin: 0.35rem 0; font-style: italic; }
    .edge-list { list-style: none; }
    .edge-list li {
      padding: 0.35rem 0; border-bottom: 1px solid var(--border); font-size: 0.8rem;
      display: flex; align-items: center; gap: 0.5rem;
    }
    .edge-list li:last-child { border-bottom: none; }
    .edge-target { cursor: pointer; color: var(--accent); }
    .edge-target:hover { text-decoration: underline; }

    /* Empty state */
    .empty { color: var(--muted); font-size: 0.85rem; padding: 2rem; text-align: center; }

    /* Scrollbar */
    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
    ::-webkit-scrollbar-thumb:hover { background: var(--border-light); }

    /* Error */
    .err { color: var(--red); font-size: 0.85rem; padding: 0.5rem 0; }

    /* Loading */
    .spinner { display: inline-block; width: 14px; height: 14px; border: 2px solid var(--border); border-top-color: var(--accent); border-radius: 50%; animation: spin 0.6s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }

    .form-row { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin-bottom: 0.75rem; }
    .flex-1 { flex: 1; min-width: 200px; }
  </style>
</head>
<body>
  <div class="sidebar">
    <div class="sidebar-header">
      <h1>RepoMind</h1>
      <div class="workspace" id="ws"></div>
    </div>
    <nav class="sidebar-nav">
      <div class="nav-item active" data-tab="overview">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
        Overview
      </div>
      <div class="nav-item" data-tab="graph">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="5" cy="6" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="12" cy="18" r="2"/><line x1="7" y1="6" x2="17" y2="6"/><line x1="6.5" y1="7.5" x2="11" y2="16.5"/><line x1="17.5" y1="7.5" x2="13" y2="16.5"/></svg>
        Graph Explorer
        <span class="nav-badge" id="navEdgeCount"></span>
      </div>
      <div class="nav-item" data-tab="files">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>
        Files & Symbols
        <span class="nav-badge" id="navFileCount"></span>
      </div>
      <div class="nav-item" data-tab="deps">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>
        Dependencies
      </div>
      <div class="nav-item" data-tab="issues">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        Issues
        <span class="nav-badge" id="navIssueCount"></span>
      </div>
      <div class="nav-item" data-tab="ledger">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3h18v18H3z"/><path d="M7 8h10"/><path d="M7 12h10"/><path d="M7 16h6"/></svg>
        Ledger Intelligence
        <span class="nav-badge" id="navAttemptCount"></span>
      </div>
      <div class="nav-item" data-tab="rules">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
        Rules
        <span class="nav-badge" id="navRuleCount"></span>
      </div>
      <div class="nav-item" data-tab="search">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        Semantic Search
      </div>
    </nav>
  </div>

  <div class="content">
    <div class="content-header" id="contentHeader">
      <h2 id="pageTitle">Overview</h2>
      <span id="headerExtra"></span>
    </div>
    <div class="content-body" id="contentBody">
      <p class="err" id="globalErr"></p>

      <!-- OVERVIEW TAB -->
      <div class="tab-panel active" id="tab-overview">
        <div class="stats-grid" id="statsGrid"></div>
        <div class="dist-section" style="margin-bottom:1.25rem;">
          <div class="dist-title">Quick Semantic Search</div>
          <div class="form-row">
            <input type="search" id="overviewSearchQ" placeholder="Find concepts, functions, modules..." class="flex-1"/>
            <button id="overviewSearchBtn">Search</button>
          </div>
          <div id="overviewSearchResults"></div>
        </div>
        <div class="two-col">
          <div>
            <div class="dist-section">
              <div class="dist-title">Node Types</div>
              <div class="dist-bar-group" id="nodeTypeDist"></div>
            </div>
            <div class="dist-section">
              <div class="dist-title">Edge Types</div>
              <div class="dist-bar-group" id="edgeTypeDist"></div>
            </div>
          </div>
          <div>
            <div class="dist-section">
              <div class="dist-title">Top Files by Symbol Count</div>
              <div id="topFiles"></div>
            </div>
          </div>
        </div>
      </div>

      <!-- GRAPH EXPLORER TAB -->
      <div class="tab-panel" id="tab-graph" style="height:100%;display:none;">
        <div class="graph-toolbar">
          <select id="graphLevel">
            <option value="symbol" selected>Symbol-level graph</option>
            <option value="file">File-level graph</option>
          </select>
          <select id="graphFileFilter">
            <option value="">All files</option>
          </select>
          <input type="search" id="graphSearchQ" placeholder="Search symbol or file in graph..." class="flex-1" style="min-width:220px;"/>
          <button id="graphFindBtn" class="secondary">Find</button>
          <button id="graphClearSearchBtn" class="secondary">Clear</button>
          <label style="font-size:0.78rem;color:var(--muted);display:flex;align-items:center;gap:0.3rem;">
            Max nodes: <input type="number" id="graphMaxNodes" value="500" min="10" max="500" style="width:65px;"/>
          </label>
          <button id="graphReload" class="secondary">Reload Graph</button>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:0.3rem;margin-bottom:0.5rem;" id="edgeTypeFilters"></div>
        <div style="display:flex;gap:0.75rem;height:calc(100% - 100px);">
          <div style="flex:1;min-width:0;">
            <div id="graphContainer"></div>
          </div>
          <div style="width:320px;overflow-y:auto;flex-shrink:0;" id="graphDetailPanel">
            <div class="empty">Click a node to see details</div>
          </div>
        </div>
      </div>

      <!-- FILES & SYMBOLS TAB -->
      <div class="tab-panel" id="tab-files">
        <div class="form-row">
          <input type="search" id="fileSearch" placeholder="Search files..." class="flex-1"/>
        </div>
        <div id="fileList"></div>
        <div id="fileDetail" style="margin-top:1rem;"></div>
      </div>

      <!-- DEPENDENCIES TAB -->
      <div class="tab-panel" id="tab-deps" style="height:100%;display:none;">
        <div class="graph-toolbar">
          <label style="font-size:0.78rem;color:var(--muted);display:flex;align-items:center;gap:0.3rem;">
            Max nodes: <input type="number" id="depMaxNodes" value="500" min="10" max="500" style="width:65px;"/>
          </label>
          <button id="depReload" class="secondary">Reload</button>
        </div>
        <div style="display:flex;gap:0.75rem;height:calc(100% - 70px);">
          <div style="flex:1;min-width:0;">
            <div id="depContainer" style="width:100%;height:100%;min-height:500px;background:var(--bg);border-radius:8px;border:1px solid var(--border);"></div>
          </div>
          <div style="width:300px;overflow-y:auto;flex-shrink:0;" id="depDetailPanel">
            <div class="empty">Click a file node for import/export details</div>
          </div>
        </div>
      </div>

      <!-- ISSUES TAB -->
      <div class="tab-panel" id="tab-issues">
        <div id="issueList"></div>
      </div>

      <!-- RULES TAB -->
      <div class="tab-panel" id="tab-ledger">
        <div class="stats-grid" id="ledgerStatsGrid"></div>
        <div class="two-col">
          <div>
            <div class="dist-section">
              <div class="dist-title">Attempt Outcomes</div>
              <div class="dist-bar-group" id="attemptOutcomeDist"></div>
            </div>
            <div class="dist-section">
              <div class="dist-title">Issue Statuses</div>
              <div class="dist-bar-group" id="issueStatusDist"></div>
            </div>
            <div class="dist-section">
              <div class="dist-title">Daily Attempt Trend (Recent)</div>
              <div id="dailyTrendList"></div>
            </div>
          </div>
          <div>
            <div class="dist-section">
              <div class="dist-title">Most Problematic Issues</div>
              <div id="problemIssuesList"></div>
            </div>
          </div>
        </div>
        <div class="dist-section">
          <div class="dist-title">Recent Attempt Log (what was tried, what worked, what failed)</div>
          <div id="recentAttemptsList"></div>
        </div>
      </div>

      <!-- RULES TAB -->
      <div class="tab-panel" id="tab-rules">
        <div class="form-row">
          <textarea id="ruleContent" rows="2" placeholder="New architectural rule..." class="flex-1"></textarea>
          <button id="addRuleBtn">Add Rule</button>
        </div>
        <div id="ruleList"></div>
      </div>

      <!-- SEARCH TAB -->
      <div class="tab-panel" id="tab-search">
        <div class="form-row">
          <input type="search" id="searchQ" placeholder="e.g. authentication middleware, error handling, database connection..." class="flex-1"/>
          <button id="searchBtn">Search</button>
        </div>
        <div id="searchResults"></div>
      </div>
    </div>
  </div>

<script>
const ESC = (s) => { const d = document.createElement('div'); d.textContent = s; return d.innerHTML; };
const $  = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);
const J  = async (url, opt) => { const r = await fetch(url, opt); if (!r.ok) throw new Error(await r.text()); return r.json(); };

const EDGE_COLORS = { imports:'#60a5fa', calls:'#34d399', inherits:'#c084fc', contains:'#facc15', exports:'#fb923c', implements:'#f472b6' };
const NODE_COLORS = { file:'#3b82f6', class:'#8b5cf6', function:'#10b981', method:'#84cc16', interface:'#f97316', type_alias:'#ec4899', variable:'#06b6d4', export:'#eab308' };

let summaryData = null;
let graphNetwork = null;
let depNetwork = null;
let allEdgeTypes = ['imports','calls','inherits','contains','exports','implements'];

// ── Navigation ───────────────────────────────────────────────────
const TITLES = { overview:'Overview', graph:'Graph Explorer', files:'Files & Symbols', deps:'Dependencies', issues:'Issues', ledger:'Ledger Intelligence', rules:'Architectural Rules', search:'Semantic Search' };

$$('.nav-item').forEach(item => {
  item.addEventListener('click', () => {
    const tab = item.dataset.tab;
    $$('.nav-item').forEach(n => n.classList.remove('active'));
    item.classList.add('active');
    $$('.tab-panel').forEach(p => { p.classList.remove('active'); p.style.display = 'none'; });
    const panel = $('#tab-' + tab);
    panel.classList.add('active');
    panel.style.display = (tab === 'graph' || tab === 'deps') ? 'flex' : 'block';
    if (tab === 'graph' || tab === 'deps') panel.style.flexDirection = 'column';
    $('#pageTitle').textContent = TITLES[tab] || tab;

    if (tab === 'graph' && !graphNetwork) loadGraph();
    if (tab === 'deps' && !depNetwork) loadDeps();
    if (tab === 'files') loadFiles();
    if (tab === 'issues') loadIssues();
    if (tab === 'rules') loadRules();
    if (tab === 'ledger') loadLedgerOverview();
  });
});

// ── Overview ─────────────────────────────────────────────────────
async function loadOverview() {
  try {
    summaryData = await J('/api/summary');
    $('#ws').textContent = summaryData.workspacePath || '';

    const stats = [
      { v: summaryData.nodes, l: 'Nodes', color: 'var(--accent)' },
      { v: summaryData.edges, l: 'Edges', color: 'var(--accent2)' },
      { v: summaryData.files, l: 'Files', color: 'var(--green)' },
      { v: summaryData.embeddings, l: 'Embeddings', color: 'var(--cyan)' },
    ];
    $('#statsGrid').innerHTML = stats.map(s =>
      '<div class="stat-card"><div class="stat-value" style="color:'+s.color+'">'+s.v+'</div><div class="stat-label">'+s.l+'</div></div>'
    ).join('');

    $('#navEdgeCount').textContent = summaryData.edges;
    $('#navFileCount').textContent = summaryData.files;

    renderDistBars('nodeTypeDist', summaryData.nodeTypeDistribution || [], NODE_COLORS);
    renderDistBars('edgeTypeDist', summaryData.edgeTypeDistribution || [], EDGE_COLORS);

    const topFiles = summaryData.topFiles || [];
    $('#topFiles').innerHTML = topFiles.length ? topFiles.map(f =>
      '<div class="file-row" data-file="'+ESC(f.file_path)+'"><span class="path">'+ESC(f.file_path)+'</span><span class="count">'+f.symbol_count+' symbols</span></div>'
    ).join('') : '<div class="empty">No files indexed</div>';

    $$('#topFiles .file-row').forEach(row => {
      row.addEventListener('click', () => {
        switchToTab('files');
        showFileDetail(row.dataset.file);
      });
    });

    populateFileFilter();
  } catch (e) {
    $('#globalErr').textContent = String(e);
  }
}

function renderDistBars(containerId, data, colorMap) {
  if (!data.length) { $('#'+containerId).innerHTML = '<div class="empty">No data</div>'; return; }
  const max = Math.max(...data.map(d => d.count));
  $('#'+containerId).innerHTML = data.map(d => {
    const pct = Math.max(5, (d.count / max) * 100);
    const color = colorMap[d.type] || '#64748b';
    return '<div class="dist-bar-row"><span class="dist-bar-label">'+ESC(d.type)+'</span><div class="dist-bar-track"><div class="dist-bar-fill" style="width:'+pct+'%;background:'+color+'">'+d.count+'</div></div></div>';
  }).join('');
}

// ── Graph Explorer ───────────────────────────────────────────────
async function loadGraph() {
  const level = $('#graphLevel').value;
  const file = $('#graphFileFilter').value;
  const maxNodes = $('#graphMaxNodes').value;
  const q = ($('#graphSearchQ')?.value || '').trim();
  const activeEdgeTypes = [...$$('#edgeTypeFilters input:checked')].map(cb => cb.value);
  const edgeParam = activeEdgeTypes.length < allEdgeTypes.length ? '&edge_types=' + activeEdgeTypes.join(',') : '';

  try {
    const qParam = q ? '&q=' + encodeURIComponent(q) : '';
    const data = await J('/api/graph/visual?level='+level+'&file='+encodeURIComponent(file)+'&max_nodes='+maxNodes+edgeParam+qParam);
    renderGraph(data, 'graphContainer');
    if (q) focusNodeByText(q);
  } catch (e) {
    $('#graphContainer').innerHTML = '<div class="empty">Error: '+ESC(String(e))+'</div>';
  }
}

function renderGraph(data, containerId) {
  const container = $('#'+containerId);
  const nodes = new vis.DataSet(data.nodes.map(n => ({
    id: n.id,
    label: n.label,
    title: n.file_path + '\\n' + n.type + (n.signature ? '\\n' + n.signature : '') + (n.symbol_count != null ? '\\n' + n.symbol_count + ' symbols' : ''),
    color: { background: NODE_COLORS[n.type] || '#64748b', border: 'transparent', highlight: { background: '#fff', border: NODE_COLORS[n.type] || '#64748b' } },
    font: { color: '#e7e9ea', size: n.type === 'file' ? 12 : 10 },
    shape: n.type === 'file' ? 'box' : (n.type === 'class' || n.type === 'interface' ? 'diamond' : 'dot'),
    size: n.type === 'file' ? (10 + Math.min(20, (n.symbol_count || 0))) : 8,
    _data: n,
  })));

  const edges = new vis.DataSet(data.edges.map((e, i) => ({
    id: 'e'+i,
    from: e.source_id,
    to: e.target_id,
    label: e.type,
    color: { color: EDGE_COLORS[e.type] || '#64748b', opacity: 0.7 },
    font: { color: '#8b98a5', size: 8, strokeWidth: 0 },
    arrows: 'to',
    smooth: { type: 'curvedCW', roundness: 0.15 },
    width: 1.5,
  })));

  const options = {
    physics: {
      solver: 'forceAtlas2Based',
      forceAtlas2Based: { gravitationalConstant: -40, centralGravity: 0.005, springLength: 120, springConstant: 0.04 },
      stabilization: { iterations: 150 },
    },
    interaction: { hover: true, tooltipDelay: 100, zoomView: true, dragView: true },
    layout: { improvedLayout: data.nodes.length < 80 },
    nodes: { borderWidth: 2, borderWidthSelected: 3 },
    edges: { selectionWidth: 2 },
  };

  if (containerId === 'graphContainer') {
    if (graphNetwork) graphNetwork.destroy();
    graphNetwork = new vis.Network(container, { nodes, edges }, options);
    graphNetwork.on('click', async (params) => {
      if (params.nodes.length > 0) {
        await showNodeDetail(params.nodes[0], 'graphDetailPanel');
      }
    });
  } else {
    if (depNetwork) depNetwork.destroy();
    depNetwork = new vis.Network(container, { nodes, edges }, options);
    depNetwork.on('click', async (params) => {
      if (params.nodes.length > 0) {
        await showFileDepDetail(params.nodes[0]);
      }
    });
  }
}

async function showNodeDetail(nodeId, panelId) {
  const panel = $('#'+panelId);
  panel.innerHTML = '<div class="spinner"></div>';
  try {
    const data = await J('/api/graph/node/'+nodeId);
    const n = data.node;
    let html = '<div class="detail-panel">';
    html += '<h3><span class="type-badge '+n.type+'">'+ESC(n.type)+'</span> '+ESC(n.name)+'</h3>';
    html += '<div class="detail-meta">';
    html += '<span>'+ESC(n.file_path)+'</span>';
    if (n.start_line && n.end_line) html += '<span>Lines '+n.start_line+'-'+n.end_line+'</span>';
    html += '</div>';
    if (n.signature) html += '<div class="detail-sig">'+ESC(n.signature)+'</div>';
    if (n.docstring) html += '<div class="detail-doc">'+ESC(n.docstring)+'</div>';

    if (data.outEdges.length > 0) {
      html += '<div class="detail-section"><h4>Outgoing Edges ('+data.outEdges.length+')</h4><ul class="edge-list">';
      for (const e of data.outEdges) {
        html += '<li><span class="edge-badge '+e.type+'">'+e.type+'</span> <span class="edge-target" data-id="'+e.target_id+'">'+ESC(e.target_name)+'</span> <span style="font-size:0.7rem;color:var(--muted)">'+ESC(e.target_file)+'</span></li>';
      }
      html += '</ul></div>';
    }

    if (data.inEdges.length > 0) {
      html += '<div class="detail-section"><h4>Incoming Edges ('+data.inEdges.length+')</h4><ul class="edge-list">';
      for (const e of data.inEdges) {
        html += '<li><span class="edge-badge '+e.type+'">'+e.type+'</span> <span class="edge-target" data-id="'+e.source_id+'">'+ESC(e.source_name)+'</span> <span style="font-size:0.7rem;color:var(--muted)">'+ESC(e.source_file)+'</span></li>';
      }
      html += '</ul></div>';
    }

    if (data.siblings.length > 0) {
      html += '<div class="detail-section"><h4>Siblings in File ('+data.siblings.length+')</h4><ul class="edge-list">';
      for (const s of data.siblings.slice(0, 20)) {
        html += '<li><span class="type-badge '+s.type+'">'+s.type+'</span> <span class="edge-target" data-id="'+s.id+'">'+ESC(s.name)+'</span>';
        if (s.start_line) html += ' <span style="font-size:0.7rem;color:var(--muted)">L'+s.start_line+'</span>';
        html += '</li>';
      }
      if (data.siblings.length > 20) html += '<li style="color:var(--muted)">...and '+(data.siblings.length-20)+' more</li>';
      html += '</ul></div>';
    }

    html += '</div>';
    panel.innerHTML = html;

    panel.querySelectorAll('.edge-target').forEach(el => {
      el.addEventListener('click', () => showNodeDetail(Number(el.dataset.id), panelId));
    });
  } catch (e) {
    panel.innerHTML = '<div class="err">'+ESC(String(e))+'</div>';
  }
}

function populateFileFilter() {
  J('/api/files').then(data => {
    const sel = $('#graphFileFilter');
    const current = sel.value;
    sel.innerHTML = '<option value="">All files</option>';
    (data.files || []).forEach(f => {
      sel.innerHTML += '<option value="'+ESC(f.file_path)+'">'+ESC(f.file_path)+'</option>';
    });
    if (current) sel.value = current;
  }).catch(() => {});
}

function initEdgeTypeFilters() {
  const container = $('#edgeTypeFilters');
  container.innerHTML = allEdgeTypes.map(t =>
    '<label style="font-size:0.75rem;display:flex;align-items:center;gap:0.25rem;cursor:pointer;color:var(--muted);"><input type="checkbox" value="'+t+'" checked style="accent-color:'+EDGE_COLORS[t]+'"/> '+t+'</label>'
  ).join('');
  container.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    cb.addEventListener('change', () => {
      loadGraph();
    });
  });
}

$('#graphReload').addEventListener('click', loadGraph);
$('#graphLevel').addEventListener('change', loadGraph);
$('#graphFileFilter').addEventListener('change', loadGraph);
$('#graphFindBtn').addEventListener('click', loadGraph);
$('#graphSearchQ').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadGraph(); });
$('#graphClearSearchBtn').addEventListener('click', () => {
  $('#graphSearchQ').value = '';
  loadGraph();
});
initEdgeTypeFilters();

function focusNodeByText(query) {
  if (!graphNetwork || !query) return;
  const q = query.toLowerCase();
  const nodes = graphNetwork.body?.data?.nodes?.get() || [];
  const match = nodes.find((n) => String(n.label || '').toLowerCase().includes(q) || String(n.title || '').toLowerCase().includes(q));
  if (!match) return;
  graphNetwork.selectNodes([match.id]);
  graphNetwork.focus(match.id, { scale: 1.1, animation: { duration: 400 } });
  showNodeDetail(Number(match.id), 'graphDetailPanel');
}

// ── Dependencies ─────────────────────────────────────────────────
async function loadDeps() {
  const maxNodes = $('#depMaxNodes').value;
  try {
    const data = await J('/api/graph/visual?level=file&max_nodes='+maxNodes+'&edge_types=imports');
    renderGraph(data, 'depContainer');
  } catch (e) {
    $('#depContainer').innerHTML = '<div class="empty">'+ESC(String(e))+'</div>';
  }
}

async function showFileDepDetail(nodeId) {
  const panel = $('#depDetailPanel');
  panel.innerHTML = '<div class="spinner"></div>';
  try {
    const data = await J('/api/graph/node/'+nodeId);
    const n = data.node;
    let html = '<div class="detail-panel">';
    html += '<h3>'+ESC(n.name)+'</h3>';
    html += '<div class="detail-meta"><span>'+ESC(n.file_path)+'</span></div>';

    const imports = data.outEdges.filter(e => e.type === 'imports');
    const importedBy = data.inEdges.filter(e => e.type === 'imports');

    if (imports.length > 0) {
      html += '<div class="detail-section"><h4>Imports ('+imports.length+')</h4><ul class="edge-list">';
      for (const e of imports) {
        html += '<li><span class="edge-badge imports">imports</span> <span>'+ESC(e.target_name)+'</span> <span style="font-size:0.7rem;color:var(--muted)">'+ESC(e.target_file)+'</span>';
        if (e.metadata) {
          try { const specs = JSON.parse(e.metadata); if (Array.isArray(specs) && specs.length) html += '<br/><span style="font-size:0.7rem;color:var(--accent);margin-left:1.5rem;">{'+specs.join(', ')+'}</span>'; } catch {}
        }
        html += '</li>';
      }
      html += '</ul></div>';
    }

    if (importedBy.length > 0) {
      html += '<div class="detail-section"><h4>Imported By ('+importedBy.length+')</h4><ul class="edge-list">';
      for (const e of importedBy) {
        html += '<li><span class="edge-badge imports">imported by</span> <span>'+ESC(e.source_name)+'</span> <span style="font-size:0.7rem;color:var(--muted)">'+ESC(e.source_file)+'</span></li>';
      }
      html += '</ul></div>';
    }

    if (!imports.length && !importedBy.length) {
      html += '<div class="empty">No import relationships found</div>';
    }

    html += '</div>';
    panel.innerHTML = html;
  } catch (e) {
    panel.innerHTML = '<div class="err">'+ESC(String(e))+'</div>';
  }
}

$('#depReload').addEventListener('click', loadDeps);

// ── Files & Symbols ──────────────────────────────────────────────
async function loadFiles() {
  const q = $('#fileSearch').value.trim();
  try {
    const data = await J('/api/files' + (q ? '?q='+encodeURIComponent(q) : ''));
    const files = data.files || [];
    if (!files.length) {
      $('#fileList').innerHTML = '<div class="empty">No files found</div>';
      return;
    }
    let html = '<table class="data-table"><thead><tr><th>File</th><th>Symbols</th><th>Types</th></tr></thead><tbody>';
    for (const f of files) {
      html += '<tr><td class="mono clickable" data-file="'+ESC(f.file_path)+'">'+ESC(f.file_path)+'</td><td>'+f.symbol_count+'</td><td>'+(f.symbol_types||'').split(',').map(t => t.trim() ? '<span class="type-badge '+t.trim()+'">'+t.trim()+'</span> ' : '').join('')+'</td></tr>';
    }
    html += '</tbody></table>';
    $('#fileList').innerHTML = html;

    $$('#fileList .clickable').forEach(el => {
      el.addEventListener('click', () => showFileDetail(el.dataset.file));
    });
  } catch (e) {
    $('#fileList').innerHTML = '<div class="err">'+ESC(String(e))+'</div>';
  }
}

async function showFileDetail(filePath) {
  const panel = $('#fileDetail');
  panel.innerHTML = '<div class="spinner"></div>';
  try {
    const data = await J('/api/files/'+encodeURIComponent(filePath));
    const symbols = (data.symbols || []).filter(s => s.type !== 'file');
    const imports = data.imports || [];
    const importedBy = data.importedBy || [];

    let html = '<div class="detail-panel">';
    html += '<h3><span class="type-badge file">file</span> '+ESC(filePath)+'</h3>';

    if (symbols.length > 0) {
      html += '<div class="detail-section"><h4>Symbols ('+symbols.length+')</h4>';
      html += '<table class="data-table"><thead><tr><th>Type</th><th>Name</th><th>Lines</th><th>Signature</th></tr></thead><tbody>';
      for (const s of symbols) {
        html += '<tr>';
        html += '<td><span class="type-badge '+s.type+'">'+s.type+'</span></td>';
        html += '<td class="mono">'+ESC(s.name)+'</td>';
        html += '<td>'+(s.start_line ? s.start_line+'-'+s.end_line : '-')+'</td>';
        html += '<td class="mono" style="font-size:0.72rem;color:var(--muted);">'+(s.signature ? ESC(s.signature.slice(0,120)) : '-')+'</td>';
        html += '</tr>';
      }
      html += '</tbody></table></div>';
    }

    if (imports.length > 0) {
      html += '<div class="detail-section"><h4>Imports ('+imports.length+')</h4><ul class="edge-list">';
      for (const imp of imports) {
        html += '<li><span class="edge-badge imports">imports</span> <span class="edge-target" style="cursor:pointer;color:var(--accent);" data-file="'+ESC(imp.target_file)+'">'+ESC(imp.target_name)+'</span> <span style="font-size:0.7rem;color:var(--muted)">'+ESC(imp.target_file)+'</span></li>';
      }
      html += '</ul></div>';
    }

    if (importedBy.length > 0) {
      html += '<div class="detail-section"><h4>Imported By ('+importedBy.length+')</h4><ul class="edge-list">';
      for (const imp of importedBy) {
        html += '<li><span class="edge-badge imports">imported by</span> <span class="edge-target" style="cursor:pointer;color:var(--accent);" data-file="'+ESC(imp.source_file)+'">'+ESC(imp.source_name)+'</span> <span style="font-size:0.7rem;color:var(--muted)">'+ESC(imp.source_file)+'</span></li>';
      }
      html += '</ul></div>';
    }

    html += '</div>';
    panel.innerHTML = html;

    panel.querySelectorAll('.edge-target[data-file]').forEach(el => {
      el.addEventListener('click', () => showFileDetail(el.dataset.file));
    });
  } catch (e) {
    panel.innerHTML = '<div class="err">'+ESC(String(e))+'</div>';
  }
}

let fileSearchTimeout;
$('#fileSearch').addEventListener('input', () => {
  clearTimeout(fileSearchTimeout);
  fileSearchTimeout = setTimeout(loadFiles, 300);
});

// ── Issues ───────────────────────────────────────────────────────
async function loadIssues() {
  try {
    const issues = await J('/api/issues');
    $('#navIssueCount').textContent = issues.filter(i => i.status !== 'resolved').length || '';
    if (!issues.length) { $('#issueList').innerHTML = '<div class="empty">No issues tracked</div>'; return; }

    let html = '';
    for (const issue of issues) {
      html += '<div class="issue-card">';
      html += '<div><span class="status-badge '+issue.status+'">'+issue.status+'</span> ';
      html += '<strong>'+ESC(issue.title)+'</strong> ';
      html += '<span style="font-size:0.7rem;color:var(--muted);font-family:monospace;">'+issue.id.slice(0,8)+'</span>';
      if (issue.description) html += '<div style="font-size:0.8rem;color:var(--muted);margin-top:0.25rem;">'+ESC(issue.description)+'</div>';
      if (issue.related_files && issue.related_files.length) {
        html += '<div style="font-size:0.72rem;color:var(--cyan);margin-top:0.2rem;font-family:monospace;">'+issue.related_files.map(f => ESC(f)).join(', ')+'</div>';
      }
      html += '</div>';
      html += '<div style="display:flex;gap:0.35rem;align-items:center;">';
      html += '<select class="issue-status-sel" data-id="'+issue.id+'">';
      for (const st of ['open','resolved','blocked']) {
        html += '<option value="'+st+'"'+(issue.status===st?' selected':'')+'>'+st+'</option>';
      }
      html += '</select>';
      html += '<button class="secondary issue-expand-btn" data-id="'+issue.id+'" style="font-size:0.72rem;">Attempts</button>';
      html += '</div></div>';
      html += '<div class="issue-attempts" data-issue="'+issue.id+'" style="display:none;margin-bottom:0.5rem;padding-left:1rem;"></div>';
    }
    $('#issueList').innerHTML = html;

    $$('.issue-status-sel').forEach(sel => {
      sel.addEventListener('change', async () => {
        await J('/api/issues/'+sel.dataset.id, { method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({status:sel.value}) });
        loadIssues();
      });
    });

    $$('.issue-expand-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const panel = document.querySelector('.issue-attempts[data-issue="'+btn.dataset.id+'"]');
        if (panel.style.display !== 'none') { panel.style.display = 'none'; return; }
        panel.style.display = 'block';
        panel.innerHTML = '<div class="spinner"></div>';
        const attempts = await J('/api/issues/'+btn.dataset.id+'/attempts');
        if (!attempts.length) { panel.innerHTML = '<div style="font-size:0.8rem;color:var(--muted);padding:0.5rem 0;">No attempts recorded</div>'; return; }
        panel.innerHTML = attempts.map(a => {
          const icon = a.result === 'success' ? '\\u2705' : a.result === 'partial' ? '\\ud83d\\udfe1' : '\\u274c';
          let h = '<div style="padding:0.4rem 0;border-bottom:1px solid var(--border);font-size:0.8rem;">';
          h += icon + ' <strong>'+ESC(a.approach)+'</strong>';
          if (a.error_log) h += '<div style="font-size:0.72rem;color:var(--red);margin-top:0.15rem;font-family:monospace;">'+ESC(a.error_log.slice(0,300))+'</div>';
          if (a.diff_summary) h += '<div style="font-size:0.72rem;color:var(--muted);margin-top:0.15rem;">'+ESC(a.diff_summary)+'</div>';
          h += '</div>';
          return h;
        }).join('');
      });
    });
  } catch (e) {
    $('#issueList').innerHTML = '<div class="err">'+ESC(String(e))+'</div>';
  }
}

async function loadLedgerOverview() {
  try {
    const data = await J('/api/ledger/overview');
    const attemptsByResult = Object.fromEntries((data.attemptStats || []).map((x) => [x.result, x.count]));
    const statusByIssue = Object.fromEntries((data.issueStatusStats || []).map((x) => [x.status, x.count]));

    $('#navAttemptCount').textContent = data.totals?.attempts || '';
    $('#ledgerStatsGrid').innerHTML = [
      { v: data.totals?.attempts || 0, l: 'Attempts Logged', color: 'var(--accent)' },
      { v: attemptsByResult.success || 0, l: 'Successful Attempts', color: 'var(--green)' },
      { v: attemptsByResult.failed || 0, l: 'Failed Attempts', color: 'var(--red)' },
      { v: attemptsByResult.partial || 0, l: 'Partial Attempts', color: 'var(--amber)' },
      { v: data.totals?.issues || 0, l: 'Issues Tracked', color: 'var(--accent2)' },
      { v: statusByIssue.open || 0, l: 'Open Issues', color: 'var(--cyan)' },
    ].map(s => '<div class="stat-card"><div class="stat-value" style="color:'+s.color+'">'+s.v+'</div><div class="stat-label">'+s.l+'</div></div>').join('');

    const outcomeBars = (data.attemptStats || []).map((x) => ({ type: x.result, count: x.count }));
    renderDistBars('attemptOutcomeDist', outcomeBars, { success:'#10b981', failed:'#ef4444', partial:'#f59e0b' });
    renderDistBars('issueStatusDist', (data.issueStatusStats || []).map((x) => ({ type: x.status, count: x.count })), { open:'#06b6d4', resolved:'#94a3b8', blocked:'#ef4444' });

    const trendMap = {};
    for (const t of (data.dailyTrend || [])) {
      if (!trendMap[t.day]) trendMap[t.day] = { success: 0, failed: 0, partial: 0 };
      trendMap[t.day][t.result] = t.count;
    }
    const trendRows = Object.entries(trendMap).slice(0, 14);
    $('#dailyTrendList').innerHTML = trendRows.length ? trendRows.map(([day, v]) => {
      const row = v || { success: 0, failed: 0, partial: 0 };
      return '<div class="file-row"><span class="path">'+ESC(day)+'</span><span style="color:var(--green);font-size:0.75rem;">S '+row.success+'</span><span style="color:var(--red);font-size:0.75rem;">F '+row.failed+'</span><span style="color:var(--amber);font-size:0.75rem;">P '+row.partial+'</span></div>';
    }).join('') : '<div class="empty">No trend data yet</div>';

    const topIssues = data.topProblemIssues || [];
    $('#problemIssuesList').innerHTML = topIssues.length ? topIssues.map((i) =>
      '<div class="rule-card"><div class="rule-text"><span class="status-badge '+ESC(i.status)+'">'+ESC(i.status)+'</span> <strong>'+ESC(i.title)+'</strong><div style="margin-top:0.25rem;font-size:0.75rem;color:var(--muted);">Attempts: '+i.total_attempts+' | Failed: <span style="color:var(--red)">'+i.failed_count+'</span> | Success: <span style="color:var(--green)">'+i.success_count+'</span> | Partial: <span style="color:var(--amber)">'+i.partial_count+'</span></div></div></div>'
    ).join('') : '<div class="empty">No issue attempt data yet</div>';

    const recent = data.recentAttempts || [];
    $('#recentAttemptsList').innerHTML = recent.length ? recent.map((a) => {
      const icon = a.result === 'success' ? '\\u2705' : a.result === 'partial' ? '\\ud83d\\udfe1' : '\\u274c';
      const outcomeColor = a.result === 'success' ? 'var(--green)' : a.result === 'partial' ? 'var(--amber)' : 'var(--red)';
      const ts = a.created_at ? new Date(a.created_at * 1000).toLocaleString() : '';
      let html = '<div class="search-result">';
      html += '<div class="sr-header"><span class="sr-score" style="color:'+outcomeColor+'">'+icon+' '+ESC(a.result)+'</span><span style="font-size:0.78rem;">'+ESC(a.issue_title || 'Unknown issue')+'</span><span style="color:var(--muted);font-size:0.72rem;">'+ESC(ts)+'</span></div>';
      html += '<div style="font-size:0.8rem;margin-bottom:0.35rem;"><strong>Tried:</strong> '+ESC(a.approach || '')+'</div>';
      if (a.diff_summary) html += '<div style="font-size:0.76rem;color:var(--muted);margin-bottom:0.25rem;"><strong>Change:</strong> '+ESC(a.diff_summary)+'</div>';
      if (a.error_log) html += '<div class="sr-preview" style="max-height:90px;"><strong style="color:var(--red)">Error:</strong> '+ESC(a.error_log)+'</div>';
      html += '</div>';
      return html;
    }).join('') : '<div class="empty">No attempts recorded yet</div>';
  } catch (e) {
    $('#recentAttemptsList').innerHTML = '<div class="err">'+ESC(String(e))+'</div>';
  }
}

// ── Rules ────────────────────────────────────────────────────────
async function loadRules() {
  try {
    const rules = await J('/api/rules');
    $('#navRuleCount').textContent = rules.length || '';
    if (!rules.length) { $('#ruleList').innerHTML = '<div class="empty">No architectural rules defined</div>'; return; }
    $('#ruleList').innerHTML = rules.map(r =>
      '<div class="rule-card"><div class="rule-text">'+ESC(r.content)+'</div><button class="danger rule-del" data-id="'+r.id+'" style="flex-shrink:0;">Delete</button></div>'
    ).join('');

    $$('.rule-del').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Delete this rule?')) return;
        await J('/api/rules/'+btn.dataset.id, { method:'DELETE' });
        loadRules();
      });
    });
  } catch (e) {
    $('#ruleList').innerHTML = '<div class="err">'+ESC(String(e))+'</div>';
  }
}

$('#addRuleBtn').addEventListener('click', async () => {
  const c = $('#ruleContent').value.trim();
  if (!c) return;
  await J('/api/rules', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({content:c}) });
  $('#ruleContent').value = '';
  loadRules();
});

// ── Semantic Search ──────────────────────────────────────────────
async function doSearch(inputId = 'searchQ', outputId = 'searchResults') {
  const q = $('#'+inputId).value.trim();
  const out = $('#'+outputId);
  if (!q) { out.innerHTML = ''; return; }
  out.innerHTML = '<div class="spinner"></div>';
  try {
    const data = await J('/api/semantic-search?q='+encodeURIComponent(q)+'&topK=12');
    if (data.disabled) { out.innerHTML = '<div class="empty">Semantic search unavailable. Unset REPOMIND_DISABLE_EMBEDDINGS and reindex.</div>'; return; }
    const r = data.results || [];
    if (!r.length) { out.innerHTML = '<div class="empty">No matches found. Try running indexing first.</div>'; return; }
    out.innerHTML = r.map(x =>
      '<div class="search-result"><div class="sr-header"><span class="type-badge '+(x.kind||'function')+'">'+ESC(x.kind)+'</span><span class="sr-file">'+ESC(x.file_path)+'</span><span style="color:var(--muted);font-size:0.75rem;">'+ESC(x.symbol_name)+'</span><span class="sr-score">'+( x.score != null ? x.score.toFixed(4) : '')+'</span></div><div class="sr-preview">'+ESC((x.text_content||'').slice(0,400))+'</div></div>'
    ).join('');
  } catch (e) {
    out.innerHTML = '<div class="err">'+ESC(String(e))+'</div>';
  }
}

$('#searchBtn').addEventListener('click', doSearch);
$('#searchQ').addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });
$('#overviewSearchBtn').addEventListener('click', () => doSearch('overviewSearchQ', 'overviewSearchResults'));
$('#overviewSearchQ').addEventListener('keydown', e => { if (e.key === 'Enter') doSearch('overviewSearchQ', 'overviewSearchResults'); });

// ── Helpers ──────────────────────────────────────────────────────
function switchToTab(tab) {
  $$('.nav-item').forEach(n => { n.classList.toggle('active', n.dataset.tab === tab); });
  $$('.tab-panel').forEach(p => { p.classList.remove('active'); p.style.display = 'none'; });
  const panel = $('#tab-'+tab);
  panel.classList.add('active');
  panel.style.display = (tab === 'graph' || tab === 'deps') ? 'flex' : 'block';
  if (tab === 'graph' || tab === 'deps') panel.style.flexDirection = 'column';
  $('#pageTitle').textContent = TITLES[tab] || tab;
}

// ── Init ─────────────────────────────────────────────────────────
loadOverview();
loadIssues().then(() => {});
loadLedgerOverview().then(() => {});
loadRules().then(() => {});
</script>
</body>
</html>
`;
