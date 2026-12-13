import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import * as values from "../../scripts/lib/control-ui-i18n-catalog-values.ts";
import * as sync from "../../scripts/lib/control-ui-i18n-sync-plan.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const date = "2026-01-01T00:00:00.000Z";
const hashText = values.hashControlUiTranslationText;
const strings = (entries: Record<string, string>) => new Map(Object.entries(entries));
const entry = (
  segment_id: string,
  text: string,
  translated: string,
): sync.TranslationMemoryEntry => ({ segment_id, text_hash: hashText(text), translated });
const memory = (...entries: sync.TranslationMemoryEntry[]) =>
  new Map(entries.map((row) => [values.translationMemoryKey(row.segment_id, row.text_hash), row]));
const meta = (extra: Partial<sync.LocaleMeta> = {}): sync.LocaleMeta => ({
  fallbackKeys: [],
  generatedAt: date,
  locale: "fr",
  sourceHash: "old",
  totalKeys: 0,
  translatedKeys: 0,
  workflow: 1,
  ...extra,
});
function plan(
  source: Record<string, string>,
  extra: Partial<Parameters<typeof sync.createControlUiLocaleSyncPlan>[0]>,
) {
  return sync.createControlUiLocaleSyncPlan({
    allowTranslate: false,
    hashText,
    entry: { exportName: "fr", fileName: "fr.ts", languageKey: "fr", locale: "fr" },
    existingFlat: new Map(),
    force: false,
    previousMeta: meta(),
    sourceFlat: strings(source),
    sourceHash: "next",
    translationMemory: new Map(),
    ...extra,
  });
}
const render = (p: ReturnType<typeof plan>) => p.render({ generatedAt: "new-date", workflow: 1 });
function translate(p: ReturnType<typeof plan>, translated: Record<string, string>) {
  p.recordTranslations(p.pending, strings(translated));
  return render(p);
}

it("preserves authored plugin copy under force without inventing provenance", () => {
  const p = plan(
    { authored: "Same", verified: "Same", new: "New {count}" },
    {
      allowTranslate: true,
      force: true,
      refreshKeys: new Set(["authored"]),
      previousMeta: null,
      authoredFlat: strings({ authored: "Identique", verified: "Identique" }),
      translationMemory: memory(entry("verified", "Same", "Identique")),
    },
  );
  expect(p.pending.map(({ key }) => key)).toEqual(["new"]);
  const result = translate(p, { new: "Nouveau {count}" });
  expect(result.nextFlat.get("authored")).toBe("Identique");
  expect(result.translationMemory).toEqual([
    entry("verified", "Same", "Identique"),
    entry("new", "New {count}", "Nouveau {count}"),
  ]);
  expect(result.fallbackCount).toBe(0);
});

it("refreshes selected keys without replaying aliases or dropping pending work", () => {
  const source = {
    refresh: "Shared",
    alias: "Shared",
    missing: "New",
    changed: "Changed",
    group: "Shared",
    other: "Shared",
  };
  const existing = {
    refresh: "Partage",
    alias: "Partage",
    group: "Autre",
    other: "Autre",
  };
  const replacements = { refresh: "Corrigé", missing: "Nouveau", changed: "Modifié" };
  const p = plan(source, {
    allowTranslate: true,
    existingFlat: strings(existing),
    refreshKeys: new Set(["refresh"]),
    translationMemory: memory(
      entry("refresh", "Shared", "Partage"),
      entry("alias", "Shared", "Partage"),
      entry("group", "Shared", "Autre"),
      entry("other", "Shared", "Autre"),
      entry("changed", "Old", "Old"),
    ),
  });
  expect(p.pending.map(({ key }) => key)).toEqual(["refresh", "missing", "changed"]);
  const result = translate(p, replacements);
  expect(Object.fromEntries(result.nextFlat)).toEqual({ ...existing, ...replacements });
  expect(result.fallbackCount).toBe(0);
  expect(
    values.materializeControlUiLocaleCatalog(strings(source), memory(...result.translationMemory)),
  ).toEqual(Object.fromEntries(result.nextFlat));
});

it("retranslates cached and existing strings on a full refresh", () => {
  const p = plan(
    { cached: "Shared" },
    {
      allowTranslate: true,
      force: true,
      existingFlat: strings({ cached: "Partage" }),
      translationMemory: memory(entry("cached", "Shared", "Partage")),
    },
  );
  expect(p.pending.map(({ key }) => key)).toEqual(["cached"]);
});

it("fills lazy anchors in source order without mutation or lost siblings", () => {
  const startup = {
    updates: { before: "Before", page: {}, after: "After" },
    settings: {},
  };
  const fragment = { settings: { title: "Settings" }, updates: { page: { title: "Updates" } } };
  const merged = values.mergeControlUiTranslationMaps(startup, fragment);
  expect([...sync.flattenTranslations(merged)]).toEqual([
    ["updates.before", "Before"],
    ["updates.page.title", "Updates"],
    ["updates.after", "After"],
    ["settings.title", "Settings"],
  ]);
  expect([startup.settings, startup.updates.page]).toEqual([{}, {}]);
});

it("reuses cached copy and renders deterministic public artifacts", () => {
  const cached = entry("cached", "Cached", "En cache");
  const shared = entry("legacy", "Shared", "Partage");
  const p = plan(
    { cached: "Cached", existing: "Existing", pending: "Pending", reused: "Shared" },
    {
      existingFlat: strings({ cached: "Ancien", existing: "Existant" }),
      previousMeta: meta({ fallbackKeys: ["cached"] }),
      translationMemory: memory(
        cached,
        Object.assign(shared, { model: "private-model", provider: "private-provider" }),
      ),
    },
  );
  expect(p).toMatchObject({ pending: [{ key: "pending" }], newFallbackCount: 1 });
  const result = p.render({
    generatedAt: "new-date",
    workflow: 1,
  });
  expect(JSON.parse(result.meta)).toEqual(
    meta({
      fallbackKeys: ["cached", "pending"],
      generatedAt: "new-date",
      sourceHash: "next",
      totalKeys: 4,
      translatedKeys: 2,
    }),
  );
  expect(result.translationMemory).toEqual([cached, entry("reused", "Shared", "Partage")]);
  expect(JSON.stringify(result.translationMemory) + result.meta).not.toContain("private-");
});

it("matches each key to its own source hash in source order", () => {
  const rows = memory(
    entry("group.second", "abc", "Partagé"),
    entry("group.first", "abc", "Dernier"),
    entry("group.first", "old", "Obsolète"),
  );
  const materialize = (source: Record<string, string>, entries = rows) =>
    values.materializePreparedControlUiLocaleCatalog(
      values.prepareControlUiCatalogSource(strings(source)),
      entries,
    );
  const catalog = materialize({
    "group.first": "abc",
    "group.second": "abc",
    changed: "Changed",
    unused: "abc",
  });
  expect([...sync.flattenTranslations(catalog)]).toEqual([
    ["group.first", "Dernier"],
    ["group.second", "Partagé"],
  ]);
  expect(materialize({ "group.first": "abc" }, new Map())).toEqual({});
});

it("stores every locale in one file and converts per-locale memory on write", () => {
  const assets = tempDirs.make("control-ui-tm-");
  const legacy = {
    segment_id: "a",
    segment_ids: ["b"],
    text_hash: hashText("Shared"),
    translated: "Partagé",
    cache_key: "old",
    updated_at: date,
  };
  fs.writeFileSync(path.join(assets, "fr.tm.jsonl"), JSON.stringify(legacy) + "\n");
  const fr = values.loadControlUiTranslationMemory(assets, "fr")!;
  expect([...fr.values()]).toEqual([
    entry("a", "Shared", "Partagé"),
    entry("b", "Shared", "Partagé"),
  ]);
  expect(values.loadControlUiTranslationMemory(assets, "de")).toBeUndefined();

  const frWrite = values.prepareControlUiTranslationMemoryWrite(assets, "fr", fr.values());
  expect(frWrite).toMatchObject({ changed: false, converts: true });
  frWrite.write();
  values
    .prepareControlUiTranslationMemoryWrite(assets, "de", [entry("b", "Shared", "Geteilt")])
    .write();
  expect(fs.readdirSync(assets)).toEqual([values.CONTROL_UI_TRANSLATION_MEMORY_FILE]);
  const shared = hashText("Shared");
  expect(fs.readFileSync(values.controlUiTranslationMemoryPath(assets), "utf8")).toBe(
    [
      { key: "a", hash: shared, t: { fr: "Partagé" } },
      { key: "b", hash: shared, t: { de: "Geteilt", fr: "Partagé" } },
    ]
      .map((row) => JSON.stringify(row) + "\n")
      .join(""),
  );
  expect(values.loadControlUiTranslationMemory(assets, "fr")).toEqual(fr);
  expect(values.prepareControlUiTranslationMemoryWrite(assets, "fr", fr.values()).changed).toBe(
    false,
  );

  values.prepareControlUiTranslationMemoryWrite(assets, "fr", []).write();
  expect(values.loadControlUiTranslationMemory(assets, "fr")).toBeUndefined();
  expect([...values.loadControlUiTranslationMemory(assets, "de")!.values()]).toEqual([
    entry("b", "Shared", "Geteilt"),
  ]);
});

it("refreshes recorded fallback copy when forced without a provider", () => {
  const p = plan(
    { title: "New English" },
    {
      existingFlat: strings({ title: "Old English" }),
      force: true,
      previousMeta: meta({ fallbackKeys: ["title"] }),
    },
  );
  expect(p.newFallbackCount).toBe(0);
  const result = render(p);
  expect(result.nextFlat.get("title")).toBe("New English");
  expect(JSON.parse(result.meta).fallbackKeys).toEqual(["title"]);
});

it("preserves generatedAt when semantic metadata is unchanged", () => {
  const p = plan(
    { title: "Titre" },
    {
      existingFlat: strings({ title: "Titre" }),
      sourceHash: "same",
      previousMeta: meta({ sourceHash: "same", totalKeys: 1, translatedKeys: 1 }),
    },
  );
  expect(JSON.parse(render(p).meta).generatedAt).toBe(date);
});
