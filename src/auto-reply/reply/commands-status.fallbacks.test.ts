import "../../test-utils/prepare-compiled-subprocesses.js";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  createClaudeCliBackends,
  testing as cliBackendsTesting,
} from "../../agents/cli-backends.test-support.js";
import { modelDefinition } from "../../agents/model-auth.fixtures.test-support.js";
import { createSessionStatusTool } from "../../agents/tools/session-status-tool.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { loadExactSessionEntryReadOnly } from "../../config/sessions/session-accessor.sqlite-exact-read.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveDirectStatusReplyForSession } from "../../plugin-sdk/command-status-runtime.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { buildStatusReply } from "./commands-status.js";
import { buildCommandTestParams } from "./commands.test-harness.js";

let state: OpenClawTestState;

beforeAll(async () => {
  state = await createOpenClawTestState({ scenario: "minimal" });
});

afterAll(async () => {
  await state.cleanup();
});

afterEach(() => {
  cliBackendsTesting.resetDepsForTest();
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

it.each([false, true])(
  "shows the configured primary after inherited backups in child tool status (active=%s)",
  async (active) => {
    const cfg = config();
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = `agent:main:subagent:status-${active}`;
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      {
        sessionId: `status-${active}`,
        updatedAt: 1,
        spawnDepth: 1,
        providerOverride: "child",
        modelOverride: "chosen",
        modelOverrideSource: "user",
        modelOverrideFallbackOriginProvider: "child",
        modelOverrideFallbackOriginModel: "chosen",
      },
    );
    const tool = createSessionStatusTool({
      config: cfg,
      agentSessionKey: sessionKey,
      runSessionKey: sessionKey,
      ...(active ? { activeModelProvider: "child", activeModelId: "chosen" } : {}),
    });
    const result = await tool.execute("status-backups", {});
    const text = result.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n");
    expect(text).toContain("Model: child/chosen");
    expect(text).toContain("Fallback chain: backup/rescue, origin/default");
    expect(text).not.toContain("child/default");
  },
);

it("shows chat backups for a direct human pin without relaxing host or tool status", async () => {
  const cfg = config(true);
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
  const human = await render(false);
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

it.each([
  { name: "empty", fallbacks: [], expected: undefined },
  { name: "distinct", fallbacks: ["origin/default"], expected: "origin/default" },
])(
  "preserves the $name active child policy without changing its identity",
  async ({ fallbacks, expected }) => {
    const cfg = config();
    cfg.agents = {
      ...cfg.agents,
      defaults: { ...cfg.agents?.defaults, subagents: { model: { fallbacks } } },
    };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = `agent:main:subagent:policy-${fallbacks.length}`;
    const target = { agentId: "main", sessionKey, env: state.env };
    await upsertSessionEntryCore(target, {
      sessionId: `child-policy-${fallbacks.length}`,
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
    const result = await tool.execute("active-child-policy", {});
    const text = result.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n");
    expect(loadExactSessionEntryReadOnly(target)?.entry).toEqual(before);
    expect(text).toContain("Model: child/chosen");
    expect(text.match(/Fallback chain: ([^\n]+)/)?.[1]).toBe(expected);
  },
);

it.each([
  { name: "user CLI", provider: "claude-cli", reset: false, backups: false },
  { name: "default CLI", provider: "claude-cli", reset: true, backups: true },
  { name: "user API", provider: "child", reset: false, backups: true },
])(
  "shows the same-primary $name policy without changing saved selection",
  async ({ provider, reset, backups }) => {
    cliBackendsTesting.setDepsForTest({ resolveRuntimeCliBackends: createClaudeCliBackends });
    const cfg = config();
    cfg.models = {
      providers: {
        ...cfg.models?.providers,
        "claude-cli": { baseUrl: "https://status.invalid/v1", models: [modelDefinition("chosen")] },
      },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = `agent:main:same-primary-${provider}-${reset}`;
    const target = { agentId: "main", sessionKey, env: state.env };
    await upsertSessionEntryCore(target, {
      sessionId: `same-primary-${provider}-${reset}`,
      updatedAt: 1,
    });
    await createSessionStatusTool({ config: cfg, agentSessionKey: sessionKey }).execute(
      "choose-model",
      {
        model: `${provider}/chosen`,
      },
    );
    expect(loadExactSessionEntryReadOnly(target)?.entry).toMatchObject({
      providerOverride: provider,
      modelOverride: "chosen",
      modelOverrideSource: "user",
    });
    const current: OpenClawConfig = {
      ...cfg,
      agents: {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: { primary: `${provider}/chosen`, fallbacks: ["backup/rescue"] },
        },
      },
    };
    await state.writeConfig(current);
    setRuntimeConfigSnapshot(current);
    if (reset) {
      await createSessionStatusTool({ config: current, agentSessionKey: sessionKey }).execute(
        "choose-default",
        {
          model: "default",
        },
      );
    }
    const before = loadExactSessionEntryReadOnly(target)?.entry;
    expect(before?.modelOverrideSource).toBe(reset ? "default" : "user");
    const reply = await buildStatusReply({
      ...buildCommandTestParams("/status", current, { InputProvenance: { kind: "external_user" } }),
      sessionKey,
      sessionEntry: before,
      provider,
      model: "chosen",
      resolvedHarness: provider === "claude-cli" ? "claude-cli" : "openclaw",
      pluginHealthLineOverride: "",
      modelAuthOverride: "native",
      activeModelAuthOverride: "native",
      includeTranscriptUsage: false,
    });
    expect(loadExactSessionEntryReadOnly(target)?.entry).toEqual(before);
    expect(reply?.text).toContain(`Model: ${provider}/chosen`);
    expect(reply?.text?.includes("Fallback chain: backup/rescue")).toBe(backups);
  },
);

it.each([false, true])(
  "keeps channel selection separate from the active status model (fallback=%s)",
  async (fallback) => {
    const { buildEmbeddedAttemptToolRunContext } =
      await import("../../agents/embedded-agent-runner/run/attempt-tool-run-context.js");
    const { FailoverError } = await import("../../agents/failover-error.js");
    const { runWithModelFallback } = await import("../../agents/model-fallback-runner.js");
    const preparedReply = await import("./get-reply-run.js");
    const { getReplyFromConfig } = await import("./get-reply.js");
    const { markCompleteReplyConfig } = await import("./get-reply-fast-path.test-support.js");
    const { buildTestCtx } = await import("./test-ctx.js");
    const cfg = markCompleteReplyConfig(config());
    cfg.agents!.defaults!.model = {
      primary: "origin/default",
      fallbacks: ["child/chosen"],
    };
    cfg.channels = { modelByChannel: { telegram: { "123": "child/chosen" } } };
    cfg.session = { scope: "per-sender" };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = `agent:main:telegram:status-channel-${fallback}`;
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      { sessionId: `status-channel-${fallback}`, updatedAt: Date.now(), systemSent: true },
    );
    const attempts: string[] = [];
    using run = vi.spyOn(preparedReply, "runPreparedReply").mockImplementation(async (params) => {
      const result = await runWithModelFallback({
        cfg,
        agentId: params.agentId,
        provider: params.provider,
        model: params.model,
        skipAuthProfileRuntime: true,
        run: async (provider, model, options) => {
          attempts.push(`${provider}/${model}`);
          if (fallback && attempts.length === 1) {
            throw new FailoverError("Synthetic provider unavailable", { reason: "billing" });
          }
          const attempt = {
            model: { provider, id: model },
            modelRoutingProvenance: options?.modelRoutingProvenance,
          };
          const tool = createSessionStatusTool({
            ...buildEmbeddedAttemptToolRunContext(attempt),
            config: cfg,
            agentSessionKey: sessionKey,
            runSessionKey: sessionKey,
            activeModelProvider: provider,
            activeModelId: model,
          });
          const status = await tool.execute("channel-status", {});
          return status.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
        },
      });
      params.typing.cleanup();
      return { text: result.result };
    });
    const reply = await getReplyFromConfig(
      buildTestCtx({
        Body: "Report status",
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
    expect(run).toHaveBeenCalledOnce();
    expect(attempts).toEqual(fallback ? ["child/chosen", "origin/default"] : ["child/chosen"]);
    const text = (Array.isArray(reply) ? reply : [reply]).map((part) => part?.text).join("\n");
    expect(text).toContain(`Model: ${fallback ? "origin/default" : "child/chosen"}`);
    expect(text.match(/Fallback chain: ([^\n]+)/)?.[1]).toBe("origin/default");
    expect(
      loadExactSessionEntryReadOnly({ agentId: "main", sessionKey })?.entry.modelOverride,
    ).toBeUndefined();
  },
);
