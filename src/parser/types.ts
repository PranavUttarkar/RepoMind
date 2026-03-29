export interface ParsedSymbol {
  name: string;
  type: "function" | "class" | "method" | "interface" | "type_alias" | "variable" | "export";
  startLine: number;
  endLine: number;
  signature?: string;
  docstring?: string;
  children?: ParsedSymbol[];
}

export interface ParsedImport {
  source: string;
  specifiers: string[];
  startLine: number;
  isDefault?: boolean;
}

export interface ParseResult {
  symbols: ParsedSymbol[];
  imports: ParsedImport[];
}

export interface LanguageParser {
  extensions: string[];
  parse(content: string, filePath: string): ParseResult;
}
