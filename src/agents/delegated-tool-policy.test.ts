import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { preserveSessionInheritedToolPolicy } from "../config/sessions/session-entry-lineage.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { captureChildToolAllowlist } from "./agent-tools.inheritance.js";
import {
  prepareDelegatedToolDenyFloor as prepareFloor,
  resolveConversationCapabilityProfile as resolveProfile,
} from "./conversation-capability-profile.js";
import { projectConversationToolNames } from "./conversation-tool-policy-pipeline.js";
import {
  captureDelegatedToolPolicyAssertion,
  readDelegatedToolPolicy,
  selectDelegatedToolPolicy,
} from "./delegated-tool-policy.js";
import { resolveRequesterToolPolicies } from "./requester-tool-policy.js";
import { createToolPolicyMatcher } from "./tool-policy-match.js";
import { attachToolAllowlistIntersection, mergeAlsoAllowPolicy } from "./tool-policy.js";

const requester = "agent:front:main";
const child = "agent:worker:dashboard:task";
const fullDeny = ["exec", "write", "edit", "apply_patch"];
const parent = "agent:front:subagent:parent";

function capture(capabilityProfile: ReturnType<typeof resolveProfile>, names: string[]) {
  const inheritedToolAllowlist: string[] = [];
  const requesterToolAllowlist: string[] = [];
  const inheritedToolDenylist: string[] = [];
  const requesterToolDenylist = [
    ...capabilityProfile.policy.explicitToolDenylist,
    ...(capabilityProfile.policy.inheritedToolPolicy?.deny ?? []),
  ];
  captureChildToolAllowlist({
    capabilityProfile,
    tools: project(capabilityProfile, names).map((name) => ({
      name,
      label: name,
      description: name,
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: {} }),
    })),
    inheritedToolAllowlist,
    requesterToolAllowlist,
    inheritedToolDenylist,
    requesterToolDenylist,
    includeOpenClawTools: true,
    isMemoryFlushRun: false,
  });
  return {
    inheritedToolAllowlist,
    requesterToolAllowlist,
    inheritedToolDenylist,
    requesterToolDenylist,
  };
}

function capturedChain(rootAllow: string[], workerAllow = ["read", "sessions_spawn", "exec"]) {
  const cfg = config(undefined, rootAllow);
  cfg.agents!.entries!.front!.tools = { allow: rootAllow };
  cfg.agents!.entries!.front!.subagents!.delegateToolsWithoutOwnAllowlist = true;
  cfg.agents!.entries!.worker = { tools: { allow: workerAllow } };
  const names = ["read", "write", "sessions_create", "sessions_spawn", "exec"];
  const root = profile(cfg);
  const rootCapture = capture(root, names);
  const stored = {
    ...entry([]),
    inheritedToolAllow: rootCapture.inheritedToolAllowlist,
    inheritedToolDeny: rootCapture.inheritedToolDenylist,
    delegatedToolPolicy: select({ config: cfg, floor: prepareFloor(root), ...rootCapture }),
  };
  const worker = profile(cfg, {
    agentId: "worker",
    sessionKey: child,
    preparedSessionCapabilityStore: { [child]: stored },
  });
  const workerCapture = capture(worker, names);
  const helper = "agent:worker:subagent:captured";
  const helperEntry = {
    sessionId: "helper-id",
    spawnedBy: child,
    spawnDepth: 2,
    ...preserveSessionInheritedToolPolicy({
      inheritedToolPolicyVersion: 1,
      inheritedToolAllow: workerCapture.inheritedToolAllowlist,
      inheritedToolDeny: workerCapture.inheritedToolDenylist,
      delegatedToolPolicy: selectChild(cfg, prepareFloor(worker), {
        targetAgentId: "worker",
        ...workerCapture,
      }),
    }),
  };
  const store = { [child]: stored, [helper]: helperEntry };
  const resumed = () =>
    profile(cfg, { agentId: "worker", sessionKey: helper, preparedSessionCapabilityStore: store });
  return { cfg, helper, store, resumed };
}

it("retains disjoint captured ancestor ceilings through persistence and revocation", () => {
  const { cfg, helper, store, resumed } = capturedChain(["sessions_create"]);
  expect(project(resumed(), ["exec"])).toEqual(["exec"]);
  cfg.agents!.entries!.front!.subagents!.delegateToolsWithoutOwnAllowlist = false;
  expect(project(resumed(), ["exec"])).toEqual([]);
  cfg.agents!.entries!.front!.subagents!.delegateToolsWithoutOwnAllowlist = true;
  cfg.agents!.entries!.front!.subagents!.delegateToolsTo = [];
  expect(project(resumed(), ["exec"])).toEqual([]);
  store[helper]!.delegatedToolPolicy = undefined;
  expect(project(resumed(), ["exec"])).toEqual([]);
});

it("retains the immediate worker ceiling after its config broadens and the grant is revoked", () => {
  const { cfg, helper, store, resumed } = capturedChain(
    ["read", "write", "sessions_create", "sessions_spawn"],
    ["read", "sessions_spawn"],
  );
  cfg.agents!.entries!.worker!.tools!.allow!.push("write");
  expect(project(resumed(), ["read", "write"])).toEqual(["read"]);
  cfg.agents!.entries!.front!.subagents!.delegateToolsTo = [];
  expect(project(resumed(), ["read", "write"])).toEqual(["read"]);
  store[helper]!.delegatedToolPolicy = undefined;
  expect(project(resumed(), ["read", "write"])).toEqual(["read"]);
});

it("caps nested completion by the target's captured allow floor after revocation", () => {
  const { cfg, helper, store } = capturedChain(["read", "sessions_spawn"]);
  const completion = () => completionProfile(cfg, helper, child, "child-id", store);
  expect(project(completion(), ["read", "exec"])).toEqual(["read", "exec"]);
  cfg.agents!.entries!.front!.subagents!.delegateToolsTo = [];
  expect(project(completion(), ["read", "exec"])).toEqual(["read"]);
});

it("keeps an empty captured requester ceiling on completion", () => {
  const { cfg, helper, store } = capturedChain(["read", "sessions_spawn"]);
  store[helper]!.delegatedToolPolicy!.requesterAllow = [];
  expect(
    project(completionProfile(cfg, helper, child, "child-id", store), ["read", "exec"]),
  ).toEqual([]);
});

it("keeps a deny-only completion ceiling when its worker spawns again", () => {
  const cfg = config();
  cfg.agents!.entries!.worker = { tools: { allow: ["sessions_spawn"] } };
  const names = ["read", "write", "sessions_spawn"];
  const worker = childProfile(cfg);
  const captured = capture(worker, names);
  const helper = "agent:worker:subagent:helper";
  const store = descendantStore(
    helper,
    selectChild(cfg, prepareFloor(worker), { targetAgentId: "worker", ...captured }),
    { inheritedToolAllow: captured.inheritedToolAllowlist },
  );
  cfg.agents!.entries!.worker!.tools = {};
  const completion = completionProfile(cfg, helper, child, "child-id", store);
  const continued = "agent:worker:subagent:continued";
  const next = capture(completion, names);
  const resumed = profile(cfg, {
    agentId: "worker",
    sessionKey: continued,
    preparedSessionCapabilityStore: {
      ...store,
      [continued]: {
        sessionId: "continued-id",
        spawnedBy: child,
        spawnDepth: 2,
        ...preserveSessionInheritedToolPolicy({
          inheritedToolPolicyVersion: 1,
          inheritedToolAllow: next.inheritedToolAllowlist,
          inheritedToolDeny: next.inheritedToolDenylist,
          delegatedToolPolicy: selectChild(cfg, prepareFloor(completion), {
            targetAgentId: "worker",
            ...next,
          }),
        }),
      },
    },
  });
  expect(project(resumed, names)).toEqual(["sessions_spawn"]);
});

it("captures an active grant's requester after its local allowlist is removed", () => {
  const { cfg, helper, store, resumed } = capturedChain(["sessions_create"]);
  cfg.agents!.entries!.worker!.tools = {};
  const names = ["read", "exec", "sessions_spawn"];
  const worker = resumed();
  const captured = capture(worker, names);
  const source = "agent:worker:subagent:next";
  const sourceEntry = {
    sessionId: "next-id",
    spawnedBy: helper,
    spawnDepth: 3,
    ...preserveSessionInheritedToolPolicy({
      inheritedToolPolicyVersion: 1,
      inheritedToolAllow: captured.inheritedToolAllowlist,
      inheritedToolDeny: captured.inheritedToolDenylist,
      delegatedToolPolicy: selectChild(cfg, prepareFloor(worker), {
        requesterSessionKey: helper,
        targetAgentId: "worker",
        ...captured,
      }),
    }),
  };
  expect(
    project(
      completionProfile(cfg, source, helper, "helper-id", { ...store, [source]: sourceEntry }),
      names,
    ),
  ).toEqual(names);
  expect(capture(worker, []).requesterToolAllowlist).toEqual([]);
});

it("keeps a deny-only continuation when its worker enables local allowlist delegation", () => {
  const cfg = config();
  cfg.agents!.entries!.worker = {
    tools: { allow: ["read", "exec", "sessions_spawn"] },
    subagents: { delegateToolsWithoutOwnAllowlist: true },
  };
  const worker = childProfile(cfg);
  const captured = capture(worker, ["read", "exec", "sessions_spawn"]);
  const grant = selectChild(cfg, prepareFloor(worker), { targetAgentId: "worker", ...captured });
  expect(grant).toBeDefined();
  expect(grant?.allow).toBeUndefined();
  expect(
    project(
      profile(cfg, {
        agentId: "worker",
        sessionKey: "agent:worker:subagent:continued",
        preparedSessionCapabilityStore: descendantStore("agent:worker:subagent:continued", grant, {
          spawnDepth: 2,
          inheritedToolAllow: captured.inheritedToolAllowlist,
        }),
      }),
      ["read", "exec", "write"],
    ),
  ).toEqual(["read", "exec"]);
});
it("preserves wildcard and empty intersections when extending delegated policies", () => {
  const match = (restrictions: string[][]) =>
    createToolPolicyMatcher(
      mergeAlsoAllowPolicy(
        { allow: attachToolAllowlistIntersection(restrictions.flat(), restrictions) },
        ["message"],
      ),
    );
  const allowed = match([["plugin_*"], ["*_read"]]);
  expect(["plugin_read", "plugin_write", "other_read", "message"].filter(allowed)).toEqual([
    "plugin_read",
    "message",
  ]);
  expect(["plugin_read", "message"].filter(match([["plugin_*"], []]))).toEqual([]);
});
it("waives only the opted-in local allowlist and restores its persisted ceiling on revocation", () => {
  const cfg = config({ allow: ["read", "exec", "sessions_spawn"], deny: ["browser"] }, [
    "read",
    "sessions_spawn",
  ]);
  cfg.agents!.entries!.front!.subagents!.delegateToolsWithoutOwnAllowlist = true;
  const originalAllow = ["read", "sessions_spawn"];
  const delegation = select({
    config: cfg,
    floor: prepareFloor(
      profile(cfg, {
        runtimeToolAllowlist: attachToolAllowlistIntersection(
          ["read", "exec", "sessions_spawn"],
          [
            ["r*", "exec", "sessions_*"],
            ["read", "exec", "sessions_spawn"],
          ],
        ),
        inheritRuntimeToolAllowlist: true,
      }),
    ),
    inheritedToolAllowlist: originalAllow,
    requesterToolDenylist: fullDeny,
  });
  const stored = {
    ...entry(),
    inheritedToolAllow: originalAllow,
    delegatedToolPolicy: readDelegatedToolPolicy(structuredClone(delegation)),
  };
  const current = () =>
    profile(cfg, {
      agentId: "worker",
      sessionKey: child,
      preparedSessionCapabilityStore: { [child]: stored },
    });
  expect(project(current(), ["read", "exec", "write", "browser"])).toEqual(["read", "exec"]);
  const assertCurrent = captureDelegatedToolPolicyAssertion(cfg, delegation, () => cfg)!;
  const continuation = selectChild(cfg, prepareFloor(current()), {
    targetAgentId: "worker",
    inheritedToolAllowlist: originalAllow,
    requesterToolAllowlist: ["read", "exec", "sessions_spawn"],
  });
  expect(continuation?.requesterAllow).toContain("exec");
  expect(
    project(
      profile(cfg, {
        agentId: "worker",
        sessionKey: child,
        preparedSessionCapabilityStore: {
          [child]: { ...stored, delegatedToolPolicy: continuation },
        },
      }),
      ["read", "exec", "write", "browser"],
    ),
  ).toEqual(["read", "exec"]);
  cfg.agents!.entries!.front!.subagents!.delegateToolsWithoutOwnAllowlist = false;
  expect(project(current(), ["read", "exec", "write", "browser"])).toEqual(["read"]);
  expect(assertCurrent).toThrow("authorization changed");
  cfg.agents!.entries!.front!.subagents!.delegateToolsWithoutOwnAllowlist = true;
  cfg.agents!.entries!.front!.subagents!.delegateToolsTo = [];
  expect(project(current(), ["read", "exec"])).toEqual(["read"]);
});

it("retains independent profile and empty runtime restrictions with the opt-in", () => {
  const cfg = config(undefined, ["read", "sessions_spawn"]);
  cfg.agents!.entries!.front!.subagents!.delegateToolsWithoutOwnAllowlist = true;
  cfg.agents!.entries!.front!.tools!.profile = "minimal";
  const floor = prepareFloor(
    profile(cfg, { runtimeToolAllowlist: [], inheritRuntimeToolAllowlist: true }),
  );
  expect(floor?.allow).toContainEqual([]);
  const delegated = select({ config: cfg, floor, inheritedToolAllowlist: ["read"] });
  expect(
    project(
      profile(cfg, {
        agentId: "worker",
        sessionKey: child,
        preparedSessionCapabilityStore: { [child]: { ...entry(), delegatedToolPolicy: delegated } },
      }),
      ["read", "exec", "session_status"],
    ),
  ).toEqual([]);
});
function ancestor(extra: { inheritedToolAllow?: string[]; inheritedToolDeny?: string[] }) {
  return {
    sessionKey: parent,
    preparedSessionCapabilityStore: {
      [parent]: {
        sessionId: "parent",
        spawnedBy: requester,
        spawnDepth: 1,
        inheritedToolPolicyVersion: 1 as const,
        ...extra,
      },
    },
  };
}
function config(tools?: OpenClawConfig["tools"], allow?: string[]): OpenClawConfig {
  const front = {
    tools: { deny: fullDeny, ...(allow ? { allow } : {}) },
    subagents: { allowAgents: ["worker"], delegateToolsTo: ["worker"] },
  };
  return { tools, agents: { entries: { front, worker: {} } } };
}
function profile(cfg = config(), extra: Partial<Parameters<typeof resolveProfile>[0]> = {}) {
  return resolveProfile({ config: cfg, agentId: "front", sessionKey: requester, ...extra });
}
function entry(requesterDeny = fullDeny) {
  return {
    sessionId: "child-id",
    spawnedBy: requester,
    spawnDepth: 1,
    inheritedToolPolicyVersion: 1 as const,
    inheritedToolDeny: requesterDeny,
    delegatedToolPolicy: {
      requesterSessionKey: requester,
      targetAgentId: "worker",
      deny: ["browser"],
      requesterDeny,
    },
  };
}
type RequesterParams = Parameters<typeof resolveRequesterToolPolicies>[0];
function resolve(
  cfg = config(),
  extra: Partial<RequesterParams> = {},
  patch: Partial<ReturnType<typeof entry>> = {},
) {
  return resolveRequesterToolPolicies({
    config: cfg,
    agentId: "worker",
    sessionKey: child,
    preparedSessionCapabilityStore: { [child]: { ...entry(), ...patch } },
    ...extra,
  });
}
function select(overrides: Partial<Parameters<typeof selectDelegatedToolPolicy>[0]> = {}) {
  return selectDelegatedToolPolicy({
    config: config(),
    requesterAgentId: "front",
    requesterSessionKey: requester,
    targetAgentId: "worker",
    ...overrides,
  });
}
function childProfile(cfg = config(), extra: Parameters<typeof profile>[1] = {}) {
  return profile(cfg, {
    agentId: "worker",
    sessionKey: child,
    preparedSessionCapabilityStore: { [child]: entry() },
    ...extra,
  });
}
function selectChild(
  cfg: OpenClawConfig,
  floor: NonNullable<Parameters<typeof select>[0]>["floor"],
  extra: Parameters<typeof select>[0],
) {
  return select({
    config: cfg,
    requesterSessionKey: child,
    requesterAgentId: "worker",
    floor,
    ...extra,
  });
}
function project(p: ReturnType<typeof profile>, toolNames: string[]) {
  return projectConversationToolNames({ capabilityProfile: p, toolNames, warn: () => {} });
}
function descendantStore(
  sessionKey: string,
  delegatedToolPolicy: ReturnType<typeof select>,
  extra: { spawnDepth?: number; inheritedToolAllow?: string[] },
) {
  return {
    [child]: entry(),
    [sessionKey]: { ...entry(), spawnedBy: child, delegatedToolPolicy, ...extra },
  };
}
function completionProfile(
  cfg: OpenClawConfig,
  source: string,
  target: string,
  sessionId: string,
  store: RequesterParams["preparedSessionCapabilityStore"],
) {
  return resolveProfile({
    config: cfg,
    sessionKey: target,
    sessionId,
    modelProvider: "test",
    modelId: "model",
    preparedSessionCapabilityStore: store,
    inputProvenance: {
      kind: "inter_session",
      sourceSessionKey: source,
      sourceTool: "subagent_announce",
    },
    trustedInternalHandoff: {
      kind: "subagent-completion",
      sourceSessionKey: source,
      targetSessionKey: target,
      targetSessionId: sessionId,
      provider: "test",
      model: "model",
    },
  });
}

describe("deny-only native tool delegation", () => {
  afterEach(() => clearRuntimeConfigSnapshot());
  it("prepares a floor without changing the requester's callable tools", () => {
    const p = profile();
    expect(prepareFloor(p)).toEqual({ policyAgentId: "front", deny: [] });
    expect(project(p, ["read", "exec", "edit"])).toEqual(["read"]);
    expect(select({ floor: { policyAgentId: "front", deny: [] } })).toEqual({
      requesterSessionKey: requester,
      targetAgentId: "worker",
      deny: [],
      requesterDeny: [],
    });
  });

  it("cannot waive a borrowed agent policy using the execution agent grant", () => {
    const cfg = config();
    cfg.agents!.entries!.runner = {
      subagents: { allowAgents: ["worker"], delegateToolsTo: ["worker"] },
    };
    expect(() =>
      select({
        config: cfg,
        requesterAgentId: "runner",
        requesterSessionKey: "agent:runner:main",
        floor: prepareFloor(profile(cfg, { runSessionKey: "agent:runner:main" })),
      }),
    ).toThrow("policy owner differs");
  });

  it("preserves duplicate global, provider, sandbox, ancestor and owner denies", () => {
    const cfg = config();
    cfg.tools = { deny: ["exec"], byProvider: { test: { deny: ["write"] } } };
    cfg.agents!.entries!.front!.tools!.byProvider = { test: { deny: ["edit"] } };
    const p = profile(cfg, {
      modelProvider: "test",
      sandboxToolPolicy: { deny: ["apply_patch"] },
      ...ancestor({ inheritedToolDeny: ["browser"] }),
    });
    expect(prepareFloor(p, ["sessions"])?.deny).toEqual(
      expect.arrayContaining([...fullDeny, "browser", "sessions", "message"]),
    );
  });

  it.each([
    ["profile", config({ profile: "coding" })],
    ["global", config({ allow: ["read", "sessions_spawn"] })],
    ["agent", config(undefined, ["read", "sessions_spawn"])],
    [
      "runtime",
      config(),
      { runtimeToolAllowlist: ["sessions_spawn"], inheritRuntimeToolAllowlist: true },
    ],
    ["sandbox", config(), { sandboxToolPolicy: { allow: ["read", "sessions_spawn"] } }],
    ["ancestor", config(), ancestor({ inheritedToolAllow: ["read", "sessions_spawn"] })],
  ] satisfies Array<[string, OpenClawConfig, Parameters<typeof profile>[1]?]>)(
    "keeps restrictive %s allow ceilings conservative",
    (_kind, cfg, extra?: Parameters<typeof profile>[1]) => {
      expect(prepareFloor(profile(cfg, extra))).toBeUndefined();
    },
  );

  it("retains sender restrictions even for an owner invocation", () => {
    expect(
      prepareFloor(
        profile(config(), { senderIsOwner: true, conversationToolPolicy: { deny: ["exec"] } }),
      ),
    ).toBeUndefined();
  });

  it.each(["missing grant", "missing allowAgents", "missing target", "same agent"])(
    "requires exact independent authorization: %s",
    (kind) => {
      const cfg = config();
      if (kind === "missing grant") {
        cfg.agents!.entries!.front!.subagents!.delegateToolsTo = [];
      }
      if (kind === "missing allowAgents") {
        cfg.agents!.entries!.front!.subagents!.allowAgents = [];
      }
      if (kind === "missing target") {
        delete cfg.agents!.entries!.worker;
      }
      expect(
        select({
          config: cfg,
          targetAgentId: kind === "same agent" ? "front" : "worker",
          floor: { policyAgentId: "front", deny: [] },
        }),
      ).toBeUndefined();
    },
  );

  it("uses the floor only for the verified child and preserves the full ceiling for descendants", () => {
    const result = resolve();
    expect(result.inheritedToolPolicy).toEqual({ deny: ["browser"] });
    expect(result.inheritedToolPolicyForSpawn).toEqual({ deny: fullDeny });
    const p = childProfile();
    expect(project(p, ["exec", "write", "browser", "message"])).toEqual(["exec", "write"]);
    expect(p.policy.inheritedToolPolicyForSpawn).toEqual({ deny: fullDeny });
  });

  it("revocation and legacy or mismatched lineage restore the original snapshot", () => {
    const cfg = config();
    cfg.agents!.entries!.front!.subagents!.delegateToolsTo = [];
    expect(resolve(cfg).inheritedToolPolicy).toEqual({ deny: fullDeny });
    expect(resolve(config(), {}, { delegatedToolPolicy: undefined }).inheritedToolPolicy).toEqual({
      deny: fullDeny,
    });
    expect(resolve(config(), {}, { spawnedBy: "agent:other:main" }).inheritedToolPolicy).toEqual({
      deny: fullDeny,
    });
  });

  it("completion restores the full requester snapshot even after its local policy changes", () => {
    const cfg = config();
    cfg.agents!.entries!.front!.tools = { deny: ["write", "web_fetch"] };
    const resumed = completionProfile(cfg, child, requester, "parent-id", { [child]: entry() });
    const result = resumed.policy;
    expect(result.requesterPolicySource).toBe("completion-handoff");
    expect(result.inheritedToolPolicy).toEqual({ deny: fullDeny });
    expect(select({ config: cfg, floor: prepareFloor(resumed) })?.deny).toEqual(fullDeny);
  });

  it("refuses a new delegation when completion replays the requester's tool denials", () => {
    const cfg = config();
    const resumed = completionProfile(cfg, child, requester, "parent-id", {
      [child]: entry(["exec*", "group:fs"]),
    });
    const floor = prepareFloor(resumed);
    expect(() => select({ config: cfg, floor })).toThrow("couldn't start with the requested tools");
    cfg.agents!.entries!.front!.subagents!.delegateToolsTo = [];
    expect(select({ config: cfg, floor })).toBeUndefined();
  });

  it("does not apply the floor to external child requests or ACP lineage", () => {
    const external = resolve(config(), { senderId: "visitor" });
    expect(external.inheritedToolPolicy).toEqual({ deny: fullDeny });
    const acp = "agent:worker:acp:task";
    const result = resolve(config(), {
      sessionKey: acp,
      preparedSessionCapabilityStore: { [acp]: { ...entry(), subagentRole: "leaf" } },
    });
    expect(result.inheritedToolPolicy).toEqual({ deny: fullDeny });
  });

  it("preserves both facts on reset and rejects malformed exception metadata", () => {
    const original = entry();
    const preserved = preserveSessionInheritedToolPolicy(original);
    expect(preserved).toMatchObject({
      inheritedToolDeny: fullDeny,
      delegatedToolPolicy: original.delegatedToolPolicy,
    });
    expect(preserved.delegatedToolPolicy).not.toBe(original.delegatedToolPolicy);
    expect(
      readDelegatedToolPolicy({
        requesterAgentId: "front",
        requesterSessionKey: requester,
        targetAgentId: "worker",
        deny: [2],
      }),
    ).toBeUndefined();
  });
  it("propagates only within the grantee and revokes the whole native descendant chain", () => {
    const cfg = config();
    const grandchild = "agent:worker:subagent:grandchild";
    const floor = prepareFloor(childProfile(cfg));
    const delegatedToolPolicy = selectChild(cfg, floor, {
      requesterToolDenylist: ["browser", "message"],
    });
    expect(delegatedToolPolicy).toMatchObject({
      requesterSessionKey: requester,
      targetAgentId: "worker",
      requesterDeny: ["browser", "message"],
    });
    expect(selectChild(cfg, floor, { targetAgentId: "third" })).toBeUndefined();
    const store = descendantStore(grandchild, delegatedToolPolicy, { spawnDepth: 2 });
    const childPolicy = () =>
      resolve(cfg, {
        sessionKey: grandchild,
        preparedSessionCapabilityStore: store,
      });
    expect(childPolicy().inheritedToolPolicy?.deny).not.toContain("exec");
    const completion = () => completionProfile(cfg, grandchild, child, "child-id", store).policy;
    expect(completion().inheritedToolPolicy?.deny).not.toContain("exec");
    cfg.agents!.entries!.front!.subagents!.delegateToolsTo = [];
    expect(childPolicy().inheritedToolPolicy?.deny).toContain("exec");
    expect(completion().inheritedToolPolicy?.deny).toContain("exec");
  });

  it("keeps a grantee helper's new allow ceiling while preserving its root exception", () => {
    const cfg = config();
    const grandchild = "agent:worker:subagent:capped";
    const p = childProfile(cfg, {
      runtimeToolAllowlist: ["sessions_spawn", "read", "exec"],
      inheritRuntimeToolAllowlist: true,
    });
    const floor = prepareFloor(p);
    const delegatedToolPolicy = selectChild(cfg, floor, {
      inheritedToolAllowlist: ["sessions_spawn", "read", "exec"],
      requesterToolDenylist: ["browser"],
    });
    const result = resolve(cfg, {
      sessionKey: grandchild,
      preparedSessionCapabilityStore: descendantStore(grandchild, delegatedToolPolicy, {
        inheritedToolAllow: ["read", "exec"],
      }),
    });
    expect(result.inheritedToolPolicy).toMatchObject({ allow: ["read", "exec"] });
    expect(result.inheritedToolPolicy?.deny).not.toContain("exec");
    expect(result.inheritedToolPolicy?.deny).toContain("browser");
  });

  it("refuses an explicit target when its producer cannot safely project the floor", () => {
    expect(() => select()).toThrow("host-prepared deny-only policy");
  });

  it("rechecks runtime-owned configuration after asynchronous preparation", async () => {
    const cfg = config();
    setRuntimeConfigSnapshot(cfg);
    const assertCurrent = captureDelegatedToolPolicyAssertion(cfg, entry().delegatedToolPolicy)!;
    assertCurrent();
    await Promise.resolve();
    const revoked = config();
    revoked.agents!.entries!.front!.subagents!.delegateToolsTo = [];
    setRuntimeConfigSnapshot(revoked);
    expect(assertCurrent).toThrow("authorization changed");
  });
});
