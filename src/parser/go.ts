import type { LanguageParser, ParseResult, ParsedSymbol, ParsedImport } from "./types.js";

/**
 * Lightweight Go parser: imports, top-level funcs, type struct / interface.
 */
export class GoParser implements LanguageParser {
  extensions = [".go"];

  parse(content: string, _filePath: string): ParseResult {
    const lines = content.split("\n");
    const symbols: ParsedSymbol[] = [];
    const imports: ParsedImport[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      const imp = this.parseImportLine(line, i + 1);
      if (imp) {
        imports.push(imp);
        continue;
      }

      const fn = this.matchTopLevelFunc(line, i, lines);
      if (fn) {
        symbols.push(fn.symbol);
        i = fn.endIndex;
        continue;
      }

      const st = this.matchTypeBlock(line, i, lines, "struct");
      if (st) {
        symbols.push(st.symbol);
        i = st.endIndex;
        continue;
      }

      const iface = this.matchTypeBlock(line, i, lines, "interface");
      if (iface) {
        symbols.push(iface.symbol);
        i = iface.endIndex;
        continue;
      }
    }

    return { symbols, imports };
  }

  private parseImportLine(line: string, lineNum: number): ParsedImport | null {
    const m = line.match(/^import\s+["']([^"']+)["']/);
    if (!m) return null;
    const source = m[1];
    const leaf = source.split("/").pop() ?? source;
    return { source, specifiers: [leaf], startLine: lineNum };
  }

  private matchTopLevelFunc(
    line: string,
    index: number,
    lines: string[]
  ): { symbol: ParsedSymbol; endIndex: number } | null {
    const m = line.match(/^func\s+(?:\([^)]+\)\s+)?(\w+)\s*\(/);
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

  private matchTypeBlock(
    line: string,
    index: number,
    lines: string[],
    kind: "struct" | "interface"
  ): { symbol: ParsedSymbol; endIndex: number } | null {
    const re =
      kind === "struct"
        ? /^type\s+(\w+)\s+struct\s*\{/
        : /^type\s+(\w+)\s+interface\s*\{/;
    const m = line.match(re);
    if (!m) return null;
    const name = m[1];
    const startLine = index + 1;
    const endLine = this.findBraceEnd(lines, index);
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
