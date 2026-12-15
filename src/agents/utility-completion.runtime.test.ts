import { beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { FailoverError } from "./failover-error.js";
import { createModelRuntimeChoiceOwnerFixture } from "./model-runtime-choice.test-support.js";
import { prepareOperatorModelPolicy } from "./operator-model-policy.js";
import { bindPreparedModelRuntimeAuth } from "./prepared-model-runtime-auth.js";
import "./model-fallback-runner.js";
import * as preparedRuntime from "./prepared-model-runtime.js";
import {
  hasAvailableUtilityCompletionAuth,
  prepareUtilityCompletionForAgent,
  resolveUtilityCompletionRuntimeForAgent,
  runUtilityCompletion,
  type UtilityCompletionRuntimeParams,
} from "./utility-completion.js";

type Defaults = NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>;
function config(defaults: Defaults, models?: OpenClawConfig["models"]): OpenClawConfig {
  return { agents: { defaults }, ...(models ? { models } : {}) };
}

function prepared(runtimeId?: string): UtilityCompletionRuntimeParams {
  const pluginRegistry = createEmptyPluginRegistry();
  pluginRegistry.cliBackends.push({
    pluginId: "anthropic",
    source: "runtime",
    backend: {
      id: "claude-cli",
      modelProvider: "anthropic",
      config: { command: "claude" },
    },
  });
  return {
    cfg: config(
      {
        model: { primary: "anthropic/claude-opus-4-6" },
        utilityModel: "anthropic/claude-haiku-4-5",
        ...(runtimeId
          ? { models: { "anthropic/claude-haiku-4-5": { agentRuntime: { id: runtimeId } } } }
          : {}),
      },
      {
        providers: {
          anthropic: {
            api: "anthropic-messages",
            baseUrl: "https://api.anthropic.com",
            apiKey: "synthetic-key",
            models: [],
          },
        },
      },
    ),
    agentId: "main",
    pluginRegistry,
    metadataSnapshot: createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "anthropic",
          providers: ["anthropic"],
          cliBackends: ["claude-cli"],
          providerAuthAliases: { "claude-cli": "anthropic" },
        },
      ],
    }),
    preparedAuthStore: { version: 1, profiles: {} },
    preparedRuntimeAuthModes: { "claude-cli": "oauth" },
    snapshot: {
      entries: [{ provider: "anthropic", id: "claude-haiku-4-5", name: "Haiku" }],
      routeVariants: [],
    },
  };
}

function runtimeLease(
  snapshot: ReturnType<typeof createModelRuntimeChoiceOwnerFixture>,
  release = async () => {},
) {
  return {
    snapshot,
    pluginGeneration: {
      remoteCatalog: null,
      pluginMetadataSnapshot: snapshot.metadataSnapshot,
      inlineProviderModels: [],
      configuredCatalogEntries: [],
      pluginRegistry: snapshot.pluginRegistry,
    },
    run: <T>(run: () => T): T => run(),
    [Symbol.asyncDispose]: release,
  };
}

it.each(["missing", "api", "fallback", "native", "cooldown"] as const)(
  "preflights utility credentials from the published Gateway facts: %s",
  async (credential) => {
    const params = prepared(credential === "native" ? "claude-cli" : undefined);
    if (credential !== "api") {
      params.cfg.models = undefined;
    }
    if (credential === "api" || credential === "fallback") {
      params.cfg.agents!.defaults!.utilityModel = {
        primary: "anthropic/claude-haiku-4-5",
        fallbacks: ["fixture/backup"],
      };
      params.snapshot.entries.push({ provider: "fixture", id: "backup", name: "Backup" });
    }
    if (credential === "fallback") {
      params.cfg.models = {
        providers: {
          fixture: {
            baseUrl: "https://example.com/v1",
            api: "openai-completions",
            apiKey: "synthetic-key",
            models: [],
          },
        },
      };
    }
    const snapshot = createModelRuntimeChoiceOwnerFixture(params.cfg, () => true, {
      authModes: credential === "native" ? params.preparedRuntimeAuthModes : {},
      pluginRegistry: params.pluginRegistry,
      metadataSnapshot: params.metadataSnapshot,
      modelCatalog: params.snapshot,
    });
    const store: AuthProfileStore = { version: 1, profiles: {} };
    if (credential === "cooldown") {
      store.profiles["anthropic:default"] = {
        type: "api_key",
        provider: "anthropic",
        key: "synthetic-key",
      };
      store.usageStats = { "anthropic:default": { cooldownUntil: Date.now() + 60_000 } };
    }
    bindPreparedModelRuntimeAuth(snapshot, { store });
    const release = vi.fn(async () => {});
    using acquire = vi.spyOn(preparedRuntime, "acquirePreparedModelRuntimeSnapshot");
    acquire.mockResolvedValue(runtimeLease(snapshot, release));
    await withEnvAsync(
      { ANTHROPIC_API_KEY: undefined, ANTHROPIC_OAUTH_TOKEN: undefined },
      async () => {
        const model = await prepareUtilityCompletionForAgent({
          cfg: params.cfg,
          agentId: "main",
          useUtilityModel: true,
        });
        if (credential === "cooldown") {
          await expect(
            resolveUtilityCompletionRuntimeForAgent({ ...params, preparedAuthStore: store }),
          ).resolves.toBeUndefined();
        }
        const expected = credential === "cooldown" ? undefined : credential !== "missing";
        expect(await hasAvailableUtilityCompletionAuth(model)).toBe(expected);
        expect(release).toHaveBeenCalledOnce();
        if (credential === "api" || credential === "fallback") {
          const policy = prepareOperatorModelPolicy({
            cfg: params.cfg,
            policy: { allow: ["fixture/backup"] },
            manifestPlugins: [],
          });
          expect(await hasAvailableUtilityCompletionAuth(model, policy)).toBe(
            credential === "fallback",
          );
        }
      },
    );
  },
);

it("keeps utility auth available when the catalog contains another provider's transport", async () => {
  const cfg = config({
    model: { primary: "openai/gpt-4.1-mini" },
    utilityModel: "openai/gpt-4.1-mini",
  });
  const target = {
    provider: "openai",
    id: "gpt-4.1-mini",
    name: "Utility model",
    api: "openai-responses" as const,
    baseUrl: "https://api.openai.com/v1",
  };
  const unrelated = {
    provider: "anthropic",
    id: "claude-haiku-4-5",
    name: "Unrelated model",
    api: "anthropic-messages" as const,
    baseUrl: "https://api.anthropic.com",
  };
  using acquire = vi.spyOn(preparedRuntime, "acquirePreparedModelRuntimeSnapshot");
  await withEnvAsync(
    { CODEX_API_KEY: undefined, OPENAI_API_KEY: "synthetic-api-key" },
    async () => {
      const model = await prepareUtilityCompletionForAgent({
        cfg,
        agentId: "main",
        useUtilityModel: true,
      });
      for (const entries of [[target], [target, unrelated]]) {
        const snapshot = createModelRuntimeChoiceOwnerFixture(cfg, () => true, {
          pluginRegistry: createEmptyPluginRegistry(),
          metadataSnapshot: createPluginMetadataSnapshotFixture(),
          modelCatalog: { entries, routeVariants: entries },
        });
        bindPreparedModelRuntimeAuth(snapshot, { store: { version: 1, profiles: {} } });
        acquire.mockResolvedValue(runtimeLease(snapshot));
        expect(await hasAvailableUtilityCompletionAuth(model)).toBe(true);
      }
    },
  );
});

it.each([
  ["claude-cli", { id: "claude-cli", kind: "cli", label: "Claude CLI" }],
  [undefined, { id: "openclaw", kind: "api", label: "OpenClaw Default" }],
] as const)("reports the selected owner for pin %s", async (pin, expected) => {
  await expect(resolveUtilityCompletionRuntimeForAgent(prepared(pin))).resolves.toEqual(expected);
});

it.each([true, false])(
  "reports a plugin harness only when it supports isolated completions (%s)",
  async (isolated) => {
    const params = prepared("route-test");
    params.pluginRegistry!.agentHarnesses.push({
      pluginId: "route-test",
      source: "runtime",
      harness: {
        id: "route-test",
        label: "Route Test",
        supports: () => ({ supported: true }),
        runAttempt: vi.fn(),
        ...(isolated ? { runIsolatedCompletionV2: vi.fn() } : {}),
      },
    });
    await expect(resolveUtilityCompletionRuntimeForAgent(params)).resolves.toEqual(
      isolated ? { id: "route-test", kind: "harness", label: "Route Test" } : undefined,
    );
  },
);

it.each(["missing credentials", "retired owner"])("omits a route with %s", async (reason) => {
  const params = prepared();
  if (reason === "missing credentials") {
    params.cfg.models = undefined;
  } else {
    params.isCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  }
  await withEnvAsync(
    { ANTHROPIC_API_KEY: undefined, ANTHROPIC_OAUTH_TOKEN: undefined },
    async () => {
      await expect(resolveUtilityCompletionRuntimeForAgent(params)).resolves.toBeUndefined();
    },
  );
});

const complete = vi.fn();
const cfg = config({
  model: { primary: "main/large", fallbacks: ["main/expensive"] },
  utilityModel: { primary: "local/small@local:utility", fallbacks: ["backup", "other/last"] },
  models: { "other/backup": { alias: "backup" } },
});
const answer = {
  text: "Generated utility answer",
  provider: "other",
  model: "backup",
  owner: { kind: "harness", id: "openclaw" },
};
type Request = Parameters<typeof runUtilityCompletion>[0];
const request = async (overrides: Partial<Request>): Promise<Request> => ({
  ...(await prepareUtilityCompletionForAgent({
    cfg,
    agentId: "main",
    useUtilityModel: "required",
  })),
  prompt: "Synthetic task",
  systemPrompt: "Return a short result.",
  timeoutMs: 1000,
  ...overrides,
});
const run = async (overrides: Partial<Request> = {}) =>
  runUtilityCompletion(await request(overrides), complete);
const failThenAnswer = (reason: "timeout" | "rate_limit" | "model_not_found" = "timeout") => {
  complete
    .mockRejectedValueOnce(
      reason === "model_not_found"
        ? Object.assign(new Error("Codex app-server model not found: small"), {
            code: "model_not_found",
          })
        : new FailoverError("Provider unavailable", { reason }),
    )
    .mockResolvedValue(answer);
};
beforeEach(() => {
  complete.mockReset();
});

it.each(["timeout", "model_not_found"] as const)(
  "recovers from %s with independent utility fallbacks and credentials",
  async (reason) => {
    failThenAnswer(reason);
    await expect(run()).resolves.toEqual(answer);
    expect(
      complete.mock.calls.map(([call]) => [call.provider, call.model, call.authProfileId]),
    ).toEqual([
      ["local", "small", "local:utility"],
      ["other", "backup", undefined],
    ]);
  },
);

it("preserves operator model restrictions for utility fallbacks", async () => {
  failThenAnswer("rate_limit");
  const authority = createTestOperatorAuthority({
    profileId: "fixture",
    scopes: ["operator.write"],
    modelPolicy: prepareOperatorModelPolicy({
      cfg,
      policy: { allow: ["local/*", "other/*"], deny: ["other/backup"] },
      manifestPlugins: [],
    }),
  });
  await run({ operatorAuthority: authority });
  expect(complete.mock.calls.map(([call]) => `${call.provider}/${call.model}`)).toEqual([
    "local/small",
    "other/last",
  ]);
});

it("reads current fallbacks when reusing a prepared primary and retains its credential owner", async () => {
  failThenAnswer();
  await run({
    config: config({
      ...cfg.agents?.defaults,
      utilityModel: { primary: "local/small@local:utility", fallbacks: ["local/backup"] },
    }),
  });
  expect(complete.mock.calls.map(([call]) => [call.model, call.authProfileId])).toEqual([
    ["small", "local:utility"],
    ["backup", "local:utility"],
  ]);
});

it.each(["denied", "failed"] as const)(
  "uses the configured fallback account rather than the session account after a %s primary",
  async (primary) => {
    const configWithPin = config({
      ...cfg.agents?.defaults,
      utilityModel: { fallbacks: ["local/backup@billing"] },
    });
    const operatorAuthority = createTestOperatorAuthority({
      profileId: "fixture",
      scopes: ["operator.write"],
      modelPolicy: prepareOperatorModelPolicy({
        cfg: configWithPin,
        policy: { allow: primary === "denied" ? ["local/backup"] : ["local/*"] },
        manifestPlugins: [],
      }),
    });
    if (primary === "failed") {
      failThenAnswer();
    } else {
      complete.mockResolvedValue(answer);
    }
    await run({ config: configWithPin, authProfileId: "session", operatorAuthority });
    expect(
      complete.mock.calls.map(([call]) => [call.provider, call.model, call.authProfileId]),
    ).toEqual([
      ...(primary === "failed" ? [["local", "small", "session"]] : []),
      ["local", "backup", "billing"],
    ]);
  },
);

it("honors cancellation before another utility candidate", async () => {
  const controller = new AbortController();
  complete.mockImplementationOnce(() => {
    controller.abort(new Error("Caller cancelled"));
    throw new FailoverError("Connection refused", { reason: "timeout" });
  });
  await expect(run({ abortSignal: controller.signal })).rejects.toThrow();
  expect(complete).toHaveBeenCalledOnce();
});

it("stops utility fallbacks when the caller's currency guard cancels the attempt", async () => {
  const cancelled = Object.assign(new Error("Activity recap lifecycle or utility model changed"), {
    name: "AbortError",
  });
  complete.mockImplementation(async (call) => {
    call.assertCurrent?.();
    return answer;
  });
  const caller = new AbortController();
  const assertCurrent = () => {
    throw cancelled;
  };
  await expect(run({ abortSignal: caller.signal, assertCurrent })).rejects.toBe(cancelled);
  expect(complete.mock.calls.map(([call]) => `${call.provider}/${call.model}`)).toEqual([
    "local/small",
  ]);
});

it("keeps utility fallbacks for model failures while the caller is current", async () => {
  failThenAnswer();
  await expect(run({ assertCurrent: () => undefined })).resolves.toEqual(answer);
  expect(complete).toHaveBeenCalledTimes(2);
});
