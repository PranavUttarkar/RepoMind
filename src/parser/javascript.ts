import type { LanguageParser, ParseResult, ParsedSymbol, ParsedImport } from "./types.js";

/**
 * Brace-counting parser for JS/TS/JSX/TSX.
 * Extracts functions, classes, interfaces, type aliases, and imports
 * without any native dependencies.
 */
export class JavaScriptParser implements LanguageParser {
  extensions = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"];

  parse(content: string, _filePath: string): ParseResult {
    const lines = content.split("\n");
    const symbols: ParsedSymbol[] = [];
    const imports: ParsedImport[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      const imp = this.parseImport(trimmed, i + 1, lines);
      if (imp) {
        imports.push(imp.parsed);
        i = imp.endIndex;
        continue;
      }

      const cls = this.matchClass(trimmed, i, lines);
      if (cls) {
        symbols.push(cls.symbol);
        i = cls.endIndex;
        continue;
      }

      const iface = this.matchInterface(trimmed, i, lines);
      if (iface) {
        symbols.push(iface.symbol);
        i = iface.endIndex;
        continue;
      }

      const typeAlias = this.matchTypeAlias(trimmed, i, lines);
      if (typeAlias) {
        symbols.push(typeAlias.symbol);
        i = typeAlias.endIndex;
        continue;
      }

      const fn = this.matchFunction(trimmed, i, lines);
      if (fn) {
        symbols.push(fn.symbol);
        i = fn.endIndex;
        continue;
      }
    }

    return { symbols, imports };
  }

  private parseImport(
    line: string,
    lineNum: number,
    lines: string[]
  ): { parsed: ParsedImport; endIndex: number } | null {
    const singleLine = line.match(
      /^import\s+(?:type\s+)?(.+?)\s+from\s+['"](.+?)['"]/
    );
    if (singleLine) {
      const specPart = singleLine[1];
      const source = singleLine[2];
      const specifiers = this.extractSpecifiers(specPart);
      return {
        parsed: {
          source,
          specifiers,
          startLine: lineNum,
          isDefault: !specPart.includes("{"),
        },
        endIndex: lineNum - 1,
      };
    }

    if (line.startsWith("import") && !line.includes("from")) {
      let full = line;
      let endIdx = lineNum - 1;
      for (let j = lineNum; j < lines.length && !full.includes("from"); j++) {
        full += " " + lines[j].trim();
        endIdx = j;
      }
      const multiLine = full.match(
        /^import\s+(?:type\s+)?(.+?)\s+from\s+['"](.+?)['"]/
      );
      if (multiLine) {
        return {
          parsed: {
            source: multiLine[2],
            specifiers: this.extractSpecifiers(multiLine[1]),
            startLine: lineNum,
          },
          endIndex: endIdx,
        };
      }
    }

    const requireMatch = line.match(
      /(?:const|let|var)\s+(\w+)\s*=\s*require\(['"](.+?)['"]\)/
    );
    if (requireMatch) {
      return {
        parsed: {
          source: requireMatch[2],
          specifiers: [requireMatch[1]],
          startLine: lineNum,
          isDefault: true,
        },
        endIndex: lineNum - 1,
      };
    }

    return null;
  }

  private extractSpecifiers(raw: string): string[] {
    const cleaned = raw.replace(/[{}]/g, "").trim();
    return cleaned
      .split(",")
      .map((s) => s.trim().split(/\s+as\s+/).pop()!.trim())
      .filter((s) => s.length > 0 && s !== "*");
  }

  private matchClass(
    line: string,
    index: number,
    lines: string[]
  ): { symbol: ParsedSymbol; endIndex: number } | null {
    const match = line.match(
      /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(\w+)/
    );
    if (!match) return null;

    const name = match[1];
    const startLine = index + 1;
    const endLine = this.findBlockEnd(lines, index);
    const signature = this.extractUntilBrace(lines, index);
    const docstring = this.extractDocstring(lines, index);
    const children = this.extractClassMembers(lines, index, endLine - 1);

    return {
      symbol: { name, type: "class", startLine, endLine, signature, docstring, children },
      endIndex: endLine - 1,
    };
  }

  private matchInterface(
    line: string,
    index: number,
    lines: string[]
  ): { symbol: ParsedSymbol; endIndex: number } | null {
    const match = line.match(
      /^(?:export\s+)?interface\s+(\w+)/
    );
    if (!match) return null;

    const name = match[1];
    const startLine = index + 1;
    const endLine = this.findBlockEnd(lines, index);
    const signature = this.extractUntilBrace(lines, index);

    return {
      symbol: { name, type: "interface", startLine, endLine, signature },
      endIndex: endLine - 1,
    };
  }

  private matchTypeAlias(
    line: string,
    index: number,
    lines: string[]
  ): { symbol: ParsedSymbol; endIndex: number } | null {
    const match = line.match(/^(?:export\s+)?type\s+(\w+)/);
    if (!match) return null;

    const name = match[1];
    const startLine = index + 1;
    let endIdx = index;

    if (line.includes("{")) {
      endIdx = this.findBlockEnd(lines, index) - 1;
    } else {
      for (let j = index; j < lines.length; j++) {
        if (lines[j].includes(";") || (j > index && !lines[j].trim().startsWith("|") && !lines[j].trim().startsWith("&"))) {
          endIdx = j;
          break;
        }
      }
    }

    return {
      symbol: { name, type: "type_alias", startLine, endLine: endIdx + 1 },
      endIndex: endIdx,
    };
  }

  private matchFunction(
    line: string,
    index: number,
    lines: string[]
  ): { symbol: ParsedSymbol; endIndex: number } | null {
    const patterns = [
      /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+(\w+)/,
      /^(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[^=])*=>/,
      /^(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?function/,
    ];

    let name: string | null = null;
    for (const pattern of patterns) {
      const m = line.match(pattern);
      if (m) {
        name = m[1];
        break;
      }
    }
    if (!name) return null;

    const startLine = index + 1;
    const docstring = this.extractDocstring(lines, index);
    let endLine: number;

    if (line.includes("{")) {
      endLine = this.findBlockEnd(lines, index);
    } else {
      let j = index + 1;
      while (j < lines.length && !lines[j].includes("{")) j++;
      endLine = j < lines.length ? this.findBlockEnd(lines, j) : index + 1;
    }

    const signature = this.extractSignature(lines, index);

    return {
      symbol: { name, type: "function", startLine, endLine, signature, docstring },
      endIndex: endLine - 1,
    };
  }

  private extractClassMembers(
    lines: string[],
    classStart: number,
    classEnd: number
  ): ParsedSymbol[] {
    const members: ParsedSymbol[] = [];

    for (let i = classStart + 1; i <= classEnd && i < lines.length; i++) {
      const line = lines[i].trim();

      const methodMatch = line.match(
        /^(?:(?:public|private|protected|static|async|get|set|readonly|override|abstract)\s+)*(\w+)\s*(?:<[^>]*>)?\s*\(/
      );

      if (
        methodMatch &&
        !line.startsWith("if") &&
        !line.startsWith("for") &&
        !line.startsWith("while") &&
        !line.startsWith("switch")
      ) {
        const methodName = methodMatch[1];
        if (methodName === "constructor" || /^[a-z]/.test(methodName)) {
          const startLine = i + 1;
          let endLine = startLine;

          if (line.includes("{")) {
            endLine = this.findBlockEnd(lines, i);
          } else {
            let j = i + 1;
            while (j < lines.length && j <= classEnd && !lines[j].includes("{")) j++;
            if (j <= classEnd) endLine = this.findBlockEnd(lines, j);
          }

          const sig = this.extractSignature(lines, i);
          members.push({
            name: methodName,
            type: "method",
            startLine,
            endLine,
            signature: sig,
          });
          i = endLine - 1;
        }
      }
    }

    return members;
  }

  private findBlockEnd(lines: string[], startIdx: number): number {
    let depth = 0;
    let found = false;

    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i];
      for (const ch of line) {
        if (ch === "{") {
          depth++;
          found = true;
        } else if (ch === "}") {
          depth--;
          if (found && depth === 0) return i + 1;
        }
      }
    }
    return lines.length;
  }

  private extractSignature(lines: string[], index: number): string {
    let sig = lines[index].trim();
    if (!sig.includes("(")) return sig.split("{")[0].trim();

    let parenDepth = 0;
    let result = "";
    for (let i = index; i < lines.length && i < index + 5; i++) {
      for (const ch of lines[i]) {
        result += ch;
        if (ch === "(") parenDepth++;
        if (ch === ")") {
          parenDepth--;
          if (parenDepth === 0) {
            return result
              .replace(/\s+/g, " ")
              .replace(/\{.*$/, "")
              .trim();
          }
        }
      }
      result += " ";
    }
    return sig.split("{")[0].trim();
  }

  private extractUntilBrace(lines: string[], index: number): string {
    let result = "";
    for (let i = index; i < lines.length && i < index + 3; i++) {
      const braceIdx = lines[i].indexOf("{");
      if (braceIdx >= 0) {
        result += lines[i].substring(0, braceIdx);
        break;
      }
      result += lines[i] + " ";
    }
    return result.replace(/\s+/g, " ").trim();
  }

  private extractDocstring(lines: string[], index: number): string | undefined {
    if (index === 0) return undefined;
    const prev = lines[index - 1]?.trim();
    if (!prev || !prev.endsWith("*/")) return undefined;

    let start = index - 1;
    while (start > 0 && !lines[start].trim().startsWith("/**")) {
      start--;
    }

    if (lines[start]?.trim().startsWith("/**")) {
      return lines
        .slice(start, index)
        .map((l) => l.trim().replace(/^\/?\*+\/?/, "").trim())
        .filter((l) => l.length > 0)
        .join(" ");
    }
    return undefined;
  }
}
