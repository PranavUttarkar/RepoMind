import path from "node:path";
import type { LanguageParser, ParseResult } from "./types.js";
import { JavaScriptParser } from "./javascript.js";
import { PythonParser } from "./python.js";
import { GoParser } from "./go.js";
import { RustParser } from "./rust.js";
import { JavaParser } from "./java.js";

const parsers: LanguageParser[] = [
  new JavaScriptParser(),
  new PythonParser(),
  new GoParser(),
  new RustParser(),
  new JavaParser(),
];

const extMap = new Map<string, LanguageParser>();
for (const parser of parsers) {
  for (const ext of parser.extensions) {
    extMap.set(ext, parser);
  }
}

const SUPPORTED_EXTENSIONS = new Set([...extMap.keys()]);

export function isSupportedFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return SUPPORTED_EXTENSIONS.has(ext);
}

export function parseFile(content: string, filePath: string): ParseResult | null {
  const ext = path.extname(filePath).toLowerCase();
  const parser = extMap.get(ext);
  if (!parser) return null;
  return parser.parse(content, filePath);
}

export { type ParseResult, type ParsedSymbol, type ParsedImport } from "./types.js";
