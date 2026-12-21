import path from "node:path";
import type { Rolldown, TsdownPlugin } from "tsdown";
import { collectPackageDistImports } from "./package-dist-imports.mjs";

type Chunk = Extract<Rolldown.OutputBundle[string], { type: "chunk" }>;
type Edit = { start: number; end: number; text: string };

function planFacade(facade: Chunk, target: Chunk, parse: Rolldown.PluginContext["parse"]) {
  const { body } = parse(facade.code);
  const [load, expose] = body;
  if (
    body.length !== 2 ||
    load?.type !== "ImportDeclaration" ||
    load.source.value !== `./${target.fileName}` ||
    expose?.type !== "ExportNamedDeclaration" ||
    expose.source ||
    expose.declaration
  ) {
    return undefined;
  }
  const locals = new Map<string, string>();
  for (const item of load.specifiers) {
    if (item.type === "ImportSpecifier" && item.imported.type === "Identifier") {
      locals.set(item.local.name, item.imported.name);
    }
  }
  const names = new Map<string, string>();
  for (const item of expose.specifiers) {
    const original = item.local.type === "Identifier" && locals.get(item.local.name);
    if (original && item.exported.type === "Identifier") {
      names.set(original, item.exported.name);
    }
  }
  if (
    !names.size ||
    names.size !== expose.specifiers.length ||
    names.size !== target.exports.length ||
    !target.exports.every((name) => names.has(name))
  ) {
    return undefined;
  }
  const output = parse(target.code).body.at(-1);
  if (
    output?.type !== "ExportNamedDeclaration" ||
    output.source ||
    output.declaration ||
    output.specifiers.length !== names.size
  ) {
    return undefined;
  }
  const edits: Edit[] = [];
  for (const item of output.specifiers) {
    const name = item.exported.type === "Identifier" && names.get(item.exported.name);
    if (name && item.local.type === "Identifier") {
      edits.push({
        start: item.start,
        end: item.end,
        text: item.local.name === name ? name : `${item.local.name} as ${name}`,
      });
    }
  }
  if (edits.length !== names.size) {
    return undefined;
  }
  return { names, edits };
}

export function createRuntimeFacadePlugin(): TsdownPlugin {
  return {
    name: "openclaw:runtime-facades",
    augmentChunkHash(chunk) {
      const [id] = chunk.moduleIds;
      if (
        !chunk.isEntry &&
        !chunk.isDynamicEntry &&
        id &&
        chunk.moduleIds.length === 1 &&
        !chunk.name.endsWith(".runtime")
      ) {
        const info = this.getModuleInfo(id);
        if (info?.dynamicImporters.length) {
          return JSON.stringify(["openclaw:runtime-facades:v1", info.exports]);
        }
      }
      return undefined;
    },
    generateBundle(options, bundle) {
      if (options.sourcemap) {
        return;
      }
      const chunks = Object.values(bundle).filter((c) => c.type === "chunk");
      const dynamic = new Set(chunks.flatMap((c) => c.dynamicImports));
      const statics = new Set(chunks.flatMap((c) => c.imports));
      const plans = new Map<
        string,
        { facade: string; names: Map<string, string>; edits: Map<Chunk, Edit[]> }
      >();
      const redirects = new Map<string, string>();
      for (const facade of chunks) {
        if (
          !facade.isDynamicEntry ||
          facade.isEntry ||
          facade.moduleIds.length ||
          facade.imports.length !== 1 ||
          !dynamic.has(facade.fileName) ||
          statics.has(facade.fileName)
        ) {
          continue;
        }
        const target = bundle[facade.imports[0]!];
        if (
          target?.type !== "chunk" ||
          target.isEntry ||
          target.isDynamicEntry ||
          target.facadeModuleId ||
          dynamic.has(target.fileName) ||
          target.moduleIds.length !== 1 ||
          target.moduleIds[0] !== facade.facadeModuleId ||
          [target, facade].some(
            (c) =>
              c.fileName.includes("/") ||
              c.fileName.includes(".runtime-") ||
              !c.fileName.endsWith(".mjs"),
          )
        ) {
          continue;
        }
        const candidate = planFacade(facade, target, (code) => this.parse(code));
        if (!candidate) {
          continue;
        }
        const { names, edits } = candidate;
        plans.set(target.fileName, {
          facade: facade.fileName,
          names,
          edits: new Map([[target, edits]]),
        });
        redirects.set(facade.fileName, target.fileName);
      }
      for (const chunk of chunks) {
        const resolve = (source: string) =>
          path.posix.join(path.posix.dirname(chunk.fileName), source);
        const pending = new Set(chunk.imports.filter((file) => plans.has(file)));
        if (pending.size) {
          for (const node of this.parse(chunk.code).body) {
            if (
              node.type !== "ImportDeclaration" &&
              node.type !== "ExportNamedDeclaration" &&
              node.type !== "ExportAllDeclaration"
            ) {
              continue;
            }
            if (!node.source) {
              continue;
            }
            const file = resolve(node.source.value);
            const plan = plans.get(file);
            if (!plan) {
              continue;
            }
            pending.delete(file);
            if (node.type !== "ImportDeclaration" || !node.source.value.startsWith(".")) {
              plans.delete(file);
              continue;
            }
            const edits = plan.edits.get(chunk) ?? [];
            for (const item of node.specifiers) {
              const name =
                item.type === "ImportSpecifier" &&
                item.imported.type === "Identifier" &&
                plan.names.get(item.imported.name);
              if (!name) {
                plans.delete(file);
                break;
              }
              edits.push({
                start: item.start,
                end: item.end,
                text: item.local.name === name ? name : `${name} as ${item.local.name}`,
              });
            }
            plan.edits.set(chunk, edits);
          }
          for (const file of pending) {
            plans.delete(file);
          }
        }
        const lazy = new Set(chunk.dynamicImports.filter((file) => redirects.has(file)));
        if (!lazy.size) {
          continue;
        }
        collectPackageDistImports({
          files: [chunk.fileName],
          readText: () => chunk.code,
          onImportOccurrence({ kind, start, end, specifier, importedPath }) {
            if (!importedPath || !specifier) {
              return;
            }
            const file = redirects.get(importedPath);
            if (!file) {
              return;
            }
            const plan = plans.get(file);
            if (!plan) {
              return;
            }
            const source = chunk.code.slice(start, end);
            if (
              kind !== "dynamic-import" ||
              !specifier.endsWith(`/${importedPath}`) ||
              !['"', "'", "`"].some((q) => source === `import(${q}${specifier}${q})`)
            ) {
              plans.delete(file);
              return;
            }
            lazy.delete(importedPath);
            const edits = plan.edits.get(chunk) ?? [];
            edits.push({ start, end, text: source.replace(importedPath, () => file) });
            plan.edits.set(chunk, edits);
          },
        });
        for (const file of lazy) {
          plans.delete(redirects.get(file)!);
        }
      }
      const changes = new Map<Chunk, Edit[]>();
      const committed = new Map<string, string>();
      for (const [target, { facade, edits }] of plans) {
        committed.set(facade, target);
        delete bundle[facade];
        for (const [chunk, list] of edits) {
          changes.set(chunk, [...(changes.get(chunk) ?? []), ...list]);
        }
      }
      for (const [chunk, edits] of changes) {
        let code = chunk.code;
        for (const edit of edits.toSorted((a, b) => b.start - a.start)) {
          code = code.slice(0, edit.start) + edit.text + code.slice(edit.end);
        }
        chunk.code = code;
        chunk.dynamicImports = chunk.dynamicImports.map((file) => committed.get(file) ?? file);
      }
    },
  };
}
