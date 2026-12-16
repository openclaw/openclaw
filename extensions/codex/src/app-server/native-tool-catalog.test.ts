import { describe, expect, it } from "vitest";
import { parseCodexNativeToolCatalog } from "./native-tool-catalog.js";
import { codexDynamicToolsFingerprint } from "./thread-fingerprints.js";

const threadId = "native-thread";
const tool = {
  type: "function" as const,
  name: "example",
  description: "Synthetic tool",
  inputSchema: { type: "object" },
};
const namespace = {
  type: "namespace" as const,
  name: "bundle",
  description: "Synthetic namespace",
  tools: [tool],
};

describe("parseCodexNativeToolCatalog", () => {
  it.each([{}, { dynamic_tools: null }, { dynamic_tools: [] }])(
    "restores the native empty representation %j without accepting a missing nonempty catalog",
    (catalog) => {
      const metadata = { id: threadId, ...catalog };
      expect(
        parseCodexNativeToolCatalog(metadata, threadId, codexDynamicToolsFingerprint([])),
      ).toEqual([]);
      expect(() =>
        parseCodexNativeToolCatalog(metadata, threadId, codexDynamicToolsFingerprint([tool])),
      ).toThrow("native tool catalog is missing, corrupt, or changed");
    },
  );

  it.each([
    null,
    {},
    { id: "other" },
    { id: threadId, dynamic_tools: [{ ...tool, outputSchema: {} }] },
    ...[{}, [null]].map((dynamic_tools) => ({ id: threadId, dynamic_tools })),
  ])("rejects invalid metadata %j", (metadata) => {
    expect(() => parseCodexNativeToolCatalog(metadata, threadId)).toThrow(
      "native tool catalog is missing, corrupt, or changed",
    );
  });

  it("retains nonempty declarations and the pinned false-defer omission", () => {
    expect(
      parseCodexNativeToolCatalog(
        { id: threadId, dynamic_tools: [{ ...tool, deferLoading: false }] },
        threadId,
        codexDynamicToolsFingerprint([tool]),
      ),
    ).toEqual([tool]);
  });
});

describe("parseCodexNativeToolCatalog outputSchema: null tolerance", () => {
  it("accepts a null outputSchema on a function and drops it from the canonical declaration", () => {
    const parsed = parseCodexNativeToolCatalog(
      { id: threadId, dynamic_tools: [{ ...tool, outputSchema: null }] },
      threadId,
      codexDynamicToolsFingerprint([tool]),
    );
    expect(parsed).toEqual([tool]);
    expect(parsed[0]).not.toHaveProperty("outputSchema");
  });

  it("accepts a null outputSchema on functions nested inside a namespace", () => {
    const parsed = parseCodexNativeToolCatalog(
      {
        id: threadId,
        dynamic_tools: [{ ...namespace, tools: [{ ...tool, outputSchema: null }] }],
      },
      threadId,
      codexDynamicToolsFingerprint([namespace]),
    );
    expect(parsed).toEqual([namespace]);
  });

  it.each([
    [{ outputSchema: { type: "object" } }],
    [{ outputSchema: "unsupported" }],
    [{ extra: true }],
    [{ outputSchema: null, extra: true }],
  ])("still rejects a declaration that widens the pinned shape %j", (widen) => {
    expect(() =>
      parseCodexNativeToolCatalog(
        { id: threadId, dynamic_tools: [{ ...tool, ...widen }] },
        threadId,
      ),
    ).toThrow("native tool catalog is missing, corrupt, or changed");
  });

  it("still enforces the pinned fingerprint after tolerating a null outputSchema", () => {
    expect(() =>
      parseCodexNativeToolCatalog(
        { id: threadId, dynamic_tools: [{ ...tool, outputSchema: null }] },
        threadId,
        codexDynamicToolsFingerprint([{ ...tool, name: "changed" }]),
      ),
    ).toThrow("native tool catalog is missing, corrupt, or changed");
  });
});
