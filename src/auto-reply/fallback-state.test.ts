import { afterEach, expect, it } from "vitest";
import { testing as cliBackendsTesting } from "../agents/cli-backends.test-support.js";
import {
  resolveActiveFallbackState,
  type FallbackNoticeState,
} from "../status/fallback-notice-state.js";
import {
  buildFallbackClearedNotice,
  buildFallbackNotice,
  resolveFallbackTransition,
} from "./fallback-state.js";

const attempt = {
  provider: "primary",
  model: "a",
  error: "cooldown",
  reason: "rate_limit" as const,
};
function notice(
  selectedModel = "primary/a",
  activeModel = "fallback/b",
  reason = "rate limit",
): FallbackNoticeState {
  return { fallbackNotice: { kind: "active", selectedModel, activeModel, reason } };
}
const cleared = { selectedModel: undefined, activeModel: undefined, reason: undefined };
function pair(
  selectedProvider: string,
  selectedModel: string,
  activeProvider = selectedProvider,
  activeModel = selectedModel,
) {
  return { selectedProvider, selectedModel, activeProvider, activeModel };
}
function activeState(
  selectedModelRef: string,
  activeModelRef: string,
  state?: FallbackNoticeState,
) {
  return resolveActiveFallbackState({ selectedModelRef, activeModelRef, state, config: {} });
}
function transition(overrides: Partial<Parameters<typeof resolveFallbackTransition>[0]>) {
  return resolveFallbackTransition({
    ...pair("primary", "a", "fallback", "b"),
    attempts: [attempt],
    ...overrides,
  });
}
afterEach(() => cliBackendsTesting.resetDepsForTest());

it.each([
  [notice(), true],
  [undefined, false],
  [notice("other/model"), false],
  [notice(undefined, "other/model"), false],
] as const)("uses only matching persisted fallback state: %j", (state, active) => {
  expect(activeState("primary/a", "fallback/b", state)).toEqual({
    active,
    reason: active ? "rate limit" : undefined,
  });
});

it("preserves provider-local prefixes through activation, repetition and recovery", () => {
  const refs = {
    ...pair("custom", "custom/model", "custom", "model"),
    attempts: [{ ...attempt, provider: "custom", model: "custom/model" }],
  };
  const active = transition(refs);
  expect(active).toMatchObject({
    fallbackActive: true,
    fallbackTransitioned: true,
    nextState: { selectedModel: "custom/custom/model", activeModel: "custom/model" },
  });
  const state = notice(active.selectedModelRef, active.activeModelRef, active.reasonSummary);
  expect(transition({ ...refs, state })).toMatchObject({
    fallbackTransitioned: false,
    stateChanged: false,
  });
  expect(transition({ ...refs, activeModel: refs.selectedModel, state })).toMatchObject({
    fallbackCleared: true,
    nextState: cleared,
  });
  expect(buildFallbackNotice(refs)).toContain("selected custom/custom/model");
  expect(buildFallbackClearedNotice({ ...refs, previousActiveModel: active.activeModelRef })).toBe(
    "↪️ Model Fallback cleared: custom/custom/model (was custom/model)",
  );
});

it.each([
  [
    "429 Too Many Requests: Claude Max usage limit reached, try again in 6 minutes.",
    [
      expect.stringContaining("HTTP 429: Too Many Requests"),
      expect.stringContaining("Claude Max usage limit reached"),
    ],
  ],
  [
    "ThrottlingException: Too many concurrent requests",
    [expect.stringContaining("ThrottlingException"), expect.not.stringMatching(/^rate limit$/)],
  ],
  ["Unauthorized: invalid API key", ["rate limit"]],
  [`429 ${"x".repeat(68)}😀tail`, [`HTTP 429: ${"x".repeat(68)}…`]],
] as const)("formats transient details without exposing auth errors: %s", (error, expected) => {
  const { reasonSummary } = transition({ attempts: [{ ...attempt, error }] });
  for (const value of expected) {
    expect(reasonSummary).toEqual(value);
  }
});

it("identifies a closed CLI input pipe without showing subprocess output", () => {
  for (const includeErrorDetails of [false, true]) {
    expect(
      buildFallbackNotice({
        ...pair("primary", "a", "fallback", "b"),
        attempts: [
          { ...attempt, reason: "unknown", code: "cli_input_closed", error: "private diagnostic" },
        ],
        includeErrorDetails,
      }),
    ).toBe("↪️ Model Fallback: fallback/b (selected primary/a; local CLI input pipe closed)");
  }
});

it("summarizes wrapped quota errors without showing provider JSON or a misleading reset", () => {
  const attempts = [
    {
      ...attempt,
      status: 429,
      errorIsProviderDiagnostic: true as const,
      error:
        'HTTP 429: API error HTTP 429: {"error":{"message":"Monthly usage limit reached for private account"}}; Retry-After: 30 seconds',
    },
  ];
  expect(transition({ attempts }).reasonSummary).toBe("HTTP 429 · usage limit reached");
  expect(
    buildFallbackNotice({ ...pair("a", "one", "b", "two"), attempts, includeErrorDetails: false }),
  ).toBe("↪️ Model Fallback: b/two (selected a/one; rate limit)");
});

it("refreshes a changed reason without reactivating the fallback", () => {
  expect(
    transition({ attempts: [{ ...attempt, reason: "timeout" }], state: notice() }),
  ).toMatchObject({
    fallbackTransitioned: false,
    stateChanged: true,
    nextState: { reason: "timeout" },
  });
});

it.each([
  ["primary", undefined, "sign-in failed"],
  ["primary", "expired", "primary sign-in expired"],
  ["p".repeat(100), "expired", `${"p".repeat(79)}…`],
] as const)("formats sign-in failures for %s (%s)", (provider, authProfileReason, expected) => {
  const attempts = [{ ...attempt, provider, reason: "auth" as const, authProfileReason }];
  expect(transition({ attempts }).reasonSummary).toBe(expected);
  expect(
    buildFallbackNotice({
      ...pair("primary", "a", "fallback", "b"),
      attempts,
      includeErrorDetails: false,
    }),
  ).toContain(`; ${expected})`);
});

it.each([false, true])("recognizes CLI aliases with setup discovery=%s", (setup) => {
  const backend = {
    id: "claude-cli",
    modelProvider: "anthropic",
    config: { command: "claude" },
    bundleMcp: false,
  };
  cliBackendsTesting.setDepsForTest({
    resolveRuntimeCliBackends: () => (setup ? [] : [{ ...backend, pluginId: "anthropic" }]),
    resolvePluginSetupCliBackend: ({ backend: id }) =>
      id === backend.id ? { pluginId: "anthropic", backend } : undefined,
  });
  const state = notice("anthropic/claude-opus-4-7", "claude-cli/claude-opus-4-7");
  expect(
    transition({
      ...pair("anthropic", "claude-opus-4-7", "claude-cli"),
      attempts: [],
      cfg: {},
      state,
    }),
  ).toMatchObject({
    fallbackActive: false,
    fallbackCleared: false,
    stateChanged: true,
    nextState: cleared,
  });
  expect(activeState("anthropic/claude-opus-4-7", "claude-cli/claude-opus-4-7", state)).toEqual({
    active: false,
    reason: undefined,
  });
});

const selected = "arcee/trinity-large-preview";
const alias = "arcee/arcee-ai/trinity-large-preview";
const arcee = {
  ...pair("arcee", "trinity-large-preview", "arcee", "arcee-ai/trinity-large-preview"),
  attempts: [],
  cfg: {},
};
it.each([{}, notice(selected, alias, "selected model unavailable")])(
  "does not persist an Arcee wire alias as fallback: %j",
  (state) => {
    const params = { ...arcee, state };
    expect(transition(params)).toMatchObject({
      fallbackActive: false,
      fallbackTransitioned: false,
      fallbackCleared: false,
      stateChanged: "fallbackNotice" in state,
      nextState: cleared,
    });
    expect(buildFallbackNotice(params)).toBeNull();
  },
);
it.each([
  ["arcee", "arcee-ai/trinity-large-thinking"],
  ["openrouter", "arcee-ai/trinity-large-preview"],
])("retains a genuine provider/model change: %s/%s", (activeProvider, activeModel) => {
  const params = { ...arcee, activeProvider, activeModel };
  const activeModelRef = `${activeProvider}/${activeModel}`;
  expect(transition(params)).toMatchObject({
    fallbackActive: true,
    nextState: { selectedModel: selected, activeModel: activeModelRef },
  });
});

it.each(["PROVIDER_REFUSAL", "OPENAI_CYBER_POLICY_REFUSAL"])(
  "says the selected model's safety filter declined for %s instead of an unknown reason",
  (code) => {
    expect(
      buildFallbackNotice({
        ...pair("primary", "a", "fallback", "b"),
        attempts: [
          {
            provider: "primary",
            model: "a",
            error: "primary/a was refused by the provider safety filter",
            reason: "unknown",
            code,
          },
        ],
      }),
    ).toBe("↪️ Model Fallback: fallback/b (selected primary/a; provider safety filter declined)");
  },
);

it("keeps the safety filter reason on a later turn that starts on the fallback", () => {
  expect(
    buildFallbackNotice({
      ...pair("primary", "a", "fallback", "b"),
      attempts: [
        {
          provider: "primary",
          model: "a",
          error: "Trying fallback/b first after the provider safety filter declined this session",
          reason: "unknown",
          code: "MODEL_FALLBACK_SKIPPED",
        },
      ],
    }),
  ).toBe("↪️ Model Fallback: fallback/b (selected primary/a; provider safety filter declined)");
});
