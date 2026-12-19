import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import { deriveSessionMetaPatch } from "../config/sessions/metadata.js";
import { patchSessionEntryCore, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { updateSessionLastRoute } from "../config/sessions/session-accessor.sqlite-entry.js";
import { resolveChatSendCallerContext } from "../gateway/server-methods/gateway-client-identity.js";
import { createSessionMutationTestClient } from "../gateway/server-methods/sessions-mutations.owner.test-support.js";
import { ensureOutboundSessionEntry } from "../infra/outbound/outbound-session.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { inspectOpenDictionaryToolSchemas } from "../plugins/tool-schema-diagnostics.js";
import { toolGrantNames } from "../shared/tool-grant.js";
import type { SkillLibraryAuthoringCapability } from "../skills/library/authoring.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { createSessionConversationTestRegistry } from "../test-utils/session-conversation-registry.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import {
  decideSessionExecutionGrant,
  readPolicyPermissionCeiling,
} from "./admitted-run-context.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { narrowToolsAllowToSenderCeiling } from "./agent-command-execution-identity.js";
import { isAgentToolExecutionAvailable } from "./agent-tool-availability.js";
import { createOpenClawCodingTools, createOpenClawCodingToolsInternal } from "./agent-tools.js";
import { isCodeModeControlTool } from "./code-mode-control-tools.js";
import {
  applyCodeModeCatalog,
  buildCodeModeCatalogPrompt,
  createCodeModeTools,
} from "./code-mode.js";
import { prepareConversationCapabilityProfile } from "./conversation-capability-profile.js";
import {
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "./cron-creator-authority-context.js";
import { applyFinalEffectiveToolPolicy } from "./embedded-agent-runner/effective-tool-policy.js";
import { gateEmbeddedAttemptToolsAllow } from "./embedded-agent-runner/run/attempt-tools-allow-gate.js";
import {
  participationDisablesCodeMode,
  selectSessionToolPolicyDigest,
} from "./embedded-agent-runner/run/participation-tool-series.js";
import {
  clearEmbeddedSessionPromptStates,
  hasSessionToolPin,
  persistSessionSystemPrompt,
  prepareSessionSystemPrompt,
  prepareSessionToolSurface,
  retainEmbeddedSessionPromptState,
} from "./embedded-agent-runner/session-prompt-state.js";
import { resolveSessionToolPolicyDigest } from "./embedded-agent-runner/session-tool-checkpoint.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "./harness/tool-surface-bridge.js";
import { createOpenClawTools } from "./openclaw-tools.js";
import { participationAllowsTool, type ParticipationCeiling } from "./participation-ceiling.js";
import { prepareParticipationTestRun } from "./participation-ceiling.test-support.js";
import { prepareRunSessionPermissionPolicy } from "./session-permission-policy.js";
import type { SessionEntry } from "./sessions/session-manager-types.js";
import { createStableSkillAuthoring } from "./stable-skill-authoring.js";
import { buildAgentSystemPromptParts } from "./system-prompt.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import { clearToolSearchCatalog, createToolSearchCatalogRef } from "./tool-search-catalog.js";
import { withCronManagementCaller } from "./tools/cron-tool.management.test-support.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

vi.mock("./openclaw-plugin-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openclaw-plugin-tools.js")>()),
  resolveOpenClawPluginToolsForOptions: () => [],
}));

type ToolOptions = NonNullable<Parameters<typeof createOpenClawCodingTools>[0]>;

const config: OpenClawConfig = {
  agents: { entries: { main: {} } },
  tools: { codeMode: false, toolSearch: false },
};

const session: ToolOptions = {
  config,
  agentId: "main",
  sessionKey: "agent:main:telegram:direct:owner",
  workspaceDir: "/tmp/openclaw-prefix-stability",
  messageProvider: "telegram",
  messageTo: "telegram:owner",
  trigger: "user",
  senderIsOwner: false,
  sourceReplyDeliveryMode: "automatic",
};

it("keeps a personal child tool surface stable when its human authority is revoked", async () => {
  let current = true;
  const childSession = "agent:main:subagent:personal-prefix";
  const scope = createCronCreatorAuthorityCapability(
    "personal-prefix-run",
    { kind: "external", channel: "telegram" },
    undefined,
    () => current,
    undefined,
    true,
    {
      personalReminder: {
        profileId: "human",
        agentId: "main",
        sessionKey: session.sessionKey!,
        sessionId: "parent",
        accountId: "default",
        to: "room",
      },
    },
  )!;
  const options = {
    ...session,
    sessionKey: childSession,
    runId: scope.runId,
    preparedSessionCapabilityStore: {
      [childSession]: {
        sessionId: "child",
        spawnedBy: session.sessionKey,
        spawnDepth: 1,
        subagentRole: "leaf",
        inheritedToolPolicyVersion: 1,
        personalReminderSurface: true,
      },
    },
  };

  let before: string[] = [];
  let revoked: ReturnType<typeof createOpenClawCodingTools> = [];
  await runWithCronCreatorAuthorityCapability(scope, async () => {
    before = surface(createOpenClawCodingTools(options));
    current = false;
    revoked = createOpenClawCodingTools(options);
  });
  const absent = createOpenClawCodingTools(options);
  const withoutSurface = createOpenClawCodingTools({
    ...options,
    preparedSessionCapabilityStore: {
      [childSession]: {
        ...options.preparedSessionCapabilityStore[childSession],
        personalReminderSurface: undefined,
      },
    },
  });
  expect(withoutSurface.some((tool) => tool.name === "automations")).toBe(false);
  expect(before.some((entry) => JSON.parse(entry).name === "automations")).toBe(true);
  expect(surface(revoked)).toEqual(before);
  expect(surface(absent)).toEqual(before);
  for (const tools of [revoked, absent]) {
    const automation = tools.find((tool) => tool.name === "automations");
    expect(automation).toBeDefined();
    const result = await automation!.execute("denied-personal-reminder", { action: "add" });
    expect(result.details).toMatchObject({ gated: true });
  }
});

function completionTurn(sourceTool: string): ToolOptions {
  return {
    ...session,
    runId: `run-${sourceTool}`,
    inputProvenance: { kind: "inter_session", sourceChannel: "internal", sourceTool },
  };
}
const userTurn = { ...session, runId: "run-user", senderId: "owner", senderIsOwner: true };

function surface(tools: ReturnType<typeof createOpenClawCodingTools>) {
  return tools.map((tool) =>
    JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }),
  );
}

async function webchatSession(clientKind: "browser" | "cli" | "acp" = "browser") {
  const sessionKey = "agent:main:dashboard:prefix-proof";
  const store = path.join(sessionDirs.make(), "sessions.json");
  const sessionConfig: OpenClawConfig = { ...config, session: { store } };
  setRuntimeConfigSnapshot(sessionConfig);
  const scope = { agentId: "main", sessionKey, storePath: store };
  await replaceSessionEntry(scope, {
    sessionId: "webchat-session",
    updatedAt: 1,
  });
  const update = (ctx: Parameters<typeof deriveSessionMetaPatch>[0]["ctx"]) =>
    patchSessionEntryCore(scope, (existing) =>
      deriveSessionMetaPatch({ ctx, existing, sessionKey }),
    );
  const client = createSessionMutationTestClient();
  if (clientKind !== "browser") {
    client.connect.client = { ...client.connect.client, id: "cli", mode: "cli" };
    if (clientKind === "acp") {
      client.connect.caps = ["no-question-input"];
    }
  } else {
    client.connect.caps = ["ui-commands", "inline-widgets"];
  }
  const callerContext = resolveChatSendCallerContext(client, undefined, "webchat");
  await update(callerContext);
  const operator: ToolOptions = {
    ...userTurn,
    config: sessionConfig,
    sessionKey,
    messageProvider: "webchat",
    messageChannel: "webchat",
    messageTo: undefined,
    clientCaps: client.connect.caps,
  };
  const wake: ToolOptions = {
    ...operator,
    clientCaps: undefined,
    senderId: undefined,
    senderIsOwner: false,
    inputProvenance: {
      kind: "inter_session",
      sourceChannel: "internal",
      sourceTool: "subagent_announce",
    },
  };
  return { sessionKey, store, sessionConfig, operator, wake, update, callerContext };
}

it.each(["browser", "cli", "acp"] as const)(
  "pins the %s WebChat prefix and updates callable tools across wakes and recovery",
  async (clientKind) => {
    const { sessionKey, operator, wake, update, callerContext } = await webchatSession(clientKind);
    const sessionId = "webchat-code-mode-" + clientKind;
    const lease = retainEmbeddedSessionPromptState(sessionId);
    onTestFinished(() => {
      lease[Symbol.dispose]();
      clearEmbeddedSessionPromptStates([sessionId]);
    });
    const render = (options: ToolOptions) => {
      const tools = createOpenClawCodingTools(options);
      const catalogRef = createToolSearchCatalogRef();
      const ctx = { config: options.config, catalogRef };
      onTestFinished(() => clearToolSearchCatalog(ctx));
      const compacted = applyCodeModeCatalog({
        ...ctx,
        tools: [...createCodeModeTools(ctx), ...tools],
      });
      const directory = buildCodeModeCatalogPrompt(ctx, catalogRef.current?.entries ?? []);
      // A wake loses operator authority. Check the prefix sent to the model
      // separately from the current callable directory carried in history.
      const prompt = prepareSessionSystemPrompt({
        state: lease.state,
        routeKey: "anthropic/claude-test/anthropic-messages",
        entries: [],
        systemPrompt: directory,
      });
      prompt.commit();
      return {
        directory,
        change: prompt.update?.content,
        prefix: {
          names: tools.map((tool) => tool.name),
          definitions: surface(tools),
          compacted: surface(compacted.tools),
          prompt: prompt.systemPrompt,
        },
      };
    };
    const operatorAuthority = createTestOperatorAuthority({
      profileId: "prefix-operator",
      scopes: ["operator.write"],
      signal: new AbortController().signal,
    });
    const expected = await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey, operatorAuthority },
      () => render(operator),
    );
    expect(expected.prefix.names).toContain("message");
    expect(expected.prefix.names).toContain("sessions_create");
    const listed = createOpenClawCodingTools(operator);
    const available = (name: string) =>
      isAgentToolExecutionAvailable(listed.find((tool) => tool.name === name)!);
    expect(expected.prefix.names).toEqual(expect.arrayContaining(["ask_user", "screen"]));
    expect(available("ask_user")).toBe(clientKind !== "acp");
    expect(available("screen")).toBe(clientKind === "browser");
    await update({
      Provider: "webchat",
      GatewayClientCaps: [],
      InputProvenance: wake.inputProvenance,
    });
    const wakeSurface = render(wake);
    expect(wakeSurface.prefix).toEqual(expected.prefix);
    expect(expected.directory).toContain("- nodes: paired Gateway nodes");
    expect(wakeSurface.directory).not.toContain("- nodes: paired Gateway nodes");
    expect(expected.change).toBeUndefined();
    expect(wakeSurface.change).toContain("System prompt update.");
    expect(wakeSurface.change).not.toContain("- nodes: paired Gateway nodes");
    await update({
      ...callerContext,
      GatewayClientCaps: [],
      InputProvenance: { kind: "internal_system", sourceTool: "main_session_restart_recovery" },
    });
    const recovery = render({ ...wake, inputProvenance: undefined, trigger: "event" });
    expect(recovery.prefix).toEqual(expected.prefix);
    expect(recovery.directory).toEqual(wakeSurface.directory);
    expect(recovery.change).toBeUndefined();
    const restored = await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey, operatorAuthority },
      () => render(operator),
    );
    expect(restored.prefix).toEqual(expected.prefix);
    expect(restored.directory).toEqual(expected.directory);
    expect(restored.change).toContain("- nodes: paired Gateway nodes");

    await update({ ...callerContext, GatewayClientCaps: [] });
    const refreshed = createOpenClawCodingTools({ ...operator, clientCaps: [] });
    expect(refreshed.map((tool) => tool.name)).toEqual(expected.prefix.names);
    expect(isAgentToolExecutionAvailable(refreshed.find((tool) => tool.name === "screen")!)).toBe(
      false,
    );
  },
);

it("retains WebChat prompt reactions independently of an external delivery route", async () => {
  const { operator, wake, update, callerContext } = await webchatSession();
  const external = {
    Provider: "telegram",
    Surface: "telegram",
    OriginatingChannel: "telegram",
    To: "telegram:owner",
    ChatType: "direct",
  } as const;
  await update(external);
  await update({ ...callerContext, OriginatingChannel: "telegram" });
  const render = (options: ToolOptions) => {
    const message = createOpenClawCodingTools(options).find((tool) => tool.name === "message")!;
    expect(message.parameters).toHaveProperty(
      "properties.action.enum",
      expect.arrayContaining(["react"]),
    );
    return JSON.stringify({ parameters: message.parameters, description: message.description });
  };
  const normal = render(operator);
  await update({ Provider: "webchat", InputProvenance: wake.inputProvenance });
  expect(render({ ...wake, sourceReplyDeliveryMode: "message_tool_only" })).toBe(normal);
  expect(render(operator)).toBe(normal);
});

it("keeps the message definition when a channel turn or outbound send follows WebChat", async () => {
  const { sessionKey, sessionConfig, operator, update, callerContext } = await webchatSession();
  const external = {
    Provider: "telegram",
    Surface: "telegram",
    OriginatingChannel: "telegram",
    To: "telegram:owner",
    ChatType: "direct",
  } as const;
  await update(external);
  await update({ ...callerContext, OriginatingChannel: "telegram" });
  const channelTurn: ToolOptions = {
    ...operator,
    messageProvider: "telegram",
    messageChannel: "telegram",
    messageTo: "telegram:owner",
    clientCaps: undefined,
  };
  const render = (options: ToolOptions) =>
    surface(createOpenClawCodingTools(options).filter((tool) => tool.name === "message"));
  const expected = render(operator);
  expect(expected).toHaveLength(1);
  await update(external);
  expect(render(channelTurn)).toEqual(expected);
  await ensureOutboundSessionEntry({
    cfg: sessionConfig,
    channel: "telegram",
    route: {
      sessionKey,
      baseSessionKey: sessionKey,
      peer: { kind: "direct", id: "owner" },
      chatType: "direct",
      from: "telegram:owner",
      to: "telegram:owner",
    },
  });
  expect(render(channelTurn)).toEqual(expected);
  expect(render(operator)).toEqual(expected);
});

it.each([true, false])(
  "keeps GitHub definitions and the catalog across operator and wake turns (publication=%s)",
  async (githubPublicationAvailable) => {
    const render = (options: ToolOptions) => {
      const tools = createOpenClawCodingTools({ ...options, githubPublicationAvailable }).filter(
        (tool) => tool.name.startsWith("github_"),
      );
      expect(tools.some((tool) => tool.name === "github_publish")).toBe(true);
      const catalogRef = createToolSearchCatalogRef();
      const ctx = { config, catalogRef };
      onTestFinished(() => clearToolSearchCatalog(ctx));
      const compacted = applyCodeModeCatalog({
        ...ctx,
        tools: [...createCodeModeTools(ctx), ...tools],
      });
      return {
        definitions: surface(tools),
        compacted: surface(compacted.tools),
        prompt: buildCodeModeCatalogPrompt(ctx, catalogRef.current?.entries ?? []),
      };
    };
    const operatorAuthority = createTestOperatorAuthority({
      profileId: "prefix-operator",
      scopes: ["operator.write"],
    });
    const expected = await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: session.sessionKey!, operatorAuthority },
      () => render(userTurn),
    );
    for (const sourceTool of ["subagent_announce", "subagent_settle"]) {
      expect(render(completionTurn(sourceTool))).toEqual(expected);
    }
    expect(render({ ...session, trigger: "cron", jobId: "scheduled-continuation" })).toEqual(
      expected,
    );
    expect(render({ ...session, trigger: "heartbeat" })).toEqual(expected);
  },
);

it("refuses a wake-turn screen call without a requesting UI through the execution gate", async () => {
  const { wake } = await webchatSession();
  for (const senderIsOwner of [false, true]) {
    const screen = createOpenClawCodingTools({ ...wake, senderIsOwner }).find(
      (tool) => tool.name === "screen",
    );
    expect(screen).toBeDefined();
    const result = await screen!.execute("wake-screen", { action: "sidebar_show" });
    expect(result.details).toMatchObject({ gated: true });
    expect(JSON.stringify(result.content)).toContain(
      "screen requires a connected requesting client with ui-commands; ask again from the open Control UI.",
    );
    expect(JSON.stringify(result.content)).not.toContain("owner's authority");
  }
});

it.each(["channel-owner", "unknown"] as const)(
  "offers one automations definition with and without a %s cron management grant",
  async (origin) => {
    const turn = { ...userTurn, sessionKey: "agent:main:control-ui" };
    const runId = `run-cron-manager-${origin}`;
    const granted = await withCronManagementCaller(
      runId,
      async () => surface(createOpenClawCodingTools({ ...turn, runId, sessionId: "granted" })),
      origin,
    );
    expect(granted.some((tool) => tool.includes('"name":"automations"'))).toBe(true);
    const ungranted = { ...turn, runId: "run-no-grant", sessionId: "fresh" };
    expect(surface(createOpenClawCodingTools(ungranted))).toEqual(granted);
  },
);

beforeEach(() => {
  setRuntimeConfigSnapshot(config);
  setActivePluginRegistry(createSessionConversationTestRegistry());
});
afterEach(() => clearRuntimeConfigSnapshot());

it("produces no raw dictionary findings for the default core tools", () => {
  const tools = createOpenClawCodingTools({
    config: {},
    modelProvider: "openai",
    modelId: "gpt-5.4",
  });
  expect(tools.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(["exec", "dashboard", "automations", "sessions_spawn"]),
  );
  expect(inspectOpenDictionaryToolSchemas(tools)).toEqual([]);
});

it.each<[string, ToolOptions]>([
  [
    "subagent completion",
    { ...completionTurn("subagent_announce"), sourceReplyDeliveryMode: "message_tool_only" },
  ],
  ["media completion", completionTurn("image_generate")],
  [
    "scheduled",
    {
      ...session,
      runId: "run-scheduled",
      trigger: "cron",
      sourceReplyDeliveryMode: "message_tool_only",
    },
  ],
])("offers the user turn's exact tool definitions on a %s turn", (_kind, options) => {
  expect(surface(createOpenClawCodingTools(options))).toEqual(
    surface(createOpenClawCodingTools(userTurn)),
  );
});
it("offers the human turn's skill authoring definitions on an internal turn", async () => {
  const resolve = createStableSkillAuthoring();
  const human: SkillLibraryAuthoringCapability = {
    target: "personal",
    defaultTarget: "workspace",
    multipleProfiles: true,
    bind: () => {},
    invoke: async () => {
      throw new Error("an internal turn must not reach the human grant");
    },
  };
  const authoring = (
    options: ToolOptions,
    skillLibraryAuthoring?: SkillLibraryAuthoringCapability,
  ) =>
    createOpenClawCodingTools({
      ...options,
      ...(skillLibraryAuthoring ? { skillLibraryAuthoring } : {}),
    }).filter((tool) => tool.name === "skill_library");
  const user = authoring(userTurn, resolve(session.sessionKey, human));
  const wake = completionTurn("exec");
  expect(user.map((tool) => tool.name)).toEqual(["skill_library"]);
  const ungranted = authoring(wake);
  expect(ungranted.map((tool) => tool.name)).toEqual(["skill_library"]);
  expect(isAgentToolExecutionAvailable(ungranted[0]!)).toBe(false);
  const stable = authoring(wake, resolve(session.sessionKey, undefined));
  expect(surface(stable)).toEqual(surface(user));
  const library = stable.find((tool) => tool.name === "skill_library")!;
  await expect(
    library.execute("personal-list", { action: "list", target: "personal" }),
  ).rejects.toThrow("fresh message");
});
it("lists skill_library from a channel-first turn and runs it on the granted operator turn", async () => {
  let calls = 0;
  const granted: SkillLibraryAuthoringCapability = {
    target: "personal",
    defaultTarget: "personal",
    multipleProfiles: false,
    bind: () => {},
    invoke: async () => {
      calls += 1;
      return {
        entries: [],
        profileId: "owner",
        multipleProfiles: false,
        defaultTarget: "personal",
        canManageWorkspace: false,
        defaultSelectionLimit: 0,
      };
    },
  };
  const channelTurn = createOpenClawCodingTools(userTurn);
  const operatorTurn = createOpenClawCodingTools({
    ...userTurn,
    messageProvider: "webchat",
    messageChannel: "webchat",
    messageTo: undefined,
    clientCaps: ["ui-commands", "inline-widgets"],
    skillLibraryAuthoring: granted,
  });
  expect(channelTurn.map((tool) => tool.name).toSorted()).toEqual(
    operatorTurn.map((tool) => tool.name).toSorted(),
  );
  expect(surface(channelTurn.filter((tool) => tool.name === "skill_library"))).toEqual(
    surface(operatorTurn.filter((tool) => tool.name === "skill_library")),
  );
  const refused = await channelTurn
    .find((tool) => tool.name === "skill_library")!
    .execute("channel-list", { action: "list" });
  expect(refused.details).toMatchObject({ gated: true });
  expect(JSON.stringify(refused.content)).toContain(
    "skill_library needs a skill-authoring grant, and this turn has none",
  );
  expect(JSON.stringify(refused.content)).toContain("Ask again from the open Control UI.");
  expect(calls).toBe(0);
  await operatorTurn
    .find((tool) => tool.name === "skill_library")!
    .execute("operator-list", { action: "list" });
  expect(calls).toBe(1);
});
it("offers the same message definition on a source-bound completion turn", () => {
  const assemble = (sourceReplyOnly: boolean) =>
    surface(
      createOpenClawTools({
        config,
        agentSessionKey: session.sessionKey,
        agentChannel: "telegram",
        agentTo: "telegram:owner",
        sourceReplyOnly,
      }),
    );

  expect(assemble(true)).toEqual(assemble(false));
});

it.each(["agent:main:operator-task", "agent:main:telegram:direct:owner"])(
  "keeps message definitions stable across CLI, recovery, and announce sources in %s",
  (sessionKey) => {
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: {
            ...createChannelTestPluginBase({ id: "telegram" }),
            actions: { describeMessageTool: () => ({ actions: ["send"] }) },
          },
        },
      ]),
    );
    const messageDefinition = (options: ToolOptions) => {
      const tool = createOpenClawCodingTools({
        ...session,
        ...options,
        sessionKey,
      }).find((entry) => entry.name === "message")!;
      expect(tool).toBeDefined();
      return JSON.stringify({ description: tool.description, parameters: tool.parameters });
    };
    const cli = messageDefinition({ messageProvider: undefined, messageTo: undefined });
    for (const sourceTool of [undefined, "subagent_announce", "subagent_settle"]) {
      expect(
        messageDefinition({
          messageProvider: "webchat",
          messageTo: "recovery-source",
          currentMessageId: "recovery-message",
          senderId: "recovery-sender",
          senderIsOwner: true,
          sourceReplyDeliveryMode: "message_tool_only",
          ...(sourceTool && {
            inputProvenance: { kind: "inter_session", sourceChannel: "internal", sourceTool },
          }),
        }),
      ).toBe(cli);
    }
  },
);

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-prefix-handoff-");
it("offers the session's tool definitions and refuses tools outside the replayed authority", async () => {
  const store = path.join(sessionDirs.make(), "{agentId}", "sessions.json");
  const handoffConfig: OpenClawConfig = { ...config, session: { store } };
  setRuntimeConfigSnapshot(handoffConfig);
  const requesterSessionKey = session.sessionKey!;
  const childSessionKey = "agent:main:subagent:child";
  await replaceSessionEntry(
    {
      agentId: "main",
      sessionKey: childSessionKey,
      storePath: store.replaceAll("{agentId}", "main"),
    },
    {
      sessionId: "child-session",
      updatedAt: Date.now(),
      spawnedBy: requesterSessionKey,
      spawnDepth: 1,
      subagentRole: "orchestrator",
      subagentControlScope: "children",
      inheritedToolPolicyVersion: 1,
      inheritedToolAllow: ["read", "message", "sessions_spawn"],
    },
  );
  const request = {
    ...session,
    config: handoffConfig,
    sessionId: "requester-session",
    modelProvider: "openai",
    modelId: "gpt-5.4",
    inputProvenance: {
      kind: "inter_session" as const,
      sourceSessionKey: childSessionKey,
      sourceTool: "subagent_announce",
    },
    trustedInternalHandoff: {
      kind: "subagent-completion" as const,
      sourceSessionKey: childSessionKey,
      sourceSessionId: "child-session",
      targetSessionKey: requesterSessionKey,
      targetSessionId: "requester-session",
      provider: "openai",
      model: "gpt-5.4",
    },
  };
  const conversationCapabilityProfile = await prepareConversationCapabilityProfile(request);
  expect(conversationCapabilityProfile.policy.requesterPolicySource).toBe("completion-handoff");
  const completion = createOpenClawCodingTools({
    ...request,
    runId: "run-handoff",
    senderIsOwner: false,
    sourceReplyDeliveryMode: "message_tool_only",
    conversationCapabilityProfile,
  });
  const user = createOpenClawCodingTools({
    ...userTurn,
    config: handoffConfig,
    sessionId: "requester-session",
  });
  expect(surface(completion)).toEqual(surface(user));
  const refused = await completion.find((tool) => tool.name === "write")!.execute("write", {});
  expect(refused.details).toMatchObject({ gated: true });
  expect(JSON.stringify(refused.content)).toContain(
    "write is not available during a child-completion turn",
  );
});

it("sends one tool surface and one system prompt to every source and client of a filtering session", async () => {
  const { sessionKey, store, operator, wake, update, callerContext } = await webchatSession();
  const sessionId = "prefix-class-session";
  const lease = retainEmbeddedSessionPromptState(sessionId);
  onTestFinished(() => {
    lease[Symbol.dispose]();
    clearEmbeddedSessionPromptStates([sessionId]);
  });
  const entries: SessionEntry[] = [];
  const append = (customType: string, data: unknown) => {
    entries.push({
      type: "custom",
      customType,
      data: structuredClone(data),
      id: `checkpoint-${entries.length}`,
      parentId: null,
      timestamp: "2026-12-03T00:00:00Z",
    });
  };
  const routeKey = "anthropic/claude-test/anthropic-messages";
  const sent = {
    tools: new Set<string>(),
    system: new Set<string>(),
    environment: new Set<string | undefined>(),
    built: new Set<string>(),
  };
  const turn = async (options: ToolOptions, channel: string, reasoningLevel: "on" | "off") => {
    const rendered = buildAgentSystemPromptParts({
      workspaceDir: "/workspace",
      toolNames: ["read", "exec", "message"],
      reasoningLevel,
      runtimeInfo: {
        agentId: "main",
        channel,
        capabilities: channel === "telegram" ? ["inlineButtons"] : ["markdownDetails"],
      },
    });
    sent.environment.add(rendered.turnEnvironment);
    const system = prepareSessionSystemPrompt({
      state: lease.state,
      routeKey,
      systemPrompt: rendered.systemPrompt,
      entries,
    });
    system.commit();
    const built = createOpenClawCodingTools(options);
    sent.built.add(JSON.stringify(surface(built)));
    const tools = prepareSessionToolSurface({
      state: lease.state,
      routeKey,
      toolPolicy: "session-policy",
      entries,
      tools: built,
      sessionId,
    });
    await persistSessionSystemPrompt(lease.state, append);
    sent.tools.add(JSON.stringify(surface(tools)));
    sent.system.add(system.systemPrompt);
  };
  const telegram = {
    Provider: "telegram",
    Surface: "telegram",
    OriginatingChannel: "telegram",
    To: "telegram:owner",
    ChatType: "direct",
  } as const;
  const channelTurn: ToolOptions = {
    ...operator,
    messageProvider: "telegram",
    messageChannel: "telegram",
    messageTo: "telegram:owner",
    clientCaps: undefined,
  };
  const cliClient = createSessionMutationTestClient();
  cliClient.connect.client = { ...cliClient.connect.client, id: "cli", mode: "cli" };
  const cliContext = resolveChatSendCallerContext(cliClient, undefined, "webchat");
  const operatorAuthority = createTestOperatorAuthority({
    profileId: "prefix-operator",
    scopes: ["operator.write"],
  });

  await withGatewayToolCallerIdentity({ agentId: "main", sessionKey, operatorAuthority }, () =>
    turn(operator, "webchat", "on"),
  );
  await update(telegram);
  await turn(channelTurn, "telegram", "off");
  await update(cliContext);
  await turn({ ...operator, clientCaps: cliClient.connect.caps }, "webchat", "on");
  await updateSessionLastRoute({
    storePath: store,
    sessionKey,
    channel: "telegram",
    to: "telegram:owner",
    ctx: telegram,
  });
  await turn(
    {
      ...channelTurn,
      inputProvenance: {
        kind: "inter_session",
        sourceChannel: "internal",
        sourceTool: "sessions_send",
      },
    },
    "telegram",
    "off",
  );
  await turn({ ...wake, trigger: "cron", jobId: "prefix-class-wake" }, "telegram", "off");
  await turn(wake, "telegram", "off");
  await update(callerContext);
  await turn(operator, "webchat", "on");

  expect(sent.built.size).toBeGreaterThan(1);
  expect(sent.tools.size).toBe(1);
  expect(sent.system.size, "one system prompt across channels and reasoning toggles").toBe(1);
  expect(
    sent.environment.size,
    "channel and reasoning travel as the turn environment, not the system prompt",
  ).toBeGreaterThan(1);
});

it.each<[string, NonNullable<OpenClawConfig["tools"]>, boolean]>([
  ["Tool Search off", { toolSearch: false }, true],
  ["an include list", { toolSearch: { enabled: true, mode: "tools", include: [] } }, true],
  ["Code Mode", { codeMode: true, toolSearch: true }, false],
])(
  "lists one tool set with %s and refuses a tool until the turn allows it",
  async (_surface, tools, includeToolSearchControls) => {
    const { sessionConfig, operator } = await webchatSession();
    const surfaceConfig: OpenClawConfig = {
      ...sessionConfig,
      tools: { ...sessionConfig.tools, ...tools },
    };
    setRuntimeConfigSnapshot(surfaceConfig);
    const operatorTurn: ToolOptions = {
      ...operator,
      config: surfaceConfig,
      includeToolSearchControls,
    };
    const narrowedTurn: ToolOptions = {
      ...operatorTurn,
      clientCaps: undefined,
      disableMessageTool: true,
      trigger: "event",
    };
    const narrowed = createOpenClawCodingTools(narrowedTurn);
    const full = createOpenClawCodingTools(operatorTurn);
    expect(surface(narrowed)).toEqual(surface(full));
    for (const name of ["message", "screen"]) {
      const before = narrowed.find((tool) => tool.name === name)!;
      const after = full.find((tool) => tool.name === name)!;
      expect(isAgentToolExecutionAvailable(before)).toBe(false);
      expect(isAgentToolExecutionAvailable(after)).toBe(true);
    }
    const refused = await narrowed.find((tool) => tool.name === "screen")!.execute("screen", {});
    expect(refused.details).toMatchObject({ gated: true });
    expect(JSON.stringify(refused.content)).toContain("ask again from the open Control UI");
  },
);

it("lists one tool set for a run allowlist and a per-sender deny, and refuses their calls", async () => {
  const { sessionConfig, operator } = await webchatSession();
  const deniedConfig: OpenClawConfig = {
    ...sessionConfig,
    tools: {
      ...sessionConfig.tools,
      toolsBySender: { "id:guest": { deny: ["web_fetch"] } },
    },
  };
  setRuntimeConfigSnapshot(deniedConfig);
  const owner: ToolOptions = { ...operator, config: deniedConfig };
  const wake: ToolOptions = {
    ...owner,
    senderId: undefined,
    senderIsOwner: false,
    trigger: "cron",
    runtimeToolAllowlist: ["read"],
  };
  const guest: ToolOptions = { ...owner, senderId: "guest", senderIsOwner: false };
  const full = createOpenClawCodingTools(owner);
  const narrowed = createOpenClawCodingTools(wake);
  const denied = createOpenClawCodingTools(guest);
  expect(surface(narrowed)).toEqual(surface(full));
  expect(surface(denied)).toEqual(surface(full));
  const guestFetch = denied.find((tool) => tool.name === "web_fetch")!;
  expect(isAgentToolExecutionAvailable(guestFetch)).toBe(false);
  expect(isAgentToolExecutionAvailable(full.find((tool) => tool.name === "web_fetch")!)).toBe(true);
  expect((await guestFetch.execute("fetch", { url: "https://example.com" })).details).toMatchObject(
    { gated: true },
  );
});

async function senderCeilingTools(
  operator: ToolOptions,
  root: string,
  sender?: "read-only" | "guarded" | "workspace",
) {
  const executionGrant = decideSessionExecutionGrant({
    permissionMode: "full",
    senderPermissionMode: sender,
  });
  const toolsAllow =
    executionGrant.permissionCeiling === "read-only"
      ? toolGrantNames(narrowToolsAllowToSenderCeiling(undefined))
      : undefined;
  const tools = createOpenClawCodingTools({
    ...operator,
    workspaceDir: root,
    runtimeToolAllowlist: toolsAllow,
    sessionPermissionPolicy: await prepareRunSessionPermissionPolicy({
      root,
      mode: "full",
      permissionCeiling: readPolicyPermissionCeiling({ executionGrant }),
      agentId: "main",
      sandboxAvailable: false,
    }),
  });
  return toolsAllow ? gateEmbeddedAttemptToolsAllow(tools, toolsAllow) : tools;
}

async function deniedText(run: Promise<{ details?: unknown }>) {
  return await run.then(
    (result) => JSON.stringify(result.details),
    (error: unknown) => String(error),
  );
}

it("keeps the tool list for a request from a read-only session and holds it to reads in its root", async () => {
  const { operator } = await webchatSession();
  const root = await fs.realpath(sessionDirs.make());
  const outside = path.join(await fs.realpath(sessionDirs.make()), "outside.txt");
  await fs.writeFile(path.join(root, "notes.txt"), "inside\n");
  await fs.writeFile(outside, "outside\n");
  const normal = await senderCeilingTools(operator, root);
  const narrowed = await senderCeilingTools(operator, root, "read-only");
  expect(surface(narrowed)).toEqual(surface(normal));
  const exec = narrowed.find((tool) => tool.name === "exec")!;
  expect(isAgentToolExecutionAvailable(exec)).toBe(false);
  expect((await exec.execute("exec", { command: "true" })).details).toMatchObject({ gated: true });
  expect(isAgentToolExecutionAvailable(narrowed.find((tool) => tool.name === "write")!)).toBe(
    false,
  );
  expect(isAgentToolExecutionAvailable(normal.find((tool) => tool.name === "exec")!)).toBe(true);
  const read = narrowed.find((tool) => tool.name === "read")!;
  expect(
    JSON.stringify(await read.execute("inside", { path: path.join(root, "notes.txt") })),
  ).toContain("inside");
  expect(await deniedText(read.execute("outside", { path: outside }))).toMatch(/escapes/i);
  expect(
    JSON.stringify(
      await normal.find((tool) => tool.name === "read")!.execute("outside", { path: outside }),
    ),
  ).toContain("outside");
  expect(decideSessionExecutionGrant({}).permissionCeiling).toBeUndefined();
});

it.each(["workspace", "guarded"] as const)(
  "keeps the tool list for a request from a %s session and holds writes to its root",
  async (sender) => {
    const { operator } = await webchatSession();
    const root = await fs.realpath(sessionDirs.make());
    const outside = path.join(await fs.realpath(sessionDirs.make()), "outside.txt");
    const normal = await senderCeilingTools(operator, root);
    const narrowed = await senderCeilingTools(operator, root, sender);
    expect(surface(narrowed)).toEqual(surface(normal));
    const write = narrowed.find((tool) => tool.name === "write")!;
    await write.execute("inside", { path: path.join(root, "README.md"), content: "edited\n" });
    await expect(fs.readFile(path.join(root, "README.md"), "utf8")).resolves.toBe("edited\n");
    expect(await deniedText(write.execute("outside", { path: outside, content: "x" }))).toMatch(
      /escapes/i,
    );
    await expect(fs.access(outside)).rejects.toThrow();
    await normal
      .find((tool) => tool.name === "write")!
      .execute("outside", {
        path: outside,
        content: "x",
      });
    await expect(fs.readFile(outside, "utf8")).resolves.toBe("x");
  },
);

it("lists one MCP tool set for a per-sender deny, and refuses the denied sender's call", async () => {
  const { sessionKey, sessionConfig, operator } = await webchatSession();
  const deniedConfig: OpenClawConfig = {
    ...sessionConfig,
    tools: { ...sessionConfig.tools, toolsBySender: { "id:guest": { deny: ["docs__*"] } } },
  };
  setRuntimeConfigSnapshot(deniedConfig);
  const owner: ToolOptions = { ...operator, config: deniedConfig };
  const guest: ToolOptions = { ...owner, senderId: "guest", senderIsOwner: false };
  const turnTools = async (turn: ToolOptions) => {
    const docs = createStubTool("docs__search");
    setPluginToolMeta(docs, { pluginId: "bundle-mcp", optional: false });
    const mcp = applyFinalEffectiveToolPolicy({
      bundledTools: [docs],
      config: deniedConfig,
      conversationCapabilityProfile: await prepareConversationCapabilityProfile({
        config: deniedConfig,
        sessionKey,
        messageProvider: turn.messageProvider,
        senderId: turn.senderId,
        senderIsOwner: turn.senderIsOwner,
      }),
      warn: () => {},
      fixedListing: true,
    });
    return [...createOpenClawCodingTools(turn), ...mcp];
  };
  const full = await turnTools(owner);
  const denied = await turnTools(guest);
  expect(surface(denied)).toEqual(surface(full));
  const guestDocs = denied.find((tool) => tool.name === "docs__search")!;
  expect(isAgentToolExecutionAvailable(guestDocs)).toBe(false);
  expect(isAgentToolExecutionAvailable(full.find((tool) => tool.name === "docs__search")!)).toBe(
    true,
  );
  expect((await guestDocs.execute("search", {})).details).toMatchObject({ gated: true });
});

it("keeps the owner's write tools when a read-only participant starts the tool series", async () => {
  const { sessionKey, sessionConfig, operator } = await webchatSession();
  const sessionId = "read-only-participant-first";
  const lease = retainEmbeddedSessionPromptState(sessionId);
  onTestFinished(() => {
    lease[Symbol.dispose]();
    clearEmbeddedSessionPromptStates([sessionId]);
  });
  const entries: SessionEntry[] = [];
  const append = (customType: string, data: unknown) => {
    entries.push({
      type: "custom",
      customType,
      data: structuredClone(data),
      id: `checkpoint-${entries.length}`,
      parentId: null,
      timestamp: "2026-12-03T00:00:00Z",
    });
  };
  const routeKey = "anthropic/claude-test/anthropic-messages";
  const participant = prepareParticipationTestRun({
    kind: "send",
    profileId: "guest-profile",
    sessionKey,
    permission: "read-only",
  });
  const turn = async (participationCeiling?: ParticipationCeiling) => {
    const built = participationCeiling
      ? createOpenClawCodingToolsInternal({
          ...operator,
          unverifiedExecutionPolicy: true,
          senderId: "guest",
          senderIsOwner: false,
          pluginExecutionAuthority: participant.pluginExecutionAuthority,
        })
      : createOpenClawCodingTools(operator);
    const toolPolicy = selectSessionToolPolicyDigest(
      {
        config: sessionConfig,
        provider: "anthropic",
        modelId: "claude-test",
        codeModeOverride: false,
      },
      "main",
      participationCeiling,
      (candidate) =>
        hasSessionToolPin({
          state: lease.state,
          routeKey,
          toolPolicy: candidate,
          entries,
          coveredToolNames: built.map((tool) => tool.name),
        }),
    );
    const tools = prepareSessionToolSurface({
      state: lease.state,
      routeKey,
      toolPolicy,
      entries,
      tools: built,
      sessionId,
    });
    await persistSessionSystemPrompt(lease.state, append);
    return { built, tools };
  };
  const ceiling = participant.pluginExecutionAuthority.participationCeiling!;
  const guestFirst = await turn(ceiling);
  expect(guestFirst.built.map((tool) => tool.name)).not.toContain("write");
  const owner = await turn();
  expect(owner.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["write", "edit"]));
  expect(surface(owner.tools).toSorted()).toEqual(
    surface(createOpenClawCodingTools(operator)).toSorted(),
  );
  const guestAgain = await turn(ceiling);
  expect(surface(guestAgain.tools)).toEqual(surface(owner.tools));
  const write = guestAgain.tools.find((tool) => tool.name === "write")!;
  expect(isAgentToolExecutionAvailable(write)).toBe(false);
});

it("keeps one owner list across a participant turn in a shared session", async () => {
  const { sessionKey, operator } = await webchatSession();
  const participant = prepareParticipationTestRun({
    kind: "send",
    profileId: "guest-profile",
    sessionKey,
  });
  const ownerBefore = createOpenClawCodingTools(operator);
  const guestTurn = createOpenClawCodingToolsInternal({
    ...operator,
    unverifiedExecutionPolicy: true,
    senderId: "guest",
    senderIsOwner: false,
    pluginExecutionAuthority: participant.pluginExecutionAuthority,
  });
  const ownerAfter = createOpenClawCodingTools(operator);
  expect(surface(ownerAfter)).toEqual(surface(ownerBefore));
  expect(surface(guestTurn)).toEqual(surface(ownerBefore));
  const gated = guestTurn.filter((tool) => !isAgentToolExecutionAvailable(tool));
  const outside = gated.find(
    (tool) =>
      !participationAllowsTool(
        participant.pluginExecutionAuthority.participationCeiling!,
        tool.name,
      ),
  );
  expect(outside).toBeDefined();
  const refusal = await outside!.execute("participant-call", {});
  expect(refusal.details).toMatchObject({
    gated: true,
    participation: { status: "requestable", tool: outside!.name, sessionKey },
  });
  expect(isAgentToolExecutionAvailable(guestTurn.find((tool) => tool.name === "read")!)).toBe(true);
});

it("lists the owner's file mutation tools to a guest but refuses those outside its invitation", async () => {
  const { sessionKey, operator } = await webchatSession();
  const workspaceDir = sessionDirs.make();
  const seed = path.join(workspaceDir, "seed.txt");
  await fs.writeFile(seed, "seed");
  const owner = createOpenClawCodingTools({ ...operator, workspaceDir });
  const participant = prepareParticipationTestRun({
    kind: "send",
    profileId: "guest-profile",
    sessionKey,
    tools: ["exec", "read", "sessions_spawn", "sessions_yield"],
    source: {
      agentId: "main",
      sessionId: "webchat-session",
      lifecycleRevision: null,
      creatorProfileId: "creator",
      root: workspaceDir,
    },
  });
  const guestTurn = createOpenClawCodingToolsInternal({
    ...operator,
    workspaceDir,
    unverifiedExecutionPolicy: true,
    senderId: "guest",
    senderIsOwner: false,
    pluginExecutionAuthority: participant.pluginExecutionAuthority,
  });
  expect(surface(guestTurn)).toEqual(surface(owner));
  const calls = {
    write: { path: "guest.txt", content: "guest" },
    edit: { path: "seed.txt", edits: [{ oldText: "seed", newText: "edited" }] },
    apply_patch: { input: "*** Begin Patch\n*** Add File: guest.txt\n+guest\n*** End Patch" },
  };
  for (const [name, args] of Object.entries(calls)) {
    const tool = guestTurn.find((candidate) => candidate.name === name);
    expect(tool, name).toBeDefined();
    expect(isAgentToolExecutionAvailable(tool!), name).toBe(false);
    expect((await tool!.execute(`guest-${name}`, args)).details).toMatchObject({
      gated: true,
      participation: { status: "requestable", tool: name, sessionKey },
    });
  }
  await expect(fs.access(path.join(workspaceDir, "guest.txt"))).rejects.toThrow();
  await expect(fs.readFile(seed, "utf8")).resolves.toBe("seed");
});

it.each([
  ["quickjs", true],
  ["node", false],
] as const)(
  "gives a participant the owner's Code Mode surface and pin only under %s",
  async (executor, shared) => {
    const { sessionKey, sessionConfig, operator } = await webchatSession();
    const codeModeConfig: OpenClawConfig = {
      ...sessionConfig,
      tools: { ...sessionConfig.tools, codeMode: { enabled: true, executor } },
    };
    setRuntimeConfigSnapshot(codeModeConfig);
    const owner: ToolOptions = { ...operator, config: codeModeConfig };
    const participant = prepareParticipationTestRun({
      kind: "send",
      profileId: "guest-profile",
      sessionKey,
    });
    const authority = participant.pluginExecutionAuthority;
    const attempt = {
      config: codeModeConfig,
      provider: "anthropic",
      modelId: "claude-test",
      participationCeiling: authority.participationCeiling,
    };
    const compact = (tools: ReturnType<typeof createOpenClawCodingTools>, guest: boolean) => {
      const runtime = createAgentHarnessToolSurfaceRuntimeCore(
        {
          config: codeModeConfig,
          agentId: "main",
          sessionKey,
          modelToolsEnabled: true,
          codeModeOverride:
            guest && participationDisablesCodeMode(attempt, "main") ? false : undefined,
        },
        guest ? authority : undefined,
      );
      onTestFinished(runtime.cleanup);
      return runtime.compactTools(tools, { localModelLeanApplied: true }).tools;
    };
    const ownerTools = compact(createOpenClawCodingTools(owner), false);
    const guestTools = compact(
      createOpenClawCodingToolsInternal({
        ...owner,
        unverifiedExecutionPolicy: true,
        senderId: "guest",
        senderIsOwner: false,
        pluginExecutionAuthority: authority,
      }),
      true,
    );
    const ownerPin = resolveSessionToolPolicyDigest(codeModeConfig, "main");
    const guestPin = selectSessionToolPolicyDigest(
      attempt,
      "main",
      authority.participationCeiling,
      (toolPolicy) => toolPolicy === ownerPin,
    );
    expect(ownerTools.find((tool) => tool.name === "exec")).toSatisfy(isCodeModeControlTool);
    if (shared) {
      expect(surface(guestTools)).toEqual(surface(ownerTools));
      expect(guestPin).toBe(ownerPin);
      for (const name of ["exec", "wait"]) {
        const control = guestTools.find((tool) => tool.name === name);
        expect(control).toSatisfy(isCodeModeControlTool);
        expect(isAgentToolExecutionAvailable(control!)).toBe(true);
      }
    } else {
      expect(guestTools.some(isCodeModeControlTool)).toBe(false);
      expect(surface(guestTools)).not.toEqual(surface(ownerTools));
      expect(guestPin).not.toBe(ownerPin);
    }
  },
);

it("keeps the owner's Code Mode write tools when a read-only participant starts a QuickJS series", async () => {
  const { sessionKey, sessionConfig, operator } = await webchatSession();
  const quickjsConfig: OpenClawConfig = {
    ...sessionConfig,
    tools: { ...sessionConfig.tools, codeMode: { enabled: true, executor: "quickjs" } },
  };
  setRuntimeConfigSnapshot(quickjsConfig);
  const owner: ToolOptions = { ...operator, config: quickjsConfig };
  const sessionId = "read-only-participant-first-quickjs";
  const lease = retainEmbeddedSessionPromptState(sessionId);
  onTestFinished(() => {
    lease[Symbol.dispose]();
    clearEmbeddedSessionPromptStates([sessionId]);
  });
  const entries: SessionEntry[] = [];
  const append = (customType: string, data: unknown) => {
    entries.push({
      type: "custom",
      customType,
      data: structuredClone(data),
      id: `checkpoint-${entries.length}`,
      parentId: null,
      timestamp: "2026-12-03T00:00:00Z",
    });
  };
  const routeKey = "anthropic/claude-test/anthropic-messages";
  const authority = prepareParticipationTestRun({
    kind: "send",
    profileId: "guest-profile",
    sessionKey,
    permission: "read-only",
  }).pluginExecutionAuthority;
  const ceiling = authority.participationCeiling!;
  const attempt = { config: quickjsConfig, provider: "anthropic", modelId: "claude-test" };
  const turn = async (guest: boolean) => {
    const runtime = createAgentHarnessToolSurfaceRuntimeCore(
      {
        config: quickjsConfig,
        agentId: "main",
        sessionKey,
        modelToolsEnabled: true,
        codeModeOverride:
          guest &&
          participationDisablesCodeMode({ ...attempt, participationCeiling: ceiling }, "main")
            ? false
            : undefined,
      },
      guest ? authority : undefined,
    );
    onTestFinished(runtime.cleanup);
    const built = guest
      ? createOpenClawCodingToolsInternal({
          ...owner,
          unverifiedExecutionPolicy: true,
          senderId: "guest",
          senderIsOwner: false,
          pluginExecutionAuthority: authority,
        })
      : createOpenClawCodingTools(owner);
    const visible = runtime.compactTools(built, { localModelLeanApplied: true }).tools;
    const catalog = (runtime.toolSearchCatalogRef?.current?.entries ?? []).map(
      (entry) => entry.name,
    );
    const toolPolicy = selectSessionToolPolicyDigest(
      attempt,
      "main",
      guest ? ceiling : undefined,
      (candidate) =>
        hasSessionToolPin({
          state: lease.state,
          routeKey,
          toolPolicy: candidate,
          entries,
          coveredToolNames: built.map((tool) => tool.name),
        }),
    );
    const tools = prepareSessionToolSurface({
      state: lease.state,
      routeKey,
      toolPolicy,
      entries,
      tools: built,
      sessionId,
    });
    await persistSessionSystemPrompt(lease.state, append);
    return { built, catalog, toolPolicy, tools, visible };
  };
  const guestFirst = await turn(true);
  expect(guestFirst.visible.some(isCodeModeControlTool)).toBe(true);
  expect(guestFirst.built.map((tool) => tool.name)).not.toContain("write");
  expect(guestFirst.catalog).not.toContain("write");
  const ownerTurn = await turn(false);
  expect(ownerTurn.toolPolicy).not.toBe(guestFirst.toolPolicy);
  expect(ownerTurn.catalog).toEqual(expect.arrayContaining(["write", "edit"]));
  expect(surface(ownerTurn.tools).toSorted()).toEqual(surface(ownerTurn.built).toSorted());
  expect(ownerTurn.tools.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(["write", "edit"]),
  );
  const guestAgain = await turn(true);
  expect(guestAgain.visible.some(isCodeModeControlTool)).toBe(true);
  expect(guestAgain.toolPolicy).toBe(ownerTurn.toolPolicy);
  expect(surface(guestAgain.tools)).toEqual(surface(ownerTurn.tools));
});
