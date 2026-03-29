import type { LanguageParser, ParseResult, ParsedSymbol, ParsedImport } from "./types.js";

/**
 * Indentation-aware parser for Python files.
 * Extracts classes, functions/methods, and imports using regex + indentation tracking.
 */
export class PythonParser implements LanguageParser {
  extensions = [".py", ".pyi"];

  parse(content: string, _filePath: string): ParseResult {
    const lines = content.split("\n");
    const symbols: ParsedSymbol[] = [];
    const imports: ParsedImport[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      const indent = this.getIndent(line);

      const imp = this.parseImport(trimmed, i + 1);
      if (imp) {
        imports.push(imp);
        continue;
      }

      if (indent === 0) {
        const cls = this.matchClass(trimmed, i, lines);
        if (cls) {
          symbols.push(cls);
          continue;
        }

        const fn = this.matchFunction(trimmed, i, lines, 0);
        if (fn) {
          symbols.push(fn);
          continue;
        }
      }
    }

    return { symbols, imports };
  }

  private parseImport(line: string, lineNum: number): ParsedImport | null {
    const fromImport = line.match(/^from\s+(\S+)\s+import\s+(.+)/);
    if (fromImport) {
      const source = fromImport[1];
      const specs = fromImport[2]
        .split(",")
        .map((s) => s.trim().split(/\s+as\s+/).pop()!.trim())
        .filter((s) => s.length > 0);
      return { source, specifiers: specs, startLine: lineNum };
    }

    const directImport = line.match(/^import\s+(.+)/);
    if (directImport) {
      const specs = directImport[1]
        .split(",")
        .map((s) => s.trim().split(/\s+as\s+/).pop()!.trim())
        .filter((s) => s.length > 0);
      return { source: specs[0], specifiers: specs, startLine: lineNum };
    }

    return null;
  }

  private matchClass(
    line: string,
    index: number,
    lines: string[]
  ): ParsedSymbol | null {
    const match = line.match(/^class\s+(\w+)\s*(?:\(([^)]*)\))?\s*:/);
    if (!match) return null;

    const name = match[1];
    const startLine = index + 1;
    const endLine = this.findBlockEnd(lines, index, 0);
    const signature = `class ${name}${match[2] ? `(${match[2]})` : ""}`;
    const docstring = this.extractDocstring(lines, index);
    const children = this.extractMethods(lines, index, endLine - 1);

    return { name, type: "class", startLine, endLine, signature, docstring, children };
  }

  private matchFunction(
    line: string,
    index: number,
    lines: string[],
    expectedIndent: number
  ): ParsedSymbol | null {
    const match = line.match(
      /^(?:async\s+)?def\s+(\w+)\s*\(([^)]*)\)(?:\s*->\s*\S+)?\s*:/
    );
    if (!match) return null;

    const indent = this.getIndent(lines[index]);
    if (indent !== expectedIndent) return null;

    const name = match[1];
    const startLine = index + 1;
    const endLine = this.findBlockEnd(lines, index, expectedIndent);
    const isAsync = line.trimStart().startsWith("async");
    const signature = `${isAsync ? "async " : ""}def ${name}(${match[2]})`;
    const docstring = this.extractDocstring(lines, index);
    const isMethod = expectedIndent > 0;

    return {
      name,
      type: isMethod ? "method" : "function",
      startLine,
      endLine,
      signature,
      docstring,
    };
  }

  private extractMethods(
    lines: string[],
    classStart: number,
    classEnd: number
  ): ParsedSymbol[] {
    const methods: ParsedSymbol[] = [];
    const classIndent = this.getIndent(lines[classStart]);
    const methodIndent = classIndent + 4;

    for (let i = classStart + 1; i <= classEnd && i < lines.length; i++) {
      const trimmed = lines[i].trim();
      const indent = this.getIndent(lines[i]);

      if (indent === methodIndent || (indent === classIndent + 2 && trimmed.match(/^(?:async\s+)?def\s+/))) {
        const fn = this.matchFunction(trimmed, i, lines, indent);
        if (fn) {
          methods.push(fn);
        }
      }
    }

    return methods;
  }

  private findBlockEnd(
    lines: string[],
    startIdx: number,
    baseIndent: number
  ): number {
    let lastContentLine = startIdx;

    for (let i = startIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

      const indent = this.getIndent(line);
      if (indent <= baseIndent) {
        return lastContentLine + 1;
      }
      lastContentLine = i;
    }

    return lastContentLine + 1;
  }

  private extractDocstring(
    lines: string[],
    defIndex: number
  ): string | undefined {
    const nextIdx = defIndex + 1;
    if (nextIdx >= lines.length) return undefined;

    const nextLine = lines[nextIdx].trim();
    const tripleQuote = nextLine.startsWith('"""') || nextLine.startsWith("'''");
    if (!tripleQuote) return undefined;

    const quote = nextLine.startsWith('"""') ? '"""' : "'''";

    if (nextLine.endsWith(quote) && nextLine.length > 6) {
      return nextLine.slice(3, -3).trim();
    }

    let doc = nextLine.slice(3);
    for (let i = nextIdx + 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.includes(quote)) {
        doc += " " + line.replace(quote, "");
        return doc.trim();
      }
      doc += " " + line;
    }
    return doc.trim();
  }

  private getIndent(line: string): number {
    const match = line.match(/^(\s*)/);
    return match ? match[1].length : 0;
  }
}
