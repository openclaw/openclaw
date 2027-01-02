import { expect, it } from "vitest";
import type { ModelCatalogEntry } from "../../api/types.ts";
import {
  formatThinkingCommandOptionsForSession,
  isThinkingLevelOptionForSession,
  resolveThinkingDisplayProfile,
  resolveChatThinkingSelectState,
  resolveCurrentThinkingLevel,
  resolveThinkingCommandArgOptionsForSession,
  resolveThinkingLevelInput,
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
  expect(
    select({
      session: { thinkingLevel: "off", effectiveThinkingLevel: "high", thinkingLevels: confirmed },
    }).selection,
  ).toMatchObject({ kind: "anchored", source: "override", value: "high", index: 1 });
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

const ladder = (ids: string[]) => ids.map((id) => ({ id, label: id }));
const placeholder = (ids: string[]) => [
  ...ladder(ids).map((level) => Object.assign(level, { fallback: true })),
  ...ladder(["ultra"]),
];
const autoSession = (entry: ModelCatalogEntry, levels: ReturnType<typeof placeholder>) => ({
  ...sessionFor(entry),
  agentRuntime: { id: "auto", source: "implicit" as const },
  thinkingLevels: levels,
});
const recoveredIds = (session: SelectParams["session"], catalog: ModelCatalogEntry[]) =>
  resolveThinkingDisplayProfile(session, undefined, catalog)?.thinkingLevels?.map(({ id }) => id);

it.each([
  { ids: ["low", "medium", "high"], fallback: [] as string[] },
  { ids: ["off", "low", "high"], fallback: ["off"] },
])("recovers only confirmed catalog levels for New Session %j", ({ ids, fallback }) => {
  const entry = model({
    agentRuntime: { id: "harness", source: "implicit" },
    thinkingLevels: ladder(ids).map((level) =>
      fallback.includes(level.id) ? Object.assign(level, { fallback: true }) : level,
    ),
  });
  expect(recoveredIds(autoSession(entry, placeholder(["high"])), [entry])).toEqual(
    ids.filter((id) => !fallback.includes(id)),
  );
  expect(recoveredIds(sessionFor(entry), [entry])).toEqual(ids);
});

it.each([{ ids: [] as string[] }, { ids: ["ultra"] }])(
  "does not carry a placeholder default into recovered levels %j",
  ({ ids }) => {
    const entry = model({ thinkingLevels: ladder(ids) });
    const session = {
      ...autoSession(entry, placeholder(["medium"])),
      thinkingDefault: "medium",
    };
    expect(
      resolveThinkingDisplayProfile(session, undefined, [entry])?.thinkingDefault,
    ).toBeUndefined();
  },
);

it("does not recover levels of a conflicting concrete runtime", () => {
  const entry = model({ thinkingLevels: ladder(["low"]) });
  const session = {
    ...autoSession(entry, placeholder(["high"])),
    agentRuntime: { id: "codex", source: "implicit" as const },
  };
  expect(recoveredIds(session, [entry])).not.toContain("low");
});

it.each(["with a session row", "without a session row"])(
  "keeps Chat and command choices on the roster profile %s",
  (row) => {
    const entry = model({
      agentRuntime: { id: "harness", source: "implicit" },
      thinkingLevels: ladder(["low", "medium", "high"]),
    });
    const session = autoSession(entry, placeholder(["high"]));
    const state = select(
      row === "with a session row"
        ? { session, catalog: [entry] }
        : {
            catalog: [entry],
            sessionsResult: {
              ...roster(undefined, { ...session, contextTokens: null }),
              sessions: [],
            },
          },
    );
    expect(state.options.map(({ value }) => value)).not.toContain("low");
    expect(isThinkingLevelOptionForSession(session, undefined, "low", [entry])).toBe(false);
  },
);

it.each([
  { keepThinkingReset: true, thinkingLevel: "high", expected: ["", "low", "high"] },
  { keepThinkingReset: true, thinkingLevel: "", expected: ["low", "high"] },
  { keepThinkingReset: false, thinkingLevel: "high", expected: ["low", "high"] },
])("offers a reset beside named stops only for a kept override %j", (input) => {
  const { options } = resolveChatThinkingSelectState({
    catalog: [],
    sessionKey: "new-session:main",
    sessionsResult: null,
    session: { thinkingLevel: input.thinkingLevel },
    defaults: {
      modelProvider: "openai",
      model: "sol",
      contextTokens: null,
      thinkingLevels: ["low", "high"].map((id) => ({ id, label: id })),
      keepThinkingReset: input.keepThinkingReset,
    },
  });
  expect(options.map(({ value }) => value)).toEqual(input.expected);
});
