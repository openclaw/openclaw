import { describe, expect, it } from "vitest";
import { applyMergePatch, createMergePatch, mergePatchConflicts } from "./merge-patch.js";

const agentListBase = {
  agents: {
    list: [
      { id: "primary", workspace: "/tmp/one" },
      { id: "secondary", workspace: "/tmp/two" },
    ],
  },
};

describe("applyMergePatch", () => {
  it("replaces nested arrays in id-keyed entries when the nested path is explicit", () => {
    const base = {
      agents: {
        list: [
          { id: "primary", skills: ["a", "b"] },
          { id: "secondary", skills: ["c"] },
        ],
      },
    };
    const patch = { agents: { list: [{ id: "primary", skills: ["a"] }] } };
    expect(
      applyMergePatch(base, patch, {
        mergeObjectArraysById: true,
        replaceArrayPaths: new Set(["agents.list[].skills"]),
      }),
    ).toEqual({
      agents: {
        list: [
          { id: "primary", skills: ["a"] },
          { id: "secondary", skills: ["c"] },
        ],
      },
    });
  });

  it("keeps existing id entries when patch mixes id and primitive entries", () => {
    const patch = {
      agents: {
        list: [{ id: "primary", workspace: "/tmp/one-updated" }, "non-object entry"],
      },
    };
    expect(applyMergePatch(agentListBase, patch, { mergeObjectArraysById: true })).toEqual({
      agents: {
        list: [
          { id: "primary", workspace: "/tmp/one-updated" },
          { id: "secondary", workspace: "/tmp/two" },
          "non-object entry",
        ],
      },
    });
  });

  it("falls back to replacement for non-id arrays even when enabled", () => {
    const base = { channels: { telegram: { allowFrom: ["111", "222"] } } };
    const patch = { channels: { telegram: { allowFrom: ["333"] } } };
    expect(applyMergePatch(base, patch, { mergeObjectArraysById: true })).toEqual({
      channels: { telegram: { allowFrom: ["333"] } },
    });
  });
});

describe("createMergePatch", () => {
  it("diffs id-keyed rows without dropping unchanged nulls", () => {
    const base = {
      models: [{ id: "m", name: "Old", contextTokens: 1, thinkingLevelMap: { off: null } }],
    };
    const target = { models: [{ id: "m", name: "New", thinkingLevelMap: { off: null } }] };

    const patch = createMergePatch(base, target, { mergeObjectArraysById: true });

    expect(patch).toEqual({ models: [{ id: "m", name: "New", contextTokens: null }] });
    expect(applyMergePatch(base, patch, { mergeObjectArraysById: true })).toEqual(target);
  });
});

describe("mergePatchConflicts", () => {
  it("ignores inherited prototype keys when comparing missing entries", () => {
    expect(mergePatchConflicts({}, { toString: { b: 2 } }, { toString: { a: 1 } })).toBe(false);
    expect(
      mergePatchConflicts(
        { browser: { profiles: {} } },
        { browser: { profiles: { constructor: { cdpUrl: "http://127.0.0.1:18801" } } } },
        { browser: { profiles: { constructor: { cdpPort: 18801 } } } },
      ),
    ).toBe(false);
    expect(mergePatchConflicts({ valueOf: undefined }, {}, { valueOf: undefined })).toBe(false);
    expect(mergePatchConflicts({}, { valueOf: undefined }, { valueOf: null })).toBe(false);
    expect(mergePatchConflicts({}, Object.create(null), { toString: null })).toBe(false);
  });

  it("still reports conflicts on own prototype-named keys", () => {
    expect(mergePatchConflicts({}, { toString: { a: 2 } }, { toString: { a: 1 } })).toBe(true);
    expect(mergePatchConflicts({}, { toString: "scalar" }, { toString: { a: 1 } })).toBe(true);
    expect(mergePatchConflicts({ toString: { a: 1 } }, {}, { toString: { a: 2 } })).toBe(true);
    const inheritedToString = Object.getOwnPropertyDescriptor(Object.prototype, "toString")?.value;
    expect(mergePatchConflicts({}, { toString: inheritedToString }, { toString: "x" })).toBe(true);
  });
});
