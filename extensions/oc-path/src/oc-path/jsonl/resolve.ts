import { resolveJsoncValueOcPath } from "../jsonc/resolve-value.js";
import type { OcPath } from "../oc-path.js";
import { splitOcPathSlots } from "../oc-path.js";
import type { JsonlAst } from "./ast.js";
import { pickJsonlLine } from "./line.js";

export function resolveJsonlOcPath(ast: JsonlAst, path: OcPath) {
  const [head, ...segments] = splitOcPathSlots(path.section, path.item, path.field);
  if (head === undefined) {
    return { kind: "root", node: ast } as const;
  }

  const lineEntry = pickJsonlLine(ast, head);
  if (lineEntry === null) {
    return null;
  }

  if (segments.length === 0) {
    return { kind: "line", node: lineEntry } as const;
  }

  if (lineEntry.kind !== "value") {
    return null;
  }

  const match = resolveJsoncValueOcPath(lineEntry.value, segments);
  if (match === null) {
    return null;
  }
  return { ...match, line: lineEntry.line } as const;
}
