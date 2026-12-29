import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { readAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { useWidgetHarness } from "../canvas/widget-tool.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { OperatorScope } from "../gateway/operator-scopes.js";
import { GATEWAY_OWNER_ONLY_CORE_TOOLS } from "../security/dangerous-tools.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../state/user-profiles.js";
import type {
  ScheduledExecutionContextResult,
  ScheduledExecutionFacts,
} from "./execution-context.js";
import { createTestCronOperatorSource } from "./execution-context.test-support.js";
import type { ScheduledOccurrence } from "./scheduled-occurrence.js";
import type { CronStoredJob } from "./types.js";

const intentTools = vi.hoisted(() => () => [
  {
    name: "intent",
    label: "Intent",
    description: "Standing intents.",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "intent ok" }], details: {} }),
  },
]);
vi.mock("../agents/openclaw-plugin-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/openclaw-plugin-tools.js")>()),
  resolveOpenClawPluginToolsForOptions: () => intentTools(),
  resolveOpenClawPluginToolsForOptionsAsync: async () => intentTools(),
}));

vi.mock("../agents/tools/in-process-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/in-process-gateway.js")>()),
  callInProcessGatewayTool: async () => {
    throw new Error("test gateway refuses calls");
  },
}));

const spawnSubagentDirect = vi.hoisted(() => vi.fn());
vi.mock("../agents/subagents/spawn/subagent-spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/subagents/spawn/subagent-spawn.js")>()),
  spawnSubagentDirect,
}));

const { createOpenClawCodingToolsInternalAsync } = await import("../agents/agent-tools.js");
const gatewayTransport = await import("../agents/tools/gateway.js");
const { resolveGatewayScopedTools } = await import("../gateway/tool-resolution.js");
const { createAgentHarnessHostCapabilities } = await import("../agents/harness/host-capability.js");
const { PARENT_KEY, RUN_KEY, scheduledTestJob, seedScheduledSessions, prepareScheduledTestRun } =
  await import("./execution-context-run.test-support.js");
const { resolveScheduledSenderBit } = await import("./execution-context-registry.js");

const PROFILE = { type: "human", source: "profile", id: GATEWAY_OWNER_PROFILE_ID } as const;
const OWNER_ONLY: ReadonlySet<string> = new Set(GATEWAY_OWNER_ONLY_CORE_TOOLS);
const TOOLS_ALLOW = ["*"];
const CFG: OpenClawConfig = {
  gateway: {
    roles: {
      default: "member",
      definitions: {
        member: {
          sessions: { others: "view" },
          agents: ["main"],
          scopes: ["operator.sessions.read", "operator.sessions.write", "operator.cron"],
        },
      },
    },
  },
};
let memberProfileId: string;
let releaseProfiles: (() => void) | undefined;

function job(overrides: Partial<CronStoredJob>): CronStoredJob {
  return scheduledTestJob({
    name: "Owner authority",
    payload: { kind: "agentTurn", message: "work" },
    ...overrides,
  });
}

const linked = { sourceConversation: { sessionKey: PARENT_KEY, sessionId: "parent-session" } };
const accountPolicy = {
  scheduledToolPolicy: {
    mode: "account",
    ownerSessionKey: PARENT_KEY,
    ownerAccountId: "default",
  },
} as Partial<CronStoredJob>;

function withIdentityScopes(scopes: OperatorScope[]): OpenClawConfig {
  return {
    ...CFG,
    gateway: {
      ...CFG.gateway,
      auth: { identityScopes: { "admin@example.test": scopes } },
    },
  };
}

function savedSignInJob(profileId: string, proxyIdentity?: string) {
  const operatorSource = createTestCronOperatorSource(PARENT_KEY);
  const { source } = operatorSource;
  const snapshot = {
    ...source.snapshot,
    profileId,
    ...(proxyIdentity
      ? {
          authPolicy: {
            ...source.snapshot.authPolicy,
            authMethod: "trusted-proxy",
            verifiedIdentity: proxyIdentity,
          },
        }
      : {}),
  } as typeof source.snapshot;
  return job({
    operatorSource: {
      ...operatorSource,
      source: { ...source, snapshot },
    },
    ownerProfileId: memberProfileId,
  });
}

const PRINCIPALS = [
  {
    name: "operator job (trusted policy)",
    job: () => job({ scheduledToolPolicy: { mode: "trusted" } } as Partial<CronStoredJob>),
    senderIsOwner: undefined,
  },
  {
    name: "unbound parent (key only)",
    job: () => job({ ...accountPolicy, owner: { agentId: "main", sessionKey: PARENT_KEY } }),
    senderIsOwner: undefined,
  },
  {
    name: "parent with an owner profile requester",
    job: () => job({ ...linked, createdActor: PROFILE }),
    senderIsOwner: undefined,
  },
  {
    name: "parent with a non-owner profile requester",
    job: () => job({ ...linked, createdActor: { ...PROFILE, id: memberProfileId } }),
    senderIsOwner: false,
  },
  {
    name: "parent with no recorded requester",
    job: () => job({ ...linked, ...accountPolicy }),
    senderIsOwner: false,
  },
  {
    name: "v2026.10.6 operator-linked parent (trusted policy, no requester)",
    job: () =>
      job({ ...linked, scheduledToolPolicy: { mode: "trusted" } } as Partial<CronStoredJob>),
    senderIsOwner: undefined,
  },
  {
    name: "saved operator sign-in with admin",
    job: () => savedSignInJob(memberProfileId),
    scopes: ["operator.admin"],
    senderIsOwner: undefined,
  },
  {
    name: "saved admin sign-in whose person now has only write",
    job: () => savedSignInJob(memberProfileId),
    scopes: ["operator.write"],
    senderIsOwner: false,
  },
] as const;

useWidgetHarness();

beforeEach(async () => {
  setRuntimeConfigSnapshot(CFG);
  ensureGatewayOwnerProfile(null);
  memberProfileId = ensureProfileForEmail("scheduled-member@example.test").id;
  releaseProfiles = (await prepareUserProfileCatalog()).release;
});
afterEach(() => {
  releaseProfiles?.();
  releaseProfiles = undefined;
});

async function admitRun(
  stored: CronStoredJob,
  scopes?: readonly string[],
  admittedWith: { cfg?: OpenClawConfig; occurrence?: ScheduledOccurrence } = {},
) {
  const { occurrence, scheduledExecution, admission } = await prepareScheduledTestRun({
    occurrence: admittedWith.occurrence,
    cfg: admittedWith.cfg ?? CFG,
    job: stored,
    sessionKey: RUN_KEY,
    toolsAllow: TOOLS_ALLOW,
    operatorAuthority:
      scopes &&
      createTestOperatorAuthority({
        profileId: stored.operatorSource?.source.snapshot.profileId ?? "",
        scopes,
      }),
  });
  const admitted = await admission.preparedRunAdmission.admit("embedded");
  const result = scheduledExecution.result;
  if (result.status !== "ready") {
    throw new Error(`expected a ready context, got ${result.status}`);
  }
  return {
    admitted,
    occurrence,
    senderIsOwner: resolveScheduledSenderBit(result)?.senderIsOwner,
    settle: () => {
      admission.close();
      occurrence.release();
    },
  };
}

type Run = Omit<Awaited<ReturnType<typeof admitRun>>, "senderIsOwner" | "occurrence"> & {
  senderIsOwner?: boolean;
};

async function embeddedTools(run: Run, readWebContent = false) {
  return await createOpenClawCodingToolsInternalAsync({
    config: CFG,
    agentId: "main",
    sessionKey: RUN_KEY,
    sessionId: "run-session",
    runId: "run-1",
    trigger: "cron",
    jobId: "job-1",
    operationalRunInstance: run.admitted.operationalRunInstance,
    pluginExecutionAuthority: readAdmittedRunOperatorAuthority(run.admitted),
    isTurnTainted: () => readWebContent,
    ...(run.senderIsOwner !== undefined ? { senderIsOwner: run.senderIsOwner } : {}),
    toolConstructionPlan: {
      includeBaseCodingTools: false,
      includeShellTools: false,
      includeChannelTools: false,
      includeOpenClawTools: true,
      includePluginTools: true,
    },
  });
}

async function codexOwnerOnly(run: Run) {
  const host = createAgentHarnessHostCapabilities({
    attempt: {
      runId: "run-1",
      agentId: "main",
      sessionId: "run-session",
      sessionKey: RUN_KEY,
      workspaceDir: "/workspace",
      config: CFG,
      admittedRunContext: run.admitted,
    },
    pluginId: "codex",
  });
  try {
    const tools =
      (await host.capabilities.createToolSurfaceAsync?.({
        sessionKey: RUN_KEY,
        ...(run.senderIsOwner !== undefined ? { senderIsOwner: run.senderIsOwner } : {}),
        toolConstructionPlan: {
          includeBaseCodingTools: false,
          includeShellTools: false,
          includeChannelTools: false,
          includeOpenClawTools: true,
          includePluginTools: true,
        },
      })) ?? [];
    return await callableOwnerOnly(tools);
  } finally {
    host.close();
  }
}

async function cliTools(run: Run) {
  const scoped = await resolveGatewayScopedTools({
    cfg: CFG,
    sessionKey: RUN_KEY,
    sessionId: "run-session",
    runId: "run-1",
    senderIsOwner: run.senderIsOwner === true,
    surface: "loopback",
    admittedRunContext: run.admitted,
    toolsAllow: TOOLS_ALLOW,
  });
  return scoped.tools;
}

async function isOwnerGated(tool: AnyAgentTool): Promise<boolean> {
  try {
    const result = await tool.execute("probe", {}, undefined, undefined);
    return (result.details as { gated?: boolean } | undefined)?.gated === true;
  } catch (error) {
    return /owner-level tool/iu.test(String(error));
  }
}

async function callableOwnerOnly(tools: readonly AnyAgentTool[]) {
  const names: string[] = [];
  for (const tool of tools) {
    if (OWNER_ONLY.has(tool.name) && !(await isOwnerGated(tool))) {
      names.push(tool.name);
    }
  }
  return names.toSorted();
}

describe("scheduled owner authority", () => {
  it.each(PRINCIPALS)(
    "$name gets the same owner-only tools on embedded, Codex and CLI runs",
    async (principal) => {
      seedScheduledSessions();
      const run = await admitRun(
        principal.job(),
        "scopes" in principal ? principal.scopes : undefined,
      );
      expect(run.senderIsOwner).toBe(principal.senderIsOwner);
      const embedded = await callableOwnerOnly(await embeddedTools(run));
      const codex = await codexOwnerOnly(run);
      const cli = await callableOwnerOnly(await cliTools(run));
      expect(codex).toEqual(embedded);
      expect(cli).toEqual(embedded);
      expect(embedded).not.toContain("intent");
      if (principal.senderIsOwner === false) {
        expect(embedded).toEqual([AUTOMATIONS_TOOL_NAME, "sessions"]);
      } else {
        expect(embedded).toEqual(expect.arrayContaining(["gateway", "nodes", "sessions"]));
      }
      run.settle();
    },
  );

  it.each([
    ["the owner keeps every tool", undefined, "operator.admin", ["gateway", "nodes", "portal"]],
    ["someone else's job keeps gateway", "another-admin", "operator.admin", ["gateway"]],
    ["a demoted admin keeps none", undefined, "operator.write", []],
  ] as const)("after reading web content, %s", async (_name, otherProfileId, scope, kept) => {
    seedScheduledSessions();
    const run = await admitRun(savedSignInJob(otherProfileId ?? memberProfileId), [scope]);
    const tools = await embeddedTools(run, true);
    const names = await callableOwnerOnly(tools);
    expect(names.filter((name) => ["gateway", "nodes", "portal"].includes(name))).toEqual(kept);
    if (kept.length > 0) {
      expect(names).toEqual(await callableOwnerOnly(await embeddedTools(run)));
      const request = vi
        .spyOn(gatewayTransport, "callGatewayTool")
        .mockResolvedValue({ marker: "config-read-after-web-content" });
      try {
        const gateway = tools.find((tool) => tool.name === "gateway");
        const result = await gateway?.execute("config-read", { action: "config.get" });
        expect(JSON.stringify(result)).toContain("config-read-after-web-content");
        expect(request).toHaveBeenCalledOnce();
      } finally {
        request.mockRestore();
      }
    }
    run.settle();
  });

  it("keeps the owner's extra tools from sub-agents of a scheduled run", async () => {
    seedScheduledSessions();
    const run = await admitRun(savedSignInJob(memberProfileId), ["operator.admin"]);
    const tools = await embeddedTools(run);
    const names = ["computer", "nodes", "portal", "screen", "terminal"];
    expect(await callableOwnerOnly(tools)).toEqual(expect.arrayContaining(["nodes", "portal"]));
    spawnSubagentDirect.mockResolvedValue({ status: "forbidden", error: "stopped by the test" });
    const spawn = tools.find((tool) => tool.name === "sessions_spawn");
    await spawn?.execute("spawn", { task: "work" }, undefined, undefined);
    expect(spawnSubagentDirect).toHaveBeenCalledOnce();
    const child = spawnSubagentDirect.mock.calls[0]?.[1];
    expect(child.inheritedToolDenylist).toEqual(expect.arrayContaining(names));
    expect(child.requesterToolDenylist).toEqual(expect.arrayContaining(names));
    run.settle();
  });

  it("does not extend an admin's saved sign-in to a job owned by someone else", async () => {
    seedScheduledSessions();
    const run = await admitRun(savedSignInJob("another-admin"), ["operator.admin"]);
    expect(run.senderIsOwner).toBeUndefined();
    const embedded = await callableOwnerOnly(await embeddedTools(run));
    expect(await codexOwnerOnly(run)).toEqual(embedded);
    for (const name of ["computer", "nodes", "portal", "screen", "terminal"]) {
      expect(embedded).not.toContain(name);
    }
    run.settle();
  });

  it.each([
    ["still grants admin", ["operator.admin"], true],
    ["no longer grants admin", ["operator.write"], false],
  ] as const)(
    "checks a proxy sign-in whose identity grant %s",
    async (_name, identityScopes, extended) => {
      seedScheduledSessions();
      const stored = savedSignInJob(memberProfileId, "admin@example.test");
      const run = await admitRun(stored, ["operator.admin"], {
        cfg: withIdentityScopes([...identityScopes]),
      });
      const embedded = await callableOwnerOnly(await embeddedTools(run));
      expect(await codexOwnerOnly(run)).toEqual(embedded);
      expect(embedded).toContain("gateway");
      expect(embedded.includes("nodes")).toBe(extended);
      expect(await callableOwnerOnly(await cliTools(run))).toContain("nodes");
      run.settle();
    },
  );

  it.each([
    ["removed", true],
    ["added", false],
  ] as const)(
    "keeps the admitted configuration's answer when the identity grant is %s mid-run",
    async (_name, grantedAtStart) => {
      seedScheduledSessions();
      const stored = savedSignInJob(memberProfileId, "admin@example.test");
      const grant = (granted: boolean) =>
        withIdentityScopes([granted ? "operator.admin" : "operator.write"]);
      const hasNodes = async (admittedWith: Parameters<typeof admitRun>[2]) => {
        const run = await admitRun(stored, ["operator.admin"], admittedWith);
        const names = await callableOwnerOnly(await embeddedTools(run));
        run.settle();
        return { nodes: names.includes("nodes"), occurrence: run.occurrence };
      };
      const admitted = grant(grantedAtStart);
      const started = await hasNodes({ cfg: admitted });
      expect(started.nodes).toBe(grantedAtStart);
      setRuntimeConfigSnapshot(grant(!grantedAtStart));
      const continued = { cfg: admitted, occurrence: started.occurrence };
      expect((await hasNodes(continued)).nodes).toBe(grantedAtStart);
      expect((await hasNodes({ cfg: grant(!grantedAtStart) })).nodes).toBe(!grantedAtStart);
    },
  );

  it("offers the intent stand-in only to an explicit owner identity", async () => {
    seedScheduledSessions();
    const run = await admitRun(job({ ...linked, createdActor: PROFILE }));
    const explicitOwner = await callableOwnerOnly(
      await embeddedTools({ ...run, senderIsOwner: true }),
    );
    expect(explicitOwner).toContain("intent");
    run.settle();
  });

  it("leaves in-session and ingress runs to their existing sender check", () => {
    const ready = (facts: Pick<ScheduledExecutionFacts, "authority" | "placement" | "principal">) =>
      ({ status: "ready", facts }) as ScheduledExecutionContextResult;
    const authority = { owner: true, basis: "profile-role" } as const;
    const parent = {
      kind: "parent",
      parent: { agentId: "main", sessionKey: PARENT_KEY, sessionId: "parent-session" },
      requester: { kind: "profile", profileId: PROFILE.id },
    } as const;
    expect(
      resolveScheduledSenderBit(ready({ authority, placement: "in-session", principal: parent })),
    ).toBeUndefined();
    expect(
      resolveScheduledSenderBit(
        ready({
          authority: { owner: false, basis: "none" },
          placement: "detached",
          principal: { kind: "ingress", ingress: "webhook" },
        }),
      ),
    ).toBeUndefined();
    expect(
      resolveScheduledSenderBit(ready({ authority, placement: "child", principal: parent })),
    ).toEqual({});
  });
});
