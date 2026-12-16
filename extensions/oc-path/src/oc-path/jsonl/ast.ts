import type { JsoncValue } from "../jsonc/ast.js";

export interface JsonlAst {
  readonly kind: "jsonl";
  readonly raw: string;
  readonly lines: readonly JsonlLine[];
  readonly lineEnding?: "\r\n" | "\n";
}

export type JsonlLine =
  | {
      readonly kind: "value";
      readonly line: number;
      readonly value: JsoncValue;
      readonly raw: string;
    }
  | { readonly kind: "blank"; readonly line: number; readonly raw: string }
  | { readonly kind: "malformed"; readonly line: number; readonly raw: string };
