import { expect, it } from "vitest";
import type { ModelAuthAvailabilityEvaluation } from "./model-auth-availability.js";
import {
  projectModelCatalogAccessPrograms,
  resolveCyberAccessProgramForProvider,
  resolveModelCatalogAccessPrograms,
} from "./model-catalog-access-programs.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";

const route = {
  api: "openai-chatgpt-responses",
  baseUrl: "https://chatgpt.com/backend-api",
  authRequirement: "subscription",
  requestTransportOverrides: "none",
} as const;
const entry = { provider: "openai", id: "synthetic-model" };
const observation = {
  modelId: entry.id,
  runtimeId: "openclaw",
  ...route,
  cyber: ["standard", "daybreak_blue"] as const,
};
const outcome = {
  provider: "openai",
  profileId: "openai:a",
  status: "ready" as const,
  modelAccessPrograms: [observation],
};
const snapshot: ModelCatalogSnapshot = {
  entries: [],
  routeVariants: [],
  providerOutcomes: [outcome],
};
const evaluation: ModelAuthAvailabilityEvaluation = {
  availability: true,
  routeResolution: null,
  selectedRoute: route,
  selectedCredential: { source: "profile", profileId: "openai:a", identityKey: "profile:a" },
};
const resolve = (changes: Partial<Parameters<typeof resolveModelCatalogAccessPrograms>[0]> = {}) =>
  resolveModelCatalogAccessPrograms({
    snapshot,
    entry,
    evaluation,
    runtimeId: "openclaw",
    isCurrent: () => true,
    ...changes,
  });

it("never reuses program entitlement across accounts, models, runtimes, routes or refreshes", () => {
  expect(resolve()).toEqual(["standard", "daybreak_blue"]);
  for (const changes of [
    { runtimeId: "codex" },
    { entry: { ...entry, id: "other" } },
    {
      evaluation: {
        ...evaluation,
        selectedCredential: {
          source: "profile" as const,
          profileId: "openai:b",
          identityKey: "profile:b",
        },
      },
    },
    {
      evaluation: {
        ...evaluation,
        selectedRoute: { ...route, baseUrl: "https://other.example/v1" },
      },
    },
    { evaluation: { ...evaluation, availability: undefined } },
    { isCurrent: () => false },
    { snapshot: { ...snapshot, refreshFailed: true } },
    { snapshot: { ...snapshot, pendingProviders: ["openai"] } },
    {
      snapshot: { ...snapshot, providerOutcomes: [{ ...outcome, status: "unavailable" as const }] },
    },
  ]) {
    expect(resolve(changes)).toBeUndefined();
  }
  expect(
    resolve({
      snapshot: {
        ...snapshot,
        providerOutcomes: [{ ...outcome, modelAccessPrograms: [{ ...observation, cyber: [] }] }],
      },
    }),
  ).toEqual([]);
});

it("ignores another provider's failed refresh but never grants on this provider's stale rows", () => {
  const failed = (failures: ModelCatalogSnapshot["refreshFailures"]) =>
    resolve({ snapshot: { ...snapshot, refreshFailed: true, refreshFailures: failures } });
  // An unrelated provider with a bad key or unreachable host leaves this account's facts intact.
  expect(failed([{ acquisition: "provider", provider: "anthropic" }])).toEqual([
    "standard",
    "daybreak_blue",
  ]);
  expect(failed([{ acquisition: "provider", provider: "OpenAI" }])).toBeUndefined();
  expect(failed([{ acquisition: "native", provider: "openai" }])).toBeUndefined();
  // A failure that names no provider could be this one.
  expect(failed([{ acquisition: "provider" }])).toBeUndefined();
});

it("uses native-owned observations only while native account ownership is current", () => {
  const nativeSnapshot = {
    ...snapshot,
    nativeProviderOutcomes: {
      codex: [
        {
          ...outcome,
          profileId: undefined,
          modelAccessPrograms: [
            { modelId: entry.id, runtimeId: "codex", cyber: ["daybreak_red"] as const },
          ],
        },
      ],
    },
  };
  const nativeEvaluation = {
    ...evaluation,
    selectedCredential: { source: "harness" as const },
    runtimeAuth: { id: "codex", source: "native" as const },
  };
  expect(
    resolve({ snapshot: nativeSnapshot, evaluation: nativeEvaluation, runtimeId: "codex" }),
  ).toEqual(["daybreak_red"]);
  expect(resolve({ snapshot: nativeSnapshot, runtimeId: "codex" })).toBeUndefined();
  expect(
    resolve({
      snapshot: nativeSnapshot,
      evaluation: { ...nativeEvaluation, runtimeAuth: undefined },
      runtimeId: "codex",
    }),
  ).toBeUndefined();
});

it.each(["openclaw", "codex"])(
  "publishes a Standard baseline without Daybreak entitlement for %s",
  (runtimeId) => {
    const params = {
      snapshot: { ...snapshot, providerOutcomes: [] },
      entry,
      evaluation,
      runtimeId,
      isCurrent: () => true,
    };
    expect(projectModelCatalogAccessPrograms({ ...params, config: {} })).toEqual({
      cyberAccessProgramDefault: "standard",
    });
    expect(
      projectModelCatalogAccessPrograms({
        ...params,
        config: {
          agents: { defaults: { params: { accessPrograms: { cyber: "daybreak_blue" } } } },
        },
      }),
    ).toEqual({ cyberAccessProgramDefault: "daybreak_blue" });
    expect(
      projectModelCatalogAccessPrograms({
        ...params,
        entry: { ...entry, provider: "other" },
        config: {},
      }),
    ).toEqual({});
    expect(
      projectModelCatalogAccessPrograms({
        ...params,
        config: { agents: { defaults: { params: { accessPrograms: {} } } } },
      }),
    ).toEqual({});
  },
);

it("keeps Standard as default and never escalates to Daybreak Red", () => {
  const project = (
    cyber: (typeof observation)["cyber"] | readonly ["daybreak_red"] | readonly [],
    config: Parameters<typeof projectModelCatalogAccessPrograms>[0]["config"] = {},
  ) =>
    projectModelCatalogAccessPrograms({
      snapshot: {
        ...snapshot,
        providerOutcomes: [{ ...outcome, modelAccessPrograms: [{ ...observation, cyber }] }],
      },
      entry,
      evaluation,
      runtimeId: "openclaw",
      isCurrent: () => true,
      config,
    }).cyberAccessProgramDefault;
  expect(project(["daybreak_red"])).toBe("standard");
  expect(project(["standard", "daybreak_blue"])).toBe("standard");
  expect(project([])).toBe("standard");
  expect(
    project(["daybreak_red"], {
      agents: { defaults: { params: { accessPrograms: { cyber: "standard" } } } },
    }),
  ).toBe("standard");
  expect(
    project(["daybreak_red"], {
      agents: { defaults: { params: { accessPrograms: { cyber: "daybreak_red" } } } },
    }),
  ).toBe("daybreak_red");
  expect(
    project(["standard", "daybreak_blue"], {
      agents: { defaults: { params: { accessPrograms: { cyber: "daybreak_red" } } } },
    }),
  ).toBe("daybreak_blue");
});

it.each([
  ["daybreak_blue", "anthropic", "standard"],
  ["daybreak_red", "claude-cli", "standard"],
  ["daybreak_blue", "OpenAI", "daybreak_blue"],
  // Codex CLI is still an OpenAI model; its runtime keeps the explicit unsupported error.
  ["daybreak_blue", "codex-cli", "daybreak_blue"],
  ["standard", "anthropic", "standard"],
  [undefined, "anthropic", undefined],
] as const)("applies saved Access %s on %s as %s", (program, provider, expected) => {
  expect(resolveCyberAccessProgramForProvider(program, provider).program).toBe(expected);
});
