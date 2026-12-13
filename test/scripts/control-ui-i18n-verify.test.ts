import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncControlUiCatalogFallbackBaseline } from "../../scripts/control-ui-i18n-verify.ts";
import {
  controlUiTranslationMemoryPath,
  parseControlUiTranslationMemoryRows,
  renderControlUiTranslationMemory,
} from "../../scripts/lib/control-ui-i18n-catalog-values.ts";
import type {
  LocaleEntry,
  TranslationMap,
  TranslationMemoryEntry,
} from "../../scripts/lib/control-ui-i18n-sync-plan.ts";

const fixture = vi.hoisted(() => {
  // Tooling shares a serial module cache; load this owner with this file's input mocks.
  vi.resetModules();
  const writes: { path: string; data: string }[] = [];
  return {
    files: new Map<string, string>(),
    paths: new Set<string>(),
    assetsDir: "",
    baselinePath: "",
    writes,
    loadSource: vi.fn<() => TranslationMap>(),
    readSource: vi.fn<() => Promise<string>>(),
  };
});

vi.mock("../../scripts/lib/control-ui-i18n-catalog.ts", () => ({
  loadControlUiSourceCatalog: fixture.loadSource,
  readControlUiSourceCatalog: fixture.readSource,
}));

vi.mock("../../scripts/lib/control-ui-i18n-config.ts", () => ({
  CONTROL_UI_LOCALE_ENTRIES: [
    { locale: "fr", fileName: "fr.ts", exportName: "fr", languageKey: "fr" },
    { locale: "de", fileName: "de.ts", exportName: "de", languageKey: "de" },
  ] satisfies LocaleEntry[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: vi.fn<typeof actual.existsSync>((file) =>
      typeof file === "string" && fixture.paths.has(file)
        ? fixture.files.has(file)
        : actual.existsSync(file),
    ),
    readFileSync: (
      file: Parameters<typeof actual.readFileSync>[0],
      options?: Parameters<typeof actual.readFileSync>[1] | BufferEncoding | null,
    ) => {
      if (typeof file === "string" && fixture.paths.has(file) && options === "utf8") {
        const content = fixture.files.get(file);
        if (content === undefined) {
          throw new Error("Missing in-memory catalog fixture");
        }
        return content;
      }
      if (typeof options === "string") {
        return actual.readFileSync(file, options);
      }
      if (options === null || options === undefined) {
        return actual.readFileSync(file, options);
      }
      return actual.readFileSync(file, options);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: async (
      file: Parameters<typeof actual.readFile>[0],
      options?: Parameters<typeof actual.readFile>[1],
    ) => {
      if (file === fixture.baselinePath && options === "utf8") {
        const content = fixture.files.get(fixture.baselinePath);
        if (content === undefined) {
          throw new Error("Missing in-memory baseline fixture");
        }
        return content;
      }
      if (options === undefined) {
        return actual.readFile(file);
      }
      return actual.readFile(file, options);
    },
    writeFile: vi.fn<typeof actual.writeFile>(async (file, data, options) => {
      if (file === fixture.baselinePath) {
        if (typeof data !== "string" || options !== "utf8") {
          throw new Error("Expected UTF-8 baseline text");
        }
        fixture.files.set(fixture.baselinePath, data);
        fixture.writes.push({ path: fixture.baselinePath, data });
        return;
      }
      return actual.writeFile(file, data, options);
    }),
    mkdir: async (...[dir, options]: Parameters<typeof actual.mkdir>) =>
      dir === fixture.assetsDir ? undefined : actual.mkdir(dir, options),
  };
});

const assetsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../ui/src/i18n/.i18n",
);
const baselinePath = path.join(assetsDir, "catalog-fallbacks.json");
const memoryPath = controlUiTranslationMemoryPath(assetsDir);
const legacyPaths = ["fr", "de"].map((locale) => path.join(assetsDir, `${locale}.tm.jsonl`));
const abcHash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const writeOptions = { checkOnly: false, write: true };
const memory = new Map<string, TranslationMemoryEntry[]>();

function row(overrides: Partial<TranslationMemoryEntry> = {}): TranslationMemoryEntry {
  return { segment_id: "group.first", text_hash: abcHash, translated: "Partage", ...overrides };
}

function setMemory(locale: string, rows: readonly TranslationMemoryEntry[]) {
  memory.set(locale, [...rows]);
  let text = "";
  for (const [name, entries] of memory) {
    text = renderControlUiTranslationMemory(
      parseControlUiTranslationMemoryRows(text),
      name,
      entries,
    );
  }
  if (text) {
    fixture.files.set(memoryPath, text);
  } else {
    fixture.files.delete(memoryPath);
  }
}

function baseline(fallbacks: Record<string, string[]>) {
  return `${JSON.stringify({ fallbacks, sourceHash: abcHash, version: 1 }, null, 2)}\n`;
}

beforeEach(() => {
  fixture.assetsDir = assetsDir;
  fixture.baselinePath = baselinePath;
  fixture.paths.clear();
  memory.clear();
  for (const file of [baselinePath, memoryPath, ...legacyPaths]) {
    fixture.paths.add(file);
  }
  fixture.files.clear();
  fixture.writes.length = 0;
  fixture.readSource.mockResolvedValue("abc");
  fixture.loadSource.mockReturnValue({ group: { first: "abc", second: "abc" }, missing: "abc" });
  setMemory("fr", [
    row(),
    row({ segment_id: "group.second" }),
    row({ segment_id: "retired" }),
    row({ segment_id: "missing", text_hash: emptyHash }),
  ]);
  setMemory("de", [row({ translated: "Geteilt" })]);
});

afterEach(() => {
  vi.restoreAllMocks();
  fixture.loadSource.mockReset();
  fixture.readSource.mockReset();
  fixture.files.clear();
  fixture.paths.clear();
  fixture.writes.length = 0;
});

describe("syncControlUiCatalogFallbackBaseline", () => {
  it("checks and writes ordered fallback bytes without rewriting a matching baseline", async () => {
    const expected = baseline({ "group.second": ["de"], missing: ["de", "fr"] });

    await expect(
      syncControlUiCatalogFallbackBaseline({ checkOnly: true, write: true }),
    ).rejects.toThrow("control-ui catalog fallback baseline drift detected.");
    expect(fixture.writes).toEqual([]);
    await syncControlUiCatalogFallbackBaseline(writeOptions);
    expect(fixture.writes).toEqual([{ path: baselinePath, data: expected }]);
    expect(fixture.files.get(baselinePath)).toBe(expected);

    fixture.writes.length = 0;
    await syncControlUiCatalogFallbackBaseline(writeOptions);
    await syncControlUiCatalogFallbackBaseline({ checkOnly: true, write: false });
    expect(fixture.writes).toEqual([]);
  });

  it("keeps rows for another source hash as fallbacks", async () => {
    setMemory("fr", [row({ text_hash: emptyHash }), row({ segment_id: "group.second" })]);
    setMemory("de", [
      row({ translated: "Geteilt" }),
      row({ segment_id: "missing", text_hash: emptyHash }),
    ]);
    await syncControlUiCatalogFallbackBaseline(writeOptions);
    expect(fixture.files.get(baselinePath)).toBe(
      baseline({
        "group.first": ["fr"],
        "group.second": ["de"],
        missing: ["de", "fr"],
      }),
    );
  });

  it("lets scoped sync bootstrap around absent memory but keeps it fatal otherwise", async () => {
    setMemory("fr", []);
    await expect(syncControlUiCatalogFallbackBaseline(writeOptions)).rejects.toThrow(
      "ui/src/i18n/.i18n/translations.tm.jsonl does not contain fr translations",
    );
    await expect(
      syncControlUiCatalogFallbackBaseline({ checkOnly: true, write: false }),
    ).rejects.toThrow("ui/src/i18n/.i18n/translations.tm.jsonl does not contain fr translations");
    expect(fixture.writes).toEqual([]);

    await syncControlUiCatalogFallbackBaseline({ ...writeOptions, allowCatalogDrift: true });
    expect(fixture.files.get(baselinePath)).toBe(
      baseline({ "group.second": ["de"], missing: ["de"] }),
    );
  });

  it("rejects malformed memory during scoped sync", async () => {
    fixture.files.set(memoryPath, "{");
    await expect(
      syncControlUiCatalogFallbackBaseline({ ...writeOptions, allowCatalogDrift: true }),
    ).rejects.toBeInstanceOf(SyntaxError);
    expect(fixture.writes).toEqual([]);
  });

  it("only tolerates analyzer drift during scoped sync", async () => {
    fixture.loadSource.mockReturnValue({ greeting: "Hello {count}" });
    setMemory("fr", [
      row({
        segment_id: "greeting",
        text_hash: createHash("sha256").update("Hello {count}", "utf8").digest("hex"),
        translated: "Bonjour",
      }),
    ]);
    setMemory("de", [row({ segment_id: "other" })]);

    await expect(syncControlUiCatalogFallbackBaseline(writeOptions)).rejects.toThrow(
      "fr:greeting expected {count} got {}",
    );
    expect(fixture.writes).toEqual([]);
    await syncControlUiCatalogFallbackBaseline({ ...writeOptions, allowCatalogDrift: true });
    expect(fixture.files.get(baselinePath)).toBe(baseline({ greeting: ["de"] }));
  });

  it("rejects terminology errors before later locale errors during scoped sync", async () => {
    fixture.loadSource.mockReturnValue({ sessionsView: { subagentPrefix: "abc" } });
    const cron = row({ segment_id: "sessionsView.subagentPrefix", translated: "Cron" });
    setMemory("fr", [cron]);
    setMemory("de", [cron]);
    await expect(
      syncControlUiCatalogFallbackBaseline({ ...writeOptions, allowCatalogDrift: true }),
    ).rejects.toThrow("fr: sessionsView.subagentPrefix");
    expect(fixture.writes).toEqual([]);
  });
});
