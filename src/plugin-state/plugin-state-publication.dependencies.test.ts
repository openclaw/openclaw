import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqliteCommitReceipt } from "../infra/sqlite-commit-receipt.js";
import {
  capturePluginStateReadDependencies,
  pluginStatePublicationKey,
  pluginStateReadDependenciesAffected,
  recordPluginStateReadDependency,
  type PluginStateCommitReceipt,
  type PluginStateReadDependency,
} from "./plugin-state-publication.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function makePostimageReceipt(
  identity: string,
  rows: ReadonlyArray<{ plugin_id: string; namespace: string; entry_key: string }>,
): PluginStateCommitReceipt {
  const byKey = new Map(
    rows.map((row) => [
      pluginStatePublicationKey(row),
      {
        kind: "postimage" as const,
        value: {
          plugin_id: row.plugin_id,
          namespace: row.namespace,
          entry_key: row.entry_key,
          value_json: "{}",
          created_at: 1,
          expires_at: null,
        },
      },
    ]),
  );
  return createSqliteCommitReceipt({
    source: { identity, incarnation: randomUUID() },
    domain: "plugin-state",
    keys: [...byKey.keys()],
    readFact: (key) => byKey.get(key)!,
  });
}

function makeAbsentReceipt(identity: string, keys: readonly string[]): PluginStateCommitReceipt {
  return createSqliteCommitReceipt({
    source: { identity, incarnation: randomUUID() },
    domain: "plugin-state",
    keys,
    readFact: () => ({ kind: "absent" }),
  });
}

function isAffected(
  dependencies: readonly PluginStateReadDependency[],
  receipt: PluginStateCommitReceipt,
): boolean {
  return pluginStateReadDependenciesAffected(dependencies, { kind: "committed", receipt });
}

describe("pluginStateReadDependenciesAffected", () => {
  it("prefilters unrelated namespaces without probing receipt facts", () => {
    const identity = `dep:${randomUUID()}`;
    const receipt = makePostimageReceipt(identity, [
      { plugin_id: "matrix", namespace: "sync-store", entry_key: "next-batch" },
    ]);
    const hasSpy = vi.spyOn(receipt.facts, "has");
    const dependencies: PluginStateReadDependency[] = [
      Object.freeze({
        identity,
        pluginId: "sessions",
        namespace: "ownership",
        keys: Object.freeze(Array.from({ length: 100 }, (_, i) => `session-${i}`)),
      }),
    ];

    expect(isAffected(dependencies, receipt)).toBe(false);
    expect(hasSpy).not.toHaveBeenCalled();
  });

  it("matches postimage and absent commits in the same namespace", () => {
    const identity = `dep:${randomUUID()}`;
    const dependency: PluginStateReadDependency = Object.freeze({
      identity,
      pluginId: "matrix",
      namespace: "thread-bindings",
      keys: Object.freeze(["room-a", "room-b"]),
    });

    const otherKeyReceipt = makePostimageReceipt(identity, [
      { plugin_id: "matrix", namespace: "thread-bindings", entry_key: "room-c" },
    ]);
    expect(isAffected([dependency], otherKeyReceipt)).toBe(false);

    const matchingPostimage = makePostimageReceipt(identity, [
      { plugin_id: "matrix", namespace: "thread-bindings", entry_key: "room-b" },
    ]);
    expect(isAffected([dependency], matchingPostimage)).toBe(true);

    const matchingDeletion = makeAbsentReceipt(identity, [
      pluginStatePublicationKey({
        plugin_id: "matrix",
        namespace: "thread-bindings",
        entry_key: "room-a",
      }),
    ]);
    expect(isAffected([dependency], matchingDeletion)).toBe(true);

    const otherNamespaceDeletion = makeAbsentReceipt(identity, [
      pluginStatePublicationKey({
        plugin_id: "matrix",
        namespace: "sync-store",
        entry_key: "room-a",
      }),
    ]);
    const hasSpy = vi.spyOn(otherNamespaceDeletion.facts, "has");
    expect(isAffected([dependency], otherNamespaceDeletion)).toBe(false);
    expect(hasSpy).not.toHaveBeenCalled();
  });

  it("does not collide pluginId and namespace values containing NUL delimiters", () => {
    const identity = `dep:${randomUUID()}`;
    const receipt = makePostimageReceipt(identity, [
      { plugin_id: "alpha\0beta", namespace: "gamma", entry_key: "k1" },
    ]);
    const hasSpy = vi.spyOn(receipt.facts, "has");
    const nonMatching: PluginStateReadDependency = Object.freeze({
      identity,
      pluginId: "alpha",
      namespace: "beta\0gamma",
      keys: Object.freeze(["k1"]),
    });
    const matching: PluginStateReadDependency = Object.freeze({
      identity,
      pluginId: "alpha\0beta",
      namespace: "gamma",
      keys: Object.freeze(["k1"]),
    });

    expect(isAffected([nonMatching], receipt)).toBe(false);
    expect(hasSpy).not.toHaveBeenCalled();
    expect(isAffected([matching], receipt)).toBe(true);
  });

  it("falls back to exact fact lookup when an absent key is not a JSON tuple", () => {
    const identity = `dep:${randomUUID()}`;
    const validKey = pluginStatePublicationKey({
      plugin_id: "plugin-a",
      namespace: "ns-a",
      entry_key: "k1",
    });
    const receipt = makeAbsentReceipt(identity, ["not-json", validKey]);
    const dependency: PluginStateReadDependency = Object.freeze({
      identity,
      pluginId: "plugin-a",
      namespace: "ns-a",
      keys: Object.freeze(["k1"]),
    });

    expect(isAffected([dependency], receipt)).toBe(true);
  });

  it("caches keys for frozen dependencies and tracks mutations on unfrozen ones", () => {
    const identity = `dep:${randomUUID()}`;
    const frozenDep: PluginStateReadDependency = Object.freeze({
      identity,
      pluginId: "plugin-a",
      namespace: "ns-a",
      keys: Object.freeze(["k1", "k2", "k3"]),
    });
    const r1 = makePostimageReceipt(identity, [
      { plugin_id: "plugin-a", namespace: "ns-a", entry_key: "other-1" },
    ]);
    const r2 = makePostimageReceipt(identity, [
      { plugin_id: "plugin-a", namespace: "ns-a", entry_key: "other-2" },
    ]);

    const stringifySpy = vi.spyOn(JSON, "stringify");
    expect(isAffected([frozenDep], r1)).toBe(false);
    const callsAfterFirst = stringifySpy.mock.calls.length;
    expect(callsAfterFirst).toBe(3);

    expect(isAffected([frozenDep], r2)).toBe(false);
    expect(stringifySpy.mock.calls.length).toBe(callsAfterFirst);

    const mutableKeys = ["k1"];
    const mutableDep: PluginStateReadDependency = {
      identity,
      pluginId: "plugin-a",
      namespace: "ns-a",
      keys: mutableKeys,
    };
    const r3 = makePostimageReceipt(identity, [
      { plugin_id: "plugin-a", namespace: "ns-a", entry_key: "k2" },
    ]);
    expect(isAffected([mutableDep], r3)).toBe(false);
    mutableKeys.push("k2");
    expect(isAffected([mutableDep], r3)).toBe(true);
  });

  it("freezes recorded dependencies against later caller array mutation", async () => {
    const identity = `dep:${randomUUID()}`;
    const mutableKeys = ["k1"];
    const capture = await capturePluginStateReadDependencies(async () => {
      recordPluginStateReadDependency({
        identity,
        pluginId: "plugin-a",
        namespace: "ns-a",
        keys: mutableKeys,
      });
      return "ok";
    });
    try {
      mutableKeys.push("k2");
      expect(capture.dependencies).toHaveLength(1);
      expect(Object.isFrozen(capture.dependencies[0])).toBe(true);
      expect(Object.isFrozen(capture.dependencies[0]?.keys)).toBe(true);
      expect(capture.dependencies[0]?.keys).toEqual(["k1"]);
    } finally {
      capture.release();
    }
  });
});
