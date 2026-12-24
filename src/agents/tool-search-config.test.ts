import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { boundPreparedToolSearchConfig, resolveToolSearchConfig } from "./tool-search-config.js";

describe("Tool Search activation defaults", () => {
  it.each([undefined, {}, { tools: {} }] satisfies Array<OpenClawConfig | undefined>)(
    "uses structured search without authored settings: %j",
    (config) => {
      expect(resolveToolSearchConfig(config)).toMatchObject({
        enabled: true,
        mode: "tools",
        searchDefaultLimit: 8,
        maxSearchLimit: 20,
      });
    },
  );

  it.each([
    { raw: false, enabled: false, mode: "tools" },
    { raw: true, enabled: true, mode: "tools" },
    { raw: {}, enabled: false, mode: "tools" },
    { raw: { enabled: true }, enabled: true, mode: "tools" },
    { raw: { searchDefaultLimit: 4 }, enabled: true, mode: "tools" },
    { raw: { mode: "tools" }, enabled: true, mode: "tools" },
    { raw: { mode: "directory" }, enabled: true, mode: "directory" },
    { raw: { enabled: false, mode: "tools" }, enabled: false, mode: "tools" },
    { raw: { include: [] }, enabled: true, mode: "tools" },
    { raw: { enabled: false, include: [{ source: "mcp" }] }, enabled: false, mode: "tools" },
  ] satisfies Array<{
    raw: NonNullable<NonNullable<OpenClawConfig["tools"]>["toolSearch"]>;
    enabled: boolean;
    mode: string;
  }>)("preserves authored $raw configuration", ({ raw, enabled, mode }) => {
    expect(resolveToolSearchConfig({ tools: { toolSearch: raw } })).toMatchObject({
      enabled,
      mode,
    });
  });

  it("bounds and snapshots settings supplied through the tool assembly boundary", () => {
    const ownerPrepared = resolveToolSearchConfig();

    const supplied = { ...ownerPrepared, searchDefaultLimit: 90, maxSearchLimit: 100 };
    const prepared = boundPreparedToolSearchConfig(supplied);
    supplied.maxSearchLimit = 200;
    expect(prepared).toMatchObject({ searchDefaultLimit: 50, maxSearchLimit: 50 });
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(() => boundPreparedToolSearchConfig({ ...prepared, searchDefaultLimit: 1.5 })).toThrow(
      "Prepared Tool Search limits must be positive integers",
    );
  });

  it("snapshots settings even when a caller freezes getters", () => {
    let maxSearchLimit = 3;
    let mode: "directory" | "tools" = "directory";
    const supplied = Object.freeze({
      ...resolveToolSearchConfig(),
      get mode() {
        return mode;
      },
      get maxSearchLimit() {
        return maxSearchLimit;
      },
    });
    const prepared = boundPreparedToolSearchConfig(supplied);
    maxSearchLimit = 100;
    mode = "tools";
    expect(prepared).toMatchObject({ mode: "directory", searchDefaultLimit: 3, maxSearchLimit: 3 });
  });

  it("detaches and deeply freezes selectors in authored and supplied settings", () => {
    const include = [{ name: "fixture_*" }];
    const exclude = [{ name: "fixture_skip" }];
    const authored = resolveToolSearchConfig({ tools: { toolSearch: { include, exclude } } });
    const supplied = boundPreparedToolSearchConfig(
      Object.freeze({ ...authored, include, exclude }),
    );
    for (const prepared of [authored, supplied]) {
      expect(prepared).toMatchObject({ include, exclude });
      expect(prepared.include).not.toBe(include);
      expect(prepared.exclude).not.toBe(exclude);
      expect(Object.isFrozen(prepared.include)).toBe(true);
      expect(Object.isFrozen(prepared.exclude)).toBe(true);
      expect(Object.isFrozen(prepared.include?.[0])).toBe(true);
      expect(Object.isFrozen(prepared.exclude?.[0])).toBe(true);
      expect(prepared.include?.[0]).not.toBe(include[0]);
      expect(prepared.exclude?.[0]).not.toBe(exclude[0]);
    }
    expect(Object.isFrozen(include)).toBe(false);
    expect(Object.isFrozen(exclude)).toBe(false);
    expect(Object.isFrozen(include[0])).toBe(false);
    expect(Object.isFrozen(exclude[0])).toBe(false);
  });

  it("retains omitted and empty selectors distinctly", () => {
    expect(resolveToolSearchConfig()).not.toHaveProperty("include");
    expect(resolveToolSearchConfig()).not.toHaveProperty("exclude");
    expect(
      resolveToolSearchConfig({ tools: { toolSearch: { include: [], exclude: [] } } }),
    ).toMatchObject({ include: [], exclude: [] });
    const selection = {
      include: [{ source: "mcp" as const }],
      exclude: [{ source: "mcp" as const, name: "github_read_*" }],
    };
    expect(resolveToolSearchConfig({ tools: { toolSearch: selection } })).toMatchObject(selection);
  });
});
