import fsSync from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { createOpenClawAgentHarness } from "../agents/harness/builtin-openclaw.js";
import type * as RuntimePluginLoadPlan from "../agents/harness/runtime-plugin-load-plan.js";
import type { SessionEntry } from "../config/sessions.js";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { resolveSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { DoctorSessionRouteStateOwner } from "../plugins/doctor-session-route-state-owner-types.js";
import type * as PluginLoader from "../plugins/loader.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import {
  createPluginSessionStateDoctorScanner,
  runPluginSessionStateDoctorRepairs,
} from "./doctor-session-state-providers.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-session-route-sqlite-");

const owners = [
  ["codex", "Codex", ["codex", "codex-cli", "openai-codex"], ["codex", "codex-cli"], ["codex-cli"]],
  ["openai", "OpenAI", ["openai"], undefined, undefined],
  ["anthropic", "Anthropic", ["anthropic", "claude-cli"], ["claude-cli"], ["claude-cli"]],
] as const;
const routeOwners = owners.map(([id, label, providerIds, runtimeIds, cliSessionKeys]) => ({
  id,
  label,
  providerIds,
  runtimeIds,
  cliSessionKeys,
  authProfilePrefixes: providerIds.map((provider) => `${provider}:`),
}));
const codexOwner = routeOwners[0]!;
const anthropicOwner = routeOwners[2]!;
const ownerState = vi.hoisted(() => ({ owners: [] as DoctorSessionRouteStateOwner[] }));
const runtimeState = vi.hoisted(() => ({
  registered: true,
  supported: true,
  cliBackends: [] as Array<{ id: string; modelProvider: string }>,
}));

vi.mock("../agents/harness/runtime-plugin-load-plan.js", async () => ({
  ...(await vi.importActual<typeof RuntimePluginLoadPlan>(
    "../agents/harness/runtime-plugin-load-plan.js",
  )),
  resolveAgentRuntimePluginLoadPlan: ({ config }: { config: OpenClawConfig }) => ({
    config,
    pluginIds: ["codex", "anthropic", "google"],
  }),
}));

vi.mock("../plugins/loader.js", async () => ({
  ...(await vi.importActual<typeof PluginLoader>("../plugins/loader.js")),
  acquirePluginRegistryForInspection: async () => {
    const registry = createEmptyPluginRegistry();
    if (runtimeState.registered) {
      registry.agentHarnesses.push({
        pluginId: "codex",
        source: "test",
        harness: {
          ...createOpenClawAgentHarness(),
          id: "codex",
          supports: () => ({ supported: runtimeState.supported }),
        },
      });
    }
    for (const backend of runtimeState.cliBackends) {
      registry.cliBackends.push({
        pluginId: backend.modelProvider,
        source: "test",
        backend: { ...backend, config: { command: backend.id } },
      });
    }
    return { registry, release: async () => {} };
  },
}));

async function runDoctor(params: {
  agentId?: string;
  cfg?: OpenClawConfig;
  store: Record<string, SessionEntry>;
  sqliteAgentId?: string;
}) {
  const storePath = path.join(sessionDirs.make(), "sessions.json");
  const agentId = params.sqliteAgentId;
  const scope = { agentId, defaultAgentId: agentId, storePath };
  if (agentId) {
    for (const [sessionKey, row] of Object.entries(params.store)) {
      await upsertSessionEntryCore({ ...scope, sessionKey }, row);
    }
  } else {
    fsSync.writeFileSync(storePath, JSON.stringify(params.store));
  }
  const store = agentId
    ? {
        kind: "sqlite" as const,
        agentId,
        path: resolveSqliteTargetFromSessionStorePath(storePath, scope).path,
      }
    : { kind: "legacy" as const, path: storePath };
  const warnings: string[] = [];
  const changes: string[] = [];
  const confirmRuntimeRepair = vi.fn(async () => true);
  const scanner = createPluginSessionStateDoctorScanner({
    agentId: params.agentId,
    cfg: params.cfg ?? {},
    env: {},
    owners: ownerState.owners,
  });
  Object.entries(params.store).forEach(([key, row]) => scanner.scanEntry(key, row));
  await runPluginSessionStateDoctorRepairs({
    scan: await scanner.result(),
    store,
    prompter: { confirmRuntimeRepair },
    warnings,
    changes,
  });
  return {
    store: agentId
      ? Object.fromEntries(
          Object.keys(params.store).map((sessionKey): [string, SessionEntry | undefined] => [
            sessionKey,
            loadSessionEntryReadOnly({ agentId, sessionKey, storePath: store.path }),
          ]),
        )
      : (JSON.parse(fsSync.readFileSync(store.path, "utf8")) as Record<string, SessionEntry>),
    legacyStorePath: storePath,
    warnings,
    changes,
    confirmRuntimeRepair,
  };
}

function entry(patch: Record<string, unknown>): SessionEntry {
  return { sessionId: "session-1", updatedAt: 1, ...patch } as SessionEntry;
}

function modelConfig(primary: string, fallbacks?: string[]): OpenClawConfig {
  return { agents: { defaults: { model: { primary, ...(fallbacks ? { fallbacks } : {}) } } } };
}

function codexEntry(patch: Record<string, unknown>) {
  return entry({
    providerOverride: "openai-codex",
    modelOverride: "gpt-5.4",
    modelOverrideSource: "auto",
    modelProvider: "openai-codex",
    model: "gpt-5.4",
    agentHarnessId: "codex",
    ...patch,
  });
}

async function runEntry(row: SessionEntry, cfg = modelConfig("github-copilot/gpt-5-mini")) {
  const key = "agent:main:telegram:direct:2";
  const result = await runDoctor({ cfg, store: { [key]: row } });
  return { ...result, key, row: result.store[key] };
}

beforeEach(() => {
  ownerState.owners = routeOwners.slice(0, 2);
  Object.assign(runtimeState, { registered: true, supported: true, cliBackends: [] });
});

it("skips unrelated recovery metadata and valid locked harness rows", async () => {
  const store = {
    "agent:main:subagent:wedged-child": entry({
      abortedLastRun: true,
      subagentRecovery: { wedgedReason: "blocked" },
    }),
    "agent:main:ordinary-locked": entry({
      modelSelectionLocked: true,
      agentHarnessId: "codex",
      modelProvider: "openai",
      model: "gpt-5.5",
      providerOverride: "openai",
      modelOverride: "gpt-5.5",
      modelOverrideSource: "auto",
      cliSessionBindings: { "codex-cli": { sessionId: "native-codex-session" } },
    }),
  };

  const result = await runDoctor({ store });

  expect(result.store).toEqual(store);
  expect(result).toMatchObject({ warnings: [], changes: [] });
  expect(result.confirmRuntimeRepair).not.toHaveBeenCalled();
});

it("clears conversation state without leaving a migration source", async () => {
  ownerState.owners = [anthropicOwner];
  const result = await runEntry(
    entry({
      cliSessionBindings: { "claude-cli": { sessionId: "Canonical-ID" } },
      cliSessionIds: { "claude-cli": "Map-ID" },
      claudeCliSessionId: "Obsolete-ID",
    }),
    modelConfig("openai/gpt-5.5"),
  );

  expect(result.row?.sessionId).toBe("session-1");
  expect([
    result.row?.claudeCliSessionId,
    result.row?.cliSessionBindings?.["claude-cli"],
    result.row?.cliSessionIds?.["claude-cli"],
  ]).toEqual([undefined, undefined, undefined]);
  expect(result.changes.join("\n")).toContain("Cleared stale Anthropic session routing state");
});

it("uses the inspected agent route for a store-local global session", async () => {
  const store = {
    global: entry({
      model: "gpt-5.4",
      modelProvider: "openai-codex",
      providerOverride: "openai-codex",
    }),
  };
  const cfg = {
    agents: {
      entries: {
        main: { model: "github-copilot/gpt-5.4-mini" },
        ops: { model: "openai/gpt-5.4" },
      },
    },
    models: {
      providers: {
        openai: {
          agentRuntime: { id: "codex-cli" },
          baseUrl: "https://api.openai.com/v1",
          models: [],
        },
      },
    },
    session: { scope: "global" },
  } satisfies OpenClawConfig;

  const result = await runDoctor({ agentId: "ops", cfg, store });

  expect(result.store).toEqual(store);
  expect(result.confirmRuntimeRepair).not.toHaveBeenCalled();
});

it("clears stale automatic owner state through the doctor repair boundary", async () => {
  const result = await runEntry(
    codexEntry({
      modelOverrideRouteResolution: "resolved",
      contextTokens: 1_050_000,
      systemPromptReport: { source: "run" },
      authProfileOverride: "openai-codex:default",
      authProfileOverrideSource: "auto",
      cliSessionBindings: {
        "codex-cli": { sessionId: "codex-session" },
        "claude-cli": { sessionId: "claude-session" },
      },
    }),
  );

  expect(result.confirmRuntimeRepair).toHaveBeenCalledOnce();
  expect(result.warnings.join("\n")).toContain("stale Codex session routing state");
  expect(result.changes.join("\n")).toContain("Cleared stale Codex session routing state");
  for (const key of [
    "providerOverride",
    "modelOverride",
    "modelOverrideRouteResolution",
    "modelProvider",
    "agentHarnessId",
    "authProfileOverride",
  ] as const) {
    expect(result.row?.[key]).toBeUndefined();
  }
  expect(result.row?.cliSessionBindings).toEqual({
    "claude-cli": { sessionId: "claude-session" },
  });
});

it("clears a genuinely stale owner model claude-cli/team/model", async () => {
  ownerState.owners = [anthropicOwner];
  const result = await runEntry(
    entry({
      model: "claude-cli/team/model",
      contextTokens: 128_000,
      authProfileOverride: "google:chosen",
      authProfileOverrideSource: "user",
    }),
    modelConfig("google/gemini-2.5-pro"),
  );

  expect(result.confirmRuntimeRepair).toHaveBeenCalledOnce();
  expect(result.warnings.join("\n")).toContain("runtime model state");
  expect(result.changes.join("\n")).toContain("Cleared stale Anthropic session routing state");
  expect(result.row).toEqual({
    sessionId: "session-1",
    updatedAt: expect.any(Number),
    delivery: { kind: "none" },
    authProfileOverride: "google:chosen",
    authProfileOverrideSource: "user",
  });
});

it("repairs a non-default SQLite row without creating a legacy store", async () => {
  const sessionKey = "agent:ops:telegram:direct:2";
  const cfg = modelConfig("github-copilot/gpt-5-mini");
  cfg.agents!.entries = { main: {}, ops: {} };
  const result = await runDoctor({
    sqliteAgentId: "ops",
    cfg,
    store: { [sessionKey]: codexEntry({ agentHarnessId: undefined }) },
  });
  for (const key of ["providerOverride", "modelOverride", "modelProvider"] as const) {
    expect(result.store[sessionKey]?.[key]).toBeUndefined();
  }
  expect(fsSync.existsSync(result.legacyStorePath)).toBe(false);
});

it.each([
  ["available harness", "openai", "codex", "gpt-5.4", true],
  ["uninstalled harness", "openai", "codex", "gpt-5.4", false],
  ["unsupported harness", "openai", "codex", "gpt-5.4", false],
  ["CLI", "anthropic", "claude-cli", "claude-sonnet-4-6", true],
  ["CLI", "anthropic", "claude-cli", "claude-sonnet-4-6", false],
] as const)(
  "%s preserves model %s/%s (%s), runtime available=%s",
  async (kind, provider, runtime, model, available) => {
    const cli = kind === "CLI";
    runtimeState.registered = !cli && kind !== "uninstalled harness";
    runtimeState.supported = kind !== "unsupported harness";
    const cfg = modelConfig("openai/gpt-5.4");
    if (cli) {
      ownerState.owners = [
        { id: provider, label: provider, providerIds: [provider], runtimeIds: [runtime] },
      ];
      runtimeState.cliBackends = available ? [{ id: runtime, modelProvider: provider }] : [];
    } else {
      cfg.agents!.defaults!.models = { "openai/gpt-5.4": { agentRuntime: { id: "openclaw" } } };
    }
    const modelChoice = {
      providerOverride: provider,
      modelOverride: model,
      modelOverrideSource: "user" as const,
      ...(!cli ? { archived: true } : {}),
    };
    const selected = entry({ ...modelChoice, agentRuntimeOverride: runtime });
    const result = await runEntry(selected, cfg);
    if (available) {
      expect(result.row).toEqual(selected);
      if (!cli) {
        expect(result.confirmRuntimeRepair).not.toHaveBeenCalled();
      }
    } else {
      expect(result.row).not.toHaveProperty("agentRuntimeOverride");
      expect(result.row).toMatchObject(modelChoice);
    }
  },
);

it("clears ignored legacy claude-cli residue after switching to openai-codex", async () => {
  ownerState.owners = [codexOwner, anthropicOwner];
  const result = await runEntry(
    entry({
      modelProvider: "openai-codex",
      model: "gpt-5.5",
      agentRuntimeOverride: "claude-cli",
    }),
    modelConfig("openai-codex/gpt-5.5"),
  );
  expect(result.row).not.toHaveProperty("agentRuntimeOverride");
});

it.each([
  "legacy map",
  "exact policy",
  "provider wildcard",
  "unrestricted policy",
  "without origin",
])("preserves an automatic child selection allowed by %s", async (policy) => {
  const cfg = modelConfig("openai/example-primary");
  cfg.agents!.defaults!.models = {
    "openai/example-primary": {},
    "openai/example-secondary": {},
  };
  if (policy === "exact policy") {
    cfg.agents!.defaults!.modelPolicy = { allow: ["openai/example-secondary"] };
  } else if (policy === "provider wildcard") {
    cfg.agents!.defaults!.modelPolicy = { allow: ["openai/*"] };
  } else if (policy === "unrestricted policy") {
    cfg.agents!.defaults!.modelPolicy = { allow: [] };
  }
  const selected = entry({
    providerOverride: "openai",
    modelOverride: "example-secondary",
    modelOverrideSource: "auto",
    ...(policy === "without origin"
      ? {}
      : {
          modelOverrideFallbackOriginProvider: "openai",
          modelOverrideFallbackOriginModel: "example-secondary",
        }),
  });

  const result = await runEntry(selected, cfg);

  expect(result.row).toEqual(selected);
  expect(result.warnings).toEqual([]);
  expect(result.confirmRuntimeRepair).not.toHaveBeenCalled();
});

it.each(["no policy", "default restriction", "agent restriction", "active fallback"])(
  "still repairs automatic routing with %s",
  async (policy) => {
    const cfg = modelConfig("openai/example-primary");
    if (policy !== "no policy") {
      cfg.agents!.defaults!.models = {
        "openai/example-primary": {},
        "openai/example-secondary": {},
      };
    }
    if (policy === "default restriction") {
      cfg.agents!.defaults!.modelPolicy = { allow: ["openai/example-primary"] };
    } else if (policy === "agent restriction") {
      cfg.agents!.entries = { main: { modelPolicy: { allow: ["openai/example-primary"] } } };
    }

    const result = await runEntry(
      entry({
        providerOverride: "openai",
        modelOverride: "example-secondary",
        modelOverrideSource: "auto",
        modelOverrideFallbackOriginProvider: "openai",
        modelOverrideFallbackOriginModel:
          policy === "active fallback" ? "example-primary" : "example-secondary",
      }),
      cfg,
    );

    expect(result.confirmRuntimeRepair).toHaveBeenCalledOnce();
    expect(result.warnings.join("\n")).toContain("stale OpenAI session routing state");
    for (const key of [
      "providerOverride",
      "modelOverride",
      "modelOverrideSource",
      "modelOverrideFallbackOriginProvider",
      "modelOverrideFallbackOriginModel",
    ]) {
      expect(result.row).not.toHaveProperty(key);
    }
  },
);

it.each(["user", "configured"] as const)("preserves %s owner model choices", async (choice) => {
  const selected = codexEntry({ modelOverrideSource: choice === "user" ? "user" : "auto" });
  const result = await runEntry(
    selected,
    modelConfig(
      "github-copilot/gpt-5-mini",
      choice === "configured" ? ["openai-codex/gpt-5.4"] : undefined,
    ),
  );
  if (choice === "user") {
    expect(result.store).toEqual({ [result.key]: selected });
    expect(result.warnings.join("\n")).toContain("explicit Codex model overrides");
    expect(result.confirmRuntimeRepair).not.toHaveBeenCalled();
  } else {
    expect(result.row).toMatchObject({
      providerOverride: "openai-codex",
      modelOverride: "gpt-5.4",
      modelProvider: "openai-codex",
    });
    expect(result.row?.agentHarnessId).toBeUndefined();
  }
});

it("clears stale populated-origin automatic fallback pins in sqlite while preserving auth and intentional pins", async () => {
  ownerState.owners = [
    {
      id: "openai",
      label: "OpenAI",
      providerIds: ["openai"],
      authProfilePrefixes: ["openai:"],
    },
  ];
  const cfg: OpenClawConfig = {
    ...modelConfig("openai/gpt-primary", ["openai/gpt-fallback"]),
    channels: {
      modelByChannel: {
        discord: {
          "chan-ollama": "ollama/gemma4:26b",
        },
      },
    },
  };
  const stale = entry({
    providerOverride: "openai",
    modelOverride: "gpt-fallback",
    modelOverrideSource: "auto",
    modelOverrideFallbackOriginProvider: "ollama",
    modelOverrideFallbackOriginModel: "gemma4:26b",
    fallbackNotice: {
      kind: "active",
      selectedModel: "ollama/gemma4:26b",
      activeModel: "openai/gpt-fallback",
    },
    authProfileOverride: "openai:auto-profile",
    authProfileOverrideSource: "auto",
  });
  const matching = entry({
    sessionId: "session-matching",
    providerOverride: "openai",
    modelOverride: "gpt-fallback",
    modelOverrideSource: "auto",
    modelOverrideFallbackOriginProvider: "openai",
    modelOverrideFallbackOriginModel: "gpt-primary",
  });
  const matchingChannel = entry({
    sessionId: "session-channel",
    delivery: {
      kind: "external",
      route: { channel: "discord", target: { to: "channel:chan-ollama" } },
      context: { channel: "discord", to: "channel:chan-ollama" },
      origin: { provider: "discord", to: "channel:chan-ollama" },
    },
    groupId: "chan-ollama",
    providerOverride: "openai",
    modelOverride: "gpt-fallback",
    modelOverrideSource: "auto",
    modelOverrideFallbackOriginProvider: "ollama",
    modelOverrideFallbackOriginModel: "gemma4:26b",
  });
  const locked = entry({
    sessionId: "session-locked",
    providerOverride: "openai",
    modelOverride: "gpt-locked",
    modelOverrideSource: "auto",
    modelOverrideFallbackOriginProvider: "ollama",
    modelOverrideFallbackOriginModel: "gemma4:26b",
    modelSelectionLocked: true,
  });
  const selfOrigin = entry({
    sessionId: "session-self",
    providerOverride: "openai",
    modelOverride: "gpt-fallback",
    modelOverrideSource: "auto",
    modelOverrideFallbackOriginProvider: "openai",
    modelOverrideFallbackOriginModel: "gpt-fallback",
  });
  const userPinned = entry({
    sessionId: "session-user",
    providerOverride: "openai",
    modelOverride: "gpt-fallback",
    modelOverrideSource: "user",
    modelOverrideFallbackOriginProvider: "ollama",
    modelOverrideFallbackOriginModel: "gemma4:26b",
  });
  const result = await runDoctor({
    agentId: "main",
    sqliteAgentId: "main",
    cfg,
    store: {
      "agent:main:stale": stale,
      "agent:main:matching": matching,
      "agent:main:channel": matchingChannel,
      "agent:main:locked": locked,
      "agent:main:self": selfOrigin,
      "agent:main:user": userPinned,
    },
  });

  expect(result.confirmRuntimeRepair).toHaveBeenCalledOnce();
  expect(result.warnings.join("\n")).toContain(
    "stale automatic fallback session routing state in 1 session",
  );
  expect(result.changes).toContain(
    "- Cleared stale automatic fallback session routing state for 1 session.",
  );
  const repaired = result.store["agent:main:stale"];
  for (const field of [
    "providerOverride",
    "modelOverride",
    "modelOverrideSource",
    "modelOverrideFallbackOriginProvider",
    "modelOverrideFallbackOriginModel",
    "fallbackNotice",
  ]) {
    expect(repaired).not.toHaveProperty(field);
  }
  expect(repaired).toMatchObject({
    authProfileOverride: "openai:auto-profile",
    authProfileOverrideSource: "auto",
  });
  const withoutUpdatedAt = ({ updatedAt: _updatedAt, ...rest }: SessionEntry) => rest;
  expect(result.store["agent:main:matching"]).toMatchObject(withoutUpdatedAt(matching));
  expect(result.store["agent:main:channel"]).toMatchObject(withoutUpdatedAt(matchingChannel));
  expect(result.store["agent:main:locked"]).toMatchObject(withoutUpdatedAt(locked));
  expect(result.store["agent:main:self"]).toMatchObject(withoutUpdatedAt(selfOrigin));
  expect(result.store["agent:main:user"]).toMatchObject(withoutUpdatedAt(userPinned));
});

it("clears stale populated-origin automatic fallback pins even without plugin owners", async () => {
  ownerState.owners = [];
  const result = await runEntry(
    entry({
      providerOverride: "ollama",
      modelOverride: "qwen3:8b",
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: "ollama",
      modelOverrideFallbackOriginModel: "gemma4:26b",
    }),
    modelConfig("openai/gpt-primary"),
  );

  expect(result.changes).toContain(
    "- Cleared stale automatic fallback session routing state for 1 session.",
  );
  expect(result.row?.modelOverride).toBeUndefined();
  expect(result.row?.modelOverrideFallbackOriginProvider).toBeUndefined();
});

it("repairs source-less stale fallback pins, preserves channel auth and matching channel origins, and skips locked automatic pins", async () => {
  ownerState.owners = [
    {
      id: "openai",
      label: "OpenAI",
      providerIds: ["openai"],
      authProfilePrefixes: ["openai:"],
    },
    anthropicOwner,
  ];
  const cfg = modelConfig("anthropic/claude-sonnet-4-6");
  cfg.agents!.defaults!.models = {
    "anthropic/claude-sonnet-4-6": { agentRuntime: { id: "claude-cli" } },
    "anthropic/claude-opus-4-6": { agentRuntime: { id: "openclaw" } },
  };
  cfg.channels = {
    modelByChannel: {
      discord: {
        "chan-openai": "openai/gpt-5",
        "chan-ollama": "ollama/gemma4:26b",
        "chan-anthropic": "anthropic/claude-opus-4-6",
      },
    },
  };
  const sourcelessStale = entry({
    sessionId: "session-sourceless",
    providerOverride: "openai",
    modelOverride: "gpt-fallback",
    modelOverrideFallbackOriginProvider: "ollama",
    modelOverrideFallbackOriginModel: "gemma4:26b",
    fallbackNotice: {
      kind: "active",
      selectedModel: "ollama/gemma4:26b",
      activeModel: "openai/gpt-fallback",
    },
    authProfileOverride: "openai:user-pin",
    authProfileOverrideSource: "user",
  });
  const sourcelessChannelOpenAiAutoAuth = entry({
    sessionId: "session-channel-openai-auth",
    channel: "discord",
    groupId: "chan-openai",
    providerOverride: "openai",
    modelOverride: "gpt-fallback",
    modelOverrideFallbackOriginProvider: "ollama",
    modelOverrideFallbackOriginModel: "gemma4:26b",
    authProfileOverride: "openai:work",
    authProfileOverrideSource: "auto",
    authProfileOverrideCompactionCount: 2,
  });
  const sourcelessChannelOllamaMatching = entry({
    sessionId: "session-channel-ollama-matching",
    channel: "discord",
    groupId: "chan-ollama",
    providerOverride: "openai",
    modelOverride: "gpt-fallback",
    modelOverrideFallbackOriginProvider: "ollama",
    modelOverrideFallbackOriginModel: "gemma4:26b",
    authProfileOverride: "openai:stale",
    authProfileOverrideSource: "auto",
    authProfileOverrideCompactionCount: 1,
  });
  const markedAutoChannelOllamaMatching = entry({
    sessionId: "session-channel-ollama-marked-auto",
    channel: "discord",
    groupId: "chan-ollama",
    providerOverride: "anthropic",
    modelOverride: "claude-haiku-4-5",
    modelOverrideSource: "auto",
    modelOverrideFallbackOriginProvider: "ollama",
    modelOverrideFallbackOriginModel: "gemma4:26b",
    agentRuntimeOverride: "claude-cli",
  });
  const sourcelessAnthropicStaleRuntime = entry({
    sessionId: "session-channel-anthropic-stale-runtime",
    channel: "discord",
    groupId: "chan-anthropic",
    providerOverride: "anthropic",
    modelOverride: "claude-sonnet-4-6",
    modelOverrideFallbackOriginProvider: "ollama",
    modelOverrideFallbackOriginModel: "gemma4:26b",
    agentRuntimeOverride: "claude-cli",
    authProfileOverride: "anthropic:work",
    authProfileOverrideSource: "auto",
    authProfileOverrideCompactionCount: 3,
  });
  const sourcelessAnthropicUserRuntime = entry({
    sessionId: "session-channel-anthropic-user-runtime",
    channel: "discord",
    groupId: "chan-anthropic",
    providerOverride: "anthropic",
    modelOverride: "claude-sonnet-4-6",
    modelOverrideFallbackOriginProvider: "ollama",
    modelOverrideFallbackOriginModel: "gemma4:26b",
    agentRuntimeOverride: "claude-cli",
    agentRuntimeOverrideSource: "user",
    authProfileOverride: "anthropic:work",
    authProfileOverrideSource: "auto",
  });
  const lockedAuto = entry({
    sessionId: "session-locked-auto",
    providerOverride: "openai",
    modelOverride: "gpt-fallback",
    modelOverrideSource: "auto",
    modelOverrideFallbackOriginProvider: "ollama",
    modelOverrideFallbackOriginModel: "gemma4:26b",
    modelSelectionLocked: true,
  });
  const result = await runDoctor({
    agentId: "main",
    sqliteAgentId: "main",
    cfg,
    store: {
      "agent:main:sourceless": sourcelessStale,
      "agent:main:channel-openai-auth": sourcelessChannelOpenAiAutoAuth,
      "agent:main:channel-ollama-matching": sourcelessChannelOllamaMatching,
      "agent:main:channel-ollama-marked-auto": markedAutoChannelOllamaMatching,
      "agent:main:channel-anthropic-stale-runtime": sourcelessAnthropicStaleRuntime,
      "agent:main:channel-anthropic-user-runtime": sourcelessAnthropicUserRuntime,
      "agent:main:locked-auto": lockedAuto,
    },
  });

  expect(result.warnings.join("\n")).not.toContain("Found explicit OpenAI model overrides");
  expect(result.warnings.join("\n")).not.toContain("agent:main:locked-auto");
  expect(result.changes).toContain(
    "- Cleared stale automatic fallback session routing state for 4 sessions.",
  );
  expect(result.changes).toContain("- Cleared stale OpenAI session routing state for 1 session.");
  expect(result.changes).toContain(
    "- Cleared stale Anthropic session routing state for 2 sessions.",
  );
  for (const key of [
    "agent:main:sourceless",
    "agent:main:channel-openai-auth",
    "agent:main:channel-anthropic-stale-runtime",
    "agent:main:channel-anthropic-user-runtime",
  ] as const) {
    for (const field of [
      "providerOverride",
      "modelOverride",
      "modelOverrideFallbackOriginProvider",
      "modelOverrideFallbackOriginModel",
      "fallbackNotice",
    ]) {
      expect(result.store[key]).not.toHaveProperty(field);
    }
  }
  expect(result.store["agent:main:sourceless"]).toMatchObject({
    authProfileOverride: "openai:user-pin",
    authProfileOverrideSource: "user",
  });
  expect(result.store["agent:main:channel-openai-auth"]).toMatchObject({
    authProfileOverride: "openai:work",
    authProfileOverrideSource: "auto",
    authProfileOverrideCompactionCount: 2,
  });
  const repairedSourcelessMatching = result.store["agent:main:channel-ollama-matching"];
  expect(repairedSourcelessMatching).toMatchObject({
    providerOverride: "openai",
    modelOverride: "gpt-fallback",
    modelOverrideFallbackOriginProvider: "ollama",
    modelOverrideFallbackOriginModel: "gemma4:26b",
  });
  expect(repairedSourcelessMatching).not.toHaveProperty("authProfileOverride");
  expect(repairedSourcelessMatching).not.toHaveProperty("authProfileOverrideSource");
  expect(repairedSourcelessMatching).not.toHaveProperty("authProfileOverrideCompactionCount");
  const repairedMarkedMatching = result.store["agent:main:channel-ollama-marked-auto"];
  expect(repairedMarkedMatching).toMatchObject({
    providerOverride: "anthropic",
    modelOverride: "claude-haiku-4-5",
    modelOverrideSource: "auto",
    modelOverrideFallbackOriginProvider: "ollama",
    modelOverrideFallbackOriginModel: "gemma4:26b",
  });
  expect(repairedMarkedMatching).not.toHaveProperty("agentRuntimeOverride");
  expect(repairedMarkedMatching).not.toHaveProperty("agentRuntimeOverrideSource");
  const repairedStaleRuntime = result.store["agent:main:channel-anthropic-stale-runtime"];
  expect(repairedStaleRuntime).not.toHaveProperty("agentRuntimeOverride");
  expect(repairedStaleRuntime).not.toHaveProperty("agentRuntimeOverrideSource");
  expect(repairedStaleRuntime).toMatchObject({
    authProfileOverride: "anthropic:work",
    authProfileOverrideSource: "auto",
    authProfileOverrideCompactionCount: 3,
  });
  expect(result.store["agent:main:channel-anthropic-user-runtime"]).toMatchObject({
    agentRuntimeOverride: "claude-cli",
    agentRuntimeOverrideSource: "user",
    authProfileOverride: "anthropic:work",
    authProfileOverrideSource: "auto",
  });
  const { updatedAt: _omitLocked, ...expectedLocked } = lockedAuto;
  expect(result.store["agent:main:locked-auto"]).toMatchObject(expectedLocked);

  const repairedStore = Object.fromEntries(
    Object.entries(result.store).filter((pair): pair is [string, SessionEntry] => pair[1] != null),
  );
  const secondPass = await runDoctor({
    agentId: "main",
    sqliteAgentId: "main",
    cfg,
    store: repairedStore,
  });
  expect(secondPass.changes).toEqual([]);
  expect(secondPass.warnings.join("\n")).not.toContain("Found stale");
});
