import "../../test-utils/prepare-compiled-subprocesses.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createClaudeCliBackends,
  testing as cliBackendsTesting,
} from "../../agents/cli-backends.test-support.js";
import * as configuredModels from "../../agents/configured-provider-model.js";
import { modelDefinition } from "../../agents/model-auth.fixtures.test-support.js";
import { createSessionStatusTool } from "../../agents/tools/session-status-tool.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { loadExactSessionEntryReadOnly } from "../../config/sessions/session-accessor.sqlite-exact-read.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveDirectStatusReplyForSession } from "../../plugin-sdk/command-status-runtime.js";
import { withPluginMetadataSnapshotScope } from "../../plugins/current-plugin-metadata-snapshot.js";
import * as pluginControlPlane from "../../plugins/plugin-control-plane-context.js";
import { resolvePluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { buildStatusReply } from "./commands-status.js";
import { buildCommandTestParams } from "./commands.test-harness.js";

let state: OpenClawTestState;

beforeEach(async () => {
  state = await createOpenClawTestState({ scenario: "minimal" });
});

afterEach(async () => {
  cliBackendsTesting.resetDepsForTest();
  await state.cleanup();
});

function config(explicitAgentPrimary = false): OpenClawConfig {
  const model = { primary: "origin/default", fallbacks: ["backup/rescue"] };
  const models = [
    ["origin", "default"],
    ["child", "chosen"],
    ["backup", "rescue"],
  ] as const;
  return {
    commands: { text: true },
    agents: {
      defaults: { model, workspace: state.workspaceDir, sandbox: { mode: "off" } },
      entries: { main: explicitAgentPrimary ? { model } : {} },
    },
    models: {
      providers: Object.fromEntries(
        models.map(([provider, id]) => [
          provider,
          {
            baseUrl: "https://status.invalid/v1",
            api: "openai-completions",
            agentRuntime: { id: "openclaw" },
            models: [modelDefinition(id, { contextWindow: 64_000 })],
          },
        ]),
      ),
    },
  };
}

it("shows the active child's inherited backups without changing saved selection", async () => {
  const cfg = config();
  setRuntimeConfigSnapshot(cfg);
  const sessionKey = "agent:main:subagent:status-inherited";
  const target = { agentId: "main", sessionKey, env: state.env };
  await upsertSessionEntryCore(target, {
    sessionId: "status-inherited",
    updatedAt: 1,
    spawnDepth: 1,
    providerOverride: "child",
    modelOverride: "chosen",
    modelOverrideSource: "user",
    modelOverrideFallbackOriginProvider: "child",
    modelOverrideFallbackOriginModel: "chosen",
  });
  const before = loadExactSessionEntryReadOnly(target)?.entry;
  const tool = createSessionStatusTool({
    config: cfg,
    agentSessionKey: sessionKey,
    runSessionKey: sessionKey,
    activeModelProvider: "child",
    activeModelId: "chosen",
  });
  const result = await tool.execute("status-backups", {});
  const text = result.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
  expect(loadExactSessionEntryReadOnly(target)?.entry).toEqual(before);
  expect(text).toContain("Model: child/chosen");
  expect(text.match(/Fallback chain: ([^\n]+)/)?.[1]).toBe("backup/rescue, origin/default");
  expect(text).not.toContain("child/default");
});

it("shows chat backups for a direct human pin without relaxing host or tool status", async () => {
  const cfg = config(true);
  cfg.agents!.defaults!.models = { "backup/rescue": { alias: "rescue-route" } };
  cfg.agents!.entries!.main!.model = {
    primary: "origin/default",
    fallbacks: ["rescue-route"],
  };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  const sessionKey = "agent:main:status-human";
  const sessionEntry: SessionEntry = {
    sessionId: "status-human",
    updatedAt: 1,
    providerOverride: "child",
    modelOverride: "chosen",
    modelOverrideSource: "user",
  };
  await upsertSessionEntryCore({ agentId: "main", sessionKey }, sessionEntry);
  const render = (host: boolean) =>
    buildStatusReply({
      ...buildCommandTestParams("/status", cfg, {
        InputProvenance: { kind: host ? "internal_system" : "external_user" },
      }),
      sessionKey,
      sessionEntry,
      provider: "origin",
      model: "default",
      resolvedHarness: "openclaw",
      pluginHealthLineOverride: "",
      modelAuthOverride: "api-key",
      activeModelAuthOverride: "api-key",
      includeTranscriptUsage: false,
    });
  await render(false);
  const metadata = resolvePluginMetadataSnapshot({ config: cfg, workspaceDir: state.workspaceDir });
  const human = await withPluginMetadataSnapshotScope(
    metadata,
    async () => {
      using cacheFingerprints = vi.spyOn(
        pluginControlPlane,
        "resolvePluginControlPlaneFingerprint",
      );
      using configuredRouteProbes = vi.spyOn(configuredModels, "hasExactConfiguredProviderModel");
      const reply = await render(false);
      expect(cacheFingerprints.mock.calls.length).toBe(0);
      expect(configuredRouteProbes).not.toHaveBeenCalled();
      return reply;
    },
    { config: cfg, trustConfigIdentity: true },
  );
  expect(human?.text).toContain("Model: child/chosen");
  expect(human?.text).toContain("Fallback chain: backup/rescue");
  const host = await render(true);
  expect(host?.text).not.toContain("Fallback chain:");
  const tool = createSessionStatusTool({ config: cfg, agentSessionKey: sessionKey });
  const status = await tool.execute("strict-status", {});
  expect(status.content).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ text: expect.stringContaining("Fallback chain:") }),
    ]),
  );
  const target = { agentId: "main", sessionKey, env: state.env };
  const before = loadExactSessionEntryReadOnly(target)?.entry;
  expect(before?.modelOverride).toBe("chosen");
  const direct = await resolveDirectStatusReplyForSession({
    cfg,
    sessionKey,
    channel: "discord",
    senderIsOwner: false,
    isAuthorizedSender: true,
    isGroup: false,
    defaultGroupActivation: () => "mention",
  });
  expect(loadExactSessionEntryReadOnly(target)?.entry).toEqual(before);
  expect(direct?.text).toContain("Model: child/chosen");
  expect(direct?.text).toContain("Fallback chain: backup/rescue");
});

it("shows the native run's backup policy separately from its active model", async () => {
  const { createAdmittedHostCapabilityTestFixture } =
    await import("../../agents/harness/host-capability.test-support.js");
  const { resolveModelFallbackAvailability } =
    await import("../../agents/model-selection-config.js");
  const { createOpenClawOnlyToolConstructionPlan } =
    await import("../../agents/test-helpers/tool-construction-plan.js");
  const cfg = config();
  cfg.plugins = { enabled: false, slots: { memory: "none" } };
  cfg.tools = { allow: ["session_status"], codeMode: false, toolSearch: false };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  const sessionKey = "agent:main:native-status";
  const target = { agentId: "main", sessionKey, env: state.env };
  await upsertSessionEntryCore(target, {
    sessionId: "native-status",
    updatedAt: 1,
    providerOverride: "child",
    modelOverride: "chosen",
    modelOverrideSource: "user",
  });
  const before = loadExactSessionEntryReadOnly(target)?.entry;
  const host = await createAdmittedHostCapabilityTestFixture({
    runId: "native-status-run",
    agentId: "main",
    sessionId: "native-status",
    sessionKey,
    config: cfg,
    cwd: state.workspaceDir,
    workspaceDir: state.workspaceDir,
    modelRoutingProvenance: {
      requestedProvider: "child",
      requestedModel: "chosen",
      stage: "fallback",
    },
    modelFallbackAvailability: resolveModelFallbackAvailability({
      cfg,
      agentId: "main",
      sessionKey,
      hasSessionModelOverride: true,
      selectedModel: { provider: "child", model: "chosen" },
      modelOverrideSource: "user",
      selectionContext: "chat",
    }),
  });
  try {
    const tools = await host.hostCapabilities.createToolSurfaceAsync!({
      config: cfg,
      sessionKey,
      runSessionKey: sessionKey,
      workspaceDir: state.workspaceDir,
      modelProvider: "backup",
      modelId: "rescue",
      runtimeToolAllowlist: ["session_status"],
      toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
    });
    const tool = tools.find((entry) => entry.name === "session_status");
    expect(tool).toBeDefined();
    const result = await tool!.execute("native-status-backups", {});
    const text = result.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n");
    expect(text).toContain("Model: backup/rescue");
    expect(text.match(/Fallback chain: ([^\n]+)/)?.[1]).toBe("backup/rescue");
    expect(loadExactSessionEntryReadOnly(target)?.entry).toEqual(before);
  } finally {
    host.closeHost();
    host.closeAdmission();
  }
});

it("keeps a same-primary CLI pin strict until the user resets it to default", async () => {
  cliBackendsTesting.setDepsForTest({ resolveRuntimeCliBackends: createClaudeCliBackends });
  const cfg = config();
  cfg.models!.providers!["claude-cli"] = {
    baseUrl: "https://status.invalid/v1",
    models: [modelDefinition("chosen")],
  };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  const sessionKey = "agent:main:same-primary-cli";
  const target = { agentId: "main", sessionKey, env: state.env };
  await upsertSessionEntryCore(target, { sessionId: "same-primary-cli", updatedAt: 1 });
  await createSessionStatusTool({ config: cfg, agentSessionKey: sessionKey }).execute(
    "choose-model",
    { model: "claude-cli/chosen" },
  );
  expect(loadExactSessionEntryReadOnly(target)?.entry).toMatchObject({
    providerOverride: "claude-cli",
    modelOverride: "chosen",
    modelOverrideSource: "user",
  });
  const current: OpenClawConfig = {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        model: { primary: "claude-cli/chosen", fallbacks: ["backup/rescue"] },
      },
    },
  };
  await state.writeConfig(current);
  setRuntimeConfigSnapshot(current);
  const render = async () => {
    const before = loadExactSessionEntryReadOnly(target)?.entry;
    const reply = await buildStatusReply({
      ...buildCommandTestParams("/status", current, { InputProvenance: { kind: "external_user" } }),
      sessionKey,
      sessionEntry: before,
      provider: "claude-cli",
      model: "chosen",
      resolvedHarness: "claude-cli",
      pluginHealthLineOverride: "",
      modelAuthOverride: "native",
      activeModelAuthOverride: "native",
      includeTranscriptUsage: false,
    });
    expect(loadExactSessionEntryReadOnly(target)?.entry).toEqual(before);
    expect(reply?.text).toContain("Model: claude-cli/chosen");
    return reply?.text;
  };
  expect(loadExactSessionEntryReadOnly(target)?.entry?.modelOverrideSource).toBe("user");
  expect(await render()).not.toContain("Fallback chain:");
  await createSessionStatusTool({ config: current, agentSessionKey: sessionKey }).execute(
    "choose-default",
    { model: "default" },
  );
  expect(loadExactSessionEntryReadOnly(target)?.entry?.modelOverrideSource).toBe("default");
  expect(await render()).toContain("Fallback chain: backup/rescue");
});

it.each([
  { selection: "channel", pinned: false },
  { selection: "user", pinned: true },
])(
  "keeps $selection selection separate from the active fallback status model",
  async ({ pinned }) => {
    const { createServer } = await import("node:http");
    const { readRequestText, respondJson } =
      await import("../../../test/helpers/gateway-integration-fixtures.js");
    const { reserveTestPortListener } = await import("../../test-utils/port-claims.js");
    const { providerResponse } =
      await import("../../agents/embedded-agent-runner.wire.test-support.js");
    const { bindSessionMcpRuntimeTestScheduler } =
      await import("../../agents/agent-bundle-mcp-manager.test-support.js");
    const { disposeAllSessionMcpRuntimes } =
      await import("../../agents/agent-bundle-mcp-manager-api.js");
    const { waitForSessionMaintenance } =
      await import("../../agents/session-maintenance/coordinator.js");
    const { resetPreparedModelRuntimeSnapshotsForTest } =
      await import("../../agents/prepared-model-runtime.test-support.js");
    const { getReplyFromConfig } = await import("./get-reply.js");
    const { withFullRuntimeReplyConfig } = await import("./get-reply-fast-path.js");
    const { buildTestCtx } = await import("./test-ctx.js");
    const cfg = withFullRuntimeReplyConfig(config());
    cfg.agents!.defaults!.model = {
      primary: "origin/default",
      fallbacks: [pinned ? "backup/rescue" : "child/chosen"],
    };
    cfg.agents!.defaults!.skipBootstrap = true;
    cfg.agents!.defaults!.thinkingDefault = "off";
    if (!pinned) {
      cfg.channels = { modelByChannel: { telegram: { "123": "child/chosen" } } };
    }
    cfg.session = { scope: "per-sender" };
    cfg.plugins = { enabled: false, slots: { memory: "none" } };
    cfg.skills = { load: { watch: false } };
    cfg.tools = { allow: ["session_status"], codeMode: false, toolSearch: false };
    const sessionKey = `agent:main:telegram:status-${pinned ? "user" : "channel"}`;
    const target = { agentId: "main", sessionKey };
    const attempts: string[] = [];
    const requestErrors: unknown[] = [];
    const selections: Array<SessionEntry | undefined> = [];
    const server = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          void (async () => {
            const body = JSON.parse(await readRequestText(request)) as {
              model: string;
              messages: Array<{ role: string; content: string }>;
            };
            const status = body.messages.findLast((message) => message.role === "tool");
            if (!status) {
              attempts.push(`${request.url?.split("/")[1]}/${body.model}`);
              if (attempts.length === 1) {
                respondJson(response, { error: { message: "Synthetic billing limit" } }, 402);
                return;
              }
            }
            selections.push(loadExactSessionEntryReadOnly(target)?.entry);
            const wire = providerResponse({
              api: "openai-completions",
              model: body.model,
              id: "status-response",
              messageId: "status-message",
              text: status?.content ?? "",
              calls: status ? [] : [{ id: "status-call", name: "session_status", args: {} }],
            });
            response.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
            response.end(await wire.response.text());
          })().catch((error: unknown) => {
            requestErrors.push(error);
            response.destroy(error instanceof Error ? error : new Error(String(error)));
          });
        }),
    });
    try {
      for (const [provider, entry] of Object.entries(cfg.models!.providers!)) {
        entry.baseUrl = `http://127.0.0.1:${server.claim.port}/${provider}/v1`;
        entry.apiKey = "synthetic-status-key";
      }
      await bindSessionMcpRuntimeTestScheduler();
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      await upsertSessionEntryCore(target, {
        sessionId: `status-${pinned ? "user" : "channel"}`,
        updatedAt: Date.now(),
        systemSent: true,
        ...(pinned
          ? {
              providerOverride: "child",
              modelOverride: "chosen",
              modelOverrideSource: "user" as const,
            }
          : {}),
      });
      const reply = await getReplyFromConfig(
        buildTestCtx({
          Body: "Report status",
          CommandBody: "Report status",
          RawBody: "Report status",
          Provider: "telegram",
          Surface: "telegram",
          OriginatingChannel: "telegram",
          From: "telegram:123",
          To: "telegram:456",
          SenderId: "123",
          ChatType: "direct",
          SessionKey: sessionKey,
        }),
        undefined,
        cfg,
      );
      const text = (Array.isArray(reply) ? reply : [reply]).map((part) => part?.text).join("\n");
      expect(requestErrors).toEqual([]);
      const backup = pinned ? "backup/rescue" : "origin/default";
      expect(attempts, text).toEqual(["child/chosen", backup]);
      expect(text).toContain(`Model: ${backup}`);
      expect(text.match(/Fallback chain: ([^\n]+)/)?.[1]).toBe(backup);
      expect(selections).toHaveLength(2);
      for (const key of ["modelOverride", "providerOverride", "modelOverrideSource"] as const) {
        expect(selections[1]?.[key]).toBe(selections[0]?.[key]);
      }
      if (pinned) {
        expect(loadExactSessionEntryReadOnly(target)?.entry).toMatchObject({
          providerOverride: "child",
          modelOverride: "chosen",
          modelOverrideSource: "user",
        });
      }
    } finally {
      await waitForSessionMaintenance();
      await disposeAllSessionMcpRuntimes();
      await resetPreparedModelRuntimeSnapshotsForTest();
      server.listener.closeAllConnections();
      await server.releaseListener();
      await server.claim.release();
    }
  },
);
