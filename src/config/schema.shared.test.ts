import { describe, expect, it } from "vitest";
import { lookupConfigSchema } from "./schema.lookup.js";
import { findWildcardHintMatch, schemaHasChildren } from "./schema.shared.js";

describe("schema.shared", () => {
  it("prefers the most specific wildcard hint match", () => {
    const match = findWildcardHintMatch({
      uiHints: {
        "channels.*.token": { label: "wildcard" },
        "channels.telegram.token": { label: "telegram" },
      },
      path: "channels.telegram.token",
      splitPath: (value) => value.split("."),
    });

    expect(match).toEqual({
      path: "channels.telegram.token",
      hint: { label: "telegram" },
    });
  });

  it("inherits the most specific ancestor hint when requested", () => {
    const match = findWildcardHintMatch({
      uiHints: {
        "plugins.entries.*.config.headers": { sensitive: true },
        "plugins.entries.*.config.headers.*": {},
        "plugins.entries.codex.config.headers.Public": { sensitive: false },
      },
      path: "plugins.entries.codex.config.headers.Authorization",
      splitPath: (value) => value.split("."),
      includeAncestors: true,
      acceptHint: (hint) => hint.sensitive !== undefined,
    });

    expect(match).toEqual({
      path: "plugins.entries.*.config.headers",
      hint: { sensitive: true },
    });
    expect(
      findWildcardHintMatch({
        uiHints: {
          "plugins.entries.*.config.headers": { sensitive: true },
          "plugins.entries.*.config.headers.*": {},
          "plugins.entries.codex.config.headers.Public": { sensitive: false },
        },
        path: "plugins.entries.codex.config.headers.Public",
        splitPath: (value) => value.split("."),
        includeAncestors: true,
        acceptHint: (hint) => hint.sensitive !== undefined,
      }),
    ).toEqual({
      path: "plugins.entries.codex.config.headers.Public",
      hint: { sensitive: false },
    });
  });

  it("treats branch schemas as having children", () => {
    expect(
      schemaHasChildren({
        oneOf: [{}, { properties: { token: {} } }],
      }),
    ).toBe(true);
  });
});

it("enumerates hints once per lookup and preserves child precedence", () => {
  let reads = 0;
  const uiHints = new Proxy(
    { "group.*": { label: "default" }, "group.name": { label: "specific" } },
    {
      ownKeys(target) {
        reads++;
        return Reflect.ownKeys(target);
      },
    },
  );
  const response = {
    version: "test",
    generatedAt: "test",
    schema: { properties: { group: { properties: { name: {}, size: {} } } } },
    uiHints,
  };
  const labels = () =>
    lookupConfigSchema(response, "group")?.children.map((child) => child.hint?.label);
  expect(labels()).toEqual(["specific", "default"]);
  expect(reads).toBe(1);
  uiHints["group.name"] = { label: "updated" };
  expect(labels()).toEqual(["updated", "default"]);
  expect(reads).toBe(2);
});

it("reads current leaf hints without preparing a child lookup", () => {
  const hints = { "group.flag": { label: "first" } };
  const response = {
    version: "test",
    generatedAt: "test",
    schema: { properties: { group: { properties: { flag: { type: "boolean" } } } } },
    uiHints: hints,
  };
  expect(lookupConfigSchema(response, "group.flag")).toMatchObject({
    hint: { label: "first" },
    children: [],
  });
  hints["group.flag"] = { label: "second" };
  expect(lookupConfigSchema(response, "group.flag")?.hint?.label).toBe("second");
});
