import type { LanguageParser, ParseResult, ParsedSymbol, ParsedImport } from "./types.js";

/**
 * Lightweight Rust parser: use, mod, fn, struct, enum, impl blocks (best-effort).
 */
export class RustParser implements LanguageParser {
  extensions = [".rs"];

  parse(content: string, _filePath: string): ParseResult {
    const lines = content.split("\n");
    const symbols: ParsedSymbol[] = [];
    const imports: ParsedImport[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      const u = this.parseUse(line, i + 1);
      if (u) {
        imports.push(u);
        continue;
      }

      const fn = this.matchFn(line, i, lines);
      if (fn) {
        symbols.push(fn.symbol);
        i = fn.endIndex;
        continue;
      }

      const st = this.matchStructOrEnum(line, i, lines, "struct");
      if (st) {
        symbols.push(st.symbol);
        i = st.endIndex;
        continue;
      }

      const en = this.matchStructOrEnum(line, i, lines, "enum");
      if (en) {
        symbols.push(en.symbol);
        i = en.endIndex;
        continue;
      }

      const implBlock = this.matchImpl(line, i, lines);
      if (implBlock) {
        symbols.push(implBlock.symbol);
        i = implBlock.endIndex;
        continue;
      }
    }

    return { symbols, imports };
  }

  private parseUse(line: string, lineNum: number): ParsedImport | null {
    const m = line.match(/^use\s+([^;]+);/);
    if (!m) return null;
    const path = m[1].trim().split("::").pop() ?? m[1];
    return { source: m[1].trim(), specifiers: [path], startLine: lineNum };
  }

  private matchFn(
    line: string,
    index: number,
    lines: string[]
  ): { symbol: ParsedSymbol; endIndex: number } | null {
    const m = line.match(/^(?:pub\s+)?(?:async\s+)?fn\s+(\w+)\s*\(/);
    if (!m) return null;
    const name = m[1];
    const startLine = index + 1;
    const endLine = this.findBraceEnd(lines, index);
    return {
      symbol: {
        name,
        type: "function",
        startLine,
        endLine,
        signature: lines[index].trim(),
      },
      endIndex: endLine - 1,
    };
  }

  private matchStructOrEnum(
    line: string,
    index: number,
    lines: string[],
    kind: "struct" | "enum"
  ): { symbol: ParsedSymbol; endIndex: number } | null {
    const m = line.match(
      kind === "struct"
        ? /^(?:pub\s+)?struct\s+(\w+)/
        : /^(?:pub\s+)?enum\s+(\w+)/
    );
    if (!m) return null;
    const name = m[1];
    const startLine = index + 1;
    const endLine = line.includes("{")
      ? this.findBraceEnd(lines, index)
      : index + 1;
    return {
      symbol: {
        name,
        type: "class",
        startLine,
        endLine,
        signature: lines[index].trim(),
      },
      endIndex: endLine - 1,
    };
  }

  private matchImpl(
    line: string,
    index: number,
    lines: string[]
  ): { symbol: ParsedSymbol; endIndex: number } | null {
    const m = line.match(/^impl(?:<[^>]+>)?\s+(?:\w+\s+for\s+)?(\w+)/);
    if (!m) return null;
    const name = m[1];
    const startLine = index + 1;
    const endLine = this.findBraceEnd(lines, index);
    return {
      symbol: {
        name: `impl ${name}`,
        type: "class",
        startLine,
        endLine,
        signature: lines[index].trim(),
      },
      endIndex: endLine - 1,
    };
  }

  private findBraceEnd(lines: string[], startIdx: number): number {
    let depth = 0;
    let started = false;
    for (let i = startIdx; i < lines.length; i++) {
      for (const ch of lines[i]) {
        if (ch === "{") {
          depth++;
          started = true;
        } else if (ch === "}") {
          depth--;
          if (started && depth === 0) return i + 1;
        }
      }
    }
    return lines.length;
  }
}
