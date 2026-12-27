import { expect, it } from "vitest";
import type { ModelCatalogEntry } from "../../api/types.ts";
import {
  formatThinkingCommandOptionsForSession,
  isThinkingLevelOptionForSession,
  resolveChatThinkingSelectState,
  resolveCurrentThinkingLevel,
  resolveThinkingCommandArgOptionsForSession,
  resolveThinkingLevelInput,
  resolveThinkingProfileForSession,
} from "./thinking.ts";

type SelectParams = Parameters<typeof resolveChatThinkingSelectState>[0];
const select = (params: Partial<SelectParams>) =>
  resolveChatThinkingSelectState({
    catalog: [],
    sessionKey: "agent:main:main",
    sessionsResult: null,
    ...params,
  });
const model = (overrides: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry => ({
  provider: "metadata-fixture",
  id: "no-effort",
  name: "No selectable effort",
  reasoning: true,
  agentRuntime: { id: "openclaw", source: "model" },
  ...overrides,
});
const sessionFor = (entry: ModelCatalogEntry) => ({
  modelProvider: entry.provider,
  model: entry.id,
  agentRuntime: entry.agentRuntime,
});
const highProfile = { thinkingLevels: [{ id: "high", label: "High" }], thinkingDefault: "high" };
const roster = (
  session: SelectParams["session"],
  defaults: Partial<NonNullable<SelectParams["sessionsResult"]>["defaults"]> = {},
): NonNullable<SelectParams["sessionsResult"]> => ({
  ts: 1,
  path: "",
  count: 1,
  defaults: { modelProvider: null, model: null, contextTokens: null, ...defaults },
  sessions: [{ key: "agent:main:main", kind: "direct", updatedAt: 1, ...session }],
});

it("fills missing effort choices from the matching catalog without replacing the session default", () => {
  const entry = model({
    ...highProfile,
    thinkingLevels: [{ id: "low", label: "Low" }, ...highProfile.thinkingLevels],
  });
  const session = { ...sessionFor(entry), thinkingDefault: "low" };
  const state = select({ session, catalog: [entry] });
  expect(state.selection).toMatchObject({ kind: "anchored", source: "default", value: "low" });
  expect(state.options.map(({ value }) => value)).toEqual(["low", "high"]);
});

it("keeps an explicitly empty session profile and its saved override", () => {
  const state = select({
    sessionKey: "main",
    catalog: [
      {
        id: "model",
        provider: "openai",
        name: "Model",
        ...highProfile,
      },
    ],
    session: {
      model: "model",
      modelProvider: "openai",
      thinkingLevels: [],
      thinkingLevel: "off",
    },
  });
  expect(state).toMatchObject({
    options: [],
    inherited: { value: "" },
    selection: { source: "override", value: "off" },
  });
});

const emptySession = { modelProvider: "thinking-fixture", model: "no-effort", thinkingLevels: [] };
it.each([
  {
    name: "unknown",
    session: { modelProvider: "thinking-fixture", model: "unpublished" },
    defaults: undefined,
    label: "Unknown",
    high: undefined,
  },
  {
    name: "explicitly empty",
    session: emptySession,
    defaults: { ...emptySession, ...highProfile, contextTokens: null },
    label: "none",
    high: false,
  },
])(
  "keeps $name capability distinct from inherited choices",
  ({ session, defaults, label, high }) => {
    expect(select({ defaults, session })).toMatchObject({ options: [], inherited: { value: "" } });
    expect(resolveCurrentThinkingLevel(session, defaults, [])).toBe("Unknown");
    expect(formatThinkingCommandOptionsForSession(session, defaults, [])).toBe(label);
    expect(isThinkingLevelOptionForSession(session, defaults, "high")).toBe(high);
  },
);

it("keeps a ready empty thinking profile empty for the selected model", () => {
  const entry = model({ thinkingLevels: [] });
  const session = {
    ...sessionFor(entry),
    thinkingLevels: entry.thinkingLevels,
    thinkingOptions: [],
  };
  const state = select({ catalog: [entry], session });

  expect({
    options: state.options.map((option) => option.value),
    acceptsHigh: isThinkingLevelOptionForSession(session, undefined, "high", [entry]),
    inherited: state.inherited.value,
  }).toEqual({ options: [], acceptsHigh: false, inherited: "" });
  expect(formatThinkingCommandOptionsForSession(session, undefined, [entry])).toBe("none");
  expect(resolveThinkingCommandArgOptionsForSession(session, undefined, [entry])).toEqual([]);
});

it("preserves explicitly empty default labels metadata", () => {
  const entry = model();
  const session = sessionFor(entry);
  const defaults = { ...session, contextTokens: null, thinkingOptions: [] };
  expect(select({ catalog: [entry], defaults, session }).options).toEqual([]);
  expect(isThinkingLevelOptionForSession(session, defaults, "high", [entry])).toBe(false);
});

it("omits blank thinking choices and keeps the first normalized duplicate label in order", () => {
  const state = select({
    session: {
      thinkingLevels: [
        { id: "  ", label: "Blank" },
        { id: " HIGH ", label: "First high" },
        { id: "high", label: "Later high" },
        { id: "low", label: "Low" },
      ],
    },
  });

  expect(state.options).toEqual([
    { value: "high", label: "First high" },
    { value: "low", label: "Low" },
  ]);
});

it("keeps non-reasoning Off-only metadata distinct from an empty profile", () => {
  const entry = model({
    agentRuntime: undefined,
    reasoning: false,
    thinkingLevels: [{ id: "off", label: "off" }],
    thinkingDefault: "off",
  });
  const session = { modelProvider: entry.provider, model: entry.id, thinkingLevel: "off" };
  expect(select({ catalog: [entry], session })).toMatchObject({
    options: [],
    selection: { source: "default", value: "off" },
  });
  expect(isThinkingLevelOptionForSession(session, undefined, "off", [entry])).toBe(true);
  expect(isThinkingLevelOptionForSession(session, undefined, "high", [entry])).toBe(false);
});

it("keeps a saved Off on a non-reasoning model that also offers Ultra", () => {
  const entry = model({
    agentRuntime: undefined,
    reasoning: false,
    thinkingLevels: ["off", "ultra"].map((id) => ({ id, label: id })),
    thinkingDefault: "ultra",
  });
  const session = { modelProvider: entry.provider, model: entry.id, thinkingLevel: "off" };
  expect(select({ catalog: [entry], session })).toMatchObject({
    options: [{ value: "off" }, { value: "ultra" }],
    selection: { source: "override", value: "off" },
  });
});

it("normalizes canonical Ultra command input", () => {
  const session = { thinkingLevels: [{ id: "ultra", label: "Ultra" }] };
  expect(resolveThinkingLevelInput("ultra", session, undefined)).toBe("ultra");
});

it("does not promote an unsupported persisted Ultra override into a slider stop", () => {
  const state = select({
    sessionsResult: roster({
      thinkingLevel: "ultra",
      thinkingLevels: [{ id: "max", label: "max" }],
    }),
  });

  expect(state.selection).toEqual({
    kind: "unanchored",
    source: "override",
    value: "ultra",
    displayLabel: "Ultra",
  });
  expect(state.options.map((option) => option.value)).toEqual(["max"]);
});

it.each([true, false])(
  "inherits thinking metadata only without a runtime conflict (%s)",
  (conflict) => {
    const profile = {
      thinkingLevels: ["max", "ultra"].map((id) => ({ id, label: id })),
      thinkingDefault: "ultra",
    };
    const defaults = model(profile);
    const entry = { ...defaults, agentRuntime: conflict ? defaults.agentRuntime : undefined };
    const session = {
      ...sessionFor(entry),
      agentRuntime: { id: "codex", source: "session-key" as const },
    };
    const state = select({
      catalog: [entry],
      sessionsResult: roster(session, { ...sessionFor(defaults), ...profile }),
    });
    expect(state.options.map((option) => option.value)).toEqual(conflict ? [] : ["max", "ultra"]);
    expect(state.inherited.value).toBe(conflict ? "" : "ultra");
  },
);

it("offers only confirmed effort levels and puts Ultra last once, regardless of catalog order", () => {
  const confirmed = [
    { id: "ultra", label: "ultra" },
    { id: "low", label: "low", fallback: true },
    { id: "medium", label: "medium" },
    { id: "high", label: "high" },
    { id: "ultra", label: "ultra" },
  ];
  const fallback = [
    ...["off", "minimal", "low", "medium", "high"].map((id) => ({ id, label: id, fallback: true })),
    { id: "ultra", label: "ultra" },
  ];
  const route = (thinkingLevels: typeof confirmed) =>
    select({ session: { thinkingLevel: "high", thinkingDefault: "medium", thinkingLevels } });

  const first = route(confirmed);
  expect(first.options.map(({ value }) => value)).toEqual(["medium", "high", "ultra"]);
  expect(
    select({ session: { thinkingDefault: "ultra", thinkingLevels: confirmed } }).selection,
  ).toMatchObject({ kind: "anchored", index: 2, source: "default", value: "ultra" });
  expect(route(confirmed.slice(1, 4)).options.map(({ value }) => value)).toEqual([
    "medium",
    "high",
  ]);
  expect(first.selection).toMatchObject({ kind: "anchored", value: "high", index: 1 });

  const unknown = route(fallback);
  expect(unknown.options).toEqual([
    { value: "", label: "Default" },
    { value: "ultra", label: "Ultra" },
  ]);
  expect(route(fallback.slice(0, -1)).options).toEqual([{ value: "", label: "Default" }]);
  expect(unknown.inherited).toMatchObject({ named: false, displayLabel: "Default" });
  expect(unknown.selection).toMatchObject({
    kind: "unanchored",
    source: "override",
    value: "high",
  });

  expect(route(confirmed).selection).toMatchObject({ kind: "anchored", value: "high", index: 1 });
  expect(
    select({ session: { thinkingDefault: "medium", thinkingLevels: fallback } }).selection,
  ).toMatchObject({ kind: "anchored", index: 0, source: "default", displayLabel: "Default" });
});

it("uses confirmed catalog levels over a startup fallback roster with an auto runtime", () => {
  const entry = model({
    agentRuntime: { id: "harness", source: "implicit" },
    thinkingLevels: ["low", "medium", "high"].map((id) => ({ id, label: id })),
    thinkingDefault: "medium",
  });
  const session = {
    ...sessionFor(entry),
    agentRuntime: { id: "auto", source: "implicit" as const },
    thinkingLevel: "high",
    thinkingLevels: [
      { id: "high", label: "high", fallback: true },
      { id: "ultra", label: "ultra" },
    ],
  };
  const state = select({ catalog: [entry], sessionsResult: roster(session, session) });
  expect(state.options.map(({ value }) => value)).toEqual(["low", "medium", "high"]);
  expect(state.selection).toMatchObject({ kind: "anchored", value: "high", index: 2 });
});

it("uses a partially confirmed catalog over a startup fallback roster", () => {
  const entry = model({
    agentRuntime: { id: "harness", source: "implicit" },
    thinkingLevels: [
      { id: "off", label: "off", fallback: true },
      { id: "low", label: "low" },
      { id: "high", label: "high" },
    ],
  });
  const session = {
    ...sessionFor(entry),
    agentRuntime: { id: "auto", source: "implicit" as const },
    thinkingLevel: "high",
    thinkingLevels: [
      { id: "medium", label: "medium", fallback: true },
      { id: "ultra", label: "ultra" },
    ],
  };
  const state = select({ catalog: [entry], sessionsResult: roster(session, session) });
  expect(state.options.map(({ value }) => value)).toEqual(["low", "high"]);
  expect(state.selection).toMatchObject({ kind: "anchored", value: "high", index: 1 });
});

it.each([{ ids: [] as string[] }, { ids: ["ultra"] }])(
  "does not carry a placeholder default into recovered levels %j",
  ({ ids }) => {
    const entry = model({ thinkingLevels: ids.map((id) => ({ id, label: id })) });
    const session = {
      ...sessionFor(entry),
      thinkingDefault: "medium",
      thinkingLevels: [{ id: "medium", label: "medium", fallback: true }],
    };
    const state = select({ catalog: [entry], sessionsResult: roster(session, session) });
    expect(state.inherited.value).toBe("");
  },
);

it.each([
  { configured: "high", expected: "high" },
  { configured: "xhigh", expected: "medium" },
])(
  "recovers choices for a session that supplies only the default $configured",
  ({ configured, expected }) => {
    const entry = model({
      thinkingLevels: ["low", "medium", "high"].map((id) => ({ id, label: id })),
      thinkingDefault: "medium",
    });
    const session = { ...sessionFor(entry), thinkingDefault: configured };
    const state = select({
      catalog: [entry],
      sessionsResult: roster(session, {
        ...sessionFor(entry),
        thinkingLevels: [
          { id: "medium", label: "medium", fallback: true },
          { id: "ultra", label: "ultra" },
        ],
      }),
    });
    expect(state.options.map(({ value }) => value)).toEqual(["low", "medium", "high"]);
    expect(state.inherited.value).toBe(expected);
  },
);

it("keeps the roster profile for submission and commands while the slider recovers", () => {
  const entry = model({
    agentRuntime: { id: "harness", source: "implicit" },
    thinkingLevels: ["low", "medium", "high"].map((id) => ({ id, label: id })),
    thinkingDefault: "medium",
  });
  const session = {
    ...sessionFor(entry),
    agentRuntime: { id: "auto", source: "implicit" as const },
    thinkingLevels: [{ id: "high", label: "high", fallback: true }],
  };
  expect(resolveThinkingProfileForSession(session, undefined, [entry])?.thinkingLevels).toEqual(
    session.thinkingLevels,
  );
  expect(isThinkingLevelOptionForSession(session, undefined, "low", [entry])).toBe(false);
  expect(select({ session, catalog: [entry] }).options.map(({ value }) => value)).toEqual([
    "low",
    "medium",
    "high",
  ]);
});

it("does not recover levels of a conflicting concrete runtime", () => {
  const entry = model({ thinkingLevels: [{ id: "low", label: "low" }] });
  const session = {
    ...sessionFor(entry),
    agentRuntime: { id: "codex", source: "implicit" as const },
    thinkingLevels: [{ id: "high", label: "high", fallback: true }],
  };
  expect(select({ session, catalog: [entry] }).options.map(({ value }) => value)).not.toContain(
    "low",
  );
});
