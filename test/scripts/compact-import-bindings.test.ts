import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  compactImportBindings,
  createCompactImportBindingsPlugin,
} from "../../scripts/lib/compact-import-bindings.mts";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

const chunk = `import { readValue as readDescriptiveValue, shortcut } from "./dependency.js";
import * as dependencyNamespace from "./dependency.js";
export function PublicFunction(e) {
  const nested = (readDescriptiveValue) => readDescriptiveValue + e;
  return [readDescriptiveValue(e), nested(1), { readDescriptiveValue }.readDescriptiveValue === dependencyNamespace.readValue, t];
}
const t = typeof shortcut;
export { readDescriptiveValue, dependencyNamespace as namespaceExport };
`;

describe("compact import bindings", () => {
  it("shortens only import bindings and keeps behavior, exports and declarations", async () => {
    const compacted = compactImportBindings(chunk);
    expect(compacted.length).toBeLessThan(chunk.length);
    expect(compacted).toMatch(/^import \{ readValue as \w, shortcut as \w \} from/u);
    expect(compacted).toContain("export function PublicFunction(e)");
    expect(compacted).toMatch(/^const t = typeof \w;$/mu);
    expect(compacted).toContain("(readDescriptiveValue) => readDescriptiveValue + e");
    const root = createTempDir("openclaw-compact-import-bindings-");
    fs.writeFileSync(
      path.join(root, "dependency.js"),
      "export const readValue = (value) => value * 2; export const shortcut = 1;",
    );
    const load = async (name: string, source: string) => {
      fs.writeFileSync(path.join(root, name), source);
      const loaded = await import(pathToFileURL(path.join(root, name)).href);
      return {
        names: Object.keys(loaded).toSorted(),
        result: loaded.PublicFunction(3),
        functionName: loaded.PublicFunction.name,
      };
    };
    expect(await load("compacted.js", compacted)).toEqual(await load("original.js", chunk));
  });

  it("leaves entry chunks and source-mapped output unchanged", () => {
    const plugin = createCompactImportBindingsPlugin();
    expect(plugin.renderChunk(chunk, { fileName: "entry.js", isEntry: true }, {})).toBeNull();
    expect(
      plugin.renderChunk(chunk, { fileName: "chunk.js", isEntry: false }, { sourcemap: true }),
    ).toBeNull();
    expect(plugin.renderChunk(chunk, { fileName: "chunk.js", isEntry: false }, {})?.code).toBe(
      compactImportBindings(chunk),
    );
  });
});
