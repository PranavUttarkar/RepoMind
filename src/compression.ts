import type Database from "better-sqlite3";
import { StateLedger } from "./db/ledger.js";

const FAILURE_THRESHOLD = 3;

/**
 * Active Context Compression (P1).
 * When an issue accumulates too many failed attempts, this module
 * summarizes them into a single architectural rule and prunes the raw data.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * SWITCHING FROM DETERMINISTIC TO LLM SUMMARIZATION
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Current behavior (DEFAULT): `buildRuleContentDeterministic()` concatenates
 * failed attempts into one long rule string. No network, no API keys, instant.
 *
 * To use an LLM instead:
 *
 * 1. Add env vars (example names — adjust to your provider):
 *    - `REPOMIND_OPENAI_API_KEY` or `OPENAI_API_KEY`
 *    - Optional: `REPOMIND_OPENAI_BASE_URL` for Azure / local proxies
 *
 * 2. Install the HTTP client you prefer, e.g. `openai` package:
 *    `npm install openai`
 *
 * 3. In this file:
 *    - Set `USE_LLM_FOR_COMPRESSION = true` (see constant below).
 *    - Uncomment the `import` and the `summarizeFailedAttemptsWithLlm` function
 *      in the **COMMENTED BLOCK** at the bottom of this file (search for
 *      "BEGIN LLM IMPLEMENTATION (commented)").
 *    - Wire your API key from `process.env` inside that function.
 *
 * 4. In `compressIfNeeded()`, replace the line that assigns `ruleContent` from
 *    `buildRuleContentDeterministic(...)` with an `await` of
 *    `summarizeFailedAttemptsWithLlm(...)`. Because that makes `compressIfNeeded`
 *    async, you must also:
 *    - Change `compressIfNeeded` to `private async compressIfNeeded(...)`
 *    - Change `runCompressionPass` to `async runCompressionPass(): Promise<number>`
 *      and `await` each `compressIfNeeded` in the loop
 *    - Update every caller (`record_attempt` in `server.ts`, etc.) to
 *      `await compression.runCompressionPass()`
 *
 * 5. Error handling: if the LLM call throws, fall back to deterministic text
 *    so compression never leaves the DB in a half-updated state without a rule.
 *
 * The commented code at the bottom is a **template** (OpenAI-style chat
 * completions). Swap the fetch/ SDK calls for Anthropic, Ollama, or a local
 * server — the important part is returning a single concise rule string.
 * ═══════════════════════════════════════════════════════════════════════════
 */

/** Set to true and follow the steps above to use LLM summarization instead of concatenation. */
const USE_LLM_FOR_COMPRESSION = false;

export class CompressionEngine {
  private ledger: StateLedger;

  constructor(private db: Database.Database) {
    this.ledger = new StateLedger(db);
  }

  /**
   * Scan all open issues for compression candidates.
   * Returns the number of issues compressed.
   *
   * When using LLM mode, this becomes async — see SWITCHING instructions above.
   */
  runCompressionPass(): number {
    const openIssues = this.db
      .prepare(`SELECT id, title FROM issues WHERE status = 'open'`)
      .all() as { id: string; title: string }[];

    let compressed = 0;

    for (const issue of openIssues) {
      if (this.compressIfNeeded(issue.id, issue.title)) {
        compressed++;
      }
    }

    return compressed;
  }

  /**
   * Deterministic rule text from failed attempts. Kept as the default and as
   * the safe fallback when LLM is enabled but the request fails.
   */
  private buildRuleContentDeterministic(
    issueTitle: string,
    failedAttempts: { approach: string; error_log: string | null }[]
  ): string {
    const approachesSummary = failedAttempts
      .map(
        (a, i) =>
          `Attempt ${i + 1}: ${a.approach}${a.error_log ? ` → Error: ${a.error_log.slice(0, 150)}` : ""}`
      )
      .join(". ");

    return (
      `[Auto-generated from ${failedAttempts.length} failed attempts on "${issueTitle}"] ` +
      `The following approaches have been tried and FAILED: ${approachesSummary}. ` +
      `Do NOT repeat these approaches. Try a fundamentally different strategy.`
    );
  }

  private compressIfNeeded(issueId: string, issueTitle: string): boolean {
    if (USE_LLM_FOR_COMPRESSION) {
      // When you enable LLM mode, replace this branch with an async implementation
      // that awaits `summarizeFailedAttemptsWithLlm` — see top-of-file instructions.
      throw new Error(
        "USE_LLM_FOR_COMPRESSION is true but async LLM path is not wired. " +
          "Uncomment the LLM block below and convert runCompressionPass / compressIfNeeded to async."
      );
    }

    const failedAttempts = this.db
      .prepare(
        `SELECT * FROM attempts WHERE issue_id = ? AND result = 'failed' ORDER BY created_at`
      )
      .all(issueId) as {
      id: string;
      approach: string;
      error_log: string | null;
    }[];

    if (failedAttempts.length < FAILURE_THRESHOLD) return false;

    const ruleContent = this.buildRuleContentDeterministic(issueTitle, failedAttempts);

    const compress = this.db.transaction(() => {
      this.ledger.addRule(ruleContent, issueId, true);

      for (const attempt of failedAttempts) {
        this.db
          .prepare(`DELETE FROM ledger_fts WHERE entity_id = ?`)
          .run(attempt.id);
        this.db.prepare(`DELETE FROM attempts WHERE id = ?`).run(attempt.id);
      }

      this.ledger.updateIssueStatus(issueId, "blocked");
    });

    compress();
    return true;
  }
}

/*
╔══════════════════════════════════════════════════════════════════════════════╗
║  BEGIN LLM IMPLEMENTATION (commented) — uncomment when switching to LLM      ║
║                                                                              ║
║  Steps:                                                                      ║
║  1. npm install openai                                                       ║
║  2. Set USE_LLM_FOR_COMPRESSION = true in this file                          ║
║  3. Uncomment imports + function below                                       ║
║  4. Make compressIfNeeded async; await summarizeFailedAttemptsWithLlm(...)     ║
║  5. Make runCompressionPass async and await compressIfNeeded                 ║
║  6. In server.ts: await compression.runCompressionPass()                     ║
╚══════════════════════════════════════════════════════════════════════════════╝

import OpenAI from "openai";

async function summarizeFailedAttemptsWithLlm(params: {
  issueTitle: string;
  failedAttempts: { approach: string; error_log: string | null }[];
}): Promise<string> {
  const apiKey = process.env.REPOMIND_OPENAI_API_KEY ?? process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("Missing REPOMIND_OPENAI_API_KEY or OPENAI_API_KEY for LLM compression");
  }

  const client = new OpenAI({
    apiKey,
    baseURL: process.env.REPOMIND_OPENAI_BASE_URL,
  });

  const attemptsText = params.failedAttempts
    .map(
      (a, i) =>
        `${i + 1}. Approach: ${a.approach}\n   Error: ${a.error_log ?? "(none)"}`
    )
    .join("\n\n");

  const completion = await client.chat.completions.create({
    model: process.env.REPOMIND_COMPRESSION_MODEL ?? "gpt-4o-mini",
    messages: [
      {
        role: "system",
        content:
          "You compress failed bug-fix attempts into ONE short architectural rule the developer's AI must follow. " +
          "No bullet points unless essential. Max 3 sentences.",
      },
      {
        role: "user",
        content: `Issue: ${params.issueTitle}\n\nFailed attempts:\n${attemptsText}\n\nWrite the single rule:`,
      },
    ],
    max_tokens: 300,
    temperature: 0.2,
  });

  const text = completion.choices[0]?.message?.content?.trim();
  if (!text) throw new Error("Empty LLM response for compression");
  return `[LLM-summarized rule] ${text}`;
}

// Example async compressIfNeeded body (replace deterministic branch):

// private async compressIfNeeded(issueId: string, issueTitle: string): Promise<boolean> {
//   const failedAttempts = this.db.prepare(...).all(issueId) as ...[];
//   if (failedAttempts.length < FAILURE_THRESHOLD) return false;
//   let ruleContent: string;
//   try {
//     ruleContent = await summarizeFailedAttemptsWithLlm({ issueTitle, failedAttempts });
//   } catch {
//     ruleContent = this.buildRuleContentDeterministic(issueTitle, failedAttempts);
//   }
//   const compress = this.db.transaction(() => { ... same as above ... });
//   compress();
//   return true;
// }

*/
