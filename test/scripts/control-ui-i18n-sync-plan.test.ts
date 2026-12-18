import { expect, it } from "vitest";
import * as values from "../../scripts/lib/control-ui-i18n-catalog-values.ts";
import * as sync from "../../scripts/lib/control-ui-i18n-sync-plan.ts";

const date = "2026-01-01T00:00:00.000Z";
const hashText = values.hashControlUiTranslationText;
const cacheKeyFor = (key: string, hash: string) => `${key}:${hash}`;
const strings = (entries: Record<string, string>) => new Map(Object.entries(entries));
function entry(
  segment_id: string,
  text: string,
  translated: string,
  extra: Partial<sync.TranslationMemoryEntry> = {},
): sync.TranslationMemoryEntry {
  return {
    cache_key: cacheKeyFor(segment_id, hashText(text)),
    segment_id,
    text,
    translated,
    text_hash: hashText(text),
    source_path: "fr.ts",
    src_lang: "en",
    tgt_lang: "fr",
    updated_at: date,
    ...extra,
  };
}
const memory = (...entries: sync.TranslationMemoryEntry[]) =>
  new Map(entries.map((row) => [row.cache_key, row]));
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
    sourcePath: "fr.ts",
    allowTranslate: false,
    cacheKeyFor,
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
const records = (text: string) => [...values.parseControlUiTranslationMemory(text).values()];
function translate(p: ReturnType<typeof plan>, translated: Record<string, string>) {
  p.recordTranslations(p.pending, strings(translated), {
    sourceLocale: "en",
    updatedAt: () => date,
  });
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
      sourcePath: "extensions/example/browser/i18n/locales/en.ts",
      translationMemory: memory(entry("verified", "Same", "Identique")),
    },
  );
  expect(p.pending.map(({ key }) => key)).toEqual(["new"]);
  const result = translate(p, { new: "Nouveau {count}" });
  expect(result.nextFlat.get("authored")).toBe("Identique");
  const rows = records(result.translationMemory);
  expect(rows.flatMap((row) => [row.segment_id, ...(row.segment_ids ?? [])]).toSorted()).toEqual([
    "new",
    "verified",
  ]);
  expect(rows.find((row) => row.segment_id === "new")).toMatchObject({
    source_path: "extensions/example/browser/i18n/locales/en.ts",
    text: "New {count}",
    translated: "Nouveau {count}",
  });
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
      entry("refresh", "Shared", "Partage", { segment_ids: ["alias"] }),
      entry("group", "Shared", "Autre", { segment_ids: ["other"] }),
      entry("changed", "Old", "Old"),
    ),
  });
  expect(p.pending.map(({ key }) => key)).toEqual(["refresh", "missing", "changed"]);
  const result = translate(p, replacements);
  expect(Object.fromEntries(result.nextFlat)).toEqual({ ...existing, ...replacements });
  expect(result.fallbackCount).toBe(0);
  expect(
    values.materializeControlUiLocaleCatalog(
      strings(source),
      values.parseControlUiTranslationMemory(result.translationMemory),
    ),
  ).toEqual(Object.fromEntries(result.nextFlat));
});

it("retranslates on a full refresh without writing timestamp-only changes", () => {
  const source = { cached: "Shared" };
  const translationMemory = memory(entry("cached", "Shared", "Partage"));
  const before = render(plan(source, { translationMemory }));
  const p = plan(source, {
    allowTranslate: true,
    force: true,
    existingFlat: strings({ cached: "Partage" }),
    translationMemory,
  });
  expect(p.pending.map(({ key }) => key)).toEqual(["cached"]);
  p.recordTranslations(p.pending, strings({ cached: "Partage" }), {
    sourceLocale: "en",
    updatedAt: () => "2026-02-01T00:00:00.000Z",
  });
  expect(render(p).translationMemory).toBe(before.translationMemory);
});

it("updates the timestamp when the English changes but the translation stays the same", () => {
  const p = plan(
    { open: "Open it" },
    { allowTranslate: true, translationMemory: memory(entry("open", "Open", "Ouvrir")) },
  );
  const changed = "2026-02-01T00:00:00.000Z";
  p.recordTranslations(p.pending, strings({ open: "Ouvrir" }), {
    sourceLocale: "en",
    updatedAt: () => changed,
  });
  expect(records(render(p).translationMemory)[0]?.updated_at).toBe(changed);
});

it("stores shared fields once and keeps a translation edit local to one line", () => {
  const source = { a: "Alpha", b: "Beta", c: "Gamma" };
  const generate = (b: string) =>
    translate(plan(source, { allowTranslate: true }), { a: "Un", b, c: "Trois" }).translationMemory;
  const original = generate("Deux");
  const edited = generate("Deuxième").split("\n");
  expect(original.split("\n").filter((line, i) => line !== edited[i])).toHaveLength(1);
  expect(original.match(/fr\.ts/g)).toHaveLength(1);
  expect(original).not.toContain(hashText("Alpha"));
});

it("keeps reuse choices, aliases and source freshness when a locale switches formats", () => {
  const source = { z: "Same", a: "Same", alias: "Same", old: "Older" };
  const reverseKey = (key: string, hash: string) => cacheKeyFor(key === "a" ? "zz" : key, hash);
  const rows = [
    entry("z", "Same", "Premier", { cache_key: reverseKey("z", hashText("Same")) }),
    entry("old", "Older", "Ancien"),
    entry("a", "Same", "Dernier", {
      cache_key: reverseKey("a", hashText("Same")),
      segment_ids: ["alias"],
    }),
  ];
  const legacy = values.parseControlUiTranslationMemory(
    rows.map((row) => JSON.stringify(row)).join("\n"),
  );
  const ranked: string[] = [];
  const replay = (translationMemory: Map<string, sync.TranslationMemoryRow>) => {
    const p = plan(source, {
      translationMemory,
      cacheKeyFor(key, hash) {
        ranked.push(key);
        return reverseKey(key, hash);
      },
    });
    return render(p).translationMemory;
  };
  const encoded = replay(legacy);
  const compact = values.parseControlUiTranslationMemory(encoded);
  expect(replay(compact)).toBe(encoded);
  expect(ranked.toSorted()).toEqual(["a", "z"]);
  const next = { ...source, a: "Different", alias: " Same ", old: "New", added: "Same" };
  expect(values.materializeControlUiLocaleCatalog(strings(next), compact)).toEqual({
    z: "Premier",
    alias: "Dernier",
  });
  for (const translationMemory of [legacy, compact]) {
    const p = plan(next, { translationMemory, cacheKeyFor: reverseKey });
    expect(p.pending.map((item) => item.key)).toEqual(["a", "old"]);
    expect(render(p).nextFlat.get("added")).toBe("Dernier");
  }
});

it("keeps exact legacy copy ahead of overlapping aliases through a compact refresh", () => {
  const source = { verb: "Open", status: "Open", other: "Open" };
  const expected = { verb: "Ouvrir", status: "Ouvert", other: "Ouvert" };
  const rows = [
    entry("verb", "Open", "Ouvrir"),
    entry("status", "Open", "Ouvert", { segment_ids: ["verb", "other"] }),
  ];
  for (const order of [rows, rows.toReversed()]) {
    const translationMemory = values.parseControlUiTranslationMemory(
      order.map((row) => JSON.stringify(row)).join("\n"),
    );
    const result = render(plan(source, { translationMemory }));
    expect(Object.fromEntries(result.nextFlat)).toEqual(expected);
    const compact = values.parseControlUiTranslationMemory(result.translationMemory);
    for (const entries of [translationMemory, compact]) {
      expect(values.materializeControlUiLocaleCatalog(strings(source), entries)).toEqual(expected);
    }
    expect(render(plan(source, { translationMemory: compact })).translationMemory).toBe(
      result.translationMemory,
    );
  }
});

it("hashes only relevant compact rows once for a narrow public reader catalog", () => {
  const source = values.prepareControlUiCatalogSource(
    strings({ "publicReader.copy": "Copy", "publicReader.copyLink": "Copy" }),
  );
  const compact = values.parseControlUiTranslationMemory(
    sync.serializeControlUiTranslationMemory([
      entry("common.unrelated", "Other UI", "Autre"),
      entry("common.copy", " Copy ", "Copier", {
        segment_ids: ["publicReader.copy", "publicReader.copyLink"],
      }),
    ]),
  );
  const uncached: string[] = [];
  const catalog = values.materializePreparedControlUiLocaleCatalog(
    {
      ...source,
      hashText(text) {
        if (text !== "Copy") {
          uncached.push(text);
        }
        return source.hashText(text);
      },
    },
    compact,
  );
  expect(catalog).toEqual({ publicReader: { copy: "Copier", copyLink: "Copier" } });
  expect(uncached).toEqual([" Copy "]);
});

it("rejects incomplete compact memories instead of hiding a broken translation", () => {
  const header = '{"source_path":"fr.ts","src_lang":"en","tgt_lang":"fr"}';
  const row = '["title","Open","Ouvrir","2026-01-01"]';
  expect(() => values.parseControlUiTranslationMemory(row)).toThrow(/translation memory/);
  expect(() => values.parseControlUiTranslationMemory(header + '\n["title","Open"]')).toThrow(
    /translation memory/,
  );
  expect(() => values.parseControlUiTranslationMemory([header, row, row].join("\n"))).toThrow(
    /translation memory/,
  );
  const unverified = { ...entry("title", "Open", "Ouvrir"), text_hash: undefined };
  expect(values.parseControlUiTranslationMemory(JSON.stringify(unverified)).size).toBe(0);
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
  const shared = entry("legacy", "Shared", "Partage", { cache_key: "legacy-cache" });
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
  expect(result.translationMemory).toBe(
    [
      '{"source_path":"fr.ts","src_lang":"en","tgt_lang":"fr"}',
      JSON.stringify(["cached", "Cached", "En cache", date]),
      JSON.stringify(["reused", "Shared", "Partage", date]),
      "",
    ].join("\n"),
  );
  expect(result.translationMemory + result.meta).not.toContain("private-");
});

it("keeps aliases independent, source order, and the last valid write", () => {
  const abcHash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const grouped = entry("group.second", "Stored text is not the freshness authority", "Partagé", {
    segment_ids: ["group.first", "removed", "changed"],
    text_hash: abcHash,
  });
  const rows = memory(
    grouped,
    entry("group.first", "abc", "Dernier", { text_hash: abcHash }),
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
  expect(catalog).toEqual({ group: { first: "Dernier", second: "Partagé" } });
  expect([...sync.flattenTranslations(catalog)]).toEqual([
    ["group.first", "Dernier"],
    ["group.second", "Partagé"],
  ]);
  expect(materialize({ "group.first": "abc" }, new Map())).toEqual({});
  expect(materialize({ "group.first": "abc" }, memory(grouped))).toEqual({
    group: { first: "Partagé" },
  });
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
