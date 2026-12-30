import { expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
} from "../admitted-run-context.js";
import {
  assertAgentHarnessExecutionEnvironment,
  resolveAgentHarnessSessionExecutionRestriction,
  resolvePluginHarnessPolicyToolsAllow,
  preparePluginHarnessToolPolicies,
} from "./execution-environment.js";
import type { AgentHarness } from "./types.js";

const input = { sessionId: "policy-session", provider: "fixture", modelId: "fixture-model" };
type PolicyParams = Partial<Parameters<typeof preparePluginHarnessToolPolicies>[0]>;
const prepare = (params: PolicyParams) =>
  preparePluginHarnessToolPolicies({ ...input, ...params, preparedSessionEntry: null });
const denyExec = { tools: { deny: ["exec"] } };
const grant = { pluginId: "fixture", toolNames: ["fixture_lookup"] };
const scheduled = (toolsAllow: string[], overrides: PolicyParams = {}): PolicyParams => ({
  toolsAllow,
  scheduledToolPolicy: { version: 1, mode: "trusted" },
  ...overrides,
});
const coding = { tools: { profile: "coding" as const } };
const account: PolicyParams = {
  config: denyExec,
  toolsAllow: ["*"],
  scheduledToolPolicy: {
    version: 1,
    mode: "account",
    ownerSessionKey: "agent:main:main",
    ownerAccountId: "default",
    ownerOrigin: { kind: "local" },
  },
};

it("requires remote execution support even when tool calls are mediated", () => {
  const restriction = resolveAgentHarnessSessionExecutionRestriction({
    harness: {
      id: "fixture-cli",
      label: "Fixture CLI",
      executionEnvironment: "host-only",
      conversationToolPolicySupport: "exact",
      toolExecutionMediated: true,
    },
    cfg: { tools: { profile: "full" } },
    agentId: "main",
    sessionKey: "agent:main:main",
    entry: { execHost: "node" },
  });
  expect(restriction).toMatchObject({ reason: "remote-execution" });
});

it.each([
  ["conversation deny", { config: denyExec }, "conversation", true, []],
  ["narrow allowlist", { config: { tools: { allow: ["message"] } } }, "conversation", true, []],
  ["narrow profile", { config: coding }, "conversation", false, []],
  ["full profile", { config: { tools: { profile: "full" } } }, "conversation", false, undefined],
  [
    "empty config allowlist",
    { config: { tools: { allow: [] } } },
    "conversation",
    false,
    undefined,
  ],
  ["request allowlist", { toolsAllow: ["read"] }, "turn", true],
  ["scheduled wildcard", scheduled(["*"]), "conversation", false],
  ["scheduled finite", scheduled(["read"]), "turn", true],
  ["scheduled deny", scheduled(["*"], { config: denyExec }), "conversation", true],
  ["scheduled profile", scheduled(["*"], { config: coding }), "conversation", false],
  ["account scheduled deny", account, "turn", true],
  ["scheduled grant", scheduled(["*"], { runtimePluginToolGrant: grant }), "turn", false],
] satisfies Array<[string, PolicyParams, "conversation" | "turn", boolean, []?]>)(
  "separates lifetime from restriction for %s",
  async (_name, params, scope, restricted, ...sideQuestionAllow) => {
    const policies = await prepare(params);
    expect(policies).toMatchObject({
      toolPolicyScope: scope,
      toolPolicyRestricted: restricted,
    });
    if (sideQuestionAllow.length) {
      expect(resolvePluginHarnessPolicyToolsAllow(policies)).toEqual(sideQuestionAllow[0]);
    }
  },
);

it.each([
  ["the owner's own limits", { toolsBySender: { "id:alice": { deny: ["exec"] } } }, true],
  ["another person's limits", { toolsBySender: { "id:bob": { deny: ["exec"] } } }, false],
  ["a Gateway-wide deny", { deny: ["exec"] }, false],
] satisfies Array<[string, NonNullable<OpenClawConfig["tools"]>, boolean]>)(
  "attributes a scheduled restriction to its owner for %s",
  async (_name, tools, ownerRestricted) => {
    const policies = await prepare(
      scheduled(["*"], {
        config: { tools },
        scheduledToolPolicy: {
          version: 1,
          mode: "trusted",
          ownerSender: { messageProvider: "webchat", senderId: "alice" },
        },
      }),
    );
    expect(policies.scheduledOwnerToolPolicyRestricted).toBe(ownerRestricted);
  },
);

it("does not attribute a live sender's limits to a scheduled owner", async () => {
  const policies = await prepare({
    config: { tools: { toolsBySender: { "*": { deny: ["exec"] } } } },
    messageProvider: "webchat",
    senderId: "alice",
    senderIsOwner: false,
  });
  expect(policies).toMatchObject({
    toolPolicyRestricted: true,
    scheduledOwnerToolPolicyRestricted: false,
  });
});

it.each([
  ["an ordinary conversation", {}, true],
  ["a conversation-wide deny", { config: denyExec }, true],
  ["a wildcard request allowlist", { toolsAllow: ["*"] }, true],
  ["a finite request allowlist", { toolsAllow: ["read"] }, false],
  ["disabled tools", { disableTools: true }, false],
  ["a scheduled wildcard turn", scheduled(["*"]), false],
  ["a plugin grant", { runtimePluginToolGrant: grant }, false],
  ["a swarm collector", { swarmCollector: true }, false],
  ["a group restriction", { conversationToolPolicy: { deny: ["exec"] } }, false],
  [
    "a restricted sender",
    {
      config: { tools: { toolsBySender: { "*": { deny: ["browser"] } } } },
      messageProvider: "webchat",
      senderIsOwner: false,
    },
    false,
  ],
] satisfies Array<[string, PolicyParams, boolean]>)(
  "classifies wake steering eligibility for %s",
  async (_name, params, eligible) => {
    expect((await prepare(params)).sessionEventSteerEligible).toBe(eligible);
  },
);

it.each([true, false])("uses the current delegated grant lifetime (active: %s)", async (active) => {
  const requester = "agent:front:main";
  const child = "agent:worker:dashboard:task";
  const policies = await prepare({
    config: {
      agents: {
        entries: {
          front: {
            subagents: { allowAgents: ["worker"], delegateToolsTo: active ? ["worker"] : [] },
          },
          worker: {},
        },
      },
    },
    agentId: "worker",
    sessionKey: child,
    preparedSessionCapabilityEntry: {
      sessionKey: child,
      entry: {
        sessionId: input.sessionId,
        spawnedBy: requester,
        spawnDepth: 1,
        inheritedToolPolicyVersion: 1,
        inheritedToolDeny: ["exec"],
        delegatedToolPolicy: {
          requesterSessionKey: requester,
          targetAgentId: "worker",
          deny: [],
          requesterDeny: ["exec"],
        },
      },
    },
  });
  expect(policies).toMatchObject({
    toolPolicyScope: active ? "turn" : "conversation",
    requiresLiveToolAuthority: active,
    toolPolicyRestricted: true,
  });
  if (active) {
    expect(policies.sessionEventSteerEligible).toBe(false);
  }
});

it.each([true, false])(
  "applies wildcard WebChat sender denial only to non-owners (owner: %s)",
  async (senderIsOwner) => {
    const policies = await preparePluginHarnessToolPolicies({
      ...input,
      config: { tools: { toolsBySender: { "*": { deny: ["*"] } } } },
      messageProvider: "webchat",
      senderIsOwner,
    });
    expect(resolvePluginHarnessPolicyToolsAllow(policies)).toEqual(senderIsOwner ? undefined : []);
    expect(policies).toMatchObject({
      toolPolicyScope: senderIsOwner ? "conversation" : "turn",
      toolPolicyRestricted: !senderIsOwner,
    });
  },
);

it("keeps a placing group's exec deny on a native voice run without its member's grant", async () => {
  const policies = await preparePluginHarnessToolPolicies({
    ...input,
    preparedSessionEntry: null,
    sessionKey: "agent:main:voice:15550001111",
    messageProvider: "voice",
    config: {
      channels: {
        signal: {
          groups: { g1: { toolsBySender: { "*": { deny: ["exec"] }, "id:+15550002222": {} } } },
        },
      },
    },
    toolPolicyCeilingOrigin: {
      sessionKey: "agent:main:signal:group:g1",
      messageProvider: "signal",
      chatType: "group",
      groupId: "g1",
      senderId: "+15550002222",
    },
  });
  expect(policies.groupPolicy).toEqual({ deny: ["exec"] });
  expect(policies.toolPolicyRestricted).toBe(true);
});

it("classifies a sender alias deny-all group rule as sender-specific", async () => {
  const policies = await preparePluginHarnessToolPolicies({
    ...input,
    preparedSessionEntry: null,
    config: {
      channels: {
        signal: { groups: { g1: { toolsBySender: { "id:uuid:abc": { deny: ["*"] } } } } },
      },
    },
    requesterOrigin: {
      sessionKey: "agent:main:signal:group:g1",
      messageProvider: "signal",
      chatType: "group",
      groupId: "g1",
      senderId: "+15550001111",
      senderAliases: ["uuid:abc"],
    },
  });
  expect(policies).toMatchObject({
    groupPolicy: { deny: ["*"] },
    senderScopedGroupPolicy: { deny: ["*"] },
    toolPolicyScope: "turn",
  });
});

it.each([
  ["an owner chat with unset modes", {}, true, true],
  ["a guest chat with unset modes", {}, false, false],
  ["a subagent with only an owner spawn receipt", { spawnedBySenderIsOwner: true }, false, false],
  ["an explicit Full Access chat", { permissionMode: "full", sandboxMode: "off" }, false, true],
  ["an owner chat with explicit workspace mode", { permissionMode: "workspace" }, true, "refused"],
] as const)("applies remembered agent consent to %s", async (_name, entry, owner, expected) => {
  await withOpenClawTestState({ label: "remembered-native-consent" }, async (state) => {
    const sessionKey = "agent:main:telegram:group:-100:topic:1";
    const config: OpenClawConfig = {
      agents: { entries: { main: { nativeRuntimeConsent: ["fixture"] } } },
    };
    setRuntimeConfigSnapshot(config);
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main", env: state.env });
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath, env: state.env },
      { sessionId: "chat", updatedAt: 1, ...entry },
    );
    const harness: AgentHarness = {
      id: "fixture",
      label: "Fixture",
      executionEnvironment: "host-only",
      supports: () => ({ supported: true }),
      runAttempt: async () => {
        throw new Error("unused");
      },
    };
    const preflight = assertAgentHarnessExecutionEnvironment(harness, {
      config,
      agentId: "main",
      sessionKey,
      sessionId: "chat",
      senderIsOwner: owner,
      ...("permissionMode" in entry ? { permissionMode: entry.permissionMode } : {}),
    });
    if (expected === "refused") {
      await expect(preflight).rejects.toThrow("requires Full access");
      return;
    }
    await expect(preflight).resolves.toMatchObject({ consented: expected });
    const restriction = resolveAgentHarnessSessionExecutionRestriction({
      harness,
      cfg: config,
      agentId: "main",
      sessionKey,
      entry: { sessionId: "chat", ...entry },
      provider: "fixture",
      modelId: "fixture-model",
      callerCanConsent: owner,
    });
    expect(restriction).toBeUndefined();
  });
});

it.each([true, false])(
  "explains a Full access refusal for a scheduling owner restriction: %s",
  async (ownerRestricted) => {
    const runId = "scheduled-runtime-guidance";
    const admission = prepareAgentRunAdmission({
      cfg: {},
      operationalRunInstance: createOperationalRunInstanceRef(runId),
      executionGrant: {
        permissionMode: "read-only",
        scheduledOwnerReadOnly: ownerRestricted ? true : undefined,
      },
      facts: {
        runId,
        agentId: "main",
        ingress: { kind: "system", boundary: "test", state: "present" },
      },
    });
    await using resources = new AsyncDisposableStack();
    resources.defer(() => admission.close());
    const harness = {
      id: "fixture",
      label: "Fixture",
      executionEnvironment: "host-only",
      conversationToolPolicySupport: "exact",
    } as const;
    const check = assertAgentHarnessExecutionEnvironment(harness, {
      sessionId: "fixture",
      agentId: "main",
      config: {},
      permissionMode: "read-only",
      preparedRunAdmission: admission,
    });
    await expect(check).rejects.toThrow(
      ownerRestricted
        ? /Fixture requires Full access, but the scheduling conversation is Read only.*openclaw automations edit <jobId> --model <provider\/model>/
        : /requires Full access. Change this chat's permissions explicitly/,
    );
  },
);
