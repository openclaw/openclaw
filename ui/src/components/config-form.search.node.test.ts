import { expect, it, vi } from "vitest";
// @vitest-environment node
import type { JsonSchema } from "../lib/config-form-utils.ts";
import {
  matchesNodeSearch,
  parseConfigSearchQuery,
  parseConfigSearchQuery as parse,
  resolveConfigMapSearch,
} from "./config-form.search.ts";

type Search = Parameters<typeof matchesNodeSearch>[0];
type Schema = Search["schema"];
type Properties = NonNullable<Schema["properties"]>;
const string = (description?: string): Schema => ({ type: "string", description });
const object = (properties: Properties): Schema => ({ type: "object", properties });
const array = (items?: Schema["items"], ...allOf: Schema[]): Schema => ({
  type: "array",
  items,
  allOf,
});
const defaults = { value: {}, path: [], hints: {} };
function matches(query: string, schema: Schema, options: Partial<Search>) {
  return matchesNodeSearch({ ...defaults, schema, ...options, criteria: parse(query) });
}

it.each([
  ["tag:überwachung tag:cafe\u0301", true],
  ["mode tag:überwachung tag:cafe\u0301", false],
] as const)("matches text and tag criteria: %s", (query, expected) => {
  expect(
    matches(query, object({ auth: object({ token: string() }) }), {
      path: ["gateway"],
      hints: { "gateway.auth.token": { label: "Token", tags: ["u\u0308berwachung", "café"] } },
    }),
  ).toBe(expected);
});

const overflow: Schema = {
  items: [{}, string("secondary")],
  additionalItems: string("Café"),
};
const closed: Schema = { items: [string("reachable")], additionalItems: false };
const forbidden: Schema = { items: [{}, string("Forbidden")] };
it.each([
  ["münchen", array(object({ source: string("Mu\u0308nchen") })), true],
  ["cafe\u0301", array([string("outer")], overflow), true],
  ["forbidden", array(undefined, closed, forbidden), false],
] satisfies [string, Schema, boolean][])(
  "searches only reachable empty-array schemas: %s",
  (query, schema, expected) => {
    expect(matches(query, schema, { value: [], path: ["endpoints"] })).toBe(expected);
  },
);

it("searches additional-property schemas before entries exist", () => {
  expect(
    matches(
      "remote service",
      { type: "object", additionalProperties: object({ url: string() }) },
      {
        path: ["servers"],
        hints: { "servers.*.url": { help: "Endpoint used by the remote service" } },
      },
    ),
  ).toBe(true);
});

const entries = { reserved: "hidden", alpha: "visible" };
it.each([
  ["", entries, ["alpha"], true],
  ["alpha", entries, ["alpha"], true],
  ["reserved", entries, [], false],
  ["alpha", {}, [], false],
] satisfies [string, Record<string, string>, string[], boolean][])(
  "scopes map visibility to searchable entries: %s",
  (query, value, keys, visible) => {
    const result = resolveConfigMapSearch({
      schema: string(),
      value,
      path: ["settings"],
      hints: {},
      reservedKeys: new Set(["reserved"]),
      searchCriteria: parse(query),
    });
    expect(result.visibleEntries.map(([key]) => key)).toEqual(keys);
    expect(result.visible).toBe(visible);
  },
);

it("keeps matching map entry identities and order for equivalent Unicode queries", () => {
  const seed = 0x5e771a65;
  let state = seed;
  const reservedKeys = new Set(["reserved"]);
  for (const [word, lookalike] of [
    ["Café", "Cafe"],
    ["Ångström", "Angstrom"],
    ["Crème brûlée", "Creme brulee"],
    ["ガイド", "カイド"],
    ["한글", "한굴"],
  ] as const) {
    const nfc = word.normalize("NFC");
    const nfd = word.normalize("NFD");
    const rows = Object.entries({
      west: nfc,
      east: nfd,
      center: nfc,
      preview: lookalike,
      reserved: nfd,
    });
    for (let index = rows.length - 1; index > 0; index--) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const swap = Math.floor((state / 2 ** 32) * (index + 1));
      [rows[index], rows[swap]] = [rows[swap]!, rows[index]!];
    }
    const value = Object.fromEntries(rows.map(([key]) => [key, "compact"]));
    const hints = Object.fromEntries(
      rows.map(([key, label]) => [`layouts.${key}`, { label: `${label} layout` }]),
    );
    const expected = rows
      .map(([key]) => key)
      .filter((key) => key !== "preview" && key !== "reserved");
    for (const form of ["NFC", "NFD"] as const) {
      const query = word.normalize(form);
      const result = resolveConfigMapSearch({
        schema: string(),
        value,
        path: ["layouts"],
        hints,
        reservedKeys,
        searchCriteria: parse(query),
      });
      expect(
        result.visibleEntries.map(([key]) => key),
        `seed=${seed.toString(16)} ${form} query=${query} rows=${JSON.stringify(rows)}`,
      ).toEqual(expected);
    }
  }
});

it("caches normalized field search metadata across repeated keystrokes and interleaved schemas", () => {
  const buildSchema = (prefix: string): JsonSchema => ({
    type: "object",
    properties: Object.fromEntries(
      Array.from({ length: 120 }, (_, index) => [
        `field${index}`,
        {
          type: "string",
          title: `${prefix} Setting ${index}`,
          description: `Controls ${prefix} behavior for target ${index}`,
        },
      ]),
    ),
  });
  const schemaA = buildSchema("Alpha");
  const schemaB = buildSchema("Bravo");
  const hintsA = { "a.field42": { label: "Alpha Target Forty-Two", tags: ["core"] } };
  const hintsB = { "b.field42": { label: "Bravo Target Forty-Two", tags: ["edge"] } };

  expect(
    matchesNodeSearch({
      schema: schemaA,
      value: {},
      path: ["a"],
      hints: hintsA,
      criteria: parseConfigSearchQuery("nonexistent-warm-a"),
    }),
  ).toBe(false);
  expect(
    matchesNodeSearch({
      schema: schemaB,
      value: {},
      path: ["b"],
      hints: hintsB,
      criteria: parseConfigSearchQuery("nonexistent-warm-b"),
    }),
  ).toBe(false);

  const normalizeSpy = vi.spyOn(String.prototype, "normalize");
  try {
    expect(
      matchesNodeSearch({
        schema: schemaA,
        value: {},
        path: ["a"],
        hints: hintsA,
        criteria: parseConfigSearchQuery("forty-two tag:core"),
      }),
    ).toBe(true);
    expect(
      matchesNodeSearch({
        schema: schemaB,
        value: {},
        path: ["b"],
        hints: hintsB,
        criteria: parseConfigSearchQuery("forty-two tag:edge"),
      }),
    ).toBe(true);
    expect(
      matchesNodeSearch({
        schema: schemaA,
        value: {},
        path: ["a"],
        hints: hintsA,
        criteria: parseConfigSearchQuery("never-matches-anything"),
      }),
    ).toBe(false);
    expect(normalizeSpy.mock.calls.length).toBeLessThan(12);
  } finally {
    normalizeSpy.mockRestore();
  }
});
