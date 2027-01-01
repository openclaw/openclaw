import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  resolveMcpLoopbackPolicyTools,
  resolveMcpLoopbackScopedTools,
} from "../../gateway/mcp-http.runtime.js";
import type { CliBackendPlugin } from "../../plugins/cli-backend.types.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  createClaudeMcpCliBackend,
  testing as cliBackendsTesting,
} from "../cli-backends.test-support.js";
import {
  createPersistedCompletionHandoff,
  createCliRunnerPrepareFixture,
  createTestMcpLoopbackClientGrant,
} from "../cli-runner.test-helpers.js";
import { prepareCliRunContext } from "./prepare.js";
import {
  resetCliRunnerPrepareTestDeps,
  setCliRunnerPrepareTestDeps,
} from "./prepare.test-support.js";

vi.mock("../../plugins/hook-runner-global.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/hook-runner-global.js")>()),
  getGlobalHookRunner: vi.fn(() => null),
}));

const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
  buildAnthropicCliBackend: () => CliBackendPlugin;
}>({ pluginId: "anthropic", artifactBasename: "api.js" });

let fixture: ReturnType<typeof createCliRunnerPrepareFixture>;

beforeEach(() => {
  const nativeBackend = buildAnthropicCliBackend();
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupCliBackend: () => undefined,
    resolveRuntimeCliBackends: () => [
      {
        ...createClaudeMcpCliBackend(),
        projectNativeToolAuthority: nativeBackend.projectNativeToolAuthority,
        resolveManagedNativeTools: nativeBackend.resolveManagedNativeTools,
      },
    ],
  });
  setCliRunnerPrepareTestDeps({
    isWorkspaceBootstrapPending: async () => false,
    makeBootstrapWarn: () => () => undefined,
    resolveBootstrapContextForRun: async () => ({ bootstrapFiles: [], contextFiles: [] }),
    getActiveMcpLoopbackRuntime: () => ({
      port: 31783,
      ownerToken: "loopback-owner-token",
    }),
    mintMcpLoopbackClientGrant: vi.fn(createTestMcpLoopbackClientGrant),
    bindMcpLoopbackClientGrantAdmission: () => true,
    revokeMcpLoopbackClientGrant: () => true,
    revokeMintedMcpLoopbackClientGrant: () => true,
    resolveMcpLoopbackPolicyTools,
    resolveMcpLoopbackScopedTools,
    resolveOpenClawReferencePaths: async () => ({
      docsPath: "/opt/openclaw/docs",
      docsCandidates: ["/opt/openclaw/docs"],
      sourcePath: "/opt/openclaw",
    }),
    prepareClaudeCliSkillsPlugin: async () => ({ args: [], cleanup: async () => {} }),
    getCliLiveSessionGeneration: () => undefined,
    loadManifestModelCatalog: () => [],
  });
  fixture = createCliRunnerPrepareFixture((params) => {
    setRuntimeConfigSnapshot(params.config ?? {});
    return prepareCliRunContext({ skillsSnapshot: { prompt: "", skills: [] }, ...params });
  });
});

afterEach(async () => {
  vi.mocked(getGlobalHookRunner).mockReturnValue(null);
  await fixture.settle();
  clearRuntimeConfigSnapshot();
  resetCliRunnerPrepareTestDeps();
  cliBackendsTesting.resetDepsForTest();
});

it.each<[string, OpenClawConfig["tools"], string[], { apiKey: string }?]>([
  ["allowed", { allow: ["read", "web_search"] }, ["Agent", "WebSearch"]],
  ["outside the allowlist", { allow: ["read"] }, ["Agent"]],
  ["denied by group", { deny: ["group:web"] }, ["Agent"]],
  ["globally off", { web: { search: { enabled: false } } }, ["Agent"]],
  ["on a pinned provider", { web: { search: { provider: "brave" } } }, ["Agent"]],
  ["over an auto-detected provider", {}, ["Agent", "WebSearch"], { apiKey: "test-key" }],
  ["workspace-only", { fs: { workspaceOnly: true } }, ["WebSearch"]],
  ["workspace-only and denied", { fs: { workspaceOnly: true }, deny: ["group:web"] }, []],
  [
    "workspace-only with a pinned provider",
    { fs: { workspaceOnly: true }, web: { search: { provider: "brave" } } },
    [],
  ],
])(
  "keeps managed native WebSearch only when %s, on both turn kinds",
  async (_name, tools, kept, braveWebSearch) => {
    const { sessionTarget } = fixture.session;
    const child = "agent:main:subagent:search";
    replaceSessionEntrySync(
      { storePath: sessionTarget.storePath, sessionKey: child },
      {
        sessionId: "search-child",
        updatedAt: 1,
        spawnedBy: sessionTarget.sessionKey,
        spawnDepth: 1,
        inheritedToolPolicyVersion: 1,
        inheritedToolAllow: ["read"],
      },
    );
    const natives = [];
    for (const completion of [false, true]) {
      const context = await fixture.prepare({
        sessionKey: sessionTarget.sessionKey,
        sessionId: sessionTarget.sessionId,
        provider: "claude-cli",
        model: "opus",
        ...(completion
          ? createPersistedCompletionHandoff(child, "search-child", sessionTarget)
          : {}),
        config: {
          session: { store: sessionTarget.storePath },
          tools,
          plugins: {
            entries: {
              anthropic: { config: { managedNativeTools: { default: ["Agent", "WebSearch"] } } },
              ...(braveWebSearch
                ? { brave: { enabled: true, config: { webSearch: braveWebSearch } } }
                : {}),
            },
          },
        },
      });
      natives.push(context.params.cliToolAvailability?.native);
      await context.preparedBackend.cleanup?.();
    }
    expect(natives).toEqual([kept, kept]);
  },
);

it.each<[string, OpenClawConfig, string[]]>([
  ["by default", {}, ["WebSearch"]],
  ["with workspace-only files", { tools: { fs: { workspaceOnly: true } } }, ["WebSearch"]],
  [
    "with an agent workspace-only override",
    { agents: { entries: { main: { tools: { fs: { workspaceOnly: true } } } } } },
    ["WebSearch"],
  ],
  [
    "not after an explicit opt-out",
    { plugins: { entries: { anthropic: { config: { managedNativeTools: { default: [] } } } } } },
    [],
  ],
])("keeps native WebSearch %s", async (_name, extra, kept) => {
  const { sessionTarget } = fixture.session;
  const context = await fixture.prepare({
    sessionKey: sessionTarget.sessionKey,
    sessionId: sessionTarget.sessionId,
    provider: "claude-cli",
    model: "opus",
    config: { session: { store: sessionTarget.storePath }, ...extra },
  });
  expect(context.params.cliToolAvailability?.native).toEqual(kept);
  await context.preparedBackend.cleanup?.();
});

const googleModelKey = {
  models: { providers: { google: { baseUrl: "", apiKey: "google-model-key", models: [] } } },
} satisfies OpenClawConfig;

it.each<[string, OpenClawConfig, string[], boolean]>([
  ["a model-provider key keeps native search", googleModelKey, ["WebSearch"], false],
  [
    "a pinned provider wins",
    { ...googleModelKey, tools: { web: { search: { provider: "gemini" } } } },
    [],
    true,
  ],
  [
    "without native search the credential is auto-detected",
    {
      ...googleModelKey,
      plugins: { entries: { anthropic: { config: { managedNativeTools: { default: [] } } } } },
    },
    [],
    true,
  ],
])("unpinned search prefers the runtime's own: %s", async (_name, config, native, managed) => {
  const { sessionTarget } = fixture.session;
  const context = await fixture.prepare({
    sessionKey: sessionTarget.sessionKey,
    sessionId: sessionTarget.sessionId,
    provider: "claude-cli",
    model: "opus",
    config: { session: { store: sessionTarget.storePath }, ...config },
  });
  expect(context.params.cliToolAvailability?.native).toEqual(native);
  expect(context.params.cliToolAvailability?.openClaw.includes("web_search")).toBe(managed);
  await context.preparedBackend.cleanup?.();
});

it("a before_prompt_build web_search cap keeps native WebSearch", async () => {
  vi.mocked(getGlobalHookRunner).mockReturnValue({
    hasHooks: (name: string) => name === "before_prompt_build",
    runBeforePromptBuild: async () => ({ toolsAllow: ["web_search"] }),
  } as never);
  const { sessionTarget } = fixture.session;
  const context = await fixture.prepare({
    sessionKey: sessionTarget.sessionKey,
    sessionId: sessionTarget.sessionId,
    provider: "claude-cli",
    model: "opus",
    config: { session: { store: sessionTarget.storePath }, ...googleModelKey },
  });
  expect(context.params.cliToolAvailability?.native).toEqual(["WebSearch"]);
  await context.preparedBackend.cleanup?.();
});

it("keeps docs lookup available when workspace-only Claude keeps native WebSearch", async () => {
  const { sessionTarget } = fixture.session;
  const prompts = [];
  for (const deny of [["exec"], ["exec", "group:web"]]) {
    const context = await fixture.prepare({
      sessionKey: sessionTarget.sessionKey,
      sessionId: sessionTarget.sessionId,
      provider: "claude-cli",
      model: "opus",
      config: {
        session: { store: sessionTarget.storePath },
        tools: { fs: { workspaceOnly: true }, deny },
      },
    });
    prompts.push({
      native: context.params.cliToolAvailability?.native,
      systemPrompt: context.systemPrompt,
    });
    await context.preparedBackend.cleanup?.();
  }
  expect(prompts[0]?.native).toEqual(["WebSearch"]);
  expect(prompts[0]?.systemPrompt).toContain("Docs: https://docs.openclaw.ai");
  expect(prompts[0]?.systemPrompt).toContain("read the docs mirror first");
  expect(prompts[0]?.systemPrompt).not.toContain("docs could not be checked");
  expect(prompts[0]?.systemPrompt).not.toContain("/opt/openclaw/docs");
  expect(prompts[1]?.native).toEqual([]);
  expect(prompts[1]?.systemPrompt).toContain("say the docs could not be checked");
});

it("shows unavailable docs when a completion handoff retains refused native WebSearch", async () => {
  const { sessionTarget } = fixture.session;
  const child = "agent:main:subagent:search";
  replaceSessionEntrySync(
    { storePath: sessionTarget.storePath, sessionKey: child },
    {
      sessionId: "search-child",
      updatedAt: 1,
      spawnedBy: sessionTarget.sessionKey,
      spawnDepth: 1,
      inheritedToolPolicyVersion: 1,
      inheritedToolAllow: ["read"],
    },
  );
  const context = await fixture.prepare({
    sessionKey: sessionTarget.sessionKey,
    sessionId: sessionTarget.sessionId,
    provider: "claude-cli",
    model: "opus",
    ...createPersistedCompletionHandoff(child, "search-child", sessionTarget),
    config: {
      session: { store: sessionTarget.storePath },
      tools: { fs: { workspaceOnly: true }, deny: ["exec"] },
    },
  });
  expect(context.params.cliToolAvailability?.native).toEqual(["WebSearch"]);
  expect(context.systemPrompt).toContain("Docs: https://docs.openclaw.ai");
  expect(context.systemPrompt).toContain("say the docs could not be checked");
  expect(context.systemPrompt).not.toContain("read the docs mirror first");
  await context.preparedBackend.cleanup?.();
});

it("uses the scheduled exec target for CLI docs guidance", async () => {
  const { sessionTarget } = fixture.session;
  const prompts = [];
  for (const scheduledToolPolicy of [
    undefined,
    {
      version: 1,
      mode: "trusted",
      execTarget: { host: "gateway", ask: "always" },
    } as const,
  ]) {
    const context = await fixture.prepare({
      sessionKey: sessionTarget.sessionKey,
      sessionId: sessionTarget.sessionId,
      provider: "claude-cli",
      model: "opus",
      ...(scheduledToolPolicy ? { scheduledToolPolicy } : {}),
      config: {
        session: { store: sessionTarget.storePath },
        tools: {
          fs: { workspaceOnly: true },
          deny: ["group:web"],
          exec: { host: "auto", mode: "allowlist" },
        },
      },
    });
    prompts.push(context.systemPrompt);
    await context.preparedBackend.cleanup?.();
  }
  expect(prompts[0]).not.toContain("/opt/openclaw/docs");
  expect(prompts[0]).toContain("say the docs could not be checked");
  expect(prompts[1]).toContain("Docs: /opt/openclaw/docs");
  expect(prompts[1]).toContain("read docs first via `exec` shell commands");
});
