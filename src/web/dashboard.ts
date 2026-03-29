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

  app.get("/api/summary", (_req, res) => {
    try {
      const stats = graph.getStats();
      const embCount = embeddings?.embeddingCount() ?? 0;
      res.json({
        workspacePath,
        ...stats,
        embeddings: embCount,
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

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
  <title>RepoMind</title>
  <style>
    :root { --bg:#0f1419; --card:#1a2332; --text:#e7e9ea; --muted:#8b98a5; --accent:#1d9bf0; --border:#2f3b4a; }
    * { box-sizing: border-box; }
    body { font-family: ui-sans-serif, system-ui, sans-serif; background: var(--bg); color: var(--text); margin: 0; line-height: 1.5; }
    header { padding: 1.25rem 1.5rem; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 1rem; }
    h1 { font-size: 1.25rem; font-weight: 600; margin: 0; }
    main { padding: 1.5rem; max-width: 960px; margin: 0 auto; }
    .stats { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 0.75rem; margin-bottom: 1.5rem; }
    .stat { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 0.75rem 1rem; }
    .stat .v { font-size: 1.5rem; font-weight: 700; color: var(--accent); }
    .stat .l { font-size: 0.75rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
    section { margin-bottom: 2rem; }
    h2 { font-size: 1rem; margin: 0 0 0.75rem; color: var(--muted); font-weight: 600; }
    ul { list-style: none; padding: 0; margin: 0; }
    li { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 0.75rem 1rem; margin-bottom: 0.5rem; display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; justify-content: space-between; }
    .badge { font-size: 0.7rem; padding: 0.2rem 0.5rem; border-radius: 4px; background: #203047; color: var(--muted); }
    button { cursor: pointer; font: inherit; background: #203047; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 0.35rem 0.65rem; }
    button:hover { background: #2a3d56; }
    button.danger { background: #3d1f24; border-color: #6b2d35; }
    input, textarea, select { font: inherit; background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 0.5rem; width: 100%; max-width: 420px; }
    .row { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin-top: 0.5rem; }
    .search-results { margin-top: 0.75rem; }
    .search-results li { flex-direction: column; align-items: flex-start; }
    .mono { font-family: ui-monospace, monospace; font-size: 0.85rem; word-break: break-all; }
    .err { color: #f87171; font-size: 0.9rem; }
  </style>
</head>
<body>
  <header>
    <h1>RepoMind</h1>
    <span class="muted mono" id="ws"></span>
  </header>
  <main>
    <div class="stats" id="stats"></div>
    <p class="err" id="err"></p>
    <section>
      <h2>Semantic search (indexed symbols)</h2>
      <div class="row">
        <input type="search" id="q" placeholder="e.g. authentication middleware" style="flex:1; min-width:200px"/>
        <button type="button" id="searchBtn">Search</button>
      </div>
      <ul class="search-results" id="searchOut"></ul>
    </section>
    <section>
      <h2>Issues</h2>
      <ul id="issues"></ul>
    </section>
    <section>
      <h2>Architectural rules</h2>
      <div class="row">
        <textarea id="ruleContent" rows="2" placeholder="New rule text…"></textarea>
      </div>
      <div class="row"><button type="button" id="addRule">Add rule</button></div>
      <ul id="rules"></ul>
    </section>
  </main>
  <script>
    async function j(url, opt) {
      const r = await fetch(url, opt);
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    }
    async function load() {
      document.getElementById('err').textContent = '';
      try {
        const s = await j('/api/summary');
        document.getElementById('ws').textContent = s.workspacePath || '';
        document.getElementById('stats').innerHTML = [
          ['Nodes', s.nodes], ['Edges', s.edges], ['Files', s.files], ['Embeddings', s.embeddings]
        ].map(([l,v]) => '<div class="stat"><div class="v">' + v + '</div><div class="l">' + l + '</div></div>').join('');
        const issues = await j('/api/issues');
        document.getElementById('issues').innerHTML = issues.length ? issues.map(function(i) {
          return '<li><span><span class="badge">' + i.status + '</span> ' + escapeHtml(i.title) +
            ' <span class="mono">' + i.id.slice(0,8) + '</span></span><span>' +
            '<select data-id="' + i.id + '" class="st">' +
            ['open','resolved','blocked'].map(function(st) {
              return '<option value="' + st + '"' + (i.status===st?' selected':'') + '>' + st + '</option>';
            }).join('') + '</select></span></li>';
        }).join('') : '<li>No issues.</li>';
        document.querySelectorAll('select.st').forEach(function(sel) {
          sel.addEventListener('change', async function() {
            await j('/api/issues/' + sel.dataset.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: sel.value }) });
            load();
          });
        });
        const rules = await j('/api/rules');
        document.getElementById('rules').innerHTML = rules.length ? rules.map(function(r) {
          return '<li><span class="mono">' + escapeHtml(r.content) + '</span>' +
            '<button type="button" class="danger" data-rid="' + r.id + '">Delete</button></li>';
        }).join('') : '<li>No rules.</li>';
        document.querySelectorAll('button[data-rid]').forEach(function(btn) {
          btn.addEventListener('click', async function() {
            if (!confirm('Delete this rule?')) return;
            await j('/api/rules/' + btn.dataset.rid, { method: 'DELETE' });
            load();
          });
        });
      } catch (e) {
        document.getElementById('err').textContent = String(e);
      }
    }
    function escapeHtml(s) {
      const d = document.createElement('div');
      d.textContent = s;
      return d.innerHTML;
    }
    document.getElementById('addRule').addEventListener('click', async function() {
      const c = document.getElementById('ruleContent').value.trim();
      if (!c) return;
      await j('/api/rules', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: c }) });
      document.getElementById('ruleContent').value = '';
      load();
    });
    async function doSearch() {
      const q = document.getElementById('q').value.trim();
      const out = document.getElementById('searchOut');
      if (!q) { out.innerHTML = ''; return; }
      try {
        const data = await j('/api/semantic-search?q=' + encodeURIComponent(q) + '&topK=10');
        if (data.disabled) { out.innerHTML = '<li>Semantic search unavailable (embeddings off or still indexing). Unset REPOMIND_DISABLE_EMBEDDINGS and reindex.</li>'; return; }
        const r = data.results || [];
        out.innerHTML = r.length ? r.map(function(x) {
          return '<li><span class="mono">' + escapeHtml(x.file_path) + ' · ' + escapeHtml(x.kind) + ' ' + escapeHtml(x.symbol_name) +
            '</span> <span class="badge">score ' + (x.score != null ? x.score.toFixed(4) : '') + '</span><div class="mono" style="opacity:.85;margin-top:.35rem">' + escapeHtml((x.text_content||'').slice(0,240)) + '</div></li>';
        }).join('') : '<li>No embedding matches yet — run indexing after build.</li>';
      } catch (e) {
        out.innerHTML = '<li class="err">' + escapeHtml(String(e)) + '</li>';
      }
    }
    document.getElementById('searchBtn').addEventListener('click', doSearch);
    document.getElementById('q').addEventListener('keydown', function(e) { if (e.key === 'Enter') doSearch(); });
    load();
  </script>
</body>
</html>
`;
