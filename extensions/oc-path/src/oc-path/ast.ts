export interface FrontmatterEntry {
  readonly key: string;
  readonly value: string;
  readonly line: number;
}

export interface AstItem {
  readonly text: string;
  readonly slug: string;
  readonly line: number;
  readonly textLine: number | null;
  readonly kv?: { readonly key: string; readonly value: string };
}

export interface AstBlock {
  readonly heading: string;
  readonly slug: string;
  readonly line: number;
  readonly bodyText: string;
  readonly items: readonly AstItem[];
}

export interface MdAst {
  readonly kind: "md";
  readonly raw: string;
  readonly frontmatter: readonly FrontmatterEntry[];
  readonly frontmatterEndLine?: number;
  readonly preamble: string;
  readonly blocks: readonly AstBlock[];
}
