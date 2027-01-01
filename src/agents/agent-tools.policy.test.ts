import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ChannelGroupContext } from "../channels/plugins/types.core.js";
import type { OpenClawConfig } from "../config/config.js";
import { resolveChannelGroupToolsPolicy } from "../config/group-policy.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { WhatsAppConfig } from "../config/types.whatsapp.js";
import { createWarnLogCapture } from "../logging/test-helpers/warn-log-capture.js";
import {
  resolveEffectiveToolPolicy,
  resolveGroupToolPolicy,
  resolveInheritedToolPolicyForSession,
  resolveSubagentToolPolicyForSession,
} from "./agent-tools.policy.js";
import { resolveRequesterConversationToolPolicy } from "./requester-tool-policy.js";
import { withPreparedSessionCapabilityRead } from "./subagents/spawn/subagent-session-store.js";
import { isToolAllowedByPolicyName } from "./tool-policy-match.js";

const sessionConversation = vi.hoisted(() => ({
  parents: {} as Record<string, { base: string; parents: string[] }>,
}));
// mock-isolation: Per-test parent candidates stand in for each channel's session grammar.
vi.mock("../channels/plugins/session-conversation.js", () => ({
  resolveSessionConversation: ({ rawId }: { rawId: string }) => ({
    id: rawId,
    threadId: undefined,
    baseConversationId: sessionConversation.parents[rawId]?.base ?? rawId,
    parentConversationCandidates: sessionConversation.parents[rawId]?.parents ?? [],
  }),
}));
vi.mock("../channels/plugins/index.js", () => ({
  getLoadedChannelPlugin: (channel: string) => ({
    config: {
      listAccountIds: (config: OpenClawConfig) => [
        "default",
        ...Object.keys(config.channels?.whatsapp?.accounts ?? {}),
      ],
    },
    groups:
      channel === "irc"
        ? {
            resolveToolPolicy: (context: ChannelGroupContext) =>
              resolveChannelGroupToolsPolicy({
                ...context,
                channel: "irc",
                groupIdCaseInsensitive: true,
              }),
          }
        : undefined,
  }),
}));

async function storedPolicy(
  entry: Partial<SessionEntry>,
  config: OpenClawConfig = {},
  sessionKey = "agent:main:subagent:limited",
  kind: "subagent" | "inherited" = "subagent",
) {
  const store = path.join(
    os.tmpdir(),
    `openclaw-policy-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    "agents/main/sessions/sessions.json",
  );
  await replaceSessionEntry(
    { sessionKey, storePath: store },
    { sessionId: "limited", updatedAt: Date.now(), ...entry },
  );
  return withPreparedSessionCapabilityRead(() =>
    (kind === "subagent"
      ? resolveSubagentToolPolicyForSession
      : resolveInheritedToolPolicyForSession)({ ...config, session: { store } }, sessionKey),
  );
}

function expectAllowed(
  policy: Awaited<ReturnType<typeof storedPolicy>>,
  allowed: readonly string[],
  denied: readonly string[] = [],
) {
  for (const [names, expected] of [
    [allowed, true],
    [denied, false],
  ] as const) {
    for (const name of names) {
      expect(isToolAllowedByPolicyName(name, policy), name).toBe(expected);
    }
  }
}

describe("resolveGroupToolPolicy group context validation", () => {
  const whatsapp = (groups: WhatsAppConfig["groups"], accounts?: WhatsAppConfig["accounts"]) => ({
    channels: { whatsapp: { groups, accounts } },
  });
  const config = {
    ...whatsapp({
      "safe-room": { tools: { allow: ["read"] } },
      "trusted-group": { tools: { allow: ["exec", "read", "write", "edit"] } },
      room: { tools: { allow: ["exec", "read"] } },
      "room:sender:alice": { tools: { allow: ["read"] } },
    }),
    tools: { allow: ["read"] },
  };
  function requesterPolicy(params: {
    sessionKey: string;
    groupId: string;
    spawnedBy?: string;
    admitted: boolean;
  }) {
    const facts = {
      messageProvider: "whatsapp",
      chatType: "group" as const,
      groupId: params.groupId,
    };
    return resolveRequesterConversationToolPolicy({
      config,
      sessionKey: params.sessionKey,
      spawnedBy: params.spawnedBy,
      ...(params.admitted
        ? { requesterOrigin: { sessionKey: params.sessionKey, ...facts } }
        : facts),
    });
  }

  it.each([
    ["forged groupId", "main", "trusted-group", undefined, false, undefined],
    [
      "session overrides caller",
      "whatsapp:group:safe-room",
      "trusted-group",
      undefined,
      false,
      ["read"],
    ],
    [
      "spawnedBy group",
      "main",
      "trusted-group",
      "agent:main:whatsapp:group:trusted-group",
      false,
      ["exec", "read", "write", "edit"],
    ],
    [
      "specific session overrides parent",
      "whatsapp:group:room:sender:alice",
      "room",
      undefined,
      false,
      ["read"],
    ],
    ["admitted group in a forked session", "fork:7a0f6c7e", "safe-room", undefined, true, ["read"]],
    ["admitted group in the main session", "main", "safe-room", undefined, true, ["read"]],
    [
      "session group before admitted group",
      "whatsapp:group:safe-room",
      "trusted-group",
      undefined,
      true,
      ["read"],
    ],
  ] as const)("%s", (_name, session, groupId, spawnedBy, admitted, allow) => {
    expect(
      requesterPolicy({ sessionKey: `agent:main:${session}`, groupId, spawnedBy, admitted }),
    ).toEqual(allow ? { allow } : undefined);
  });

  it("honors the Telegram account deny in a routed group session", () => {
    const tools = { deny: ["exec"] };
    const cfg = {
      channels: {
        telegram: {
          groups: { "*": { tools: { allow: ["exec"] } } },
          accounts: { "Ops.Team": { groups: { "-1001": { tools } } } },
        },
      },
    };
    expect(
      resolveGroupToolPolicy({
        config: cfg,
        sessionKey: "agent:main:telegram:group:-1001",
        accountId: "ops-team",
      }),
    ).toEqual(tools);
  });

  it("prefers the topic policy over the base group for a topic-sender session", () => {
    sessionConversation.parents["oc_team:topic:om_42:sender:ou_alice"] = {
      base: "oc_team",
      parents: ["oc_team:topic:om_42", "oc_team"],
    };
    const feishuCfg = {
      channels: {
        feishu: {
          groups: {
            oc_team: { tools: { allow: ["exec", "read"] } },
            "oc_team:topic:om_42": { tools: { allow: ["read"] } },
          },
        },
      },
    } as unknown as OpenClawConfig;
    expect(
      resolveGroupToolPolicy({
        config: feishuCfg,
        sessionKey: "agent:main:feishu:group:oc_team:topic:om_42:sender:ou_alice",
        messageProvider: "feishu",
      }),
    ).toEqual({ allow: ["read"] });
  });

  it("keeps an owner's exemption when only the channel plugin matches the group name", () => {
    const policy = resolveGroupToolPolicy({
      config: {
        channels: {
          irc: {
            groups: {
              "#Ops": {
                tools: { deny: ["browser"] },
                toolsBySender: { "id:42": { allow: ["browser"] } },
              },
              "*": { tools: { deny: ["web_search"] } },
            },
          },
        },
      } as OpenClawConfig,
      sessionKey: "agent:main:irc:group:#ops",
      requesterIsOwner: true,
    });
    expect(isToolAllowedByPolicyName("web_search", policy)).toBe(true);
    expect(isToolAllowedByPolicyName("browser", policy)).toBe(true);
  });

  it("trusts the session channel, not the caller", () => {
    const channelCfg = {
      channels: {
        discord: { groups: { C123: { tools: { allow: ["exec"] } } } },
        slack: { groups: { C123: { tools: { allow: ["read"] } } } },
      },
    } as unknown as OpenClawConfig;
    expect(
      resolveGroupToolPolicy({
        config: channelCfg,
        sessionKey: "agent:main:slack:group:C123",
        messageProvider: "discord",
        groupId: "C123",
      }),
    ).toEqual({ allow: ["read"] });
  });

  it.each(["agent:main:whatsapp:group:safe-room", "agent:main:main"])(
    "rejects unavailable scheduled authority (%s)",
    (sessionKey) => {
      const params = { config, sessionKey, accountId: "removed", requireConfiguredAccount: true };
      expect(() => resolveGroupToolPolicy(params)).toThrow(
        'Scheduled account "removed" is unavailable',
      );
    },
  );

  it("names the missing creator channel when a DM-key scheduled account cannot resolve a channel", () => {
    const params = {
      config,
      sessionKey: "agent:ailybot:telegram:direct:alex",
      accountId: "ailybot",
      requireConfiguredAccount: true,
    };
    expect(() => resolveGroupToolPolicy(params)).toThrow(
      'Scheduled account "ailybot" is unavailable: the job has no recorded creator channel',
    );
  });

  it("identifies an unlisted account without implying there is a scoped registry", () => {
    const params = {
      config,
      sessionKey: "agent:main:whatsapp:group:safe-room",
      accountId: "removed",
      requireConfiguredAccount: true,
    };
    expect(() => resolveGroupToolPolicy(params)).toThrow(
      'Scheduled account "removed" is unavailable on channel "whatsapp". Process registry: account not listed; scoped registry: no scope.',
    );
  });

  it("preserves scheduled deny-all", () => {
    expect(
      resolveGroupToolPolicy({
        config: whatsapp({ "safe-room": { tools: { deny: ["*"] } } }, { work: {} }),
        sessionKey: "agent:main:whatsapp:group:safe-room",
        accountId: "work",
        requireConfiguredAccount: true,
      }),
    ).toEqual({ deny: ["*"] });
  });
});

describe("stored subagent tool policies", () => {
  it.each([
    [undefined, ["sessions_spawn", "subagents"], []],
    [
      1,
      ["memory_search", "memory_get"],
      ["gateway", "sessions_spawn", "subagents", "sessions_search"],
    ],
  ] as const)(
    "recomputes a persisted leaf with depth cap %s",
    async (maxSpawnDepth, allowed, denied) => {
      const policy = await storedPolicy(
        { spawnDepth: 1, subagentRole: "leaf", subagentControlScope: "none" },
        maxSpawnDepth === undefined
          ? {}
          : { agents: { defaults: { subagents: { maxSpawnDepth } } } },
      );
      expectAllowed(policy, allowed, denied);
    },
  );

  it("never re-enables hard-denied tools", async () => {
    const denied = [
      "gateway",
      "agents_list",
      "openclaw",
      "session_status",
      "progress_card",
      "automations",
      "cron",
      "message",
      "sessions_send",
      "conversations_list",
      "conversations_send",
      "conversations_turn",
    ];
    const policy = await storedPolicy(
      { spawnDepth: 1, subagentRole: "orchestrator", subagentControlScope: "children" },
      { tools: { subagents: { tools: { allow: [...denied, "memory_search"] } } } },
    );
    expectAllowed(policy, ["memory_search"], denied);
  });

  it("inherits ACP policy without subagent metadata", async () => {
    const policy = await storedPolicy(
      { inheritedToolAllow: ["custom_plugin_tool"], inheritedToolDeny: ["custom_denied_tool"] },
      {},
      "agent:main:acp:limited",
      "inherited",
    );
    expectAllowed(policy, ["custom_plugin_tool"], ["custom_denied_tool", "read"]);
  });
});

describe("resolveEffectiveToolPolicy", () => {
  it("applies pre-roster implicit-main defaults", () => {
    const config = {
      agents: { defaults: { tools: { deny: ["exec"] } } },
    } as unknown as OpenClawConfig;
    expect(resolveEffectiveToolPolicy({ config })).toMatchObject({
      agentId: "main",
      agentPolicy: { deny: ["exec"] },
    });
  });

  it("does not implicitly re-expose tools from configured sections (#47487)", () => {
    const config: OpenClawConfig = {
      tools: { profile: "messaging", exec: { host: "sandbox" }, fs: { workspaceOnly: false } },
    };
    expect(resolveEffectiveToolPolicy({ config }).profileAlsoAllow).toBeUndefined();
  });

  it("repeats the configured-section advice only for another agent or gap", async () => {
    const adviceAfterResolving = async (agentId: string, alsoAllow: string[]) => {
      const config: OpenClawConfig = {
        agents: {
          entries: {
            [agentId]: { tools: { profile: "minimal", alsoAllow, fs: { workspaceOnly: true } } },
          },
        },
      };
      const logs = createWarnLogCapture("openclaw-agent-tools-policy-once-test");
      try {
        expect(resolveEffectiveToolPolicy({ config, agentId }).profileAlsoAllow).toEqual(alsoAllow);
        return await logs.findText("no longer implicitly widen");
      } finally {
        logs.cleanup();
      }
    };
    expect(await adviceAfterResolving("reader", ["read"])).toContain('["write", "edit"]');
    expect(await adviceAfterResolving("reader", ["read"])).toBeUndefined();
    expect(await adviceAfterResolving("reader", ["read", "write"])).toContain('["edit"]');
    expect(await adviceAfterResolving("helper", ["read"])).toContain('(agent "helper")');
  });

  it("does not warn about a provider wildcard deny", async () => {
    const logs = createWarnLogCapture("openclaw-agent-tools-policy-test");
    try {
      const result = resolveEffectiveToolPolicy({
        config: {
          tools: { byProvider: { fixture: { deny: ["pro*"] } } },
          agents: {
            entries: {
              ops: {
                tools: { profile: "messaging", alsoAllow: ["exec"], exec: { host: "gateway" } },
              },
            },
          },
        },
        agentId: "ops",
        modelProvider: "fixture",
      });
      const logged = await logs.findText('tools policy: profile "messaging"');
      expect(logged).toBeUndefined();
      expect(result.profileAlsoAllow).toEqual(["exec"]);
    } finally {
      logs.cleanup();
    }
  });
});
