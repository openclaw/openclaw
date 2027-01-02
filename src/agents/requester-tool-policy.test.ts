import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { prepareReplyToolAuthority } from "../auto-reply/reply/reply-tool-authority.js";
import type { ChannelGroupContext } from "../channels/plugins/types.core.js";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import { mergeSessionOrigin } from "../config/sessions/metadata-projection.js";
import { deriveSessionOrigin } from "../config/sessions/metadata.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GroupToolPolicyConfig } from "../config/types.tools.js";
import {
  consumeSubagentCompletionToolHandoff,
  registerSubagentCompletionToolHandoff,
} from "../gateway/subagent-completion-tool-handoff.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import {
  prepareAgentHarnessNativeToolPolicies,
  resolvePluginHarnessToolPolicies,
} from "./harness/execution-environment.js";
import { isOwnerWebChatTurn, resolveRequesterToolPolicies } from "./requester-tool-policy.js";
import type { TrustedSubagentCompletionHandoff } from "./subagents/announce/subagent-announce-handoff.js";
import { withPreparedSessionCapabilityRead } from "./subagents/spawn/subagent-session-store.js";
import { isToolAllowedByPolicies, isToolAllowedByPolicyName } from "./tool-policy-match.js";
import { collectExplicitAllowlist } from "./tool-policy.js";
import { resolveWebSearchToolPolicy } from "./web-search-tool-policy.js";

const codex = await loadBundledPluginFacade<{
  CODEX_NATIVE_TOOL_REQUIREMENTS: readonly string[];
  CODEX_TOOL_POLICY_SAFE_DENY_NAMES: readonly string[];
}>({ pluginId: "codex", artifactBasename: "test-api.js" });
const discord = await loadBundledPluginFacade<{
  resolveDiscordGroupToolPolicy: (params: ChannelGroupContext) => GroupToolPolicyConfig | undefined;
}>({ pluginId: "discord", artifactBasename: "api.js" });
const { msteamsPlugin } = await loadBundledPluginFacade<{
  msteamsPlugin: Pick<ChannelPlugin, "groups">;
}>({ pluginId: "msteams", artifactBasename: "api.js" });
const slack = await loadBundledPluginFacade<{
  resolveSlackGroupToolPolicy: (params: ChannelGroupContext) => GroupToolPolicyConfig | undefined;
}>({ pluginId: "slack", artifactBasename: "api.js" });

const ownerOrigin = { sessionKey: "agent:main:subagent:older", messageProvider: "webchat" };

describe("resolveRequesterToolPolicies", () => {
  const parentRoom = "agent:main:telegram:group:-100123";

  const requester = "agent:main:discord:direct:alice";
  const runtimeDeny = { deny: ["group:runtime", "group:fs"] };
  const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-requester-policy-");
  let tempDir: string;
  let storePath: string;

  beforeEach(() => {
    tempDir = sessionDirs.make();
    storePath = path.join(tempDir, "sessions.json");
  });

  async function writeSession(sessionKey: string, patch: Partial<SessionEntry>) {
    await replaceSessionEntry({ storePath, sessionKey }, {
      sessionId: `${sessionKey}-session`,
      updatedAt: Date.now(),
      ...patch,
    } as SessionEntry);
  }

  function config(overrides: OpenClawConfig = {}): OpenClawConfig {
    return {
      ...overrides,
      session: { ...overrides.session, store: storePath },
      tools: {
        ...overrides.tools,
        toolsBySender: {
          "*": { deny: ["group:runtime", "group:fs"] },
          "id:alice": {},
          ...overrides.tools?.toolsBySender,
        },
      },
    };
  }

  function resolvePolicy(params: Parameters<typeof resolveRequesterToolPolicies>[0]) {
    return withPreparedSessionCapabilityRead(() =>
      resolveRequesterToolPolicies({ config: config(), agentId: "main", ...params }),
    );
  }

  function writeChild(sessionKey: string, patch: Partial<SessionEntry> = {}) {
    return writeSession(sessionKey, {
      spawnedBy: requester,
      spawnDepth: 1,
      subagentRole: "orchestrator",
      subagentControlScope: "children",
      inheritedToolPolicyVersion: 1,
      ...patch,
    });
  }

  function expectCurrentPolicy(result: ReturnType<typeof resolveRequesterToolPolicies>) {
    expectCurrentSource(result);
    expect(result.senderPolicy).toEqual(runtimeDeny);
  }

  function expectCurrentSource(result: ReturnType<typeof resolveRequesterToolPolicies>) {
    expect(result).toMatchObject({ delegated: false, requesterPolicySource: "current-request" });
  }

  function workerConfig(overrides: OpenClawConfig = {}) {
    return config({
      agents: {
        entries: {
          front: { subagents: { allowAgents: ["worker"], delegateToolsTo: ["worker"] } },
          worker: {},
        },
      },
      ...overrides,
    });
  }

  function expectInherited(
    result: ReturnType<typeof resolveRequesterToolPolicies>,
    source: "persisted-child" | "completion-handoff",
    policy: { allow?: string[]; deny?: string[] },
  ) {
    expect(result).toMatchObject({ delegated: true, requesterPolicySource: source });
    expect(result.inheritedToolPolicy).toEqual(policy);
  }

  it("retains dashboard delegation and revocation fallback without an injected capability store", async () => {
    const root = "agent:front:main";
    const visible = "agent:worker:dashboard:coding";
    const helper = "agent:worker:subagent:helper";
    const cfg = workerConfig({
      tools: { toolsBySender: { "*": {} } },
    });
    const delegatedToolPolicy = {
      requesterSessionKey: root,
      targetAgentId: "worker",
      deny: [],
      requesterDeny: ["exec"],
    };
    const visibleEntry: SessionEntry = {
      sessionId: `${visible}-session`,
      updatedAt: 1,
      spawnDepth: 1,
      spawnedBy: root,
      inheritedToolPolicyVersion: 1,
      inheritedToolDeny: ["exec"],
      delegatedToolPolicy,
    };
    await writeSession(visible, visibleEntry);
    await writeSession(helper, {
      spawnDepth: 2,
      spawnedBy: visible,
      inheritedToolPolicyVersion: 1,
      inheritedToolDeny: ["exec"],
      delegatedToolPolicy: { ...delegatedToolPolicy, requesterDeny: [] },
    });
    const resolve = () =>
      resolveRequesterToolPolicies({
        config: cfg,
        sessionKey: visible,
        preparedSessionEntry: { sessionKey: visible, entry: visibleEntry },
        ...completionHandoffFacts(helper, visible),
      });
    const resolved = await withPreparedSessionCapabilityRead(resolve);
    expect(resolved.delegatedToolPolicy).toMatchObject({
      requesterSessionKey: root,
      targetAgentId: "worker",
    });
    expect(resolved.inheritedToolPolicy?.deny ?? []).not.toContain("exec");
    const harness = await withPreparedSessionCapabilityRead(() =>
      resolvePluginHarnessToolPolicies(
        {
          config: cfg,
          agentId: "worker",
          sessionKey: visible,
          preparedSessionEntry: visibleEntry,
          provider: "fixture",
          modelId: "fixture",
        },
        resolved.subagentPolicy?.deny,
      ),
    );
    expect(harness.toolPolicyRestricted).toBe(true);
    cfg.agents!.entries!.front!.subagents!.delegateToolsTo = [];
    expect((await withPreparedSessionCapabilityRead(resolve)).inheritedToolPolicy?.deny).toContain(
      "exec",
    );
  });

  function completionHandoffFacts(sourceSessionKey: string, targetSessionKey: string) {
    const targetSessionId = `${targetSessionKey}-session`;
    return {
      trustedInternalHandoff: {
        kind: "subagent-completion" as const,
        sourceSessionKey,
        targetSessionKey,
        targetSessionId,
        provider: "openai",
        model: "gpt-test",
      },
      sessionId: targetSessionId,
      modelProvider: "openai",
      modelId: "gpt-test",
      inputProvenance: {
        kind: "inter_session" as const,
        sourceSessionKey,
        sourceTool: "subagent_announce",
      },
    };
  }

  it.each([true, false])(
    "scopes inherited completion policy without changing the child (restricted: %s)",
    async (restricted) => {
      const parent = "agent:main:main";
      const child = "agent:main:subagent:completion";
      const cfg = config({ tools: { toolsBySender: { "*": {} } } });
      await writeChild(child, { spawnedBy: parent, inheritedToolDeny: restricted ? ["exec"] : [] });
      const handoff = completionHandoffFacts(child, parent);
      const resolve = (sessionKey: string, completion = false) =>
        withPreparedSessionCapabilityRead(() =>
          resolvePluginHarnessToolPolicies({
            config: cfg,
            agentId: "main",
            sessionKey,
            preparedSessionEntry: null,
            provider: "openai",
            modelId: "gpt-test",
            ...(completion ? handoff : {}),
          }),
        );

      const owner = await resolve(parent);
      const completion = await resolve(parent, true);
      const resumedOwner = await resolve(parent);
      expect(owner).toMatchObject({ toolPolicyRestricted: false, toolPolicyScope: "conversation" });
      if (restricted) {
        expect(completion.runtimePolicies).toContainEqual({ deny: ["exec"] });
      }
      expect(completion).toMatchObject({
        toolPolicyRestricted: restricted,
        toolPolicyScope: restricted ? "turn" : "conversation",
      });
      expect(resumedOwner).toEqual(owner);
      expect(await resolve(child)).toMatchObject({
        toolPolicyRestricted: true,
        toolPolicyScope: "conversation",
      });
    },
  );

  const codexHarness = {
    id: "codex",
    label: "Codex",
    conversationToolPolicySupport: "exact" as const,
    conversationToolPolicySafeDenyTools: codex.CODEX_TOOL_POLICY_SAFE_DENY_NAMES,
    conversationToolPolicyNativeTools: codex.CODEX_NATIVE_TOOL_REQUIREMENTS,
  };

  it("keeps the chat scope and forwards a non-owner's saved denies to Codex", async () => {
    const sessionKey = "agent:main:main";
    const child = "agent:main:subagent:helper";
    await writeChild(child, {
      spawnedBy: sessionKey,
      inheritedToolPolicyScope: "conversation",
      inheritedToolDeny: ["computer", "plugins", "session_project"],
    });
    const params = {
      config: config(),
      agentId: "main",
      sessionKey,
      preparedSessionEntry: null,
      provider: "openai",
      senderIsOwner: false,
      ...completionHandoffFacts(child, sessionKey),
    };
    const result = await prepareAgentHarnessNativeToolPolicies(params, codexHarness);
    expect(result).toMatchObject({ toolPolicyScope: "conversation", toolPolicyRestricted: false });
    expect(result.safeDeniedToolNames).toEqual(expect.arrayContaining(["computer", "plugins"]));
    expect(isToolAllowedByPolicies("session_project", result.runtimePolicies)).toBe(false);

    const switched = await prepareAgentHarnessNativeToolPolicies(params, {
      id: "acp-antigravity",
      label: "Antigravity",
      conversationToolPolicySupport: "exact",
      conversationToolPolicySafeDenyTools: ["read", "exec"],
    });
    expect(switched).toMatchObject({ toolPolicyScope: "turn", toolPolicyRestricted: true });
  });

  it("drops the stored helper scope when the Telegram room adds a restriction", async () => {
    const sessionKey = "agent:main:telegram:group:dev";
    const child = "agent:main:subagent:helper";
    await writeChild(child, {
      spawnedBy: sessionKey,
      inheritedToolPolicyScope: "conversation",
      inheritedToolAllow: [...codex.CODEX_NATIVE_TOOL_REQUIREMENTS, "sessions_spawn"],
    });
    const resolve = (channels?: OpenClawConfig["channels"]) =>
      prepareAgentHarnessNativeToolPolicies(
        {
          config: config({ tools: { profile: "coding" }, channels }),
          agentId: "main",
          sessionKey,
          preparedSessionEntry: null,
          provider: "openai",
          ...completionHandoffFacts(child, sessionKey),
        },
        codexHarness,
      );

    const before = await resolve();
    expect(before).toMatchObject({ toolPolicyScope: "conversation", toolPolicyRestricted: false });
    expect(isToolAllowedByPolicies("sessions_create", before.runtimePolicies)).toBe(false);
    const after = await resolve({ telegram: { groups: { dev: { tools: { deny: ["exec"] } } } } });
    expect(after).toMatchObject({ toolPolicyScope: "turn", toolPolicyRestricted: true });
  });

  it.each([
    { who: "nobody signed in", origin: undefined, denied: true },
    {
      who: "a signed-in person in this chat",
      origin: { sessionKey: "agent:main:subagent:older", operatorProfileId: "bob" },
      denied: true,
    },
    {
      who: "a signed-in person from another chat",
      origin: { sessionKey: "agent:main:main", operatorProfileId: "bob" },
      denied: false,
    },
  ])(
    "applies the parent room's tool rules to an older child chat: $who",
    async ({ origin, denied }) => {
      const policies = await resolvePolicy({
        config: config({
          channels: { telegram: { groups: { "-100123": { tools: { deny: ["web_search"] } } } } },
        }),
        agentId: "main",
        sessionKey: "agent:main:subagent:older",
        spawnedBy: "agent:main:telegram:group:-100123",
        requesterOrigin: origin,
      });
      expect(isToolAllowedByPolicyName("web_search", policies.groupPolicy)).toBe(!denied);
    },
  );

  it.each([
    { chat: "a group's helper", entry: { spawnedBy: parentRoom }, person: "bob", denied: true },
    { chat: "a group's helper", entry: { spawnedBy: parentRoom }, person: undefined, denied: true },
    {
      chat: "a chat opened by a group's agent",
      entry: { $creatorSession: { sessionKey: parentRoom } },
      person: "bob",
      denied: true,
    },
    {
      chat: "a group's helper with saved limits",
      entry: {
        spawnedBy: parentRoom,
        spawnDepth: 1,
        inheritedToolPolicyVersion: 1,
        inheritedToolDeny: ["exec"],
      },
      person: "bob",
      denied: true,
      saved: ["exec"],
    },
    {
      chat: "a group's helper with saved limits, by the owner",
      entry: {
        spawnedBy: parentRoom,
        spawnDepth: 1,
        inheritedToolPolicyVersion: 1,
        inheritedToolDeny: ["exec"],
      },
      person: "bob",
      requesterIsOwner: true,
      denied: false,
      saved: ["exec"],
    },
    {
      chat: "a direct chat's helper",
      entry: { spawnedBy: "agent:main:telegram:direct:42" },
      person: "bob",
      denied: false,
    },
    { chat: "a chat without a parent", entry: {}, person: "bob", denied: false },
    { chat: "the group itself", entry: {}, person: "bob", denied: true, key: parentRoom },
    { chat: "the group itself", entry: {}, person: undefined, denied: true, key: parentRoom },
    {
      chat: "the group itself, by the owner",
      entry: {},
      person: "bob",
      requesterIsOwner: true,
      denied: false,
      key: parentRoom,
    },
    {
      chat: "a direct chat itself",
      entry: {},
      person: "bob",
      denied: false,
      key: "agent:main:telegram:direct:42",
    },
    {
      chat: "a direct chat of an account named group",
      entry: {},
      person: "bob",
      denied: false,
      key: "agent:main:telegram:group:direct:42",
    },
  ])(
    "applies the room's tool rules to web chat in $chat (person=$person)",
    async ({ entry, person, requesterIsOwner, denied, saved, key }) => {
      const sessionKey = key ?? "agent:main:subagent:older";
      const policies = await resolvePolicy({
        config: config({
          channels: {
            telegram: {
              groups: {
                "*": { tools: { deny: ["web_fetch"] } },
                "-100123": { tools: { deny: ["web_search"] } },
              },
            },
          },
        }),
        agentId: "main",
        sessionKey,
        preparedSessionCapabilityStore: { [sessionKey]: entry },
        requesterIsOwner,
        spawnedBy: requesterIsOwner ? parentRoom : undefined,
        requesterOrigin: {
          sessionKey,
          operatorProfileId: person,
          messageProvider: "webchat",
          chatType: "direct",
        },
      });
      expect(isToolAllowedByPolicyName("web_search", policies.groupPolicy)).toBe(!denied);
      expect(isToolAllowedByPolicyName("web_fetch", policies.groupPolicy)).toBe(true);
      expect(policies.inheritedToolPolicy?.deny).toEqual(saved);
    },
  );

  it.each([
    { chat: "the group", key: parentRoom, saved: "work", denied: true },
    { chat: "a helper chat", key: "agent:main:subagent:older", saved: "work", denied: true },
    { chat: "the group", key: parentRoom, saved: "work", named: "other", denied: true },
    { chat: "the group", key: parentRoom, saved: "other", named: "work", denied: false },
    { chat: "the group", key: parentRoom, saved: undefined, named: "work", denied: true },
  ])(
    "uses the account saved on the group for web chat in $chat (saved=$saved, named=$named)",
    async ({ key, saved, named, denied }) => {
      const groups = { "-100123": { tools: { deny: ["web_search"] } } };
      const room: Partial<SessionEntry> = saved
        ? {
            delivery: {
              kind: "external",
              route: { channel: "telegram", accountId: saved, target: { to: "-100123" } },
              context: { channel: "telegram", to: "-100123", accountId: saved },
              origin: { provider: "telegram", accountId: saved },
            },
          }
        : {};
      await writeSession(parentRoom, room);
      if (key !== parentRoom) {
        await writeSession(key, { spawnedBy: parentRoom });
      }
      const policies = await resolvePolicy({
        config: config({
          channels: { telegram: { accounts: { work: { groups }, other: { groups: {} } } } },
        }),
        sessionKey: key,
        requesterOrigin: {
          sessionKey: key,
          messageProvider: "webchat",
          chatType: "direct",
          accountId: named,
          senderId: "bob",
        },
      });
      expect(isToolAllowedByPolicyName("web_search", policies.groupPolicy)).toBe(!denied);
    },
  );

  it.each<{
    saved?: string;
    named?: string;
    standard?: string;
    assigned?: string[];
    byPlugin?: boolean;
    limits: string;
    denied: boolean;
  }>([
    { saved: "gone", limits: "default", denied: true },
    { saved: "off", limits: "default", denied: true },
    { saved: "off", limits: "off", denied: false },
    { saved: "off", named: "off", limits: "default", denied: true },
    { saved: "off", named: "off", limits: "off", denied: false },
    { saved: "gone", named: "work", limits: "default", denied: true },
    { saved: "work", limits: "default", denied: false },
    { saved: "work", limits: "work", denied: true },
    { saved: "gone", standard: "work", limits: "work", denied: true },
    { saved: "gone", standard: "work", limits: "default", denied: false },
    { saved: undefined, standard: "work", limits: "work", denied: true },
    { saved: "gone", standard: "work", byPlugin: true, limits: "off", denied: true },
    { saved: undefined, standard: "gone", limits: "default", denied: true },
    { saved: "off", standard: "off", limits: "default", denied: true },
    { saved: "off", standard: "off", limits: "off", denied: false },
    { saved: "default", standard: "work", limits: "default", denied: true },
    { saved: "default", standard: "work", limits: "work", denied: false },
    { saved: "gone", assigned: ["gone"], limits: "default", denied: true },
    { saved: "gone", assigned: ["gone"], standard: "work", limits: "work", denied: true },
    { saved: "gone", assigned: ["gone"], standard: "work", limits: "default", denied: false },
    { saved: "gone", assigned: ["gone", "work"], limits: "work", denied: true },
    { saved: "gone", assigned: ["gone", "off", "work"], limits: "default", denied: false },
    { saved: "gone", assigned: ["env", "work"], limits: "default", denied: true },
    { saved: "gone", assigned: ["env", "work"], limits: "work", denied: false },
    { saved: "work", assigned: ["default", "work"], limits: "work", denied: true },
    { saved: "work", assigned: ["default", "work"], limits: "default", denied: false },
    { saved: "env", assigned: ["env"], limits: "default", denied: false },
  ])(
    "uses a saved bot's rules only while it runs (saved=$saved, named=$named, assigned=$assigned, default=$standard, limits=$limits)",
    async (row) => {
      const assignedIds = (cfg: OpenClawConfig) =>
        (cfg.bindings ?? []).flatMap(({ match }) => match.accountId ?? []);
      const plugin = createChannelTestPluginBase({
        id: "telegram",
        config: {
          listAccountIds: (cfg) => ["default", "work", "off", "env", ...assignedIds(cfg)],
          defaultAccountId: (cfg) => assignedIds(cfg)[0] ?? row.standard ?? "default",
        },
      });
      const groupRules: ChannelPlugin["groups"] = {
        resolveToolPolicy: ({ accountId }) =>
          accountId === "work" ? { deny: ["web_search"] } : undefined,
      };
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "telegram",
            source: "test",
            plugin: row.byPlugin ? { ...plugin, groups: groupRules } : plugin,
          },
        ]),
      );
      onTestFinished(resetPluginRuntimeStateForTest);
      await writeSession(parentRoom, {
        delivery: {
          kind: "external",
          route: { channel: "telegram", accountId: row.saved, target: { to: "-100123" } },
          context: { channel: "telegram", to: "-100123", accountId: row.saved },
          origin: { provider: "telegram", accountId: row.saved },
        },
      });
      const groups = { "-100123": { tools: { deny: ["web_search"] } } };
      const policies = await resolvePolicy({
        config: config({
          channels: {
            telegram: {
              accounts: {
                default: { groups: {} },
                work: { groups: {} },
                off: { enabled: false, groups: {} },
                [row.limits]: { enabled: row.limits !== "off", groups },
              },
            },
          },
          bindings: row.assigned?.map((accountId) => ({
            agentId: "main",
            match: { channel: "telegram", accountId },
          })),
        }),
        sessionKey: parentRoom,
        requesterOrigin: {
          sessionKey: parentRoom,
          messageProvider: "webchat",
          chatType: "direct",
          accountId: row.named,
          senderId: "bob",
        },
      });
      expect(isToolAllowedByPolicyName("web_search", policies.groupPolicy)).toBe(!row.denied);
    },
  );

  const expectRoomRule = async (params: {
    provider: string;
    groups: ChannelPlugin["groups"];
    room: string;
    thread?: string;
    space: string;
    channels: OpenClawConfig["channels"];
    denied: boolean;
  }) => {
    const { provider, groups, room } = params;
    const plugin = { ...createChannelTestPluginBase({ id: provider }), groups };
    setActivePluginRegistry(createTestRegistry([{ pluginId: provider, source: "test", plugin }]));
    onTestFinished(resetPluginRuntimeStateForTest);
    const target = `channel:${room.split(":").slice(4).join(":")}`;
    const sessionKey = params.thread ? `${room}:thread:${params.thread}` : room;
    await writeSession(sessionKey, {
      space: params.space,
      delivery: {
        kind: "external",
        route: { channel: provider, target: { to: target } },
        context: { channel: provider, to: target },
        origin: {
          provider,
          chatType: "channel",
          accountId: "default",
          threadId: params.thread,
        },
      },
    });
    const policies = await resolvePolicy({
      config: config({ channels: params.channels }),
      sessionKey,
      requesterOrigin: {
        sessionKey,
        messageProvider: "webchat",
        chatType: "direct",
        senderId: "bob",
      },
    });
    expect(isToolAllowedByPolicyName("web_search", policies.groupPolicy)).toBe(!params.denied);
  };
  const noSearch = { tools: { deny: ["web_search"] } };
  const search = { tools: { allow: ["web_search"] } };
  type DiscordLimits = {
    tools?: GroupToolPolicyConfig;
    toolsBySender?: Record<string, GroupToolPolicyConfig>;
  };
  it.each<{
    where: string;
    helper?: boolean;
    thread?: string;
    name?: string;
    server: DiscordLimits;
    channels: Record<string, DiscordLimits>;
    denied: boolean;
  }>([
    { where: "a channel", server: noSearch, channels: {}, denied: true },
    { where: "a helper chat", helper: true, server: noSearch, channels: {}, denied: true },
    {
      where: "a channel with its own rule",
      server: noSearch,
      channels: { "777": search },
      denied: false,
    },
    {
      where: "a channel named in the config",
      server: noSearch,
      channels: { ops: search },
      denied: false,
    },
    {
      where: "a channel, for a person with an exception",
      server: { ...noSearch, toolsBySender: { "id:bob": {} } },
      channels: {},
      denied: false,
    },
    { where: "a thread", thread: "777", server: noSearch, channels: {}, denied: true },
    {
      where: "a thread whose channel allows it",
      thread: "777",
      server: noSearch,
      channels: { "777": search },
      denied: false,
    },
    {
      where: "a thread whose channel blocks it",
      thread: "777",
      server: {},
      channels: { "777": noSearch },
      denied: true,
    },
    {
      where: "a thread with its own rule",
      thread: "777",
      server: {},
      channels: { "555": search, "777": noSearch },
      denied: false,
    },
    {
      where: "a thread whose channel is only named in the config",
      thread: "777",
      server: noSearch,
      channels: { ops: search },
      denied: false,
    },
    {
      where: "a thread whose channel is blocked by name",
      thread: "777",
      server: search,
      channels: { ops: noSearch },
      denied: true,
    },
    {
      where: "a thread named like another channel's rule",
      thread: "777",
      server: {},
      channels: { plans: noSearch },
      denied: false,
    },
    {
      where: "a channel with a shortened name in the config",
      name: "café",
      server: {},
      channels: { caf: noSearch },
      denied: true,
    },
    {
      where: "a channel with an underscore in its name",
      name: "ops_team",
      server: {},
      channels: { ops_team: noSearch },
      denied: true,
    },
    {
      where: "a thread whose channel's name is no longer known",
      thread: "777",
      name: "",
      server: noSearch,
      channels: { ops: search },
      denied: true,
    },
    {
      where: "a thread of a channel with a shortened name in the config",
      thread: "777",
      name: "café",
      server: {},
      channels: { caf: noSearch },
      denied: true,
    },
    {
      where: "a thread saved without its channel",
      thread: "",
      server: noSearch,
      channels: {},
      denied: false,
    },
  ])("applies a Discord server's rules to web chat in $where", async (row) => {
    const plugin = {
      ...createChannelTestPluginBase({ id: "discord" }),
      groups: { resolveToolPolicy: discord.resolveDiscordGroupToolPolicy },
    };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "discord", source: "test", plugin }]));
    onTestFinished(resetPluginRuntimeStateForTest);
    const id = row.thread === undefined ? "777" : "555";
    const channelName = row.name ?? "ops";
    const room = `agent:main:discord:channel:${id}`;
    const context = {
      Provider: "discord",
      OriginatingChannel: "discord",
      ChatType: "channel",
      AccountId: "default",
      ...(row.thread === undefined
        ? {}
        : {
            MessageThreadId: id,
            ThreadParentId: row.thread || undefined,
          }),
    };
    const before = deriveSessionOrigin({
      ...context,
      GroupPolicyChannel: row.thread === "" ? undefined : "ops",
    });
    const origin = mergeSessionOrigin(
      before,
      deriveSessionOrigin({
        ...context,
        GroupPolicyChannel: row.thread === "" ? undefined : channelName,
      }),
    )!;
    await writeSession(room, {
      space: "900",
      groupChannel: row.thread === undefined ? `#${channelName.replaceAll("_", "-")}` : "#plans",
      delivery: {
        kind: "external",
        route: { channel: "discord", target: { to: `channel:${id}` } },
        context: { channel: "discord", to: `channel:${id}` },
        origin,
      },
    });
    const sessionKey = row.helper ? "agent:main:subagent:older" : room;
    if (row.helper) {
      await writeSession(sessionKey, { spawnedBy: room });
    }
    const cfg = config({
      channels: { discord: { guilds: { "900": { ...row.server, channels: row.channels } } } },
    });
    const policies = await resolvePolicy({
      config: cfg,
      sessionKey,
      requesterOrigin: {
        sessionKey,
        messageProvider: "webchat",
        chatType: "direct",
        senderId: "bob",
      },
    });
    expect(isToolAllowedByPolicyName("web_search", policies.groupPolicy)).toBe(!row.denied);
    if (row.thread !== "") {
      const inDiscord = discord.resolveDiscordGroupToolPolicy({
        cfg,
        accountId: "default",
        groupId: id,
        groupParentId: row.thread,
        groupChannel: channelName,
        groupSpace: "900",
        senderId: "bob",
      });
      expect(isToolAllowedByPolicyName("web_search", inDiscord)).toBe(!row.denied);
    }
  });

  it.each([
    { team: noSearch, channel: search, denied: false },
    { team: noSearch, channel: undefined, denied: true },
    { thread: "1700000000000", team: noSearch, channel: search, denied: false },
    { thread: "1700000000000", team: noSearch, channel: undefined, denied: true },
  ])(
    "applies a team's rules to web chat in Teams (thread: $thread, denied: $denied)",
    async (row) => {
      const channel = "19:channel@thread.tacv2";
      const groups = msteamsPlugin.groups;
      await expectRoomRule({
        provider: "msteams",
        groups,
        room: `agent:main:msteams:channel:${channel}`,
        thread: row.thread,
        space: "team-1",
        channels: {
          msteams: {
            teams: {
              "team-1": { ...row.team, channels: row.channel ? { [channel]: row.channel } : {} },
            },
          },
        },
        denied: row.denied,
      });
    },
  );

  it.each([
    { everywhere: noSearch, channel: search, denied: false },
    { everywhere: search, channel: noSearch, denied: true },
  ])("applies a Slack channel's own rule to web chat (denied: $denied)", async (row) => {
    await expectRoomRule({
      provider: "slack",
      groups: { resolveToolPolicy: slack.resolveSlackGroupToolPolicy },
      room: "agent:main:slack:channel:c0123456789",
      space: "T0123456789",
      channels: { slack: { channels: { "*": row.everywhere, C0123456789: row.channel } } },
      denied: row.denied,
    });
  });

  it.each([
    { chatType: "direct" as const, denied: false },
    { chatType: "channel" as const, denied: true },
  ])("follows the saved conversation kind in a room-shaped chat ($chatType)", async (row) => {
    const sessionKey = "agent:main:matrix:channel:!room:example.org";
    await writeSession(sessionKey, {
      delivery: {
        kind: "external",
        route: { channel: "matrix", target: { to: "room:!room:example.org" } },
        context: { channel: "matrix", to: "room:!room:example.org" },
        origin: { provider: "matrix", chatType: row.chatType },
      },
    });
    const policies = await resolvePolicy({
      config: config({
        channels: { matrix: { groups: { "*": { tools: { deny: ["web_search"] } } } } },
      }),
      sessionKey,
      requesterOrigin: {
        sessionKey,
        messageProvider: "webchat",
        chatType: "direct",
        senderId: "bob",
      },
    });
    expect(isToolAllowedByPolicyName("web_search", policies.groupPolicy)).toBe(!row.denied);
  });

  it("doesn't apply the room's tool rules when no requester was captured", async () => {
    const policies = await resolvePolicy({
      config: config({
        channels: { telegram: { groups: { "-100123": { tools: { deny: ["read"] } } } } },
      }),
      agentId: "main",
      sessionKey: parentRoom,
      preparedSessionCapabilityStore: { [parentRoom]: {} },
      messageProvider: "webchat",
      chatType: "direct",
    });
    expect(isToolAllowedByPolicyName("read", policies.groupPolicy)).toBe(true);
  });

  it.each([
    { run: "the owner's web chat", expected: true },
    { run: "another person's web chat", senderIsOwner: false, expected: false },
    { run: "a run without a recorded sender", requesterOrigin: undefined, expected: false },
    { run: "a scheduled run", scheduledToolPolicy: { mode: "account" }, expected: false },
    {
      run: "a follow-up for someone else",
      requesterOrigin: { ...ownerOrigin, asker: { ...ownerOrigin, senderId: "bob" } },
      expected: false,
    },
  ])("only counts a verified owner's own web chat as the owner's: $run", (row) => {
    expect(
      isOwnerWebChatTurn({
        messageProvider: "webchat",
        senderIsOwner: true,
        requesterOrigin: ownerOrigin,
        ...row,
      }),
    ).toBe(row.expected);
  });

  it("limits a script without a scheduled policy to its owner's tools", () => {
    const owner = { messageProvider: "webchat", senderId: "bob" };
    const resolve = (scheduledOwnerSender?: typeof owner) =>
      resolveRequesterToolPolicies({
        config: {
          session: { store: storePath },
          tools: { toolsBySender: { "id:bob": { deny: ["exec"] } } },
        },
        sessionKey: requester,
        scheduledOwnerSender,
      }).senderPolicy;
    expect(resolve(owner)).toEqual({ deny: ["exec"] });
    expect(resolve()).toBeUndefined();
  });

  it("keeps an owner's optional tool opt-in out of a combined scheduled limit", () => {
    const result = resolveRequesterToolPolicies({
      config: {
        session: { store: storePath },
        tools: { toolsBySender: { "id:bob": { alsoAllow: ["group:fs"] } } },
        channels: {
          telegram: { groups: { dev: { toolsBySender: { "id:bob": { deny: ["exec"] } } } } },
        },
      },
      sessionKey: "agent:main:telegram:group:dev",
      senderPolicyMode: "never",
      scheduledOwnerSender: { messageProvider: "telegram", senderId: "bob" },
    });
    expect(result.senderPolicy).toEqual({ deny: ["exec"] });
    const withDeny = resolveRequesterToolPolicies({
      config: {
        session: { store: storePath },
        tools: {
          toolsBySender: { "id:bob": { alsoAllow: ["group:fs"], deny: ["process"] } },
        },
        channels: {
          telegram: { groups: { dev: { toolsBySender: { "id:bob": { deny: ["exec"] } } } } },
        },
      },
      sessionKey: "agent:main:telegram:group:dev",
      senderPolicyMode: "never",
      scheduledOwnerSender: { messageProvider: "telegram", senderId: "bob" },
    });
    expect(withDeny.senderPolicy).toEqual({ deny: ["process", "exec"] });
    expect(collectExplicitAllowlist([withDeny.senderPolicy])).toEqual([]);
    const wildcard = resolveRequesterToolPolicies({
      config: {
        session: { store: storePath },
        tools: { toolsBySender: { "id:bob": { allow: ["*"], deny: ["process"] } } },
      },
      sessionKey: requester,
      senderPolicyMode: "never",
      scheduledOwnerSender: { messageProvider: "webchat", senderId: "bob" },
    });
    expect(wildcard.senderPolicy).toEqual({ deny: ["process"] });
  });

  it("classifies sender/channel restriction provenance", () => {
    const policy = { allow: ["read", "sessions_spawn"] };
    for (const source of ["sender", "conversation"] as const) {
      const result = resolveRequesterToolPolicies({
        config: config({
          tools: {
            allow: ["read", "sessions_spawn"],
            toolsBySender: { "id:alice": source === "sender" ? policy : {} },
          },
        }),
        sessionKey: requester,
        senderId: "alice",
        ...(source === "conversation" ? { conversationPolicy: policy } : {}),
      });
      expect(result.inheritedToolPolicySource).toBe("sender");
    }
  });

  it.each([
    "current",
    "retained channel owner",
    "revoked",
    "stale requester",
    "external sender",
    "different allow",
    "different deny",
    "different source",
    "missing lineage",
  ])("resolves a settled batch with %s authority", async (authority) => {
    const targetSessionKey = "agent:main:main";
    const sourceSessionKeys = ["agent:main:subagent:first", "agent:main:subagent:second"] as const;
    for (const [index, sessionKey] of sourceSessionKeys.entries()) {
      await writeSession(sessionKey, {
        spawnedBy: targetSessionKey,
        spawnDepth: 1,
        inheritedToolPolicyVersion: index === 1 && authority === "missing lineage" ? undefined : 1,
        inheritedToolAllow:
          index === 0
            ? ["read", "exec"]
            : authority === "different allow"
              ? ["read"]
              : ["exec", "read"],
        inheritedToolDeny:
          index === 1 && authority === "different deny" ? ["exec", "write"] : ["write"],
        inheritedToolPolicySource:
          index === 1 && authority === "different source" ? undefined : "sender",
      });
    }
    let current = true;
    const registration = {
      sourceSessionKey: sourceSessionKeys[0],
      targetSessionKey,
      targetSessionId: "requester-session",
      idempotencyKey: "settled-batch",
      settleBatch: { sourceSessionKeys, isCurrent: () => current },
    };
    const consumption = {
      ...registration,
      handoffId: registerSubagentCompletionToolHandoff(registration),
      sourceTool: "subagent_settle",
      provider: "openai",
      model: "gpt-test",
    };
    const trustedInternalHandoff = consumeSubagentCompletionToolHandoff(consumption);
    current = authority !== "revoked";
    const request = {
      config: config(),
      sessionKey: targetSessionKey,
      sessionId:
        authority === "stale requester" ? "replacement-session" : registration.targetSessionId,
      ...(authority === "external sender" ? { senderId: "mallory" } : {}),
      ...(authority === "retained channel owner"
        ? {
            senderId: "alice",
            requesterOrigin: {
              sessionKey: targetSessionKey,
              messageProvider: "discord",
              senderId: "alice",
            },
          }
        : {}),
      modelProvider: consumption.provider,
      modelId: consumption.model,
      inputProvenance: {
        kind:
          authority === "external sender" ? ("external_user" as const) : ("inter_session" as const),
        sourceTool: "subagent_settle",
        sourceSessionKey: registration.sourceSessionKey,
      },
      trustedInternalHandoff,
    };
    const result = await resolvePolicy(request);
    if (authority !== "current" && authority !== "retained channel owner") {
      expect(result.delegated).toBe(false);
      expect(result.senderPolicy).toEqual(runtimeDeny);
      return;
    }
    expectInherited(result, "completion-handoff", { allow: ["read", "exec"], deny: ["write"] });
    expect(result.senderPolicy).toBeUndefined();
    expect(result.groupPolicy).toBeUndefined();
    expect(result.inheritedToolPolicySource).toBe("sender");

    const snapshot = prepareReplyToolAuthority({
      run: {
        ...request,
        requesterOrigin: {
          sessionKey: targetSessionKey,
          messageProvider: "discord",
          senderId: "alice",
        },
        sessionFile: path.join(tempDir, "requester.jsonl"),
        workspaceDir: tempDir,
        provider: consumption.provider,
        model: consumption.model,
      },
    });
    try {
      const currentFingerprint = await snapshot.fingerprintAsync();
      current = false;
      expect(snapshot.fingerprint()).not.toBe(currentFingerprint);
    } finally {
      snapshot.close();
    }
  });

  it("uses a persisted projection for a spawn-owned dashboard child", async () => {
    const parentSessionKey = "agent:main:main";
    const childSessionKey = "agent:main:dashboard:visible-child";
    await writeSession(childSessionKey, {
      spawnedBy: parentSessionKey,
      parentSessionKey,
      spawnDepth: 1,
      inheritedToolPolicyVersion: 1,
      inheritedToolAllow: ["read", "sessions_spawn"],
      inheritedToolDeny: ["exec"],
    });

    const result = await resolvePolicy({
      sessionKey: childSessionKey,
      spawnedBy: parentSessionKey,
    });

    expectInherited(result, "persisted-child", {
      allow: ["read", "sessions_spawn"],
      deny: ["exec"],
    });
    expect(result.senderPolicy).toBeUndefined();
    expect(result.groupPolicy).toBeUndefined();
    expect(result.subagentPolicy).toBeDefined();
  });

  it("keeps the sender snapshot while applying current non-sender restrictions", async () => {
    const childSessionKey = "agent:main:subagent:web-search";
    await writeChild(childSessionKey);
    const cfg = config({ tools: { toolsBySender: { "*": { deny: ["web_search"] } } } });

    const searchPolicy = (searchConfig: OpenClawConfig, sessionKey = childSessionKey) =>
      withPreparedSessionCapabilityRead(() =>
        resolveWebSearchToolPolicy({ config: searchConfig, agentId: "main", sessionKey }),
      );
    const denied = { allowed: false, persistentAllowed: false };
    expect(await searchPolicy(cfg)).toEqual({ allowed: true, persistentAllowed: true });
    expect(await searchPolicy({ ...cfg, tools: { ...cfg.tools, deny: ["web_search"] } })).toEqual(
      denied,
    );
    expect(await searchPolicy(cfg, "agent:main:subagent:forged")).toEqual(denied);
  });

  it("lets a session-event web_search entry pass only while current policy allows it", () => {
    const runtimeToolAllowlist = ["read", "web_search"];
    expect(resolveWebSearchToolPolicy({ runtimeToolAllowlist }).allowed).toBe(true);
    expect(resolveWebSearchToolPolicy({ runtimeToolAllowlist: [] })).toEqual({
      allowed: false,
      persistentAllowed: true,
    });
    expect(
      resolveWebSearchToolPolicy({
        runtimeToolAllowlist,
        config: { tools: { deny: ["web_search"] } },
      }).allowed,
    ).toBe(false);
  });

  it("runs a scheduled turn owned by a forked room session under that room's policy", async () => {
    const room = { channel: "telegram", kind: "group" as const, id: "dev" };
    const forkOf = (sessionKey: string) => ({
      forkSource: { sessionKey, sessionId: `${sessionKey}-session`, conversationScope: room },
    });
    await writeSession("agent:main:fork:room", forkOf("agent:main:telegram:group:dev"));
    await writeSession("agent:main:fork:of-fork", forkOf("agent:main:fork:room"));
    await writeSession("agent:main:project:weekly", forkOf("agent:main:telegram:group:dev"));
    await writeSession("agent:main:fork:before-upgrade", {
      forkSource: { sessionKey: "agent:main:telegram:group:dev", sessionId: "room-session" },
    });
    // A plugin projection may use the same name; it is never read as a room.
    await writeSession("agent:main:fork:plugin-projection", {
      conversationScope: room,
    } as Partial<SessionEntry>);
    const cfg = config({
      channels: { telegram: { groups: { dev: { tools: { deny: ["exec"] } } } } },
    });
    const scheduled = (ownerSessionKey: string) =>
      resolvePolicy({
        config: cfg,
        sessionKey: "agent:main:cron:job",
        groupPolicySessionKey: ownerSessionKey,
        senderPolicyMode: "never",
      });

    expect((await scheduled("agent:main:telegram:group:dev")).groupPolicy).toEqual({
      deny: ["exec"],
    });
    expect((await scheduled("agent:main:fork:room")).groupPolicy).toEqual({ deny: ["exec"] });
    expect((await scheduled("agent:main:fork:of-fork")).groupPolicy).toEqual({ deny: ["exec"] });
    expect((await scheduled("agent:main:project:weekly")).groupPolicy).toEqual({
      deny: ["exec"],
    });
    expect((await scheduled("agent:main:fork:before-upgrade")).groupPolicy).toBeUndefined();
    expect((await scheduled("agent:main:fork:plugin-projection")).groupPolicy).toBeUndefined();
  });

  it("caps a run with its requesting group's policy and never with the requester's sender grants", async () => {
    const requesting = { toolsBySender: { "*": { deny: ["exec"] }, "id:3333": {} } };
    const own = { toolsBySender: { "*": { deny: ["read"] } } };
    const cfg = config({ channels: { telegram: { groups: { "-100500": requesting, dev: own } } } });
    const toolPolicyCeilingOrigin = {
      sessionKey: "agent:main:telegram:group:-100500",
      messageProvider: "telegram",
      chatType: "group",
      groupId: "-100500",
      senderId: "3333",
    } as const;
    const callee = {
      config: cfg,
      sessionKey: "agent:main:voice:15550001111",
      messageProvider: "voice",
    };

    const today = await resolvePolicy(callee);
    const capped = await resolvePolicy({ ...callee, toolPolicyCeilingOrigin });
    const cappedGroup = await resolvePolicy({
      config: cfg,
      sessionKey: "agent:main:telegram:group:dev",
      messageProvider: "telegram",
      toolPolicyCeilingOrigin,
    });

    expect(today.groupPolicy).toBeUndefined();
    expect(capped.groupPolicy).toEqual({ deny: ["exec"] });
    expect(capped.senderPolicy).toEqual(today.senderPolicy);
    expect(cappedGroup.groupPolicy).toEqual({ deny: ["read", "exec"] });
  });

  it("treats an empty allowlist as no limit when a requesting group caps a run", async () => {
    const cfg = config({
      channels: {
        telegram: {
          groups: {
            "-100500": { tools: { allow: ["read"] } },
            dev: { tools: { allow: [], deny: ["write"] } },
          },
        },
      },
    });
    const capped = await resolvePolicy({
      config: cfg,
      sessionKey: "agent:main:telegram:group:dev",
      messageProvider: "telegram",
      toolPolicyCeilingOrigin: {
        sessionKey: "agent:main:telegram:group:-100500",
        messageProvider: "telegram",
        chatType: "group",
        groupId: "-100500",
      },
    });

    expect(isToolAllowedByPolicyName("read", capped.groupPolicy)).toBe(true);
    expect(isToolAllowedByPolicyName("write", capped.groupPolicy)).toBe(false);
    expect(isToolAllowedByPolicyName("exec", capped.groupPolicy)).toBe(false);
  });

  it("does not re-resolve group sender policy for a verified child", async () => {
    const parentSessionKey = "agent:main:telegram:group:dev";
    const childSessionKey = "agent:main:subagent:group-child";
    await writeChild(childSessionKey, { spawnedBy: parentSessionKey });
    const group = { toolsBySender: { "*": { deny: ["read"] }, "id:alice": {} } };
    const cfg = config({ channels: { telegram: { groups: { dev: group } } } });

    const params = {
      config: cfg,
      spawnedBy: parentSessionKey,
      messageProvider: "telegram",
      groupId: "dev",
    };
    const child = await resolvePolicy({ ...params, sessionKey: childSessionKey });
    const forged = await resolvePolicy({ ...params, sessionKey: "agent:main:subagent:forged" });

    expect(child.delegated).toBe(true);
    expect(child.groupPolicy).toBeUndefined();
    expect(forged.delegated).toBe(false);
    expect(forged.groupPolicy).toEqual({ deny: ["read"] });
  });

  it.each(["partial lineage", "unversioned legacy", "sender identity", "external provenance"])(
    "applies current policy to a child with %s",
    async (kind) => {
      const childSessionKey = "agent:main:subagent:current-policy";
      const partial = kind === "partial lineage";
      const external = kind === "sender identity" || kind === "external provenance";
      if (partial) {
        await writeSession(childSessionKey, { spawnedBy: requester });
      } else {
        await writeChild(childSessionKey, {
          inheritedToolPolicyVersion: kind === "unversioned legacy" ? undefined : 1,
          inheritedToolDeny: ["message"],
          inheritedToolPolicySource: external ? "sender" : undefined,
        });
      }
      const result = await resolvePolicy({
        sessionKey: childSessionKey,
        ...(external ? { messageProvider: "discord" } : {}),
        ...(kind === "sender identity" ? { senderId: "bob" } : {}),
        ...(kind === "external provenance"
          ? { inputProvenance: { kind: "external_user" as const } }
          : {}),
      });
      expectCurrentPolicy(result);
      if (!partial) {
        expect(result.inheritedToolPolicy).toEqual({ deny: ["message"] });
      }
      if (external) {
        expect(result.inheritedToolPolicySource).toBe("sender");
      }
    },
  );

  it.each([false, true])(
    "applies current requester policy to a fresh child followup while retaining its ceiling (delegated=%s)",
    async (delegated) => {
      const requesterSessionKey = "agent:front:discord:direct:alice";
      const childSessionKey = "agent:worker:subagent:policy-admission";
      await writeChild(childSessionKey, {
        spawnedBy: requesterSessionKey,
        inheritedToolDeny: delegated ? ["message", "write"] : ["message"],
        ...(delegated
          ? {
              delegatedToolPolicy: {
                requesterSessionKey,
                targetAgentId: "worker",
                deny: ["message"],
                requesterDeny: ["message", "write"],
              },
            }
          : {}),
      });
      const cfg = workerConfig();
      const request = {
        agentId: "worker",
        sessionKey: childSessionKey,
        requesterOrigin: {
          sessionKey: requesterSessionKey,
          messageProvider: "discord",
          senderId: "alice",
        },
        inputProvenance: {
          kind: "inter_session" as const,
          sourceSessionKey: requesterSessionKey,
          sourceTool: "sessions_send",
        },
      };
      const admitted = await resolvePolicy({ config: cfg, ...request });
      const nextConfig = config({
        ...cfg,
        tools: {
          ...cfg.tools,
          toolsBySender: { ...cfg.tools?.toolsBySender, "id:alice": { deny: ["exec"] } },
        },
      });
      const next = await resolvePolicy({ config: nextConfig, ...request });

      expect(next.senderPolicy).toEqual({ deny: ["exec"] });
      expect(next.inheritedToolPolicy).toEqual({ deny: ["message"] });
      expect(next.inheritedToolPolicySource).toBe("sender");
      expect(admitted.senderPolicy).toBeUndefined();
      expect(admitted.inheritedToolPolicy).toEqual({ deny: ["message"] });
    },
  );

  it("fails closed when a trusted internal handoff has no configuration", () => {
    expect(() =>
      resolveRequesterToolPolicies({
        agentId: "ops",
        sessionKey: "agent:ops:main",
        ...completionHandoffFacts("agent:ops:subagent:child", "agent:ops:main"),
      }),
    ).toThrow("Trusted internal handoff policy resolution requires configuration.");
  });

  it("restores a verified completion handoff to a distinct immutable completion owner", async () => {
    const controllerSessionKey = requester;
    const completionOwnerSessionKey = "agent:main:main";
    const childSessionKey = "agent:main:subagent:child";
    await writeChild(childSessionKey, {
      spawnedBy: controllerSessionKey,
      completionOwnerSessionKey,
      inheritedToolAllow: ["read", "exec"],
    });

    const handoff = completionHandoffFacts(childSessionKey, completionOwnerSessionKey);
    const result = await resolvePolicy({
      config: config({ tools: { toolsBySender: { "id:alice": { deny: ["exec"] } } } }),
      sessionKey: completionOwnerSessionKey,
      requesterOrigin: {
        sessionKey: controllerSessionKey,
        messageProvider: "discord",
        senderId: "alice",
      },
      ...handoff,
    });

    expectInherited(result, "completion-handoff", { allow: ["read", "exec"] });
    expect(result.senderPolicy).toBeUndefined();
    const controllerResult = await resolvePolicy({ sessionKey: controllerSessionKey, ...handoff });
    expectCurrentSource(controllerResult);
  });

  it("uses an unrestricted ACP parent's cap only for the exact one-shot completion", async () => {
    const child = "agent:main:acp:helper";
    const cap = {
      allow: ["apply_patch", "edit", "exec", "process", "read", "write"],
      deny: ["message"],
    };
    const entry = {
      createdVia: "spawn" as const,
      lifecycleRevision: "first",
      spawnedBy: requester,
      completionOwnerSessionKey: requester,
      inheritedToolPolicyVersion: 1 as const,
      inheritedToolAllow: cap.allow,
      inheritedToolDeny: cap.deny,
    };
    await writeSession(child, entry);
    const facts = completionHandoffFacts(child, requester);
    const registration = {
      ...facts.trustedInternalHandoff,
      sourceSessionId: `${child}-session`,
      idempotencyKey: "one-shot",
    };
    const receipt = consumeSubagentCompletionToolHandoff({
      ...registration,
      sourceTool: "subagent_announce",
      handoffId: registerSubagentCompletionToolHandoff({
        ...registration,
        oneShotSourceRevision: entry.lifecycleRevision,
      }),
    });
    if (!receipt) {
      throw new Error("Expected a consumed completion receipt");
    }
    const resolve = (handoff?: TrustedSubagentCompletionHandoff) =>
      resolvePolicy({ ...facts, sessionKey: requester, trustedInternalHandoff: handoff });
    expectInherited(await resolve(receipt), "completion-handoff", cap);
    expectCurrentSource(await resolve());
    expectCurrentSource(await resolve({ ...receipt, oneShotSourceRevision: undefined }));
    expectCurrentSource(await resolve({ ...receipt, sourceSessionId: undefined }));
    expectCurrentSource(await resolvePolicy({ sessionKey: child }));
    for (const change of [
      { spawnedBy: "agent:main:another" },
      { completionOwnerSessionKey: "agent:main:another" },
      { sessionId: "replacement" },
      { lifecycleRevision: "reset-with-same-id" },
      { spawnDepth: 1 },
      { inheritedToolAllow: [] },
      { inheritedToolPolicyVersion: undefined },
      { inheritedToolPolicySource: "sender" as const },
    ]) {
      await writeSession(child, { ...entry, ...change });
      expectCurrentSource(await resolve(receipt));
    }
  });

  it("does not treat an ordinary dashboard key as a completion authority", async () => {
    const childSessionKey = "agent:main:dashboard:operator-thread";
    await writeSession(childSessionKey, { spawnDepth: 0 });

    const result = await resolvePolicy({
      sessionKey: "agent:main:main",
      ...completionHandoffFacts(childSessionKey, "agent:main:main"),
    });

    expectCurrentSource(result);
  });

  it.each([
    ["requester", ["exec"]],
    ["parent-child resume envelope", ["exec", "read"]],
  ] as const)("restores the nested completion projection for %s", async (target, deny) => {
    const parent = "agent:main:subagent:parent-child";
    const leaf = "agent:main:subagent:leaf";
    await writeChild(parent, { inheritedToolDeny: ["exec"] });
    await writeChild(leaf, {
      spawnedBy: parent,
      spawnDepth: 2,
      subagentRole: "leaf",
      subagentControlScope: "none",
      inheritedToolDeny: ["exec", "read"],
    });
    const sessionKey = target === "requester" ? requester : parent;
    const result = await resolvePolicy({
      sessionKey,
      ...(target === "requester" ? {} : { subagentSessionKey: parent }),
      ...completionHandoffFacts(leaf, sessionKey),
    });
    expectInherited(result, "completion-handoff", { deny: [...deny] });
  });

  it("fails closed for untrusted or mismatched completion handoffs", async () => {
    const childSessionKey = "agent:main:subagent:child";
    await writeChild(childSessionKey);
    const handoff = completionHandoffFacts(childSessionKey, requester);
    const resolveHandoff = (sessionKey: string, trusted = true) =>
      resolveRequesterToolPolicies({
        config: config(),
        agentId: "main",
        sessionKey,
        ...handoff,
        trustedInternalHandoff: trusted ? handoff.trustedInternalHandoff : undefined,
      });
    const untrusted = resolveHandoff(requester, false);
    const mismatched = resolveHandoff("agent:main:discord:direct:bob");
    const mismatchedCompletionOwner = resolveHandoff("agent:main:main");

    expectCurrentPolicy(untrusted);
    expectCurrentPolicy(mismatched);
    expectCurrentSource(mismatchedCompletionOwner);
  });
});
