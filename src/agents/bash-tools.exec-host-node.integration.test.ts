import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished as onTestCleanup, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { captureRuntimeConfigAsyncReader, setRuntimeConfigSnapshot } from "../config/config.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../gateway/agent-runtime-approval-authority.js";
import { createPreparedTestApprovalManager } from "../gateway/exec-approval-manager.test-support.js";
import { createChatRunState } from "../gateway/server-chat-state.js";
import { waitForApprovalAccepted } from "../gateway/server-methods/approval-request.test-support.js";
import { createExecApprovalHandlers } from "../gateway/server-methods/exec-approval.js";
import {
  createApprovalRuntimeClient,
  requestExecApproval,
  resolveExecApproval,
} from "../gateway/server-methods/exec-approval.test-support.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  validateAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import { applyAllowAlwaysDecision } from "../infra/exec-approvals-allow-always.js";
import { saveExecApprovals } from "../infra/exec-approvals-store.test-support.js";
import * as execApprovals from "../infra/exec-approvals.js";
import {
  createExecApprovalPolicySnapshot,
  readExecApprovalsSnapshot,
} from "../infra/exec-approvals.js";
import type { ExecAllowlistEntry } from "../infra/exec-approvals.types.js";
import type { ExecAutoReviewer } from "../infra/exec-auto-review.js";
import * as commandResolution from "../infra/exec-command-resolution.js";
import { buildCwdBoundHashedArgPattern } from "../infra/exec-command-resolution.js";
import * as execHost from "../infra/exec-host.js";
import * as jsonlSocket from "../infra/jsonl-socket.js";
import { buildNodeShellCommand } from "../infra/node-shell.js";
import { buildSystemRunApprovalBinding } from "../infra/system-run-approval-binding.js";
import { formatExecCommand } from "../infra/system-run-command.js";
import * as windowsInstallRoots from "../infra/windows-install-roots.js";
import * as nodeCommand from "../node-host/invoke-run-command.js";
import { handleInvoke } from "../node-host/invoke.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import type { Deferred } from "../shared/deferred.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { withEnv, withEnvAsync } from "../test-utils/env.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { withMockedWindowsPlatform } from "../test-utils/vitest-spies.js";
import { createOperationalRunInstanceRef } from "./admitted-run-context.js";
import { projectAgentToolsExecPolicy } from "./agent-tools.execution-policy.js";
import {
  analyzeNodeApprovalRequirement,
  buildNodeSystemRunInvoke,
  dispatchNodeSystemRun,
  prepareNodeSystemRun,
  resolveNodeExecutionTarget,
} from "./bash-tools.exec-host-node-phases.js";
import { executeNodeHostCommand } from "./bash-tools.exec-host-node.js";
import type { ExecuteNodeHostCommandParams } from "./bash-tools.exec-host-node.types.js";
import { resolvePreparedExecEnvironment } from "./bash-tools.exec-request-preparation.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { collectToolAuditEvents } from "./tool-attempt-events.test-support.js";

const nodeHost = vi.hoisted(() => ({ app: false, enforcesAllowlist: true }));
vi.mock("../node-host/runtime-manifest.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../node-host/runtime-manifest.js")>()),
  get preferMacAppExecHost() {
    return nodeHost.app;
  },
}));

const rpc = vi.hoisted(() => vi.fn());
vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: rpc,
  readGatewayCallOptions: vi.fn(() => ({})),
}));

let state: OpenClawTestState;
let printfRealPath: string;
let invokeCount: number;
let nodePlatform: string;
let rawPolicyReadable: boolean;
let legacyPrepare: boolean;
let legacyForwarding: boolean;
let afterPrepare: (payload: {
  plan: execApprovals.SystemRunApprovalPlan;
  cwdResolution?: { requested: string; resolved: string };
  allowAlwaysCoverage?: { complete: boolean; patterns: ExecAllowlistEntry[] };
  appSupportsCwdArgvV2?: boolean;
}) => Promise<void>;
let request: ExecuteNodeHostCommandParams & { workdir: string };
let resolveDecision: (result: { decision: string | null }) => void;
let decisionEntered: Deferred;
beforeEach(async ({ onTestFinished }) => {
  vi.stubEnv("BASH_ENV", undefined);
  vi.stubEnv("ENV", undefined);
  const previousRegistry = captureActivePluginRegistrySnapshot();
  onTestFinished(() => {
    rollbackStagedPluginRegistry(previousRegistry);
  });
  stageActivePluginRegistry(
    createTestRegistry([
      { pluginId: "a2a", source: "test", plugin: createChannelTestPluginBase({ id: "a2a" }) },
    ]),
    null,
    "default",
  );
  state = await createOpenClawTestState({ label: "node-exec-policy" });
  printfRealPath = await fs.realpath("/usr/bin/printf");
  await state.writeConfig({});
  await captureRuntimeConfigAsyncReader()();
  saveExecApprovals({ version: 1, defaults: { security: "full", ask: "off" } });
  invokeCount = 0;
  nodePlatform = "darwin";
  rawPolicyReadable = true;
  legacyPrepare = false;
  legacyForwarding = false;
  afterPrepare = async () => {};
  request = {
    command: "/usr/bin/printf node-policy-proof",
    workdir: await fs.realpath(state.root),
    env: {},
    sessionKey: "agent:main:node-proof",
    agentId: "main",
    security: "full",
    ask: "off",
    defaultTimeoutSec: 5,
    approvalRunningNoticeMs: 1000,
    warnings: [],
    turnSourceChannel: "webchat",
  };
  const decision = new Promise<{ decision: string | null }>((resolve) => {
    resolveDecision = resolve;
  });
  decisionEntered = createDeferred();
  rpc.mockReset().mockImplementation(async (method, _options, params) => {
    if (method === "node.list") {
      return {
        nodes: [
          {
            nodeId: "node-1",
            connected: true,
            platform: nodePlatform,
            caps: [
              nodeHost.app ? "system" : "system.run.execution-context.v1",
              ...(nodeHost.enforcesAllowlist ? ["system.run.allowlist.v1"] : []),
            ],
            commands: ["system.run", "system.run.prepare"],
          },
        ],
      };
    }
    if (method === "exec.approvals.node.get") {
      if (!rawPolicyReadable) {
        throw new Error("missing scope: operator.admin");
      }
      return readExecApprovalsSnapshot();
    }
    if (method === "exec.approval.request") {
      return { id: params.id, expiresAtMs: Date.now() + 60000 };
    }
    if (method === "exec.approval.resolve") {
      return { ok: true };
    }
    if (method === "exec.approval.waitDecision") {
      decisionEntered.resolve();
      return await decision;
    }
    if (method !== "node.invoke") {
      throw new Error(`Unexpected RPC: ${method}`);
    }
    if (params.command === "system.run") {
      invokeCount += 1;
    }
    const forwarded = { ...params.params };
    if (legacyForwarding && params.command === "system.run") {
      delete forwarded.requireNodeAllowlist;
    }
    let response:
      | { ok: boolean; payloadJSON?: string; error?: { code?: string; message?: string } }
      | undefined;
    await handleInvoke(
      {
        id: "invoke-1",
        nodeId: "node-1",
        command: params.command,
        paramsJSON: JSON.stringify(forwarded),
        timeoutMs: params.timeoutMs,
      },
      {
        async request<T>(name: string, value?: unknown): Promise<T> {
          if (name === "node.invoke.result") {
            response = value as typeof response;
          }
          return {} as T;
        },
      },
      { current: async () => [] },
    );
    if (!response?.ok) {
      throw Object.assign(new Error(response?.error?.message ?? "Node rejected invocation"), {
        details: { nodeError: response?.error },
      });
    }
    const payload = JSON.parse(response.payloadJSON ?? "{}");
    if (params.command === "system.run.prepare") {
      await afterPrepare(payload);
      if (legacyPrepare) {
        delete payload.plan.policySnapshot;
      }
    }
    return { payload };
  });
});
afterEach(async () => {
  await state.cleanup();
});

function execute(overrides: Partial<ExecuteNodeHostCommandParams> = {}) {
  return executeNodeHostCommand({ ...request, ...overrides });
}

function executeWithApproval(overrides: Partial<ExecuteNodeHostCommandParams> = {}) {
  return execute({ security: "allowlist", ask: "on-miss", ...overrides });
}

type PolicyDefaults = NonNullable<Parameters<typeof saveExecApprovals>[0]["defaults"]>;
function savePolicy(defaults: PolicyDefaults) {
  saveExecApprovals({ version: 1, defaults });
}

function saveRules(
  allowlist: ExecAllowlistEntry[],
  defaults: PolicyDefaults = { security: "allowlist", ask: "on-miss" },
) {
  saveExecApprovals({ version: 1, defaults, agents: { main: { allowlist } } });
}

function calledRpc(method: string) {
  return rpc.mock.calls.some(([called]) => called === method);
}

async function waitForDecision(execution: Promise<unknown>) {
  await Promise.race([decisionEntered.promise, execution]);
  expect(calledRpc("exec.approval.waitDecision")).toBe(true);
}

function makeAutoReviewer(rationale = "would allow if called") {
  return vi.fn(async () => ({ decision: "allow-once" as const, risk: "low" as const, rationale }));
}

it.each([
  { host: "gateway", surface: "subagent" },
  { host: "node", surface: "dashboard" },
] as const)(
  "preserves child context through $host exec from a $surface session",
  async ({ host, surface }) => {
    const childSessionKey = `agent:main:${surface}:exec-child`;
    const storePath = state.statePath("agents", "main", "sessions", "sessions.json");
    await replaceSessionEntry(
      { agentId: "main", sessionKey: childSessionKey, storePath },
      {
        sessionId: "exec-child-instance",
        updatedAt: Date.now(),
        spawnDepth: 1,
        spawnedBy: "agent:main:main",
      },
    );
    const tool = createExecTool({
      host,
      node: "node-1",
      security: "full",
      ask: "off",
      notifyOnExit: false,
      channelContext: { sender: { id: "sender-1" }, chat: { id: "chat-1" } },
      allowBackground: false,
      config: { session: { store: storePath } },
      sessionKey: "agent:main:main",
      runSessionKey: childSessionKey,
      notifySessionKey: childSessionKey,
    });
    const result = await tool.execute("child-exec-context", {
      command: `${quoteCliArg(process.execPath)} -e ${quoteCliArg("process.stdout.write(JSON.stringify([process.env.OPENCLAW_SUBAGENT_EXEC, JSON.parse(process.env.OPENCLAW_CHANNEL_CONTEXT || 'null')]))")}`,
      ...(host === "gateway" ? { env: { OPENCLAW_SUBAGENT_EXEC: "0" } } : {}),
      workdir: state.root,
    });
    expect(result.details).toMatchObject({
      status: "completed",
      aggregated: JSON.stringify(["1", { sender: { id: "sender-1" }, chat: { id: "chat-1" } }]),
    });
    if (host === "node") {
      const invocations = rpc.mock.calls.filter(([method]) => method === "node.invoke");
      for (const invocation of invocations) {
        const invoke = invocation[2];
        expect(invoke.params.env).toBeUndefined();
        expect(invoke.params.executionContext).toEqual({
          senderId: "sender-1",
          chatId: "chat-1",
          subagent: true,
        });
      }
    }
  },
);

it("prepares managed GitHub exec with the node's own sanitized environment", async () => {
  const environment = withEnv(
    { GH_TOKEN: "gateway-token", GITHUB_TOKEN: "gateway-fallback", GATEWAY_ONLY: "private" },
    () =>
      resolvePreparedExecEnvironment({
        execParams: { command: request.command },
        host: "node",
        defaultPathPrepend: [],
        credentialScrubEnv: { GH_TOKEN: "", GITHUB_TOKEN: "" },
        localIdentityEnv: {
          GH_CONFIG_DIR: "/gateway/managed-gh",
          GIT_AUTHOR_NAME: "Gateway Author",
        },
        managedLocalIdentity: true,
        warnings: [],
      }),
  );
  await withEnvAsync(
    {
      GH_TOKEN: "node-token",
      GITHUB_TOKEN: "node-fallback",
      GH_CONFIG_DIR: "/node/native-gh",
      GIT_AUTHOR_NAME: "Node Author",
      GATEWAY_ONLY: undefined,
    },
    async () => {
      const result = await execute({
        ...environment,
        command: `${JSON.stringify(process.execPath)} -e 'process.stdout.write(JSON.stringify([process.env.GH_TOKEN, process.env.GITHUB_TOKEN, process.env.GH_CONFIG_DIR, process.env.GIT_AUTHOR_NAME, process.env.GATEWAY_ONLY]))'`,
      });
      expect(result.details).toMatchObject({
        status: "completed",
        aggregated: JSON.stringify([null, null, "/node/native-gh", "Node Author", null]),
      });
    },
  );
  expect(invokeCount).toBe(1);
});

it.each(["GH_TOKEN", "GITHUB_TOKEN"])(
  "rejects explicit %s overrides at both node boundaries even when empty",
  async (key) => {
    for (const value of ["", "explicit-token"]) {
      for (const source of ["env", "pluginEnv"] as const) {
        expect(() =>
          resolvePreparedExecEnvironment({
            execParams: {
              command: request.command,
              ...(source === "env" ? { env: { [key]: value } } : {}),
            },
            ...(source === "pluginEnv" ? { pluginEnv: { [key]: value } } : {}),
            host: "node",
            defaultPathPrepend: [],
            credentialScrubEnv: { GH_TOKEN: "", GITHUB_TOKEN: "" },
            managedLocalIdentity: true,
            warnings: [],
          }),
        ).toThrow(`Environment variable '${key}' is forbidden`);
      }
      for (const command of ["system.run.prepare", "system.run"]) {
        await expect(
          rpc(
            "node.invoke",
            {},
            {
              command,
              params: {
                command: [process.execPath, "--version"],
                security: "full",
                ask: "off",
                env: { [key]: value },
              },
            },
          ),
        ).rejects.toThrow(`blocked override keys: ${key}`);
      }
    }
  },
);

it("resolves SSH through the node catalog, scopes it to the agent and asks before connecting", async () => {
  const list = () => ({
    nodes: ["lab", "office"].map((name) => ({
      nodeId: "ssh:" + name,
      displayName: name,
      connected: false,
      commands: ["system.run"],
    })),
  });
  const host = { host: "lab.example", user: "operator", port: 22 };
  const tool = createExecTool({
    mode: "auto",
    config: {
      gateway: { nodes: { ssh: { lab: host, office: host } } },
      agents: { entries: { research: { tools: { exec: { allowMachines: ["lab"] } } } } },
    },
    sessionKey: "agent:research:main",
    agentId: "research",
  });
  rpc
    .mockResolvedValueOnce(list())
    .mockResolvedValueOnce(list())
    .mockResolvedValueOnce(list())
    .mockResolvedValueOnce(list());
  await expect(tool.execute("stale", { node: "ssh:la", command: request.command })).rejects.toThrow(
    "unknown node",
  );
  await expect(tool.execute("unbound", { host: "node", command: request.command })).rejects.toThrow(
    /explicit node.*ssh:lab\.$/,
  );
  await expect(
    tool.execute("excluded", { node: "office", command: request.command }),
  ).rejects.toThrow("unknown node");
  resolveDecision({ decision: "deny" });
  await expect(
    tool.execute("remote", { node: "lab", command: request.command, yieldMs: 1000 }),
  ).rejects.toThrow("exec denied: user-denied");
  expect(rpc.mock.calls.map(([method]) => method)).toEqual([
    "node.list",
    "node.list",
    "node.list",
    "node.list",
    "exec.approval.request",
    "exec.approval.waitDecision",
  ]);
  expect(rpc.mock.calls[4]?.[2]).toMatchObject({
    nodeId: "ssh:lab",
    systemRunPlan: { commandText: request.command },
    unavailableDecisions: ["allow-always"],
  });
});

it.each([
  { access: "unset", tools: undefined, host: "node" as const, node: undefined },
  {
    access: "unset",
    tools: undefined,
    host: "node" as const,
    node: undefined,
    boundNode: "ssh:cedar",
  },
  {
    access: "unset",
    tools: undefined,
    host: "node" as const,
    node: undefined,
    boundNode: "cedar",
  },
  { access: "unset", tools: undefined, host: undefined, node: "ssh:cedar" },
  { access: "unset", tools: undefined, host: undefined, node: "cedar" },
  { access: "empty", tools: { exec: { allowMachines: [] } }, host: undefined, node: "cedar" },
])(
  "tells an agent with $access SSH access which setting to change for node=$node bound=$boundNode",
  async ({ tools, host, node, boundNode }) => {
    const paired = { nodeId: "paired", connected: true, commands: ["system.which"] };
    const cedar = { nodeId: "ssh:cedar", displayName: "cedar", commands: ["system.run"] };
    const tool = createExecTool({
      node: boundNode,
      config: {
        gateway: {
          nodes: { ssh: { cedar: { host: "private.example", user: "operator", port: 22 } } },
        },
        agents: { entries: { research: { tools } } },
      },
      sessionKey: "agent:research:main",
      agentId: "research",
    });
    for (const nodes of [[cedar], [paired, cedar]]) {
      rpc.mockResolvedValueOnce({ nodes });
      const error: unknown = await tool
        .execute("denied", { host, node, command: request.command })
        .catch((err: unknown) => err);
      expect(error).toBeInstanceOf(Error);
      const { message } = error as Error;
      expect(message).toContain("no access to saved SSH machines");
      expect(message).toContain("agents.entries.research.tools.exec.allowMachines");
      expect(message).toContain("or in tools.exec.allowMachines for every agent");
      expect(message).not.toContain("private.example");
      if (!node) {
        expect(message).not.toContain("cedar");
      }
    }
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(["node.list", "node.list"]);
  },
);

it.each([
  { allowMachines: ["lab"], boundNode: "Office", hidden: true },
  { allowMachines: ["lab"], boundNode: "ssh:Office", hidden: true },
  { allowMachines: [], boundNode: "Office", hidden: true },
  { allowMachines: ["lab"], boundNode: "Studio", hidden: false },
  { allowMachines: [], boundNode: "Studio", hidden: false },
  { allowMachines: [], boundNode: "Twin", hidden: false },
])(
  "explains default node $boundNode when an agent is allowed $allowMachines",
  async ({ allowMachines, boundNode, hidden }) => {
    const host = { host: "private.example", user: "operator", port: 22 };
    const paired = (nodeId: string, displayName: string) => ({
      nodeId,
      displayName,
      connected: true,
      commands: ["system.run"],
    });
    const tool = createExecTool({
      host: "node",
      node: boundNode,
      config: {
        gateway: { nodes: { ssh: { lab: host, Office: host } } },
        agents: { entries: { research: { tools: { exec: { allowMachines } } } } },
      },
      sessionKey: "agent:research:main",
      agentId: "research",
    });
    rpc.mockResolvedValueOnce({
      nodes: [
        paired("paired-1", "Twin"),
        paired("paired-2", "Twin"),
        paired("Office-desk", "Desk"),
        ...["lab", "Office"].map((name) => ({
          nodeId: `ssh:${name}`,
          displayName: name,
          commands: ["system.run"],
        })),
      ],
    });
    const error: unknown = await tool
      .execute("default", { command: request.command })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    const { message } = error as Error;
    expect(message).not.toContain("Office");
    if (hidden) {
      expect(message).toContain("is an SSH machine this agent is not allowed to use");
    } else {
      expect(message).toContain(boundNode);
      expect(message).not.toContain("SSH machine");
    }
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(["node.list"]);
  },
);

it("does not send a command for a denied SSH machine to a similarly named device", async () => {
  const host = { host: "private.example", user: "operator", port: 22 };
  const tool = createExecTool({
    host: "node",
    config: {
      gateway: { nodes: { ssh: { lab: host, Office: host } } },
      agents: { entries: { research: { tools: { exec: { allowMachines: ["lab"] } } } } },
    },
    sessionKey: "agent:research:main",
    agentId: "research",
  });
  rpc.mockResolvedValueOnce({
    nodes: [
      {
        nodeId: "Office-desk",
        displayName: "Desk",
        connected: true,
        commands: ["system.run"],
      },
      { nodeId: "ssh:Office", displayName: "Office", commands: ["system.run"] },
    ],
  });
  await expect(
    tool.execute("requested", { node: "Office", command: request.command }),
  ).rejects.toThrow("requested node not found: Office (unknown node)");
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(["node.list"]);
});

it("auto-reviews an absolute direct command through real node preparation and execution", async () => {
  resolveDecision({ decision: "deny" });
  savePolicy({ security: "allowlist", ask: "on-miss" });
  const autoReviewer = makeAutoReviewer("prints fixture output");
  const tool = createExecTool({
    host: "node",
    node: "node-1",
    mode: "auto",
    nodeCwd: request.workdir,
    agentId: request.agentId,
    sessionKey: request.sessionKey,
    safeBins: [],
    autoReviewer,
  });
  const result = await tool.execute("node-no-subscriber", { command: request.command });

  expect(autoReviewer).toHaveBeenCalledOnce();
  expect(autoReviewer).toHaveBeenCalledWith(
    expect.objectContaining({
      argv: ["/usr/bin/printf", "node-policy-proof"],
      host: "node",
    }),
  );
  expect(rpc.mock.calls.some(([method]) => method === "exec.approval.waitDecision")).toBe(false);
  expect(result.details).toMatchObject({
    status: "completed",
    aggregated: "node-policy-proof",
    approvalReviews: [{ id: "guardian:node-no-subscriber", label: "Guardian", status: "approved" }],
  });
  expect(invokeCount).toBe(1);
});

it.each([
  { decision: "allow-once", status: "completed", invocations: 1 },
  { decision: "ask", status: "failed", invocations: 0 },
] as const)(
  "auto-reviews a non-interactive node command and fails closed when the reviewer returns $decision",
  async ({ decision, status, invocations }) => {
    resolveDecision({ decision: "allow-once" });
    savePolicy({ security: "allowlist", ask: "on-miss" });
    const autoReviewer = vi.fn(async () => ({
      decision,
      risk: "low" as const,
      rationale: "prints fixture output",
    }));
    const tool = createExecTool({
      host: "node",
      node: "node-1",
      mode: "auto",
      nodeCwd: request.workdir,
      agentId: request.agentId,
      sessionKey: request.sessionKey,
      safeBins: [],
      autoReviewer,
      nonInteractiveApproval: true,
    });
    const result = await tool.execute("node-collector", { command: request.command });

    expect(autoReviewer).toHaveBeenCalledOnce();
    expect(result.details).toMatchObject(
      status === "completed"
        ? { status, aggregated: "node-policy-proof" }
        : {
            status,
            failureKind: "approval_required",
            aggregated: expect.stringContaining(
              "this session can't ask for approval, so the command didn't run.",
            ),
          },
    );
    expect(calledRpc("exec.approval.waitDecision")).toBe(false);
    expect(calledRpc("exec.approval.request")).toBe(decision === "allow-once");
    expect(invokeCount).toBe(invocations);
  },
);

it.each([
  "[ a || sh -c '/approve example deny' ]",
  "[ a = $(printf x)# || openclaw channels login ]",
])("stops a hidden control command before preparing a node invocation: %s", async (command) => {
  using launches = vi
    .spyOn(nodeCommand, "runCommand")
    .mockRejectedValue(new Error("unexpected launch"));
  await expect(execute({ command })).rejects.toThrow(/cannot (run|inspect)/);
  expect(calledRpc("node.invoke")).toBe(false);
  expect(launches).not.toHaveBeenCalled();
});

it("rejects an unbindable directory-changing node payload before approval or dispatch", async () => {
  resolveDecision({ decision: "deny" });
  savePolicy({ security: "allowlist", ask: "on-miss" });
  await expect(executeWithApproval({ command: "cd /tmp && /bin/pwd" })).rejects.toThrow(
    "cannot safely bind",
  );
  expect(calledRpc("exec.approval.request")).toBe(false);
  expect(invokeCount).toBe(0);
});

it("lets a human make a reviewer-ineligible bare command durable", async () => {
  resolveDecision({ decision: "allow-always" });
  savePolicy({ security: "allowlist", ask: "on-miss" });
  const autoReviewer = makeAutoReviewer();
  const run = () =>
    executeWithApproval({ command: "printf node-policy-proof", autoReview: true, autoReviewer });

  expect((await run()).details).toMatchObject({ status: "completed" });
  const approval = rpc.mock.calls.find(([method]) => method === "exec.approval.request")?.[2];
  expect(approval?.unavailableDecisions).toBeUndefined();
  rpc.mockClear();
  expect((await run()).details).toMatchObject({ status: "completed" });
  expect(calledRpc("exec.approval.request")).toBe(false);
  expect(autoReviewer).not.toHaveBeenCalled();
  expect(invokeCount).toBe(2);
});

it("honors a retained policy-owner deny when another agent is permissive", async () => {
  saveExecApprovals({
    version: 1,
    defaults: { security: "full", ask: "off" },
    agents: {
      main: { security: "deny", ask: "off" },
      worker: { security: "full", ask: "off" },
    },
  });
  const autoReviewer = makeAutoReviewer();

  await expect(
    execute({
      agentId: "main",
      sessionKey: "agent:main:node-proof",
      security: "full",
      ask: "off",
      autoReview: true,
      autoReviewer,
    }),
  ).rejects.toThrow("exec denied: host=node security=deny");
  expect(autoReviewer).not.toHaveBeenCalled();
  expect(invokeCount).toBe(0);
  expect(rpc.mock.calls.some(([method]) => method === "exec.approval.request")).toBe(false);
});

for (const { policyState, shouldExecute } of [
  { policyState: "unchanged", shouldExecute: true },
  { policyState: "retained-owner-revoked", shouldExecute: false },
] as const) {
  it(`auto-reviews as the active runtime while retaining node policy identity (${policyState})`, async (testContext) => {
    const executionAgentId = "worker";
    const executionSessionKey = "agent:worker:subagent:node-proof";
    const policyAgentId = "main";
    const policySessionKey = "agent:main:node-proof";
    const operationalRunInstance = createOperationalRunInstanceRef("run-routed-node-proof");
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const runtimeClient = createApprovalRuntimeClient(
      "conn-routed-node-proof",
      "device-routed-node-proof",
      { agentId: executionAgentId, sessionKey: executionSessionKey },
    );
    if (!runtimeClient?.internal?.agentRuntimeIdentity) {
      throw new Error("Expected approval runtime client identity");
    }
    Object.assign(runtimeClient.internal.agentRuntimeIdentity, {
      operationalRunInstance,
      delegatedAuthority: { kind: "local", ...authority },
    });
    const approvalFixture = await createPreparedTestApprovalManager(testContext, {
      validateAgentRuntimeDelegatedAuthority: validateAgentRunDelegatedAuthority,
    });
    const approvalHandlers = createExecApprovalHandlers(approvalFixture.manager);
    const approvalContext = {
      getRuntimeConfig: () => ({}),
      broadcast: vi.fn(),
      hasExecApprovalClients: () => true,
      chatRunState: createChatRunState(),
      validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
    };
    const baseRpc = rpc.getMockImplementation();
    if (!baseRpc) {
      throw new Error("Expected node RPC fixture implementation");
    }
    let approvalId: string | undefined;

    try {
      await approvalFixture.run(async () => {
        rpc.mockImplementation(async (method, options, params) => {
          if (method === "exec.approval.request") {
            approvalId = params.id;
            const { response } = await waitForApprovalAccepted(vi.fn(), (respond) =>
              approvalFixture.track(
                requestExecApproval({
                  handlers: approvalHandlers,
                  respond,
                  context: approvalContext,
                  params,
                  client: runtimeClient,
                }),
              ),
            );
            return response[1];
          }
          if (method === "exec.approval.resolve") {
            const respond = vi.fn();
            await resolveExecApproval({
              handlers: approvalHandlers,
              id: params.id,
              decision: params.decision,
              respond,
              context: approvalContext,
              client: runtimeClient,
            });
            const [ok, payload, error] = respond.mock.calls[0] ?? [];
            if (!ok) {
              throw new Error(error?.message ?? "Exec approval resolution failed");
            }
            if (policyState === "retained-owner-revoked") {
              saveExecApprovals({
                version: 1,
                defaults: { security: "full", ask: "off" },
                agents: {
                  [policyAgentId]: { security: "deny", ask: "off" },
                  [executionAgentId]: { security: "full", ask: "off" },
                },
              });
            }
            return payload;
          }
          return await baseRpc(method, options, params);
        });

        savePolicy({ security: "allowlist", ask: "on-miss" });
        const autoReviewer = makeAutoReviewer("prints fixture output");
        const execution = executeWithApproval({
          agentId: policyAgentId,
          sessionKey: policySessionKey,
          autoReview: true,
          autoReviewer,
        });

        if (shouldExecute) {
          expect((await execution).details).toMatchObject({
            status: "completed",
            aggregated: "node-policy-proof",
          });
        } else {
          await expect(execution).rejects.toThrow("exec denied: host=node security=deny");
        }
        expect(invokeCount).toBe(shouldExecute ? 1 : 0);
        if (!approvalId) {
          throw new Error("Expected registered approval id");
        }
        const snapshot = await approvalFixture.manager.getSnapshot(approvalId);
        if (!snapshot?.request.systemRunPlan) {
          throw new Error("Expected retained system.run plan");
        }
        expect(snapshot.request).toMatchObject({
          agentId: executionAgentId,
          sessionKey: executionSessionKey,
          systemRunPlan: {
            agentId: policyAgentId,
            sessionKey: policySessionKey,
          },
          systemRunBinding: buildSystemRunApprovalBinding({
            argv: snapshot.request.systemRunPlan.argv,
            cwd: snapshot.request.systemRunPlan.cwd,
            agentId: policyAgentId,
            sessionKey: policySessionKey,
          }).binding,
        });
        expect(snapshot).toMatchObject({
          decision: "allow-once",
          resolutionSource: "auto-review",
        });
      });
    } finally {
      releaseAgentRunDelegatedAuthority(authority);
    }
  });
}

it.each([
  "printf node-policy-proof",
  "/usr/bin/printf *.txt",
  "/usr/bin/env /usr/bin/printf node-policy-proof",
  "/bin/sh -c '/usr/bin/printf node-policy-proof'",
])("keeps remote unpinned or wrapped %s on the human path", async (command) => {
  savePolicy({ security: "allowlist", ask: "on-miss" });
  const autoReviewer = makeAutoReviewer();
  const warnings: string[] = [];
  const execution = executeWithApproval({
    command,
    autoReview: true,
    autoReviewer,
    warnings,
  });
  const drained = execution.catch(() => undefined);
  try {
    await Promise.race([decisionEntered.promise, execution]);
    expect(autoReviewer).not.toHaveBeenCalled();
    expect(invokeCount).toBe(0);
    expect(warnings).toContain("Exec auto-review skipped: dispatch chain cannot be bound");
    resolveDecision({ decision: "deny" });
    await expect(execution).rejects.toThrow("exec denied: user-denied");
  } finally {
    resolveDecision({ decision: "deny" });
    await drained;
  }
});

it.each([
  "'http://127.0.0.1:9876/oauth2/callback?state=x&code=y'",
  String.raw`http://127.0.0.1:9876/oauth2/callback?state=x\&code=y`,
])("requests human approval with unchanged argv for callback %s", async (callback) => {
  savePolicy({ security: "allowlist", ask: "on-miss" });
  const command = `/usr/bin/printf %s ${callback}`;
  const execution = executeWithApproval({ command });
  const drained = execution.catch(() => undefined);
  try {
    await Promise.race([decisionEntered.promise, execution]);
    const approval = rpc.mock.calls.find(([method]) => method === "exec.approval.request");
    expect(approval?.[2]).toMatchObject({
      systemRunPlan: { argv: buildNodeShellCommand(command, "darwin") },
    });
    expect(invokeCount).toBe(0);
    resolveDecision({ decision: "deny" });
    await expect(execution).rejects.toThrow("exec denied: user-denied");
  } finally {
    resolveDecision({ decision: "deny" });
    await drained;
  }
});

it("records node review denial without invoking the prepared command", async () => {
  using audit = collectToolAuditEvents();
  const autoReviewer = vi.fn<ExecAutoReviewer>(async () => ({
    decision: "deny",
    risk: "low",
    rationale: "The operator requested a different action.",
  }));
  const tool = createExecTool({
    host: "node",
    node: "node-1",
    mode: "auto",
    nodeCwd: request.workdir,
    agentId: request.agentId,
    sessionKey: request.sessionKey,
    safeBins: [],
    sessionId: "node-session",
    runId: "node-run",
    autoReviewer,
  });

  const toolCallId = "😀".repeat(256);
  const result = await tool.execute(toolCallId, { command: request.command });

  expect(autoReviewer).toHaveBeenCalledWith(expect.objectContaining({ host: "node" }));
  expect(result.details).toMatchObject({ status: "failed", approvalReviewOutcome: "denied" });
  expect(invokeCount).toBe(0);
  expect(audit.events).toHaveLength(1);
  expect(audit.events[0]).toMatchObject({
    runId: "node-run",
    sessionId: "node-session",
    data: {
      phase: "review",
      toolCallId,
      reviewId: result.details.approvalReviews?.[0]?.id,
      decision: "deny",
      reviewTrigger: autoReviewer.mock.calls[0]?.[0].reason,
    },
  });
  expect(audit.events[0]?.data.reviewId).toEqual(expect.any(String));
});

it.each([
  ["selected", "selected", "full", "off", false, "automatic"],
  ["inferred", undefined, "full", "off", false, "blocked"],
  ["stale", "retired", "full", "off", false, "blocked"],
  ["remote-ask", "selected", "full", "always", false, "blocked"],
  ["remote-deny", "selected", "deny", "off", false, "denied"],
  ["remote-strict", "selected", "full", "off", true, "remote-strict"],
] as const)(
  "keeps source Full consent separate from node authority: %s",
  async (_name, receipt, security, ask, strictInlineEval, outcome) => {
    savePolicy({ security, ask });
    if (strictInlineEval) {
      const config = { tools: { exec: { strictInlineEval: true } } };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
    }
    const policy = projectAgentToolsExecPolicy({
      options: {
        sessionId: "selected",
        sessionPermissionPolicy: {
          mode: "full",
          root: request.workdir,
          fullAccessConsentSessionId: receipt,
        },
      },
      execConfig: { host: "node" },
      model: {},
    });
    const tool = createExecTool({
      ...policy,
      host: "node",
      node: "node-1",
      nodeCwd: request.workdir,
      agentId: request.agentId,
      sessionKey: request.sessionKey,
      strictInlineEval: true,
      notifyOnExit: false,
    });
    const execution = tool.execute("source-full-consent", {
      command: `${quoteCliArg(process.execPath)} -e ${quoteCliArg("process.stdout.write('explicit-full-node')")}`,
    });
    const settled = execution.then(
      (result) => ({ kind: "result" as const, result }),
      (error: unknown) => ({ kind: "error" as const, error }),
    );
    try {
      const first = await Promise.race([
        decisionEntered.promise.then(() => ({ kind: "ask" as const })),
        settled,
      ]);
      expect(first.kind).not.toBe("ask");
      if (outcome === "automatic") {
        expect(first).toMatchObject({
          kind: "result",
          result: { details: { status: "completed", aggregated: "explicit-full-node" } },
        });
        const invocations = rpc.mock.calls.filter(([method]) => method === "node.invoke");
        expect(
          invocations.find((call) => call[2].command === "system.run.prepare")?.[2].params,
        ).not.toHaveProperty("strictInlineEval", true);
        const dispatched = invocations.find((call) => call[2].command === "system.run")?.[2].params;
        expect(dispatched).not.toHaveProperty("approved", true);
        expect(dispatched).toBeDefined();
        expect(dispatched?.approvalDecision).toBeUndefined();
        expect(dispatched?.approvalSource).toBeUndefined();
      } else {
        expect(first).toMatchObject({
          kind: "error",
          error: expect.objectContaining({
            message: expect.stringMatching(/security=deny|safely bind|strictInlineEval/),
          }),
        });
      }
      expect(calledRpc("exec.approval.request")).toBe(false);
    } finally {
      resolveDecision({ decision: "deny" });
      await settled;
    }
  },
);

const companionFormats = { cwdArgvV2: true, reviewedFiles: true, callerAllowlist: true };
const openCompanion = /open the macOS companion app.*retry/i;
const unansweredCompanion = /did not answer.*if you updated the node first.*update the app.*retry/i;

it.skipIf(process.platform === "win32").each([
  { timeoutSec: 60, delayMs: 6_000, fallback: false },
  { timeoutSec: 0, delayMs: 6_000, fallback: false },
  { timeoutSec: 60, delayMs: 11_000, fallback: false },
  { timeoutSec: 60, delayMs: 7_000, fallback: true },
  { timeoutSec: 0, delayMs: 7_000, fallback: true },
])(
  "checks a saved Mac name after $delayMs ms with timeout $timeoutSec (node fallback: $fallback)",
  async ({ timeoutSec, delayMs, fallback }) => {
    nodeHost.app = true;
    onTestCleanup(() => {
      nodeHost.app = false;
    });
    vi.stubEnv("PATH", "/usr/bin:/bin");
    setRuntimeConfigSnapshot({ timeouts: { "exec.companion-probe": 10_000 } });
    saveRules([{ pattern: "date" }], {
      security: fallback ? "full" : "allowlist",
      ask: "off",
      askFallback: "allowlist",
    });
    using probe = vi
      .spyOn(jsonlSocket, "requestJsonlSocket")
      .mockImplementation(async ({ timeoutMs, onTimeout }) =>
        invokeCount && delayMs > timeoutMs
          ? (onTimeout?.() ?? null)
          : { ...companionFormats, lookupName: true },
      );
    using companion = vi.spyOn(execHost, "requestExecHostViaSocket").mockResolvedValue({
      ok: true,
      payload: { exitCode: 0, success: true, timedOut: false, stdout: "ok", stderr: "" },
    });
    const caller = {
      ...request,
      command: "date -u",
      ask: fallback ? "always" : "off",
      timeoutSec,
      defaultTimeoutSec: 60,
    } satisfies ExecuteNodeHostCommandParams;
    const target = await resolveNodeExecutionTarget(caller);
    const prepared = await prepareNodeSystemRun({ request: caller, target });
    const invocation = buildNodeSystemRunInvoke({
      request: caller,
      target,
      prepared,
      approvalSource: fallback ? "ask-fallback" : undefined,
      requireNodeAllowlist: false,
    });
    const result = await dispatchNodeSystemRun({
      request: caller,
      target,
      ...invocation,
    });
    expect(calledRpc("exec.approval.request")).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);
    if (delayMs > 10_000) {
      expect(result.details).toMatchObject({
        status: "failed",
        aggregated: expect.stringContaining("timed out"),
      });
      expect(result.details).not.toMatchObject({ aggregated: expect.stringContaining("Update") });
      expect(companion).not.toHaveBeenCalled();
      return;
    }
    expect(result.details).toMatchObject({ status: "completed", aggregated: "ok" });
    expect(companion).toHaveBeenCalledOnce();
    expect(companion.mock.calls[0]?.[0].request).toMatchObject({
      lookupName: "date",
      timeoutMs: timeoutSec * 1000,
    });
    const run = rpc.mock.calls.find((call) => call[2]?.command === "system.run");
    expect(run?.[2].timeoutMs).toBe(timeoutSec ? 100_000 : 80_000);
    expect(run?.[2].params.companionInvokeReserveMs).toBe(timeoutSec ? undefined : 65_000);
  },
);

it("requires independent caller allowlist support at the Mac handoff", async () => {
  nodeHost.app = true;
  onTestCleanup(() => {
    nodeHost.app = false;
  });
  saveRules([{ pattern: printfRealPath }], { security: "full", ask: "off" });
  using probe = vi.spyOn(jsonlSocket, "requestJsonlSocket").mockResolvedValue({
    ...companionFormats,
    callerAllowlist: false,
  });
  using companion = vi.spyOn(execHost, "requestExecHostViaSocket").mockResolvedValue({
    ok: true,
    payload: { exitCode: 0, success: true, timedOut: false, stdout: "ok", stderr: "" },
  });
  const run = () => execute({ security: "allowlist" });
  probe.mockImplementationOnce(async ({ onTimeout }) => onTimeout?.() ?? null);
  await expect(run()).rejects.toThrow(/timed out.*retry/i);
  probe.mockResolvedValueOnce(null);
  await expect(run()).rejects.toThrow(openCompanion);
  await expect(run()).rejects.toThrow("Update the macOS companion");
  expect(invokeCount).toBe(0);
  probe.mockResolvedValueOnce(companionFormats).mockResolvedValueOnce(null);
  expect((await run()).details).toMatchObject({
    status: "failed",
    aggregated: expect.stringMatching(openCompanion),
  });
  probe
    .mockResolvedValueOnce(companionFormats)
    .mockImplementationOnce(async ({ onResponseLost }) => onResponseLost?.() ?? null);
  expect((await run()).details).toMatchObject({
    status: "failed",
    aggregated: expect.stringMatching(unansweredCompanion),
  });
  probe.mockResolvedValueOnce(companionFormats);
  expect((await run()).details).toMatchObject({
    status: "failed",
    aggregated: expect.stringContaining("Update the macOS companion"),
  });
  expect(companion).not.toHaveBeenCalled();
  probe.mockResolvedValue(companionFormats);
  expect((await run()).details.status).toBe("completed");
  expect(companion.mock.calls[0]?.[0].request.requireNodeAllowlist).toBe(true);
  const invocation = rpc.mock.calls.find((call) => call[2]?.command === "system.run");
  const preparation = rpc.mock.calls.find((call) => call[2]?.command === "system.run.prepare");
  expect(invocation?.[2].timeoutMs).toBe(30_000 + preparation?.[1].timeoutMs);
  expect(calledRpc("exec.approval.request")).toBe(false);
});

it("requires a Mac companion update for reviewed scripts even with an absolute path", async () => {
  nodeHost.app = true;
  onTestCleanup(() => {
    nodeHost.app = false;
  });
  const script = path.join(request.workdir, "daily.sh");
  await fs.writeFile(script, "printf ONE");
  saveRules([]);
  using probe = vi
    .spyOn(jsonlSocket, "requestJsonlSocket")
    .mockResolvedValue({ ...companionFormats, reviewedFiles: false });
  const target = await resolveNodeExecutionTarget(request);
  const shell = await fs.realpath("/bin/sh");
  const prepare = (file: string) => {
    const argv = [shell, file];
    return prepareNodeSystemRun({
      request: { ...request, command: formatExecCommand(argv), ask: "always" },
      target: { ...target, argv },
    });
  };
  for (const file of ["daily.sh", script]) {
    const result = prepare(file);
    await expect(result).rejects.toThrow(/update the macOS companion.*retry/i);
    await expect(result).rejects.not.toThrow(/absolute path/i);
  }
  probe.mockResolvedValue(companionFormats);
  await expect(prepare("daily.sh")).resolves.toMatchObject({ execHost: "app" });
});

it.each(["off", "node", "caller"] as const)(
  "runs a full-access Mac job on an older companion until policy tightens (strict inline: %s)",
  async (strict) => {
    nodeHost.app = true;
    onTestCleanup(() => {
      nodeHost.app = false;
    });
    await fs.writeFile(path.join(request.workdir, "note.txt"), "ONE");
    savePolicy({ security: "full", ask: "on-miss" });
    if (strict === "node") {
      const config = { tools: { exec: { strictInlineEval: true } } };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
    }
    using probe = vi.spyOn(jsonlSocket, "requestJsonlSocket").mockResolvedValue(null);
    using companion = vi.spyOn(execHost, "requestExecHostViaSocket").mockResolvedValue({
      ok: true,
      payload: { exitCode: 0, success: true, timedOut: false, stdout: "ONE", stderr: "" },
    });
    const run = () =>
      execute({
        command: "/bin/cat ./note.txt",
        ask: "on-miss",
        strictInlineEval: strict === "caller",
        nonInteractiveApproval: true,
      });
    expect((await run()).details).toMatchObject({ status: "completed", aggregated: "ONE" });
    expect(companion.mock.calls[0]?.[0].request).toMatchObject({
      command: ["/bin/sh", "-c", "/bin/cat ./note.txt"],
      cwd: request.workdir,
    });
    expect(companion.mock.calls[0]?.[0].request.reviewedFiles).toBeUndefined();
    afterPrepare = async () => savePolicy({ security: "allowlist", ask: "off" });
    await expect(run()).rejects.toThrow("policy changed before dispatch");
    expect(companion).toHaveBeenCalledOnce();
    expect(calledRpc("exec.approval.request")).toBe(false);
    expect(probe).toHaveBeenCalled();
  },
);

it.each(["timeout", "unreachable", "missing", "supported"])(
  "checks reviewed directory support before Mac approval (%s)",
  async (reply) => {
    nodeHost.app = true;
    onTestCleanup(() => {
      nodeHost.app = false;
    });
    await fs.writeFile(path.join(request.workdir, "note.txt"), "ONE");
    saveRules([]);
    using probe = vi
      .spyOn(jsonlSocket, "requestJsonlSocket")
      .mockImplementation(async ({ requestLine, accept, onTimeout }) =>
        reply === "timeout"
          ? (onTimeout?.() ?? null)
          : (accept({
              type: "exec-approval-format-res",
              id: JSON.parse(requestLine).id,
              ok: true,
              ...(reply === "supported" ? { reviewedFiles: true } : {}),
            }) ?? null),
      );
    if (reply === "unreachable") {
      probe.mockResolvedValueOnce(null);
    }
    using companion = vi.spyOn(execHost, "requestExecHostViaSocket").mockResolvedValue({
      ok: true,
      payload: { exitCode: 0, success: true, timedOut: false, stdout: "ONE", stderr: "" },
    });
    resolveDecision({ decision: "allow-once" });
    const result = executeWithApproval({ command: "/bin/cat note.txt" });
    if (reply === "supported") {
      expect((await result).details.status).toBe("completed");
      expect(companion.mock.calls[0]?.[0].request.reviewedFiles).toBeDefined();
    } else {
      await expect(result).rejects.toThrow(
        reply === "timeout"
          ? /timed out.*retry/i
          : reply === "unreachable"
            ? openCompanion
            : /Update the macOS companion.*equivalent absolute path/,
      );
      expect(calledRpc("exec.approval.request")).toBe(false);
      expect(invokeCount).toBe(0);
      expect(companion).not.toHaveBeenCalled();
    }
    expect(probe).toHaveBeenCalledOnce();
  },
);

const updateCompanion = /Update the macOS companion app/;

it.each([
  { version: "unsupported format", prepareMs: 15_000, probeMs: 1_000, warning: updateCompanion },
  {
    version: "closed without reply",
    prepareMs: 15_000,
    probeMs: 1_000,
    warning: unansweredCompanion,
  },
  { version: "unreachable", prepareMs: 15_000, probeMs: 1_000, warning: openCompanion },
  { version: "disconnected after prepare", prepareMs: 15_000, probeMs: 1_000 },
  {
    version: "preparation timeout",
    prepareMs: 15_000,
    probeMs: 1_000,
    warning: /timed out.*retry/i,
  },
  { version: "older node", prepareMs: 15_000, probeMs: 1_000, warning: updateCompanion },
  { version: "updated", prepareMs: 65_000, probeMs: 30_000 },
  { version: "updated once", prepareMs: 65_000, probeMs: 30_000 },
  { version: "updated full", prepareMs: 65_000, probeMs: 30_000 },
  { version: "slow recheck", prepareMs: 15_000, probeMs: 30_000 },
  { version: "slow untimed recheck", prepareMs: 15_000, probeMs: 30_000 },
  { version: "updated untimed", prepareMs: 15_000, probeMs: 1_000 },
  { version: "changed after prepare", prepareMs: 8_000, probeMs: 500 },
])(
  "checks the permanent approval writer on a delegated node ($version)",
  async ({ version, prepareMs, probeMs, warning }) => {
    if (version === "older node") {
      vi.stubEnv("OPENCLAW_TIMEOUTS", '{"exec.node-prepare":0,"exec.companion-probe":-1}');
      onTestCleanup(() => {
        vi.unstubAllEnvs();
      });
    } else if (version !== "unsupported format") {
      setRuntimeConfigSnapshot({
        timeouts: { "exec.node-prepare": prepareMs, "exec.companion-probe": probeMs },
      });
    }
    nodeHost.app = true;
    onTestCleanup(() => {
      nodeHost.app = false;
    });
    saveRules([], version === "updated full" ? { security: "full", ask: "off" } : undefined);
    using capability = vi
      .spyOn(jsonlSocket, "requestJsonlSocket")
      .mockResolvedValue(
        version.startsWith("updated")
          ? companionFormats
          : { ...companionFormats, cwdArgvV2: false },
      );
    if (version === "unreachable") {
      capability.mockResolvedValueOnce(null);
    }
    if (version === "closed without reply") {
      capability.mockImplementationOnce(async ({ onResponseLost }) => onResponseLost?.() ?? null);
    }
    if (version === "disconnected after prepare") {
      capability.mockResolvedValueOnce(companionFormats).mockResolvedValueOnce(null);
    }
    if (version === "preparation timeout") {
      capability.mockImplementationOnce(async ({ onTimeout }) => onTimeout?.() ?? null);
    }
    if (version === "changed after prepare") {
      capability.mockResolvedValueOnce(companionFormats);
    }
    const slow = version.startsWith("slow");
    if (slow) {
      capability
        .mockResolvedValueOnce(companionFormats)
        .mockImplementationOnce(async ({ timeoutMs, onTimeout }) =>
          timeoutMs >= 28_000 ? companionFormats : (onTimeout?.() ?? null),
        );
    }
    if (version === "older node") {
      afterPrepare = async (payload) => {
        delete payload.appSupportsCwdArgvV2;
      };
    }
    using companion = vi.spyOn(execHost, "requestExecHostViaSocket").mockResolvedValue({
      ok: true,
      payload: { exitCode: 0, success: true, timedOut: false, stdout: "ok", stderr: "" },
    });
    const once = warning !== undefined || version === "updated once" || version === "updated full";
    const decision = once ? "allow-once" : "allow-always";
    resolveDecision({ decision });
    const { signal } = new AbortController();
    const untimed = version.includes("untimed");
    const result = await executeWithApproval({
      signal,
      timeoutSec: untimed ? 0 : 60,
      defaultTimeoutSec: 60,
    });
    const prepare = rpc.mock.calls.find((call) => call[2]?.command === "system.run.prepare");
    expect(prepare?.[1].timeoutMs).toBe(prepareMs);
    expect(prepare?.[2].timeoutMs).toBe(prepareMs);
    expect(prepare?.[3].signal).toBe(signal);
    const checks = capability.mock.calls.map(([probe]) => probe.timeoutMs);
    if (slow) {
      expect(checks).toHaveLength(2);
      expect(checks[0]).toBeLessThanOrEqual(7_500);
      expect(checks[1]).toBeLessThanOrEqual(15_000);
    } else {
      expect(checks).toEqual(once ? [probeMs] : [probeMs, probeMs]);
    }
    const approval = rpc.mock.calls.find(([method]) => method === "exec.approval.request")?.[2];
    if (warning) {
      expect(approval).toMatchObject({
        unavailableDecisions: ["allow-always"],
        warningText: expect.stringMatching(warning),
      });
    } else if (version === "updated full") {
      expect(approval?.unavailableDecisions).toEqual(["allow-always"]);
    } else {
      expect(approval?.unavailableDecisions).toBeUndefined();
    }
    if (version === "changed after prepare" || version === "disconnected after prepare" || slow) {
      expect(result.details).toMatchObject({
        aggregated:
          version === "changed after prepare"
            ? expect.stringContaining("Update the macOS companion app")
            : expect.stringMatching(slow ? /timed out.*retry/i : openCompanion),
      });
      expect(companion).not.toHaveBeenCalled();
    } else {
      expect(result.details).toMatchObject({ status: "completed", aggregated: "ok" });
      expect(companion).toHaveBeenCalledTimes(1);
      expect(companion.mock.calls[0]?.[0].request).toMatchObject({
        approvalDecision: decision,
        timeoutMs: untimed ? 0 : 60_000,
      });
      const run = rpc.mock.calls.find((call) => call[2]?.command === "system.run");
      const deadline = (untimed ? 65_000 : 85_000) + (once ? 0 : prepareMs);
      expect(run?.[2].timeoutMs).toBe(deadline);
      expect(run?.[1].timeoutMs).toBe(deadline + 5_000);
    }
  },
);

it.skipIf(process.platform === "win32").each([
  { app: true, prefix: "/usr/bin/nice -n 1" },
  { app: false, prefix: "/usr/bin/nice -n 1" },
  { app: false, prefix: "/usr/bin/../bin/nice -n 1" },
  { app: true, prefix: "/usr/bin/env" },
  { app: false, prefix: "/usr/bin/env" },
])(
  "offers permanent approval only where the shell payload can be replayed ($prefix, companion=$app)",
  async ({ app, prefix }) => {
    nodeHost.app = app;
    onTestCleanup(() => {
      nodeHost.app = false;
    });
    saveRules([]);
    using capability = vi
      .spyOn(jsonlSocket, "requestJsonlSocket")
      .mockResolvedValue(companionFormats);
    using companion = vi.spyOn(execHost, "requestExecHostViaSocket").mockResolvedValue({
      ok: true,
      payload: { exitCode: 0, success: true, timedOut: false, stdout: "ok", stderr: "" },
    });
    const command = prefix + " " + request.command;
    const run = () => executeWithApproval({ command });
    resolveDecision({ decision: app ? "allow-once" : "allow-always" });
    expect((await run()).details.status).toBe("completed");
    expect(capability).toHaveBeenCalledTimes(app ? 1 : 0);
    const approval = rpc.mock.calls.find(([method]) => method === "exec.approval.request")?.[2];
    if (app) {
      expect(companion.mock.calls[0]?.[0].request).toMatchObject({
        command: ["/bin/sh", "-c", command],
        approvalDecision: "allow-once",
      });
      expect(approval).toMatchObject({ unavailableDecisions: ["allow-always"] });
    } else {
      expect(companion).not.toHaveBeenCalled();
      expect(approval?.unavailableDecisions).toBeUndefined();
    }
    rpc.mockClear();
    expect((await run()).details.status).toBe("completed");
    expect(calledRpc("exec.approval.request")).toBe(app);
  },
);

it("lets a companion finish approval without extending the five-second command", async () => {
  nodeHost.app = true;
  onTestCleanup(() => {
    nodeHost.app = false;
  });
  using companion = vi.spyOn(execHost, "requestExecHostViaSocket").mockResolvedValue({
    ok: true,
    payload: { exitCode: 0, success: true, timedOut: false, stdout: "ok", stderr: "" },
  });
  const result = await execute({ timeoutSec: 5 });
  expect(result.details).toMatchObject({ status: "completed", aggregated: "ok" });
  expect(companion).toHaveBeenCalledTimes(1);
  expect(companion.mock.calls[0]?.[0].request.timeoutMs).toBe(5_000);
  const run = rpc.mock.calls.find(
    ([method, , invoke]) => method === "node.invoke" && invoke.command === "system.run",
  );
  expect(run?.[2].timeoutMs).toBe(30_000);
  expect(run?.[1].timeoutMs).toBe(35_000);

  const message = "Exec policy unavailable: Cannot admit exec.approvals.get";
  companion.mockResolvedValueOnce({
    ok: false,
    error: { code: "UNAVAILABLE", reason: "approval-read-failed", message },
  });
  const failed = await execute({ timeoutSec: 5 });
  expect(failed.details).toMatchObject({
    status: "failed",
    code: "SYSTEM_RUN_DENIED",
    reason: "approval-read-failed",
    nodeInvokeFailure: { message },
    aggregated: expect.stringContaining("The command did not start"),
  });
  expect(failed.content[0]).toMatchObject({ text: expect.stringContaining(message) });
  expect(companion).toHaveBeenCalledTimes(2);
});

it("keeps ordinary node timeouts when background is requested", async () => {
  const tool = createExecTool({
    host: "node",
    node: "node-1",
    security: "full",
    ask: "off",
    notifyOnExit: false,
    nodeCwd: request.workdir,
    agentId: request.agentId,
    sessionKey: request.sessionKey,
  });

  const result = await tool.execute("node-background", {
    command: request.command,
    background: true,
  });

  expect(result.details).toMatchObject({ status: "completed", aggregated: "node-policy-proof" });
  const run = rpc.mock.calls.find(
    ([method, , invoke]) => method === "node.invoke" && invoke.command === "system.run",
  );
  expect(run?.[2].params.timeoutMs).toBe(1_800_000);
  expect(run?.[2].timeoutMs).toBe(1_805_000);
});

async function privateEnvCommand() {
  const bin = await fs.mkdtemp(path.join(request.workdir, "bin-"));
  const launcher = path.join(bin, "env");
  await fs.writeFile(launcher, '#!/bin/sh\nexec /usr/bin/env "$@"\n', { mode: 0o700 });
  vi.stubEnv("PATH", [bin, "/usr/bin", "/bin"].join(path.delimiter));
  return { command: "env /usr/bin/printf active", child: { pattern: printfRealPath }, launcher };
}

it.skipIf(process.platform === "win32")(
  "checks the launcher before dispatching a Gateway allowlist timeout fallback",
  async () => {
    const { command, child } = await privateEnvCommand();
    saveRules([child], { security: "full", ask: "off", askFallback: "allowlist" });
    resolveDecision({ decision: null });
    await expect(execute({ command, ask: "always" })).rejects.toThrow("approval-timeout");
    expect(invokeCount).toBe(0);
  },
);

it.skipIf(process.platform === "win32").each([
  ["named", "date -u", false],
  ["alias", "report -u", false],
  ["changed alias", "report -u +%Y", true],
  ["excluded carrier", "npm --version", true],
  ["excluded interpreter", "find . -name report", true],
  ["excluded version", "python-3.11 --version", true],
  ["excluded exe", "python-3.11.exe --version", true],
  ["other suffix", "find.cmd --version", true],
  ["excluded target", "report --version", true],
  ["sensitive", "env PGPASSWORD=fixture date -u", true],
  ["changed", "date -u +%Y", true],
  ["projected", "sh -c 'date -u'", true],
  ["builtin", "printf OK", true],
  ["expanded", 'ls "$HOME"', true],
  ["unquoted", "date +%Y!", true],
  ["quoted", "date '+%Y!'", true],
  ["bound launcher", "env date -u", false],
  ["different launcher arguments", "env date -u", true],
] as const)(
  "uses the actual Mac invocation and saved permissions for %s",
  async (mode, command, prompt) => {
    nodeHost.app = true;
    onTestCleanup(() => {
      nodeHost.app = false;
    });
    vi.stubEnv("PATH", "/usr/bin:/bin");
    const selectedDate = await fs.access("/usr/bin/date", fs.constants.X_OK).then(
      () => "/usr/bin/date",
      () => "/bin/date",
    );
    const date = await fs.realpath(selectedDate);
    const strictInlineEval = mode.startsWith("excluded") || mode === "other suffix";
    if (strictInlineEval) {
      const config = { tools: { exec: { strictInlineEval: true } } };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
    }
    const [program] = command.split(" ");
    if (program && (program === "report" || (strictInlineEval && program !== "find"))) {
      const bin = path.join(request.workdir, "bin");
      await fs.mkdir(bin);
      const fixture = path.join(bin, program === "report" ? "npm" : program);
      await fs.writeFile(fixture, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      await fs.symlink(
        mode === "excluded target" ? fixture : selectedDate,
        path.join(bin, "report"),
      );
      vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
    }
    if (mode === "sensitive" || strictInlineEval) {
      saveRules([]);
    } else if (command.startsWith("env ")) {
      const { launcher } = await privateEnvCommand();
      vi.stubEnv(
        "PATH",
        [path.dirname(launcher), path.dirname(date), "/usr/bin", "/bin"].join(path.delimiter),
      );
      const argPattern = mode === "bound launcher" ? `^${date} -u$` : "^date -u$";
      saveRules([{ pattern: date }, { pattern: launcher, argPattern }], {
        security: "full",
        ask: "off",
      });
    } else if (mode === "builtin") {
      saveRules([{ pattern: printfRealPath }]);
    } else {
      saveRules(
        mode === "projected"
          ? []
          : [
              {
                pattern: date,
                source: "allow-always",
                argPattern: buildCwdBoundHashedArgPattern([date, "-u"], request.workdir, "darwin"),
              },
            ],
      );
    }
    using capability = vi
      .spyOn(jsonlSocket, "requestJsonlSocket")
      .mockResolvedValue(companionFormats);
    using companion = vi.spyOn(execHost, "requestExecHostViaSocket").mockResolvedValue({
      ok: true,
      payload: { exitCode: 0, success: true, timedOut: false, stdout: "active", stderr: "" },
    });
    resolveDecision({ decision: "allow-once" });
    const result = await executeWithApproval({
      command,
      strictInlineEval,
    });
    expect(result.details.status).toBe("completed");
    expect(capability).toHaveBeenCalledTimes(prompt ? 1 : 2);
    expect(companion.mock.calls[0]?.[0].request.requireNodeAllowlist).toBe(
      prompt ? undefined : true,
    );
    expect(calledRpc("exec.approval.request")).toBe(prompt);
    if (command.startsWith("env ")) {
      expect(companion.mock.calls[0]?.[0].request.command.at(-1)).toContain(
        ` ${mode === "sensitive" ? selectedDate : date} -u`,
      );
    }
    const approval = rpc.mock.calls.find(([method]) => method === "exec.approval.request")?.[2];
    if (mode === "sensitive") {
      expect(approval.systemRunPlan.commandPreview).toContain(`/usr/bin/env ${selectedDate}`);
      expect(approval.systemRunPlan.commandPreview).not.toContain("fixture");
      expect(companion.mock.calls[0]?.[0].request.command[2]).toContain("PGPASSWORD=fixture");
    }
    if (
      mode.startsWith("excluded") ||
      ["projected", "builtin", "unquoted", "expanded"].includes(mode)
    ) {
      expect(approval?.unavailableDecisions).toEqual(["allow-always"]);
    }
    if (mode === "quoted" || mode === "other suffix") {
      expect(approval.unavailableDecisions ?? []).not.toContain("allow-always");
    }
    const payload = companion.mock.calls[0]?.[0].request.command.at(-1);
    if (mode === "builtin") {
      expect(payload).toBe(command);
    }
    if (mode === "expanded") {
      expect(payload).toMatch(/^\/(?:usr\/)?bin\/ls "\$HOME"$/u);
    }
    expect(companion.mock.calls[0]?.[0].request.approvalDecision).toBe(
      prompt ? "allow-once" : null,
    );
  },
);

it.skipIf(process.platform === "win32")(
  "stops a missing external before Mac approval or delegation",
  async () => {
    nodeHost.app = true;
    onTestCleanup(() => {
      nodeHost.app = false;
    });
    vi.stubEnv("PATH", "/usr/bin:/bin");
    resolveDecision({ decision: "allow-once" });
    await expect(executeWithApproval({ command: "missing-node-program OK" })).rejects.toThrow(
      "cannot verify",
    );

    expect(calledRpc("exec.approval.request")).toBe(false);
    expect(invokeCount).toBe(0);
  },
);

it.skipIf(process.platform === "win32").each(["off", "on-miss", "always"] as const)(
  "keeps the prepared Mac command under full access with ask %s",
  async (ask) => {
    nodeHost.app = true;
    onTestCleanup(() => {
      nodeHost.app = false;
    });
    vi.stubEnv("PATH", "/usr/bin:/bin");
    savePolicy({ security: "full", ask, askFallback: "full" });
    using capability = vi
      .spyOn(jsonlSocket, "requestJsonlSocket")
      .mockResolvedValue(companionFormats);
    using companion = vi.spyOn(execHost, "requestExecHostViaSocket").mockResolvedValue({
      ok: true,
      payload: { exitCode: 0, success: true, timedOut: false, stdout: "active", stderr: "" },
    });
    resolveDecision({ decision: null });
    const result = await execute({ command: "date -u", ask });
    expect(result.details.status).toBe("completed");
    expect(calledRpc("exec.approval.request")).toBe(ask === "always");
    expect(capability).toHaveBeenCalledTimes(ask === "off" ? 0 : 1);
    expect(companion.mock.calls[0]?.[0].request.command.at(-1)).toMatch(
      ask === "off" ? /^date -u$/u : /^\/(?:usr\/)?bin\/date -u$/u,
    );
  },
);

it.skipIf(process.platform === "win32")(
  "offers only one-time approval for a launcher the delegated host cannot save",
  async () => {
    const { command } = await privateEnvCommand();
    nodeHost.app = true;
    onTestCleanup(() => {
      nodeHost.app = false;
    });
    saveRules([]);
    using capability = vi
      .spyOn(jsonlSocket, "requestJsonlSocket")
      .mockResolvedValue(companionFormats);
    using companion = vi.spyOn(execHost, "requestExecHostViaSocket").mockResolvedValue({
      ok: true,
      payload: { exitCode: 0, success: true, timedOut: false, stdout: "active", stderr: "" },
    });
    resolveDecision({ decision: "allow-once" });
    await executeWithApproval({ command });
    expect(capability).toHaveBeenCalledOnce();
    const approval = rpc.mock.calls.find(([method]) => method === "exec.approval.request")?.[2];
    expect(approval?.unavailableDecisions).toEqual(["allow-always"]);
    expect(companion.mock.calls[0]?.[0].request.approvalDecision).toBe("allow-once");
  },
);

it.skipIf(process.platform === "win32")(
  "offers one-time use when a private launcher cannot preserve the saved child directory",
  async () => {
    const { command } = await privateEnvCommand();
    saveRules([]);
    resolveDecision({ decision: "allow-once" });
    const result = await executeWithApproval({ command });
    expect(result.details).toMatchObject({ status: "completed", aggregated: "active" });
    const approval = rpc.mock.calls.find(([method]) => method === "exec.approval.request")?.[2];
    expect(approval?.unavailableDecisions).toEqual(["allow-always"]);
  },
);

it.skipIf(process.platform === "win32")(
  "applies the caller's allowlist to the node launcher and saves the reviewed invocation",
  async () => {
    const { command, child, launcher } = await privateEnvCommand();
    const full = { security: "full", ask: "off" } as const;
    saveRules([child], full);
    await expect(execute({ command, security: "allowlist" })).rejects.toThrow("allowlist miss");
    expect(invokeCount).toBe(0);
    const rules = [child, { pattern: launcher }];
    for (const entry of [undefined, ...rules]) {
      legacyForwarding = entry === undefined;
      const save = (allowlist: ExecAllowlistEntry[]) =>
        saveExecApprovals({
          version: 1,
          defaults: full,
          agents: {
            main: { allowlist },
            "*": { allowlist: entry ? [{ ...entry, source: "allow-always" }] : [] },
          },
        });
      save(rules);
      afterPrepare = async () => save(rules.filter((rule) => rule !== (entry ?? rules[1])));
      const withdrawn = await execute({ command, security: "allowlist" });
      expect(withdrawn.details).toMatchObject({
        status: "failed",
        aggregated: expect.stringContaining("allowlist miss"),
      });
      expect(
        readExecApprovalsSnapshot().file.agents?.main?.allowlist?.[0]?.lastUsedAt,
      ).toBeUndefined();
    }
    afterPrepare = async () => {};
    saveRules([child]);
    resolveDecision({ decision: "allow-always" });
    const first = await executeWithApproval({ command });
    expect(calledRpc("exec.approval.request")).toBe(true);
    expect(first.details).toMatchObject({ status: "completed", aggregated: "active" });
    rpc.mockClear();
    const second = await executeWithApproval({ command });
    expect(second.details).toMatchObject({ status: "completed", aggregated: "active" });
    expect(calledRpc("exec.approval.request")).toBe(false);
  },
);

it("refuses standalone assignments before node dispatch", async () => {
  const run = (command: string) => execute({ command, security: "allowlist" });
  for (const command of [
    "HOME=other\ntrue",
    "ZDOTDIR=profile\nzsh -c true",
    "localValue=$HOME\ntrue",
  ]) {
    await expect(run(command)).rejects.toThrow("cannot safely bind this interpreter");
  }
  expect(calledRpc("exec.approval.request")).toBe(false);
  expect(invokeCount).toBe(0);
  expect((await run("true")).details.status).toBe("completed");
  expect(invokeCount).toBe(1);
});

it.each([
  "PATH=bin\nsh task.sh",
  "PATH=bin\nHOME=profile\nsh task.sh",
  "bash -c 'PATH=bin\nsh task.sh'",
  "bash -c 'PATH=bin\n/usr/bin/env nice /bin/sh task.sh'",
])(
  "refuses uncertain executable lookup before requesting node approval for %j",
  async (command) => {
    resolveDecision({ decision: "deny" });
    await expect(executeWithApproval({ command })).rejects.toThrow("absolute paths");
    expect(calledRpc("exec.approval.request")).toBe(false);
    expect(invokeCount).toBe(0);
  },
);

it.each(["value=$(PATH=bin)\nsh task.sh", "value=$(PATH=bin)\nsh -c true"])(
  "rejects an unbound shell after a substitution before asking for approval for %j",
  async (command) => {
    await expect(executeWithApproval({ command })).rejects.toThrow(
      "cannot safely bind this interpreter",
    );
    expect(calledRpc("exec.approval.request")).toBe(false);
    expect(invokeCount).toBe(0);
  },
);

it("keeps lookup changes inside the substitution while requiring approval", async () => {
  resolveDecision({ decision: "deny" });
  const command = "value=$(PATH=bin) true";
  await expect(executeWithApproval({ command })).rejects.toThrow("user-denied");
  expect(calledRpc("exec.approval.request")).toBe(true);
  expect(invokeCount).toBe(0);
});

it("keeps independent runs and explicit approval on a node without caller enforcement", async () => {
  nodeHost.enforcesAllowlist = false;
  onTestCleanup(() => {
    nodeHost.enforcesAllowlist = true;
  });
  saveRules([{ pattern: printfRealPath }], { security: "full", ask: "off" });
  await expect(execute({ security: "allowlist" })).rejects.toThrow("Update the node");
  expect(invokeCount).toBe(0);
  expect((await execute()).details.status).toBe("completed");
  saveRules([], { security: "full", ask: "off" });
  resolveDecision({ decision: "allow-once" });
  expect((await executeWithApproval()).details.status).toBe("completed");
  expect(invokeCount).toBe(2);
});

it("denies caller allowlist/off misses before dispatch to a permissive node", async () => {
  await expect(execute({ security: "allowlist" })).rejects.toThrow(
    /^exec denied: host=node allowlist miss \(ask=off\)$/,
  );
  expect(invokeCount).toBe(0);
});

it.skipIf(process.platform === "win32")(
  "uses the prepared node lookup and local grants for bare launchers",
  async () => {
    const invoke = rpc.getMockImplementation();
    if (!invoke) {
      throw new Error("missing node transport fixture");
    }
    const run = (prefix: string) =>
      execute({ security: "allowlist", ask: "off", command: prefix + " " + request.command });
    const child = { pattern: printfRealPath };
    const policy = { security: "full", ask: "off" } as const;
    saveRules([child], policy);
    await expect(run("nice -n 1")).rejects.toThrow("allowlist");
    expect((await run("env")).details.status).toBe("completed");
    const allowlistOnly = { security: "allowlist", ask: "off" } as const;
    saveRules([child], allowlistOnly);
    expect((await run("/usr/bin/./env")).details.status).toBe("completed");
    await expect(run("/usr/bin/./nice -n 1")).rejects.toThrow("allowlist");
    saveRules([child, { pattern: "/usr/bin/*" }], allowlistOnly);
    expect((await run("/usr/bin/nice -n 1")).details.status).toBe("completed");
    expect((await run("/usr/bin/./nice -n 1")).details.status).toBe("completed");
    saveRules([child, { pattern: "nice" }], policy);
    expect((await run("nice -n 1")).details.status).toBe("completed");
    saveRules([child, { pattern: "/usr/bin/nice" }], policy);
    expect((await run("nice -n 1")).details.status).toBe("completed");
    let legacy = false;
    let captured: unknown;
    rpc.mockImplementation(async (method, options, params) => {
      const response = await invoke(method, options, params);
      if (method === "node.invoke" && params.command === "system.run.prepare") {
        const coverage = response.payload.allowAlwaysCoverage;
        if (legacy) {
          delete coverage.dispatch;
          for (const rule of coverage.patterns) {
            rule.argPattern = rule.argPattern?.replace(":v2:", ":v1:");
          }
        } else if (captured) {
          coverage.dispatch = captured;
        } else {
          captured = coverage.dispatch;
        }
      }
      return response;
    });
    expect((await run("env nice -n 1")).details.status).toBe("completed");
    await expect(run("nice -n 1 env")).rejects.toThrow("allowlist");
    await expect(run("/usr/bin/nice -n 1")).rejects.toThrow("allowlist");
    await expect(run("env nice -n 2")).rejects.toThrow("allowlist");
    const other = path.join(request.workdir, "other");
    await fs.mkdir(other);
    await expect(
      execute({
        security: "allowlist",
        ask: "off",
        command: "env nice -n 1 " + request.command,
        workdir: other,
      }),
    ).rejects.toThrow("allowlist");
    legacy = true;
    expect((await run("nice -n 1")).details.status).toBe("completed");
    saveRules([child], policy);
    await expect(run("nice -n 1")).rejects.toThrow("allowlist");
    await expect(run("env")).rejects.toThrow("installed path for env");
    expect((await run("/usr/bin/env")).details.status).toBe("completed");
    expect(invokeCount).toBe(9);
  },
);

it.each(["powershell.exe", "Program Files/PowerShell/7/pwsh.exe"])(
  "saves and checks a wrapped PowerShell file through the stock cmd transport with %s",
  checkWrappedPowerShellFile,
);

async function checkWrappedPowerShellFile(name: string) {
  const cwd = request.workdir;
  const workdir = cwd + path.sep;
  const launcher = path.join(cwd, "nice.exe");
  const receiver = path.join(cwd, name);
  await fs.mkdir(path.dirname(receiver), { recursive: true });
  const script = path.join(cwd, "report.ps1");
  for (const file of [launcher, receiver, script]) {
    await fs.writeFile(file, "", { mode: 0o700 });
  }
  const argv = [launcher, "-n", "3", receiver, "-NoProfile", "-File", script, "ok"];
  const command = formatExecCommand(argv);
  const invoke = rpc.getMockImplementation();
  if (!invoke) {
    throw new Error("missing node transport fixture");
  }
  rpc.mockImplementation(async (method, options, params) => {
    if (method === "node.invoke") {
      return withMockedWindowsPlatform(() => invoke(method, options, params));
    }
    const result = await invoke(method, options, params);
    if (method === "node.list") {
      result.nodes[0].platform = "win32";
    }
    return result;
  });
  using installed = vi
    .spyOn(commandResolution, "isInstalledPowerShell")
    .mockImplementation(async (execution) => execution?.resolvedRealPath === receiver);
  using launches = vi.spyOn(nodeCommand, "runCommand").mockResolvedValue({
    exitCode: 0,
    success: true,
    timedOut: false,
    stdout: "ok",
    stderr: "",
    truncated: false,
  });
  saveRules([]);
  resolveDecision({ decision: "allow-always" });
  expect((await executeWithApproval({ command, workdir })).details.status).toBe("completed");
  expect(launches.mock.calls[0]?.[0]).toEqual(argv);
  expect(launches.mock.calls[0]?.[1]).toBe(cwd);
  expect(
    rpc.mock.calls.find(([method]) => method === "exec.approval.request")?.[2].unavailableDecisions,
  ).toBeUndefined();
  const saved = readExecApprovalsSnapshot().file.agents?.main?.allowlist ?? [];
  expect(saved.map((rule) => rule.pattern)).toEqual([
    launcher,
    script,
    expect.stringMatching(/^=node-command:/),
  ]);
  const policy = { security: "allowlist", ask: "off" } as const;
  const run = () => execute({ ...policy, command, workdir });
  saveRules(saved, policy);
  rpc.mockClear();
  using commit = vi.spyOn(execApprovals, "commitExecAuthorizationLocked");
  const replay = await run();
  expect(calledRpc("exec.approval.request")).toBe(false);
  expect(commit.mock.calls[0]?.[0]).toMatchObject({
    authorization: { allowlistSatisfied: true, requireDurableAllowlistApproval: true },
    matches: [{ pattern: launcher }, { pattern: script }],
  });
  if (process.platform === "win32") {
    expect(replay.details.status).toBe("completed");
    expect(launches.mock.calls[1]?.[0]).toEqual(argv);
  } else {
    await expect(commit.mock.results[0]?.value).rejects.toThrow(/changed before execution/);
    expect(replay.details.status).toBe("failed");
    expect(launches).toHaveBeenCalledTimes(1);
  }
  for (const missing of saved) {
    saveRules(
      saved.filter((entry) => entry !== missing),
      policy,
    );
    await expect(run()).rejects.toThrow(/allowlist|approval/);
  }
  saveRules(saved, policy);
  for (const changed of [
    command + " extra",
    command.replace("-n 3", "-n 4"),
    command.replace("-NoProfile ", ""),
  ]) {
    await expect(execute({ ...policy, command: changed, workdir })).rejects.toThrow(
      /allowlist|approval/,
    );
  }
  installed.mockResolvedValue(false);
  await expect(run()).rejects.toThrow(/allowlist|approval/);
  expect(invokeCount).toBe(2);
}

it.each([true, false])(
  "reuses only complete Windows node wrapper approvals (bare=%s)",
  async (bare) => {
    const platform = "win32";
    const agentId = "main";
    const cwd = "C:\\work";
    const policy = { security: "allowlist", ask: "off" } as const;
    const launcher = "C:\\tools\\nice.exe";
    const child = "C:\\tools\\report.exe";
    const args = [bare ? "report.exe" : child, "ok"];
    const wrapped = [bare ? "nice.exe" : launcher, "-n", "3", ...args];
    const command = wrapped.join(" ");
    const argv = buildNodeShellCommand(command, platform);
    const commandText = formatExecCommand(argv);
    const grant = (pattern: string, tokens: string[]) => ({
      pattern,
      argPattern: buildCwdBoundHashedArgPattern(tokens, cwd, platform),
    });
    const wrapperRule = grant(launcher, wrapped);
    const childRule = grant(child, args);
    const patterns = [wrapperRule, childRule];
    const analyze = async (reported = patterns, saved = patterns, complete = true) => {
      const file = applyAllowAlwaysDecision({
        agentId,
        file: { version: 1, defaults: policy },
        decision: { kind: "patterns", patterns: saved, commandText },
      });
      if (!file) {
        throw new Error("missing Windows approval");
      }
      return analyzeNodeApprovalRequirement({
        request: { ...request, ...policy, command, workdir: cwd, agentId },
        target: { nodeId: "windows", env: {}, argv, platform, supportsSystemRunPrepare: true },
        prepared: {
          argv,
          rawCommand: commandText,
          cwd,
          agentId,
          sessionKey: undefined,
          execPolicy: policy,
          plan: {
            argv,
            commandText,
            commandPreview: command,
            cwd,
            agentId,
            sessionKey: null,
            policySnapshot: createExecApprovalPolicySnapshot({ file, agentId }),
          },
          allowAlwaysCoverage: { complete, patterns: reported },
        },
        hostSecurity: policy.security,
        hostAsk: policy.ask,
      });
    };
    for (const saved of [[childRule], [wrapperRule]]) {
      expect((await analyze(patterns, saved)).durableApprovalSatisfied).toBe(false);
    }
    for (const reported of [
      [childRule],
      [wrapperRule],
      [childRule, wrapperRule],
      [grant(launcher, [...wrapped, "changed"]), childRule],
      [wrapperRule, grant(child, [...args, "changed"])],
      [grant("C:\\tools\\env.exe", wrapped), childRule],
      [
        grant(launcher, wrapped),
        {
          ...childRule,
          argPattern: buildCwdBoundHashedArgPattern(args, "C:\\elsewhere", platform),
        },
      ],
    ]) {
      const result = await analyze(reported, reported);
      expect(result.durableApprovalSatisfied).toBe(false);
      expect(result.allowAlwaysPersistence.kind).toBe("one-shot");
    }
    expect(
      (await analyze([grant("C:\\other\\nice.exe", wrapped), childRule])).durableApprovalSatisfied,
    ).toBe(false);
    expect((await analyze(patterns, patterns, false)).durableApprovalSatisfied).toBe(false);
    if (!bare) {
      const target = "C:\\tools\\real\\nice.exe";
      const pair = [
        {
          pattern: target,
          argPattern: buildCwdBoundHashedArgPattern(wrapped, cwd, platform, {
            kind: "executable",
            executableName: "nice",
            rawExecutable: launcher,
            resolvedPath: launcher,
            resolvedRealPath: target,
          }),
        },
        childRule,
      ];
      expect((await analyze(pair, pair)).durableApprovalSatisfied).toBe(true);
      expect((await analyze(patterns, pair)).durableApprovalSatisfied).toBe(false);
    }
    const result = await analyze();
    expect(result.durableApprovalSatisfied).toBe(true);
    expect(result.allowAlwaysPersistence).toMatchObject({ kind: "patterns", patterns });
  },
);

it.skipIf(process.platform === "win32")(
  "checks a parent component on the node and rechecks it before launch",
  async () => {
    const invoke = rpc.getMockImplementation();
    if (!invoke) {
      throw new Error("missing node transport fixture");
    }
    const root = request.workdir;
    const bin = path.join(root, "bin");
    const launcher = path.join(root, "nice");
    await fs.mkdir(bin);
    await fs.writeFile(launcher, '#!/bin/sh\nprintf "selected "\nshift 2\nexec "$@"\n', {
      mode: 0o700,
    });
    const command = `/usr/bin/env ${quoteCliArg(bin + "/../nice")} -n 1 ${request.command}`;
    const run = () => execute({ security: "allowlist", ask: "off", command });
    const policy = { security: "allowlist", ask: "off" } as const;
    saveRules([{ pattern: printfRealPath }], policy);
    await expect(run()).rejects.toThrow("allowlist");
    saveRules([{ pattern: launcher }, { pattern: printfRealPath }], policy);
    const other = path.join(root, "other");
    await fs.mkdir(path.join(other, "bin"), { recursive: true });
    await fs.copyFile(launcher, path.join(other, "nice"));
    let retarget = false;
    afterPrepare = () => fs.rmdir(bin);
    rpc.mockImplementation(async (method, options, params) => {
      if (method === "node.invoke" && params.command === "system.run") {
        if (retarget) {
          await fs.symlink(path.join(other, "bin"), bin);
        } else {
          await fs.mkdir(bin);
        }
      }
      return invoke(method, options, params);
    });
    expect((await run()).details).toMatchObject({
      status: "completed",
      aggregated: "selected node-policy-proof",
    });
    retarget = true;
    expect((await run()).details).toMatchObject({
      status: "failed",
      code: "SYSTEM_RUN_DENIED",
      failureKind: "policy-denied",
    });
    expect(invokeCount).toBe(2);
    expect(calledRpc("exec.approval.request")).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "honors manual rules for explicit node launcher paths and a child without reusable grants",
  async () => {
    const local = path.join(request.workdir, "nice");
    await fs.writeFile(local, '#!/bin/sh\nprintf "wrapped "\nshift 2\nexec "$@"\n', {
      mode: 0o700,
    });
    const policy = { security: "full", ask: "off" } as const;
    const launcher = { pattern: local };
    const find = await fs.realpath("/usr/bin/find");
    saveRules([launcher, { pattern: find }], policy);
    await expect(
      execute({
        command: `/usr/bin/env ${quoteCliArg(local)} -n 1 /usr/bin/find nice`,
        security: "allowlist",
        ask: "off",
      }),
    ).rejects.toThrow("approved directory");
    expect(invokeCount).toBe(0);
    for (const [payload, pattern, output] of [
      [`./nice -n 1 ${request.command}`, printfRealPath, "wrapped node-policy-proof"],
      [
        `${quoteCliArg(request.workdir + "/./nice")} -n 1 ${request.command}`,
        printfRealPath,
        "wrapped node-policy-proof",
      ],
      [
        `${quoteCliArg(local)} -n 1 /usr/bin/find ${quoteCliArg(local)}`,
        find,
        `wrapped ${local}\n`,
      ],
    ] as const) {
      const run = () =>
        execute({ command: `/usr/bin/env ${payload}`, security: "allowlist", ask: "off" });
      saveRules([{ pattern }], policy);
      await expect(run()).rejects.toThrow("allowlist");
      saveRules([launcher], policy);
      await expect(run()).rejects.toThrow("allowlist");
      saveRules([launcher, { pattern }], policy);
      expect((await run()).details).toMatchObject({ status: "completed", aggregated: output });
    }
    expect(invokeCount).toBe(3);
    expect(calledRpc("exec.approval.request")).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "offers recovery only on unattended legacy misses and reviews the original command",
  async () => {
    const invoke = rpc.getMockImplementation();
    if (!invoke) {
      throw new Error("missing node transport fixture");
    }
    saveRules([{ pattern: printfRealPath }, { pattern: "/usr/bin/nice" }], {
      security: "allowlist",
      ask: "off",
    });
    rpc.mockImplementation(async (method, options, params) => {
      const response = await invoke(method, options, params);
      if (method === "node.invoke" && params.command === "system.run.prepare") {
        const coverage = response.payload.allowAlwaysCoverage;
        delete coverage.dispatch;
        coverage.patterns = coverage.patterns.slice(-1);
      }
      return response;
    });
    const command = "nice -n 1 " + request.command;
    const run = (text: string) => execute({ security: "allowlist", ask: "off", command: text });
    await expect(run(command)).rejects.toThrow(/installed path for nice.*update the node/);
    await expect(run("/usr/bin/../bin/" + command)).rejects.toThrow(
      /update the node.*authorized.*\.\./i,
    );
    expect(invokeCount).toBe(0);
    expect((await run("/usr/bin/" + command)).details.status).toBe("completed");
    const pending = executeWithApproval({ command });
    await waitForDecision(pending);
    const review = rpc.mock.calls.find(([method]) => method === "exec.approval.request");
    expect(review?.[2].systemRunPlan.argv).toEqual(buildNodeShellCommand(command, "darwin"));
    resolveDecision({ decision: "allow-once" });
    expect((await pending).details.status).toBe("completed");
    expect(invokeCount).toBe(2);
  },
);

it.skipIf(process.platform !== "darwin")(
  "uses the node's sandbox profile for unattended approval",
  async () => {
    const file = path.join(request.workdir, "job.sb");
    await fs.writeFile(file, "(version 1)(allow default)(deny file-write*)");
    const command = `/usr/bin/sandbox-exec -f job.sb ${request.command}`;
    savePolicy({ security: "allowlist", ask: "off" });
    resolveDecision({ decision: "allow-always" });
    expect((await executeWithApproval({ command })).details.status).toBe("completed");
    expect(calledRpc("exec.approval.request")).toBe(true);
    rpc.mockClear();
    const run = () => execute({ security: "allowlist", ask: "off", command });
    expect((await run()).details.status).toBe("completed");
    await fs.writeFile(file, "(version 1)(allow default)");
    await expect(run()).rejects.toThrow("allowlist");
    expect(invokeCount).toBe(2);
    expect(calledRpc("exec.approval.request")).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "checks the prepared wrapper chain before dispatch",
  async () => {
    const invoke = rpc.getMockImplementation();
    if (!invoke) {
      throw new Error("missing node transport fixture");
    }
    const child = { pattern: printfRealPath };
    const run = (command: string) => execute({ security: "allowlist", ask: "off", command });
    const nice = "/usr/bin/nice";
    const command = `${nice} -n 1 ${request.command}`;
    saveRules([child], { security: "full", ask: "off" });
    await expect(run(command)).rejects.toThrow("allowlist");
    expect(invokeCount).toBe(0);
    expect((await run(`/usr/bin/env ${request.command}`)).details.status).toBe("completed");
    saveRules([child, { pattern: nice }], { security: "full", ask: "off" });
    expect((await run(command)).details.status).toBe("completed");
    rpc.mockImplementation(async (method, options, params) => {
      const response = await invoke(method, options, params);
      if (method === "node.invoke" && params.command === "system.run.prepare") {
        const argv = buildNodeShellCommand(request.command, "darwin");
        Object.assign(response.payload.plan, {
          argv,
          commandText: formatExecCommand(argv),
          commandPreview: request.command,
        });
      }
      return response;
    });
    await expect(run(command)).rejects.toThrow(
      "invalid system.run.prepare response: verify the command",
    );
    expect(invokeCount).toBe(2);
  },
);

it.each([
  { channel: "webchat", decision: "allow-once" },
  { channel: "a2a", decision: "allow-always" },
])(
  "keeps $channel node approval $decision inside the originating tool lifetime",
  async ({ channel, decision }) => {
    let completed = false;
    const result = executeWithApproval({ turnSourceChannel: channel }).finally(() => {
      completed = true;
    });
    await waitForDecision(result);
    resolveDecision({ decision });
    expect(completed).toBe(false);
    expect((await result).details).toMatchObject({
      status: "completed",
      aggregated: "node-policy-proof",
    });
    expect(invokeCount).toBe(1);
  },
);

it("prompts for target ask=always even when the caller is full/off", async () => {
  setRuntimeConfigSnapshot({ tools: { exec: { security: "full", ask: "always" } } });
  const result = execute();
  await Promise.race([decisionEntered.promise, result]);
  expect(rpc.mock.calls.some(([method]) => method === "exec.approval.waitDecision")).toBe(true);
  expect(invokeCount).toBe(0);
  resolveDecision({ decision: "allow-once" });
  expect((await result).details.status).toBe("completed");
});

it("does not dispatch a late A2A approval after cancellation", async () => {
  const controller = new AbortController();
  const reason = new Error("originating turn closed");
  const execution = executeWithApproval({
    signal: controller.signal,
    turnSourceChannel: "a2a",
  });
  const drained = execution.catch(() => undefined);
  try {
    await waitForDecision(execution);
    controller.abort(reason);
    resolveDecision({ decision: "allow-once" });
    await expect(execution).rejects.toBe(reason);
    expect(invokeCount).toBe(0);
  } finally {
    controller.abort(reason);
    resolveDecision({ decision: "deny" });
    await drained;
  }
});

it("preserves a target deny introduced while approval was pending", async () => {
  const execution = executeWithApproval();
  await waitForDecision(execution);
  setRuntimeConfigSnapshot({ tools: { exec: { security: "deny", ask: "off" } } });
  resolveDecision({ decision: "allow-once" });
  const result = await execution;
  expect(result.details).toMatchObject({ status: "failed", failureKind: "policy-denied" });
  expect(result.content).toEqual([
    expect.objectContaining({
      text: expect.not.stringMatching(/may have executed|request approval/),
    }),
  ]);
});

it.each([
  ...(process.platform === "darwin" ? [["/var/tmp", "full", "always", false] as const] : []),
  ["node://node-1/skills/demo", "full", "always", false],
  ["src/agents", "full", "always", false],
  ["src/agents/../agents", "full", "always", false],
  [`${process.cwd()}/src/absent/../agents`, "full", "always", false, "src/agents"],
  ["src/agents", "allowlist", "on-miss", false],
  ["src/agents", "allowlist", "on-miss", true],
] as const)(
  "reviews and runs the physical directory for %s under %s/%s without a resolution receipt (saved rule: %s)",
  async (workdir, security, ask, saved, expected?: string) => {
    saveRules(saved ? [{ pattern: await fs.realpath("/bin/pwd") }] : [], { security, ask });
    let dir: string = expected ?? workdir;
    if (workdir.startsWith("node://")) {
      dir = state.statePath("skills", "demo");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "SKILL.md"), "# Demo");
    }
    const cwd = await fs.realpath(dir);
    afterPrepare = async (payload) => {
      delete payload.cwdResolution;
    };
    const command = "/bin/pwd -P";
    const execution = execute({
      requestedNode: "node-1",
      workdir,
      command,
    });
    await waitForDecision(execution);
    const argv = ["/bin/sh", "-c", command];
    const approvals = rpc.mock.calls.filter(([method]) => method === "exec.approval.request");
    expect(approvals).toHaveLength(1);
    const approval = approvals[0]?.[2];
    expect(approval).toMatchObject({ nodeId: "node-1", cwd, systemRunPlan: { argv, cwd } });
    if (saved || expected) {
      expect(approval?.unavailableDecisions).toEqual(["allow-always"]);
    }
    resolveDecision({ decision: "allow-once" });
    expect((await execution).details).toMatchObject({
      status: "completed",
      aggregated: `${cwd}\n`,
    });
    const run = rpc.mock.calls.find((call) => call[2]?.command === "system.run");
    expect(run?.[2]).toMatchObject({ nodeId: "node-1", params: { command: argv, cwd } });
  },
);

it
  .runIf(process.platform === "linux" && process.getuid?.() !== 0)
  .for(["off", "on-miss", "allow-once", null] as const)(
  "uses the verified Linux directory alias under the existing policy (%s)",
  async (decision, { skip }) => {
    const workdir = "/var/run/./lock";
    const cwd = "/run/lock";
    if ((await fs.realpath(workdir).catch(() => undefined)) !== cwd) {
      skip("Requires /var/run pointing to /run with a lock directory");
    }
    nodePlatform = "linux";
    afterPrepare = async (payload) => {
      delete payload.cwdResolution;
    };
    if (decision === "off" || decision === "on-miss") {
      const pattern = await fs.realpath("/bin/pwd");
      saveRules([{ pattern }], { security: "allowlist", ask: decision });
      const result = await execute({
        command: `${pattern} -P`,
        workdir,
        nonInteractiveApproval: true,
      });
      expect(result.details).toMatchObject({ status: "completed", aggregated: `${cwd}\n` });
      expect(calledRpc("exec.approval.request")).toBe(false);
      expect(invokeCount).toBe(1);
      return;
    }
    savePolicy({ security: "full", ask: "always", askFallback: "full" });
    const execution = execute({ command: "/bin/pwd -P", workdir, ask: "always" });
    await waitForDecision(execution);
    const approvals = rpc.mock.calls.filter(([method]) => method === "exec.approval.request");
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.[2]).toMatchObject({
      cwd,
      systemRunPlan: { cwd },
      unavailableDecisions: ["allow-always"],
    });
    resolveDecision({ decision });
    if (decision === null) {
      await expect(execution).rejects.toThrow(/approval-timeout/);
      expect(invokeCount).toBe(0);
    } else {
      expect((await execution).details).toMatchObject({
        status: "completed",
        aggregated: `${cwd}\n`,
      });
      expect(invokeCount).toBe(1);
    }
  },
);

it.each([
  ["full", "always", false, false],
  ["allowlist", "on-miss", false, false],
  ["allowlist", "on-miss", true, false],
  ["allowlist", "on-miss", true, true],
] as const)(
  "does not dispatch a legacy relative directory on approval timeout under %s/%s with auto-review %s (saved rule: %s)",
  async (security, ask, autoReview, saved) => {
    saveRules(saved ? [{ pattern: await fs.realpath("/bin/pwd") }] : [], {
      security,
      ask,
      askFallback: "full",
    });
    afterPrepare = async (payload) => {
      delete payload.cwdResolution;
    };
    const autoReviewer = makeAutoReviewer();
    const execution = execute({
      command: "/bin/pwd -P",
      workdir: "src/agents",
      security,
      ask,
      autoReview,
      autoReviewer,
    });
    await waitForDecision(execution);
    expect(autoReviewer).not.toHaveBeenCalled();
    resolveDecision({ decision: null });
    await expect(execution).rejects.toThrow(/approval-timeout/);
    expect(invokeCount).toBe(0);
  },
);

const parentWorkdir = `../${path.basename(process.cwd())}/src/agents`;
it.each([
  ["src/agents", false],
  [parentWorkdir, false],
  [parentWorkdir, true],
] as const)(
  "runs the legacy relative directory %s without a prompt under full access with ask on miss (strict inline %s)",
  async (workdir, strictInlineEval) => {
    savePolicy({ security: "full", ask: "on-miss" });
    afterPrepare = async (payload) => {
      delete payload.cwdResolution;
      delete payload.plan.mutableFileOperand;
    };
    const result = await execute({
      command: "/bin/pwd -P",
      workdir,
      strictInlineEval,
      ask: "on-miss",
      nonInteractiveApproval: true,
    });
    expect(result.details).toMatchObject({
      status: "completed",
      aggregated: (await fs.realpath("src/agents")) + "\n",
    });
    expect(calledRpc("exec.approval.request")).toBe(false);
    expect(invokeCount).toBe(1);
  },
);

it.each(["off", "on-miss"] as const)(
  "uses a manual rule for a normalized legacy absolute directory with ask %s until revoked",
  async (ask) => {
    const policy = { security: "allowlist", ask } as const;
    const pattern = await fs.realpath("/bin/pwd");
    saveRules([{ pattern }], policy);
    afterPrepare = async (payload) => {
      delete payload.cwdResolution;
    };
    const job = {
      command: "/bin/pwd -P",
      workdir: request.workdir + "/absent/..",
      nonInteractiveApproval: true,
      ask,
    };
    expect((await execute(job)).details).toMatchObject({
      status: "completed",
      aggregated: request.workdir + "\n",
    });
    expect(readExecApprovalsSnapshot().file.agents?.main?.allowlist).toMatchObject([
      { pattern, lastUsedAt: expect.any(Number) },
    ]);
    saveRules([], policy);
    if (ask === "off") {
      await expect(execute(job)).rejects.toThrow("allowlist miss");
    } else {
      expect((await execute(job)).details).toMatchObject({ failureKind: "approval_required" });
    }
    expect(calledRpc("exec.approval.request")).toBe(false);
    expect(invokeCount).toBe(1);
  },
);

it("does not use a saved match to accept an unverified relative directory", async () => {
  saveRules([{ pattern: await fs.realpath("/bin/pwd") }]);
  const command = { command: "/bin/pwd -P", workdir: "src/agents", nonInteractiveApproval: true };
  const cwd = await fs.realpath(command.workdir);
  const current = await executeWithApproval(command);
  expect(current.details).toMatchObject({
    status: "completed",
    aggregated: `${cwd}\n`,
  });
  afterPrepare = async (payload) => {
    delete payload.cwdResolution;
  };
  await expect(executeWithApproval(command)).rejects.toThrow(
    /did not confirm.*relative.*directory.*Update the node.*equivalent absolute directory.*permissions/,
  );
  expect(invokeCount).toBe(1);
  const retry = await executeWithApproval({ ...command, workdir: cwd });
  expect(retry.details).toMatchObject({ status: "completed", aggregated: `${cwd}\n` });
  expect(calledRpc("exec.approval.request")).toBe(false);
  expect(invokeCount).toBe(2);
});

it.each(["current", "legacy"])(
  "executes full/off using the %s node's canonical directory",
  async (node) => {
    const targetDir = path.join(request.workdir, "target");
    const otherDir = path.join(request.workdir, "other");
    const link = path.join(request.workdir, "link");
    await fs.mkdir(targetDir);
    await fs.mkdir(otherDir);
    await fs.symlink(targetDir, link, "dir");
    afterPrepare = async (payload) => {
      if (node === "legacy") {
        delete payload.cwdResolution;
      }
      await fs.unlink(link);
      await fs.symlink(otherDir, link, "dir");
    };
    const result = await execute({
      command: "/bin/pwd -P",
      workdir: link,
    });
    expect(result.details).toMatchObject({ status: "completed", aggregated: `${targetDir}\n` });
    expect(calledRpc("exec.approval.request")).toBe(false);
  },
);

it.each(["caller", "receiver", "inline", "mismatch"] as const)(
  "rejects an unverified canonical directory for %s before requesting approval",
  async (cause) => {
    if (cause === "receiver") {
      savePolicy({ security: "full", ask: "always" });
    }
    afterPrepare = async (payload) => {
      payload.plan.cwd = await fs.mkdtemp(path.join(request.workdir, "other-"));
      if (cause === "mismatch") {
        payload.cwdResolution = { requested: request.workdir, resolved: request.workdir };
      }
    };
    await expect(
      execute({ ask: cause === "caller" ? "always" : "off", strictInlineEval: cause === "inline" }),
    ).rejects.toThrow("invalid system.run.prepare response");
    expect(calledRpc("exec.approval.request")).toBe(false);
    expect(invokeCount).toBe(0);
  },
);

it("does not bind a full/off script to approval-time contents", async () => {
  const script = path.join(request.workdir, "script.cjs");
  await fs.writeFile(script, 'process.stdout.write("before")');
  afterPrepare = async () => {
    await fs.writeFile(script, 'process.stdout.write("after")');
  };
  const result = await execute({
    command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`,
  });
  expect(result.details).toMatchObject({ status: "completed", aggregated: "after" });
});

it("prepares direct inline Node only without approval binding", async () => {
  const command = [process.execPath, "-e", 'process.stdout.write("inline")'];
  const params = { command, cwd: request.workdir, security: "full", ask: "off" };
  const prepare = (ask = "off") =>
    rpc("node.invoke", {}, { command: "system.run.prepare", params: { ...params, ask } });
  const result = await prepare();
  expect(result.payload.plan.argv).toEqual(command);
  expect(result.payload.plan.mutableFileOperand).toBeUndefined();
  await expect(prepare("always")).rejects.toThrow("cannot safely bind");
  setRuntimeConfigSnapshot({ tools: { exec: { security: "full", ask: "always" } } });
  await expect(prepare()).rejects.toThrow("cannot safely bind");
  expect(invokeCount).toBe(0);
});

it.each(["caller", "node", "approvals"] as const)(
  "keeps approval cwd binding for restrictive %s policy",
  async (owner) => {
    const link = path.join(request.workdir, "approval-link");
    await fs.symlink(request.workdir, link, "dir");
    if (owner === "node") {
      setRuntimeConfigSnapshot({ tools: { exec: { security: "full", ask: "always" } } });
    } else if (owner === "approvals") {
      savePolicy({ security: "full", ask: "always" });
    }
    await expect(
      execute({
        workdir: link,
        ...(owner === "caller" ? { ask: "always" as const } : {}),
      }),
    ).rejects.toThrow("working directory without symlink path components");
    expect(invokeCount).toBe(0);
  },
);

it.each(["deny", "ask"] as const)(
  "refuses %s tightening after ordinary preparation",
  async (policy) => {
    afterPrepare = async () => {
      setRuntimeConfigSnapshot({
        tools: {
          exec: {
            security: policy === "deny" ? "deny" : "full",
            ask: policy === "ask" ? "always" : "off",
          },
        },
      });
    };
    const result = await execute();
    expect(result.details).toMatchObject({ status: "failed", failureKind: "policy-denied" });
  },
);

it("refuses a cwd replaced by a symlink after approval preparation", async () => {
  const approved = path.join(request.workdir, "approved");
  const moved = path.join(request.workdir, "moved");
  await fs.mkdir(approved);
  const execution = execute({ workdir: approved, ask: "always" });
  await waitForDecision(execution);
  await fs.rename(approved, moved);
  await fs.symlink(moved, approved, "dir");
  resolveDecision({ decision: "allow-once" });
  const result = await execution;
  expect(result.details).toMatchObject({ status: "failed", failureKind: "policy-denied" });
  expect(result.content).toEqual([
    expect.objectContaining({
      text: expect.stringContaining("working directory without symlink path components"),
    }),
  ]);
});

it.each(["shell", "flags", "payload", "prefix", "directory"] as const)(
  "rejects changes to the %s in a prepared shell command before dispatch",
  async (change) => {
    saveRules([{ pattern: printfRealPath }], { security: "allowlist", ask: "off" });
    afterPrepare = async ({ plan }) => {
      if (change === "directory") {
        plan.cwd = await fs.mkdtemp(path.join(request.workdir, "other-"));
      } else if (change === "shell") {
        plan.argv[0] = "/bin/bash";
      } else if (change === "flags") {
        plan.argv[1] = "-ec";
      } else if (change === "prefix") {
        plan.argv.unshift("/usr/bin/nice");
      } else {
        plan.argv[2] = "/usr/bin/printf other";
      }
      plan.commandText = formatExecCommand(plan.argv);
    };
    await expect(execute({ security: "allowlist" })).rejects.toThrow(/system.run.prepare/);
    expect(invokeCount).toBe(0);
    expect(calledRpc("exec.approval.request")).toBe(false);
  },
);

it("uses prepared node policy without administrator access", async () => {
  rawPolicyReadable = false;
  resolveDecision({ decision: "deny" });
  saveRules([{ pattern: printfRealPath, argPattern: "^node-policy-proof$" }], {
    security: "allowlist",
    ask: "on-miss",
    askFallback: "deny",
  });

  const result = await execute({
    security: "allowlist",
    ask: "on-miss",
  });

  expect(result.details).toMatchObject({ status: "completed", aggregated: "node-policy-proof" });
  expect(invokeCount).toBe(1);
  expect(rpc.mock.calls.some(([method]) => method === "exec.approvals.node.get")).toBe(false);
  expect(rpc.mock.calls.some(([method]) => method === "exec.approval.request")).toBe(false);
});

it.each([
  "allowed",
  "denied",
  "canonical",
  "gateway-only",
  "both-allowlists",
  "gateway-tightened",
  "canonical-tightened",
] as const)(
  "keeps remote absolute-path matching independent of Gateway aliases (%s)",
  async (policy) => {
    const gatewayRestricted = policy === "gateway-only" || policy === "both-allowlists";
    const canonical = policy === "canonical" || policy === "canonical-tightened";
    const allowed = policy === "allowed" || canonical;
    const nodeState = await createOpenClawTestState({
      label: "remote-path-node",
      scenario: "minimal",
      applyEnv: false,
    });
    onTestCleanup(() => nodeState.cleanup());
    const command = canonical
      ? `${path.dirname(printfRealPath)}/./${path.basename(printfRealPath)}`
      : printfRealPath;
    const realpath = fs.realpath;
    let nodeFilesystem = false;
    using launches = vi.spyOn(nodeCommand, "runCommand");
    using _ = vi.spyOn(fs, "realpath").mockImplementation(async (target, options) => {
      const resolved = await realpath(target, options);
      return !canonical && !nodeFilesystem && target === command
        ? "/synthetic-gateway/bin/printf"
        : resolved;
    });
    const invoke = rpc.getMockImplementation();
    if (!invoke) {
      throw new Error("missing node transport fixture");
    }
    rpc.mockImplementation(async (method, options, params) => {
      if (method !== "node.invoke" && method !== "exec.approvals.node.get") {
        return invoke(method, options, params);
      }
      nodeFilesystem = true;
      try {
        return await withEnvAsync(nodeState.envVars, () => invoke(method, options, params));
      } finally {
        nodeFilesystem = false;
      }
    });
    resolveDecision({ decision: "deny" });
    withEnv(nodeState.envVars, () =>
      saveRules(policy !== "denied" ? [{ pattern: printfRealPath }] : [], {
        security: policy === "gateway-only" ? "full" : "allowlist",
        ask: canonical || gatewayRestricted ? "off" : "on-miss",
      }),
    );
    if (policy === "gateway-tightened" || policy === "canonical-tightened") {
      afterPrepare = async () => {
        withEnv(state.envVars, () => savePolicy({ security: "allowlist", ask: "off" }));
      };
    }
    const tool = createExecTool({
      host: "node",
      node: "node-1",
      nodeCwd: request.workdir,
      agentId: request.agentId,
      sessionKey: request.sessionKey,
      security: gatewayRestricted ? "allowlist" : "full",
      ask: "off",
      safeBins: [],
    });
    const execution = tool.execute("remote-path-proof", {
      command: `${quoteCliArg(command)} remote-path-proof`,
    });
    if (allowed) {
      expect((await execution).details).toMatchObject({
        status: "completed",
        aggregated: "remote-path-proof",
      });
    } else {
      await expect(execution).rejects.toThrow(/exec denied/);
    }
    expect(calledRpc("exec.approval.request")).toBe(policy === "denied");
    expect(invokeCount).toBe(allowed ? 1 : 0);
    expect(launches).toHaveBeenCalledTimes(allowed ? 1 : 0);
  },
);

it.each(["empty", "always", "deny"] as const)(
  "keeps prepared %s policy restrictive without fetching raw settings",
  async (mode) => {
    rawPolicyReadable = false;
    resolveDecision({ decision: "deny" });
    saveRules(mode === "empty" ? [] : [{ pattern: printfRealPath }], {
      security: mode === "deny" ? "deny" : "allowlist",
      ask: mode === "always" ? "always" : "on-miss",
    });
    await expect(executeWithApproval()).rejects.toThrow(/exec denied/);
    expect(invokeCount).toBe(0);
    expect(calledRpc("exec.approvals.node.get")).toBe(false);
    expect(calledRpc("exec.approval.request")).toBe(mode !== "deny");
  },
);

it.each(["hit", "argv-miss", "cwd-miss"] as const)(
  "uses prepared cwd-bound rules for an exact %s",
  async (match) => {
    rawPolicyReadable = false;
    resolveDecision({ decision: "deny" });
    saveRules([
      {
        pattern: printfRealPath,
        source: "allow-always",
        argPattern: buildCwdBoundHashedArgPattern(
          ["/usr/bin/printf", "node-policy-proof"],
          request.workdir,
        ),
      },
    ]);
    const other = path.join(request.workdir, "other-cwd");
    await fs.mkdir(other);
    const execution = executeWithApproval({
      ...(match === "argv-miss" ? { command: "/usr/bin/printf changed" } : {}),
      ...(match === "cwd-miss" ? { workdir: other } : {}),
    });
    if (match === "hit") {
      expect((await execution).details).toMatchObject({
        status: "completed",
        aggregated: "node-policy-proof",
      });
      expect(invokeCount).toBe(1);
    } else {
      await expect(execution).rejects.toThrow("user-denied");
      expect(invokeCount).toBe(0);
    }
    expect(rpc.mock.calls.some(([method]) => method === "exec.approvals.node.get")).toBe(false);
  },
);

it.each(["exact-command", "patterns"] as const)(
  "preserves prepared durable %s markers without raw policy access",
  async (kind) => {
    rawPolicyReadable = false;
    resolveDecision({ decision: "deny" });
    const commandText = formatExecCommand(buildNodeShellCommand(request.command, "darwin"));
    const file = applyAllowAlwaysDecision({
      file: { version: 1, defaults: { security: "allowlist", ask: "on-miss" } },
      agentId: "main",
      decision:
        kind === "exact-command"
          ? { kind, commandText }
          : {
              kind,
              commandText,
              patterns: [
                {
                  pattern: printfRealPath,
                  argPattern: buildCwdBoundHashedArgPattern(
                    ["/usr/bin/printf", "node-policy-proof"],
                    request.workdir,
                  ),
                },
              ],
            },
    });
    if (!file) {
      throw new Error("Expected canonical durable grant");
    }
    saveExecApprovals(file);
    expect((await executeWithApproval()).details).toMatchObject({
      status: "completed",
      aggregated: "node-policy-proof",
    });
    expect(invokeCount).toBe(1);
    expect(calledRpc("exec.approvals.node.get")).toBe(false);
    expect(calledRpc("exec.approval.request")).toBe(false);
  },
);

it("offers one-time use and explains how to update a node with older approval coverage", async () => {
  const rule = {
    pattern: printfRealPath,
    argPattern: buildCwdBoundHashedArgPattern(
      ["/usr/bin/printf", "node-policy-proof"],
      request.workdir,
      "darwin",
    ).replace(":v2:", ":v1:"),
  };
  saveRules([{ ...rule, source: "allow-always" }]);
  afterPrepare = async (payload) => {
    payload.allowAlwaysCoverage = { complete: true, patterns: [rule] };
  };
  resolveDecision({ decision: "allow-once" });
  expect((await executeWithApproval()).details.status).toBe("completed");
  const approval = rpc.mock.calls.find(([method]) => method === "exec.approval.request")?.[2];
  expect(approval).toMatchObject({
    unavailableDecisions: ["allow-always"],
    warningText: expect.stringContaining("Update the node and Gateway"),
  });
  const repeat = await executeWithApproval({ nonInteractiveApproval: true });
  expect(repeat.details).toMatchObject({
    failureKind: "approval_required",
    aggregated: expect.stringContaining("Update the node and Gateway"),
  });
  expect(repeat.details).not.toMatchObject({
    aggregated: expect.stringContaining("Always allow here"),
  });
  expect(invokeCount).toBe(1);
});

it("explains how to renew a saved node approval before an unattended run", async () => {
  const argv = ["/usr/bin/printf", "node-policy-proof"];
  const current = buildCwdBoundHashedArgPattern(argv, request.workdir, "darwin");
  saveRules([
    {
      pattern: printfRealPath,
      source: "allow-always",
      argPattern: current.replace(":v2:", ":v1:"),
    },
  ]);
  const result = await executeWithApproval({ nonInteractiveApproval: true });
  expect(result.details).toMatchObject({
    failureKind: "approval_required",
    aggregated: expect.stringContaining("Always allow here"),
  });
  expect(invokeCount).toBe(0);
  expect(calledRpc("exec.approval.request")).toBe(false);
});

it.each([true, false])("preserves snapshot-absent legacy policy access=%s", async (readable) => {
  legacyPrepare = true;
  rawPolicyReadable = readable;
  resolveDecision({ decision: "deny" });
  saveRules([{ pattern: printfRealPath }]);
  const execution = execute({ security: "allowlist", ask: "on-miss" });
  if (readable) {
    expect((await execution).details.status).toBe("completed");
    expect(invokeCount).toBe(1);
  } else {
    await expect(execution).rejects.toThrow("user-denied");
    expect(invokeCount).toBe(0);
  }
  expect(rpc.mock.calls.some(([method]) => method === "exec.approvals.node.get")).toBe(true);
});

it.each(["allow-once", "deny", "saved", "full", "changed"])(
  "applies the Gateway floor to a full Windows node before dispatch (%s)",
  async (mode) => {
    const command = "whoami.exe /user";
    const argv = buildNodeShellCommand(command, "win32");
    const bin = await fs.mkdtemp(path.join(request.workdir, "system-"));
    const shell = path.join(bin, "cmd.exe");
    await fs.writeFile(shell, "original");
    vi.stubEnv("PATH", bin);
    using installed = vi.spyOn(windowsInstallRoots, "getWindowsCmdExePath");
    installed.mockReturnValue(await fs.realpath(shell));
    if (mode === "changed") {
      afterPrepare = () => fs.writeFile(shell, "changed");
    }
    const pattern = `=command:${sha256Hex(formatExecCommand(argv)).slice(0, 16)}`;
    saveRules(mode === "saved" ? [{ pattern, source: "allow-always" }] : [{ pattern: "*" }], {
      security: "full",
      ask: "off",
    });
    rpc.mockResolvedValueOnce({
      nodes: [
        {
          nodeId: "node-1",
          connected: true,
          platform: "win32",
          caps: ["system.run.allowlist.v1"],
          commands: ["system.run", "system.run.prepare"],
        },
      ],
    });
    using _ = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    using launches = vi.spyOn(nodeCommand, "runCommand").mockResolvedValue({
      success: true,
      exitCode: 0,
      stdout: "reported",
      stderr: "",
      timedOut: false,
      truncated: false,
    });
    resolveDecision({
      decision: mode === "allow-once" || mode === "changed" ? "allow-once" : "deny",
    });
    const invocation = { command, workdir: request.workdir + path.sep };
    const result = mode === "full" ? execute(invocation) : executeWithApproval(invocation);
    if (mode === "changed") {
      expect((await result).details).toMatchObject({
        status: "failed",
        reason: "policy-denied",
        code: "SYSTEM_RUN_DENIED",
        aggregated: expect.stringContaining("changed before execution"),
      });
      expect(invokeCount).toBe(1);
      expect(launches).not.toHaveBeenCalled();
    } else if (mode === "deny") {
      await expect(result).rejects.toThrow("user-denied");
      expect(invokeCount).toBe(0);
      expect(launches).not.toHaveBeenCalled();
    } else {
      expect((await result).details).toMatchObject({ status: "completed", aggregated: "reported" });
      expect(launches.mock.calls.map(([args]) => args)).toEqual([argv]);
      expect(launches.mock.calls[0]?.[1]).toBe(request.workdir);
      if (mode !== "full") {
        expect(launches.mock.calls[0]?.[7]).toEqual({ windowsExecutable: shell });
      }
    }
    expect(rpc.mock.calls.filter(([method]) => method === "exec.approval.request")).toHaveLength(
      mode === "full" || mode === "saved" ? 0 : 1,
    );
  },
);

it("requires both node coverage and the saved Windows script rule for the prepared arguments", async () => {
  const cwd = "C:\\Reports";
  const script = cwd + "\\report.ps1";
  const command = formatExecCommand([
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    "-NoProfile",
    "-File",
    script,
    "two words",
    "",
  ]);
  const rule = {
    pattern: script,
    argPattern: buildCwdBoundHashedArgPattern([script, "two words", ""], cwd, "win32"),
  };
  const policy = { security: "allowlist", ask: "off" } as const;
  let complete = true;
  let saved = true;
  let windowsScriptBinding: unknown;
  const dispatched: string[][] = [];
  rpc.mockImplementation(async (method, _options, params) => {
    if (method === "node.list") {
      return {
        nodes: [
          {
            nodeId: "node-1",
            connected: true,
            platform: "win32",
            caps: ["system.run.allowlist.v1"],
            commands: ["system.run", "system.run.prepare"],
          },
        ],
      };
    }
    if (method === "node.invoke" && params.command === "system.run.prepare") {
      const argv = params.params.command;
      return {
        payload: {
          plan: {
            argv,
            commandText: formatExecCommand(argv),
            cwd,
            agentId: "main",
            policySnapshot: {
              ...policy,
              askFallback: "deny",
              autoAllowSkills: false,
              allowlistRules: saved ? [{ ...rule, source: "allow-always" }] : [],
            },
          },
          execPolicy: policy,
          allowAlwaysCoverage: { complete, patterns: [rule], windowsScriptBinding },
        },
      };
    }
    if (method === "node.invoke" && params.command === "system.run") {
      invokeCount++;
      dispatched.push(params.params.command);
      expect(params.params.approved).toBeFalsy();
      return { payload: { success: true, exitCode: 0, stdout: "report" } };
    }
    throw new Error("Unexpected RPC " + method);
  });
  const run = (text = command) => execute({ ...policy, command: text, workdir: cwd });
  expect((await run()).details).toMatchObject({ status: "completed" });
  const alias = command.replace("report.ps1", "REPORT.ps1");
  expect((await run(alias)).details).toMatchObject({ status: "completed" });
  await expect(run(command.replace('"two words"', "'two words'"))).rejects.toThrow(
    "allowlist miss",
  );
  await expect(run(command.replace("-File", "-wd C:\\Other -File"))).rejects.toThrow(
    "allowlist miss",
  );
  await expect(run(command.replace(' ""', ""))).rejects.toThrow("allowlist miss");
  await expect(run(command.replace("report.ps1", "other.ps1"))).rejects.toThrow("allowlist miss");
  await expect(run(command.replace("-NoProfile ", ""))).rejects.toThrow("allowlist miss");
  await expect(run("powershell.exe -Command " + command)).rejects.toThrow("allowlist miss");
  const junction = command.replace("Reports", "ReportLink");
  await expect(run(junction)).rejects.toThrow("allowlist miss");
  windowsScriptBinding = true;
  await expect(run(junction)).rejects.toThrow("allowlist miss");
  windowsScriptBinding = sha256Hex(
    JSON.stringify([buildNodeShellCommand(junction, "win32"), cwd, rule.pattern, rule.argPattern]),
  );
  expect((await run(junction)).details).toMatchObject({ status: "completed" });
  await expect(run(junction.replace("report.ps1", "other.ps1"))).rejects.toThrow("allowlist miss");
  await expect(run(junction.replace("two words", "different"))).rejects.toThrow("allowlist miss");
  await expect(run(command)).rejects.toThrow("allowlist miss");
  rule.pattern = script.replace("report.ps1", "other.ps1");
  await expect(run(junction)).rejects.toThrow("allowlist miss");
  rule.pattern = script;
  saved = false;
  await expect(run(junction)).rejects.toThrow("allowlist miss");
  saved = true;
  complete = false;
  await expect(run(junction)).rejects.toThrow("allowlist miss");
  windowsScriptBinding = undefined;
  await expect(run()).rejects.toThrow("allowlist miss");
  await expect(run(alias)).rejects.toThrow("allowlist miss");
  complete = true;
  saved = false;
  await expect(run()).rejects.toThrow("allowlist miss");
  expect(dispatched).toEqual(
    [command, alias, junction].map((text) => buildNodeShellCommand(text, "win32")),
  );
});

it("does not let prepared allowlist facts survive policy revocation", async () => {
  rawPolicyReadable = false;
  saveRules([{ pattern: printfRealPath }]);
  afterPrepare = async () => {
    savePolicy({ security: "deny", ask: "off" });
  };
  await expect(executeWithApproval()).rejects.toThrow("security=deny");
  expect(invokeCount).toBe(0);
  expect(calledRpc("exec.approvals.node.get")).toBe(false);
});

it("warns only about obsolete prepared rules for the current agent", async () => {
  rawPolicyReadable = false;
  resolveDecision({ decision: "deny" });
  saveExecApprovals({
    version: 1,
    defaults: { security: "allowlist", ask: "on-miss" },
    agents: {
      main: { allowlist: [{ pattern: "/usr/bin/old", source: "allow-always" }] },
      other: { allowlist: [{ pattern: "/usr/bin/unrelated", source: "allow-always" }] },
    },
  });
  const warnings: string[] = [];
  await expect(executeWithApproval({ warnings })).rejects.toThrow("user-denied");
  expect(warnings).toContainEqual(
    expect.stringContaining("1 older generated exec rule is inactive for this agent"),
  );
  expect(warnings.join(" ")).not.toContain("unrelated");
});
