import type { ParsedSymbol } from "../parser/types.js";

export interface SymbolChunk {
  symbol_name: string;
  kind: string;
  text: string;
}

function walk(symbols: ParsedSymbol[], out: SymbolChunk[]): void {
  for (const sym of symbols) {
    const parts = [
      sym.type,
      sym.name,
      sym.signature ?? "",
      sym.docstring ?? "",
    ].filter(Boolean);
    out.push({
      symbol_name: sym.name,
      kind: sym.type,
      text: parts.join(" ").replace(/\s+/g, " ").trim(),
    });
    if (sym.children?.length) {
      walk(sym.children, out);
    }
  }
}

export function flattenSymbols(symbols: ParsedSymbol[]): SymbolChunk[] {
  const out: SymbolChunk[] = [];
  walk(symbols, out);
  return out.filter((c) => c.text.length > 0);
}
