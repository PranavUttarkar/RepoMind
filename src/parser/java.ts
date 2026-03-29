import type { LanguageParser, ParseResult, ParsedSymbol, ParsedImport } from "./types.js";

/**
 * Lightweight Java parser: package, imports, class, interface, methods (brace-counted).
 */
export class JavaParser implements LanguageParser {
  extensions = [".java"];

  parse(content: string, _filePath: string): ParseResult {
    const lines = content.split("\n");
    const symbols: ParsedSymbol[] = [];
    const imports: ParsedImport[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      const imp = line.match(/^import\s+(?:static\s+)?([^;]+);/);
      if (imp) {
        const fq = imp[1].trim();
        const simple = fq.split(".").pop() ?? fq;
        imports.push({
          source: fq,
          specifiers: [simple],
          startLine: i + 1,
        });
        continue;
      }

      const cls = this.matchTypeDecl(line, i, lines, "class");
      if (cls) {
        symbols.push(cls.symbol);
        i = cls.endIndex;
        continue;
      }

      const iface = this.matchTypeDecl(line, i, lines, "interface");
      if (iface) {
        symbols.push(iface.symbol);
        i = iface.endIndex;
        continue;
      }
    }

    return { symbols, imports };
  }

  private matchTypeDecl(
    line: string,
    index: number,
    lines: string[],
    kind: "class" | "interface"
  ): { symbol: ParsedSymbol; endIndex: number } | null {
    const re =
      kind === "class"
        ? /^(?:public\s+|protected\s+|private\s+)?(?:abstract\s+|final\s+)?(?:strictfp\s+)?class\s+(\w+)/
        : /^(?:public\s+|protected\s+|private\s+)?interface\s+(\w+)/;
    const m = line.match(re);
    if (!m) return null;
    const name = m[1];
    const startLine = index + 1;
    const endLine = this.findBraceEnd(lines, index);
    const children = this.extractMethods(lines, index, endLine - 1);
    return {
      symbol: {
        name,
        type: kind === "interface" ? "interface" : "class",
        startLine,
        endLine,
        signature: lines[index].trim(),
        children,
      },
      endIndex: endLine - 1,
    };
  }

  private extractMethods(
    lines: string[],
    typeStart: number,
    typeEnd: number
  ): ParsedSymbol[] {
    const methods: ParsedSymbol[] = [];
    const openBrace = lines[typeStart].indexOf("{");
    if (openBrace < 0) return methods;

    for (let i = typeStart + 1; i <= typeEnd && i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (
        trimmed.startsWith("@") ||
        trimmed.startsWith("//") ||
        trimmed.startsWith("/*") ||
        trimmed.startsWith("*")
      ) {
        continue;
      }

      const m = trimmed.match(
        /^(?:public|protected|private|static|final|synchronized|native|abstract|strictfp|\s)+\s*(?:<[^>]+>\s+)?(?:[\w.<>\[\]]+\s+)+(\w+)\s*\([^)]*\)\s*(?:throws\s+[\w.,\s]+)?\s*\{/
      );
      if (m && !trimmed.includes("new ") && !trimmed.includes("class ")) {
        const methodName = m[1];
        const startLine = i + 1;
        const endLine = this.findBraceEnd(lines, i);
        methods.push({
          name: methodName,
          type: "method",
          startLine,
          endLine,
          signature: trimmed.split("{")[0].trim(),
        });
        i = endLine - 1;
      }
    }
    return methods;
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
