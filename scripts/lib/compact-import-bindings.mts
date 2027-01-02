import { parse } from "@babel/parser";
import traverse, { type Binding, type Scope } from "@babel/traverse";
import { isValidIdentifier } from "@babel/types";

// Frequent letters first, as in the minifier's own names, so short names compress together.
const FIRST = "etnrisouaflchpdvmgybwESxTNCkLAOz_$MDPRIjFHBUWqKGVJYZQX";
const NEXT = `${FIRST}0123456789`;

function* shortNames() {
  for (let width = 1; ; width += 1) {
    const count = FIRST.length * NEXT.length ** (width - 1);
    for (let index = 0; index < count; index += 1) {
      let name = "";
      let rest = index;
      for (let position = width - 1; position > 0; position -= 1) {
        name = NEXT[rest % NEXT.length] + name;
        rest = Math.floor(rest / NEXT.length);
      }
      name = FIRST[rest] + name;
      if (
        isValidIdentifier(name) &&
        !["arguments", "await", "eval", "let", "yield"].includes(name)
      ) {
        yield name;
      }
    }
  }
}

function renameEdits(binding: Binding, name: string) {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const local = binding.identifier;
  const specifier = binding.path.node;
  edits.push({
    start: local.start!,
    end: local.end!,
    text:
      specifier.type === "ImportSpecifier" && specifier.imported.start === local.start
        ? `${local.name} as ${name}`
        : name,
  });
  for (const reference of binding.referencePaths) {
    const { node, parent } = reference;
    const shorthand =
      (parent.type === "ObjectProperty" && parent.shorthand) ||
      (parent.type === "ExportSpecifier" && parent.exported.start === node.start);
    edits.push({
      start: node.start!,
      end: node.end!,
      text: shorthand
        ? parent.type === "ObjectProperty"
          ? `${local.name}:${name}`
          : `${name} as ${local.name}`
        : name,
    });
  }
  return edits;
}

// Import bindings are file-local, so shortening them leaves every export name and every top-level
// declaration that update compatibility traces untouched. The minifier still mangles nested scopes.
export function compactImportBindings(code: string): string {
  const ast = parse(code, { sourceType: "module" });
  let program: Scope | undefined;
  traverse(ast, {
    Program(path) {
      program = path.scope;
      path.stop();
    },
  });
  if (!program || Object.hasOwn(program.globals, "eval")) {
    return code;
  }
  const imports = Object.values(program.bindings)
    .filter((binding) => binding.kind === "module")
    .toSorted((left, right) => right.referencePaths.length - left.referencePaths.length);
  const taken = new Set([...Object.keys(program.bindings), ...Object.keys(program.globals)]);
  const nestedNames = new Map<Scope, Set<string>>();
  const visibleNestedNames = (scope: Scope): Set<string> => {
    let names = nestedNames.get(scope);
    if (!names) {
      names = new Set(scope.parent === program ? [] : visibleNestedNames(scope.parent!));
      for (const name of Object.keys(scope.bindings)) {
        names.add(name);
      }
      nestedNames.set(scope, names);
    }
    return names;
  };
  const pool: string[] = [];
  const names = shortNames();
  const edits: ReturnType<typeof renameEdits> = [];
  for (const binding of imports) {
    const shadowing = binding.referencePaths
      .filter((reference) => reference.scope !== program)
      .map((reference) => visibleNestedNames(reference.scope));
    let index = 0;
    for (; ; index += 1) {
      if (index === pool.length) {
        pool.push(names.next().value!);
      }
      if (!taken.has(pool[index]!) && !shadowing.some((scope) => scope.has(pool[index]!))) {
        break;
      }
    }
    const renamed = renameEdits(binding, pool[index]!);
    if (
      renamed.reduce((total, edit) => total + edit.text.length - (edit.end - edit.start), 0) < 0
    ) {
      taken.add(pool[index]!);
      edits.push(...renamed);
    }
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of edits.toSorted((left, right) => left.start - right.start)) {
    parts.push(code.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  parts.push(code.slice(cursor));
  return parts.join("");
}

export function createCompactImportBindingsPlugin() {
  return {
    name: "openclaw:compact-import-bindings",
    renderChunk(
      code: string,
      chunk: { fileName: string; isEntry: boolean },
      outputOptions: { sourcemap?: unknown },
    ) {
      // Entry chunks are the public import surface; source-mapped builds keep their readable names.
      if (chunk.isEntry || outputOptions.sourcemap || /\.d\.[cm]?ts$/u.test(chunk.fileName)) {
        return null;
      }
      const compacted = compactImportBindings(code);
      return compacted === code ? null : { code: compacted, map: null };
    },
  };
}
