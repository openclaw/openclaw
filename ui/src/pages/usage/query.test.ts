// @vitest-environment node
import { expect, it } from "vitest";
import { createEmptyCostUsageTotals } from "../../../../src/infra/session-cost-usage-totals.js";
import { extractQueryTerms } from "../../../../src/shared/usage-query.js";
import {
  applySuggestionToQuery,
  buildDailyCsv,
  buildQuerySuggestions,
  buildSessionsCsv,
  removeQueryToken,
  setQueryTokensForKey,
} from "./query.ts";
import type { UsageSessionEntry } from "./types.ts";
import { buildUsageFilterOptions } from "./view.test-support.ts";

it.each(['label:"Team  Planning"', '"label:Team  Planning"'])(
  "removes an entire quoted term without leaving phrase fragments: %s",
  (quotedLabel) => {
    expect(removeQueryToken(`${quotedLabel} provider:openai`, quotedLabel)).toBe(
      "provider:openai ",
    );
  },
);

it("matches the full catalog before capping suggestions and preserves raw spelling", () => {
  const values = ["first", "second", "third", "fourth", "fifth", "sixth", "OpenAI", "openai"];
  const options = { agent: values, channel: values, provider: values, model: values, tool: values };
  const suggest = (query: string) =>
    buildQuerySuggestions(query, extractQueryTerms(query), options);
  for (const key of ["agent", "channel", "provider", "model", "tool"]) {
    for (const query of [`${key}:OPEN`, `"${key}:OPEN"`, `${key}:"OPEN"`]) {
      expect(suggest(query).map((entry) => entry.value)).toEqual([
        `${key}:OpenAI`,
        `${key}:openai`,
      ]);
    }
    expect(suggest(`${key}:`).map((entry) => entry.value)).toEqual(
      ["first", "second", "third", "fourth", "fifth", "sixth"].map((value) => `${key}:${value}`),
    );
    expect(suggest(`${key}:missing`)).toEqual([]);
  }
  expect(suggest("constructor:")).toEqual([]);
  expect(suggest("has:err")).toEqual([{ label: "has:errors", value: "has:errors" }]);
});

it("omits the trailing space only for bare key-prefix suggestions", () => {
  expect(applySuggestionToQuery("m", "model:")).toBe("model:");
  expect(applySuggestionToQuery("", "minTokens:")).toBe("minTokens:");
  expect(applySuggestionToQuery('"', "model:")).toBe("model:");
  expect(applySuggestionToQuery("provider:openai m", "minTokens:")).toBe(
    "provider:openai minTokens:",
  );
  expect(applySuggestionToQuery("model:", "model:gpt-5")).toBe("model:gpt-5 ");
  expect(applySuggestionToQuery("h", "has:errors")).toBe("has:errors ");
  expect(applySuggestionToQuery("model:", "model:foo:")).toBe("model:foo: ");
});

it("suggests values whose Greek sigma form differs from the query", () => {
  const options = buildUsageFilterOptions([
    { key: "session-greek", agentId: "ΕΛΕΓΧΟΣ", usage: null },
  ]);
  for (const query of ["agent:Σ", "agent:σ", "agent:ς"]) {
    expect(
      buildQuerySuggestions(query, extractQueryTerms(query), options).map((entry) => entry.value),
    ).toEqual(["agent:ΕΛΕΓΧΟΣ"]);
  }
});

it("pauses suggestions after a completed term and resumes on the next term", () => {
  const options = { agent: [], channel: [], provider: [], model: [], tool: [] };
  const suggest = (query: string) =>
    buildQuerySuggestions(query, extractQueryTerms(query), options);
  // No active token to replace after the space: offering suggestions here let
  // the phone sheet replace the completed `billing` term with the pick.
  expect(suggest("billing ")).toEqual([]);
  expect(suggest("billing h").map((entry) => entry.value)).toContain("has:errors");
  expect(applySuggestionToQuery("billing h", "has:errors")).toBe("billing has:errors ");
});

it("keeps earlier filters intact while completing a partially quoted multiword value", () => {
  const options = {
    agent: [],
    channel: [],
    provider: ["local", "openai"],
    model: ["Local Model", "Local Mini", 'Atlas "Mini Pro"', "gpt-5-mini"],
    tool: [],
  };
  const suggest = (query: string) =>
    buildQuerySuggestions(query, extractQueryTerms(query), options);

  expect(suggest('provider:local model:"Local M').map((entry) => entry.value)).toEqual([
    'model:"Local Model"',
    'model:"Local Mini"',
  ]);
  expect(applySuggestionToQuery('provider:local model:"Local M', 'model:"Local Model"')).toBe(
    'provider:local model:"Local Model" ',
  );
  expect(suggest('provider:local model:"').map((entry) => entry.value)).toEqual([
    'model:"Local Model"',
    'model:"Local Mini"',
    'model:"Atlas ""Mini Pro"""',
    "model:gpt-5-mini",
  ]);
  expect(applySuggestionToQuery('provider:local model:"', 'model:"Local Model"')).toBe(
    'provider:local model:"Local Model" ',
  );
  expect(suggest('provider:local "model:Local M').map((entry) => entry.value)).toEqual([
    'model:"Local Model"',
    'model:"Local Mini"',
  ]);
  expect(applySuggestionToQuery('provider:local "model:Local M', 'model:"Local Model"')).toBe(
    'provider:local model:"Local Model" ',
  );
  expect(suggest('provider:local model:"Atlas ""Mini').map((entry) => entry.value)).toEqual([
    'model:"Atlas ""Mini Pro"""',
  ]);
  expect(
    applySuggestionToQuery('provider:local model:"Atlas ""Mini', 'model:"Atlas ""Mini Pro"""'),
  ).toBe('provider:local model:"Atlas ""Mini Pro""" ');
  expect(
    applySuggestionToQuery(
      'provider:local model:"Local Model" model:"Local M',
      'model:"Local Mini"',
    ),
  ).toBe('provider:local model:"Local Model" model:"Local Mini" ');
  expect(suggest('provider:local "').map((entry) => entry.value)).toContain("model:");
  expect(applySuggestionToQuery('provider:local "', "model:")).toBe("provider:local model:");
  expect(suggest('provider:local model:"Local ').map((entry) => entry.value)).toEqual([
    'model:"Local Model"',
    'model:"Local Mini"',
  ]);
  expect(applySuggestionToQuery('provider:local model:"Local ', 'model:"Local Mini"')).toBe(
    'provider:local model:"Local Mini" ',
  );
  expect(suggest('provider:local model:"Local Model" ')).toEqual([]);
  expect(removeQueryToken('provider:local model:"Local M', 'model:"Local M')).toBe(
    "provider:local ",
  );
  expect(removeQueryToken('provider:local model:"Local Mi', "provider:local")).toBe(
    'model:"Local Mi',
  );
  expect(setQueryTokensForKey('provider:local model:"Local Mi', "provider", [])).toBe(
    'model:"Local Mi',
  );
  expect(setQueryTokensForKey('provider:local model:"Local Mi', "model", ["Local Mi"])).toBe(
    'provider:local model:"Local Mi',
  );
  expect(
    setQueryTokensForKey('provider:local model:"Local M', "provider", ["local", "openai"]),
  ).toBe('provider:local model:"Local M" provider:openai ');
  expect(setQueryTokensForKey('provider:local model:"Local M', "model", ["Local Model"])).toBe(
    'provider:local model:"Local Model" ',
  );
  expect(
    setQueryTokensForKey('provider:local model:"Local M', "model", ["Local M", "Local Model"]),
  ).toBe('provider:local model:"Local M" model:"Local Model" ');
  expect(
    setQueryTokensForKey('provider:local model:"Atlas ""Mini Pro"""', "model", [
      'Atlas "Mini Pro"',
    ]),
  ).toBe('provider:local model:"Atlas ""Mini Pro""" ');
});

it.each([
  ["Local Model", 'model:"Local Model"'],
  ['Atlas "Mini Pro"', 'model:"Atlas ""Mini Pro"""'],
  ['A"B', 'model:"A""B"'],
])("keeps the selected model %s as one query term", (model, token) => {
  const query = setQueryTokensForKey("provider:local ", "model", [model]);
  expect(query).toBe(`provider:local ${token} `);
  expect(extractQueryTerms(query).map(({ key, value }) => ({ key, value }))).toEqual([
    { key: "provider", value: "local" },
    { key: "model", value: model },
  ]);
  expect(setQueryTokensForKey(query, "model", [model])).toBe(query);

  const options = buildUsageFilterOptions([{ key: "session-1", model, usage: null }]);
  expect(buildQuerySuggestions("model:", extractQueryTerms("model:"), options)).toEqual([
    { label: `model:${model}`, value: token },
  ]);
});

const csvForLabel = (label: string, usage: UsageSessionEntry["usage"] = null) =>
  buildSessionsCsv([{ key: "session-1", label, updatedAt: 0, usage }]);

it("keeps daily headers aligned with numeric cells", () => {
  const csv = buildDailyCsv([
    {
      date: "2026-09-23",
      input: 1,
      output: 2,
      cacheRead: 3,
      cacheWrite: 4,
      totalTokens: 10,
      inputCost: 0,
      outputCost: -2,
      cacheReadCost: 3,
      cacheWriteCost: 4,
      totalCost: -2,
      missingCostEntries: 2,
      cacheUnmeasuredInput: 0,
    },
  ]);
  expect(csv).toBe(
    "date,inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,totalTokens,inputCost,outputCost,cacheReadCost,cacheWriteCost,totalCost,cacheUnmeasuredInput\n" +
      "2026-09-23,1,2,3,4,10,0,-2,3,4,-2,0",
  );
});

it("exports the unmeasured prompt share separately from token and billing totals", () => {
  const usage = {
    ...createEmptyCostUsageTotals(),
    input: 50,
    output: 4,
    cacheRead: 90,
    cacheWrite: 60,
    totalTokens: 204,
    totalCost: 0.02,
    cacheUnmeasuredInput: 100,
  };
  const sessions = csvForLabel("mixed", usage);
  expect(sessions.split("\n")[0]).toMatch(/totalCost,cacheUnmeasuredInput$/u);
  expect(sessions).toMatch(/,50,4,90,60,204,0\.02,100$/u);
  expect(buildDailyCsv([{ date: "2026-09-23", ...usage }])).toMatch(/,0\.02,100$/u);
  expect(csvForLabel("missing")).toMatch(/,$/u);
});

it.each([
  ["leading whitespace", " \t=1+1", "' \t=1+1"],
  ["fullwidth equals", "\uFF1D1+1", "'\uFF1D1+1"],
  ["carriage return", "\r=1+1", '"\'\r=1+1"'],
])("neutralizes spreadsheet formula labels with %s prefix", (_name, label, expected) => {
  expect(csvForLabel(label)).toContain(`session-1,${expected},`);
});

it("keeps numeric cells numeric while neutralizing string labels", () => {
  const csv = csvForLabel("-remote-label", {
    ...createEmptyCostUsageTotals(),
    durationMs: -1,
    messageCounts: {
      total: -2,
      user: -3,
      assistant: -4,
      toolCalls: -5,
      toolResults: -6,
      errors: -7,
    },
    input: -5,
    output: -6,
    cacheRead: -7,
    cacheWrite: -8,
    totalTokens: -9,
    totalCost: -10,
  });

  expect(csv).toContain("session-1,'-remote-label,,,");
  expect(csv).toContain(",-1,-2,-7,-5,-5,-6,-7,-8,-9,-10");
});
