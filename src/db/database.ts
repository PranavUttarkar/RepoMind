import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import { SCHEMA_SQL } from "./schema.js";

let instance: Database.Database | null = null;

export function getDb(workspacePath: string): Database.Database {
  if (instance) return instance;

  const repomindDir = path.join(workspacePath, ".repomind");
  if (!fs.existsSync(repomindDir)) {
    fs.mkdirSync(repomindDir, { recursive: true });
  }

  const dbPath = path.join(repomindDir, "repomind.db");
  instance = new Database(dbPath);

  instance.pragma("journal_mode = WAL");
  instance.pragma("foreign_keys = ON");
  instance.exec(SCHEMA_SQL);

  return instance;
}

export function closeDb(): void {
  if (instance) {
    instance.close();
    instance = null;
  }
}
