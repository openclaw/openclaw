import "../../test-utils/prepare-compiled-subprocesses.js";
import { afterAll, beforeAll, expect, it } from "vitest";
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
    expect(text).toContain("Fallbacks: backup/rescue, origin/default");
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
  expect(human?.text).toContain("Fallbacks: backup/rescue");
  const host = await render(true);
  expect(host?.text).not.toContain("Fallbacks:");
  const tool = createSessionStatusTool({ config: cfg, agentSessionKey: sessionKey });
  const status = await tool.execute("strict-status", {});
  expect(status.content).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ text: expect.stringContaining("Fallbacks:") }),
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
  expect(direct?.text).toContain("Fallbacks: backup/rescue");
});
