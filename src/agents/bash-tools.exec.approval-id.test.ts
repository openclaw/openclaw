import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequireRecord } from "../../test/helpers/record.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { saveExecApprovals } from "../infra/exec-approvals-store.test-support.js";
import {
  loadExecApprovals,
  type ExecApprovalsFile,
  type ExecApprovalsAgent,
} from "../infra/exec-approvals.js";
import { sendMessage } from "../infra/outbound/message.js";
import type { SpawnInput } from "../process/supervisor/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { buildSystemRunPreparePayload } from "../test-utils/system-run-prepare-payload.js";
import { toToolDefinitions } from "./agent-tool-definition-adapter.js";
import { createExecTool as createExecToolImpl } from "./bash-tools.exec-run.js";
import { callGatewayTool } from "./tools/gateway.js";
import { listNodes } from "./tools/nodes-utils.js";

type ToolOptions = Parameters<typeof createExecToolImpl>[0];
const createExecTool = (defaults?: ToolOptions) =>
  createExecToolImpl({ agentId: "main", approvalRunningNoticeMs: 0, ...defaults });
type ExecResult = Awaited<ReturnType<ReturnType<typeof createExecTool>["execute"]>>;

const localSpawn = vi.hoisted(() => vi.fn());

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
  readGatewayCallOptions: vi.fn(() => ({})),
}));

vi.mock("./tools/nodes-utils.js", () => ({
  listNodes: vi.fn(async () => [
    {
      nodeId: "node-1",
      commands: ["system.run", "system.run.prepare"],
      connected: true,
      platform: "darwin",
    },
  ]),
  resolveNodeIdFromList: vi.fn((nodes: Array<{ nodeId: string }>) => nodes[0]?.nodeId),
}));

// mock-isolation: Approval routing is observed without sending notices to real channels.
vi.mock("../infra/outbound/message.js", () => ({ sendMessage: vi.fn(async () => ({ ok: true })) }));

// mock-isolation: Approval-id routing uses synthetic clients without consulting live channel approvals.
vi.mock("../infra/exec-approval-surface.js", () => ({
  describeNativeExecApprovalClientSetup: () => null,
  listNativeExecApprovalClientLabels: () => [],
  resolveExecApprovalInitiatingSurfaceStateAsync: async (params: {
    channel?: string | null;
    accountId?: string | null;
  }) => {
    const channel = params.channel ?? undefined;
    return {
      kind: channel === "discord-voice" ? "unsupported" : "enabled",
      channel,
      channelLabel:
        channel === "tui" ? "terminal UI" : channel === "webchat" ? "Web UI" : "this platform",
      accountId: params.accountId ?? undefined,
    };
  },
  supportsNativeExecApprovalClient: (channel?: string | null) =>
    !channel || channel === "webchat" || channel === "tui",
}));

vi.mock("../infra/shell-env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/shell-env.js")>()),
  prepareLoginShellCheck: async () => undefined,
  getShellPathFromLoginShell: vi.fn(() => null),
  resolveShellEnvFallbackTimeoutMs: vi.fn(() => 0),
}));

// mock-isolation: Keep the shared supervisor isolated while routing fixtures capture local spawns.
vi.mock("../process/supervisor/index.js", async () => {
  const { createProcessSupervisor } = await import("../process/supervisor/supervisor.js");
  const { createRunExit } = await import("./bash-tools.exec-runtime.test-support.js");
  const nativeSupervisor = createProcessSupervisor();
  afterAll(() => nativeSupervisor.shutdown());
  const outputs = [
    ["gog-wrapper", '{"events":[]}\n'],
    ["echo cron-ok", "cron-ok\n"],
    ["echo ok", "ok\n"],
  ] as const;
  return {
    getProcessSupervisor: () => ({
      spawn: async (input: SpawnInput) => {
        localSpawn(input);
        const command =
          input.env?.OPENCLAW_EXEC_SCRIPT ?? ("argv" in input ? input.argv.join(" ") : "");
        const inlineOutput = ["delayed-ok", "approval-one", "approval-two", "allow-always"].find(
          (value) => command.includes(value),
        );
        if (inlineOutput && process.platform !== "win32") {
          return nativeSupervisor.spawn(input);
        }
        const stdout =
          inlineOutput ?? outputs.find(([match]) => command.includes(match))?.[1] ?? "";
        if (stdout) {
          input.onStdout?.(stdout);
        }
        return {
          activity: { resultSettled: true, lastOutputAtMs: Date.now() },
          runId: "mock-approval-run",
          startedAtMs: Date.now(),
          stdin: undefined,
          wait: async () => createRunExit({ durationMs: 0 }),
          cancel: vi.fn(),
        };
      },
      cancel: vi.fn(),
      cancelScope: vi.fn(),
    }),
  };
});

function buildPreparedSystemRunPayload(rawInvokeParams: unknown) {
  const invoke = requireRecord(rawInvokeParams ?? {}, "prepare invoke");
  return buildSystemRunPreparePayload(requireRecord(invoke.params ?? {}, "prepare params"));
}

type GatewayHandlers = Record<string, (params: unknown) => unknown>;
const requireRecord = createRequireRecord("record", "expected-label");
const requestApproval = "exec.approval.request";
const waitDecision = "exec.approval.waitDecision";
const elevated = { enabled: true, allowed: true, defaultLevel: "ask" } as const;
const agentFollowup = { approvalFollowupMode: "agent" } as const;

function policy(
  defaults?: ExecApprovalsFile["defaults"],
  allowlist?: ExecApprovalsAgent["allowlist"],
): ExecApprovalsFile {
  return { version: 1, defaults, agents: allowlist ? { main: { allowlist } } : {} };
}

function mockGateway(handlers: GatewayHandlers = {}) {
  const calls: string[] = [];
  vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
    calls.push(method);
    return handlers[method] ? await handlers[method](params) : { ok: true };
  });
  return calls;
}

function mockApproval(decision: string | null, handlers: GatewayHandlers = {}) {
  return mockGateway({
    [requestApproval]: (params) => ({
      status: "accepted",
      id: requireRecord(params, "request").id,
    }),
    [waitDecision]: () => ({ decision }),
    ...handlers,
  });
}

function mockFollowup(decision: string, handlers: GatewayHandlers = {}) {
  const followup = createDeferredCore<Record<string, unknown>>();
  mockApproval(decision, {
    ...handlers,
    agent: (params) => {
      followup.resolve(requireRecord(params, "agent"));
      return { status: "ok" };
    },
  });
  return followup.promise;
}

function nodeFixture(stdout = "ok") {
  const runs: Record<string, unknown>[] = [];
  return {
    runs,
    handle: (params: unknown) => {
      const invoke = requireRecord(params, "node invoke");
      if (invoke.command === "system.run.prepare") {
        return buildPreparedSystemRunPayload(params);
      }
      if (invoke.command === "system.run") {
        runs.push(requireRecord(invoke.params, "system.run params"));
        return { payload: { success: true, stdout } };
      }
      return { ok: true };
    },
  };
}

function approvalTool(overrides: ToolOptions = {}) {
  return createExecTool({ host: "gateway", ask: "always", ...overrides });
}

const allowlistDefaults = { security: "allowlist", ask: "on-miss", askFallback: "deny" } as const;
const alwaysFullDefaults = { security: "full", ask: "always", askFallback: "full" } as const;
const allowlistTool = (ask: "on-miss" | "off" = "on-miss", overrides: ToolOptions = {}) =>
  createExecTool({ host: "gateway", security: "allowlist", ask, ...overrides });

function externalRoute(channel: string) {
  return {
    sessionKey: `agent:main:${channel}:channel:123`,
    elevated,
    messageProvider: channel,
    currentChannelId: "123",
    accountId: "default",
    currentThreadTs: "456",
  };
}

function getResultText(result: { content: Array<{ type?: string; text?: string }> }) {
  return result.content.find((part) => part.type === "text")?.text ?? "";
}

function expectText(result: Parameters<typeof getResultText>[0], ...fragments: string[]) {
  for (const fragment of fragments) {
    expect(getResultText(result)).toContain(fragment);
  }
}

function expectCompleted(result: ExecResult, text: string) {
  expect(result.details.status).toBe("completed");
  expectText(result, text);
}

function pendingDetails(result: ExecResult) {
  if (result.details.status !== "approval-pending") {
    throw new Error("Expected a pending approval");
  }
  return result.details;
}

function gatewayParams(method: string) {
  return vi
    .mocked(callGatewayTool)
    .mock.calls.filter(([name]) => name === method)
    .map((call) => requireRecord(call[2], `${method} params`));
}

function mockNoRoute(handlers: GatewayHandlers = {}) {
  return mockApproval(null, {
    [requestApproval]: () => ({ id: "approval-id", decision: null }),
    ...handlers,
  });
}

function expectCronDelivery(host: "gateway" | "node") {
  const [request] = gatewayParams(requestApproval);
  expect(request?.suppressDelivery).toBe(host === "node" ? true : undefined);
  expect(request?.deliverToApprovalClientsOnly).toBe(host === "gateway" ? true : undefined);
}

const tempDirs = createTempDirTracker();
let tempDir = "";

beforeAll(async () => {
  await import("./bash-tools.exec-approval-followup.js");
});

beforeEach(() => {
  tempDir = tempDirs.make("openclaw-exec-approvals-");
  vi.stubEnv("HOME", tempDir);
  vi.stubEnv("USERPROFILE", tempDir);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(tempDir, ".openclaw"));
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", undefined);
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  vi.mocked(callGatewayTool).mockReset();
  vi.mocked(sendMessage).mockClear();
});

afterEach(() => {
  vi.clearAllMocks();
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
});

afterAll(tempDirs.cleanup);

it.each([
  { host: undefined, node: "node-1", route: "node" },
  { host: "node", node: "node-1", route: "node" },
  { host: "gateway", node: "node-1", route: "conflict" },
  { host: undefined, node: undefined, route: "gateway" },
] as const)("routes node=$node host=$host through $route", async ({ host, node, route }) => {
  const fixture = nodeFixture("node-ok");
  mockGateway({ "node.invoke": fixture.handle });
  const tool = createExecTool({ security: "full", ask: "off", allowBackground: false });
  const run = () =>
    tool.execute("host-routing", {
      command: "echo ok",
      node,
      host,
      ...(route === "node" ? { workdir: "/Users/vv", background: true } : {}),
    });
  if (route === "conflict") {
    await expect(run()).rejects.toThrow(
      `exec node="node-1" conflicts with host="${host}"; omit node to run on the configured host, or omit host or use host="node" to run on this node.`,
    );
    expect(localSpawn).not.toHaveBeenCalled();
    expect(callGatewayTool).not.toHaveBeenCalled();
  } else {
    const result = await run();
    expect(result.details.status).toBe("completed");
    if (route === "node") {
      const warning =
        "Warning: continuation options are unavailable for host=node; running synchronously via remote system.run without a process session.";
      expect(result.details).toMatchObject({ nodeId: "node-1", warningText: warning });
      expect(getResultText(result)).toContain("node-ok");
      expect(fixture.runs).toHaveLength(1);
      expect(fixture.runs[0]?.cwd).toBe("/Users/vv");
      expectText(result, warning);
      expect(localSpawn).not.toHaveBeenCalled();
    } else {
      expect(result.details).not.toHaveProperty("nodeId");
      expect(localSpawn).toHaveBeenCalledOnce();
      expect(gatewayParams("node.invoke")).toEqual([]);
    }
  }
});

it.each([
  { channel: "feishu", currentMessagingTarget: undefined, expectedTo: "123" },
  { channel: "discord", currentMessagingTarget: "channel:222", expectedTo: "channel:222" },
])(
  "reuses approval id and routes the $channel agent follow-up to its conversation",
  async ({ channel, currentMessagingTarget, expectedTo }) => {
    const node = nodeFixture();
    const followup = mockFollowup("allow-once", { "node.invoke": node.handle });
    const route = { ...externalRoute(channel), currentMessagingTarget };
    const tool = approvalTool({ host: "node", ...agentFollowup, ...route });
    const result = await tool.execute("call1", { command: "ls -la" });
    const details = pendingDetails(result);
    const pendingText = getResultText(result);
    expectText(
      result,
      `Reply with: /approve ${details.approvalSlug} allow-once|deny`,
      `full ${details.approvalId}`,
      "Host: node",
      "Node: node-1",
      "CWD: (node default)",
      "ls -la",
      "Mode: foreground (interactive approvals available).",
    );
    expect(pendingText).not.toContain("Background mode");
    const agent = await followup;
    const run = requireRecord(node.runs[0], "system.run params");
    expect(run).toMatchObject({ runId: details.approvalId, suppressNotifyOnExit: true });
    expect(Object.hasOwn(run, "cwd")).toBe(false);
    expect(agent).toMatchObject({
      sessionKey: route.sessionKey,
      message: expect.stringContaining("<<<BEGIN_UNTRUSTED_EXEC_OUTPUT>>>"),
      internalRuntimeHandoffId: expect.any(String),
      deliver: true,
      bestEffortDeliver: true,
      channel,
      to: expectedTo,
      accountId: "default",
      threadId: "456",
    });
    expect(agent.inputProvenance).toEqual({
      kind: "inter_session",
      sourceSessionKey: route.sessionKey,
      sourceTool: "exec_approval_followup",
    });
    expect(String(agent.idempotencyKey)).toMatch(/^exec-approval-followup:.+:nonce:/);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(String(agent.idempotencyKey)).toContain(details.approvalId);
  },
);

it("reports a denied node command to the agent when Discord voice cannot ask inline", async () => {
  const followup = mockFollowup("deny", { "node.invoke": nodeFixture().handle });
  const tool = approvalTool({ host: "node", ...externalRoute("discord-voice") });
  const result = await tool.execute("node-voice", { command: "ls" });
  expect(result.details.status).toBe("approval-unavailable");
  expect((await followup).message).toContain("Exec denied");
});

it("keeps ask=always prompts for gateway runs with durable trust", async () => {
  const allowlist: ExecApprovalsAgent["allowlist"] = [
    { pattern: process.execPath, source: "allow-always" },
  ];
  saveExecApprovals(policy(alwaysFullDefaults, allowlist));
  mockGateway({
    [requestApproval]: () => ({ status: "accepted", id: "approval-id" }),
    [waitDecision]: () => new Promise<never>(() => {}),
  });
  const tool = approvalTool({ security: "full", ...agentFollowup, allowBackground: false });
  const result = await tool.execute("call-gateway-durable", {
    command: `${JSON.stringify(process.execPath)} --version`,
    background: true,
  });
  expect(result.details.status).toBe("approval-pending");
  expect(requireRecord(result.details, "result details").allowedDecisions).toEqual([
    "allow-once",
    "deny",
  ]);
  expect(gatewayParams(requestApproval)).toHaveLength(1);
  expect(getResultText(result)).not.toMatch(/process|background|yieldMs|poll/i);
  expect(gatewayParams(requestApproval)[0]?.warningText).toBeUndefined();
  expectText(result, "Reply with: /approve ", "allow-once|deny", "Allow Always is unavailable");
  expect(getResultText(result)).not.toContain("allow-once|allow-always|deny");
});

it("reuses gateway allow-always approvals for repeated exact commands", async () => {
  saveExecApprovals(policy(allowlistDefaults));
  const calls = mockApproval("allow-always");
  const tool = allowlistTool();
  const command = "echo allow-always";
  const first = await tool.execute("allow-first", { command });
  expectCompleted(first, "allow-always");
  expect(calls).toContain(requestApproval);
  expect(calls).toContain(waitDecision);
  expect(
    loadExecApprovals().agents?.main?.allowlist?.some((entry) => entry.source === "allow-always"),
  ).toBe(true);
  calls.length = 0;
  const second = await tool.execute("allow-next", { command });
  expectCompleted(second, "allow-always");
  expect(calls).not.toContain(requestApproval);
  expect(calls).not.toContain(waitDecision);
});

it.each([
  { channel: "discord", deliveryRoute: "turn-source" },
  { channel: "discord-voice", deliveryRoute: "approval-client" },
  { channel: "discord-voice", deliveryRoute: "forwarder" },
])(
  "retains the original $channel turn for a $deliveryRoute approval",
  async ({ channel, deliveryRoute }) => {
    const decision = createDeferredCore<{ decision: string }>();
    const waiting = createDeferredCore();
    mockApproval("allow-once", {
      [requestApproval]: (params) => ({
        status: "accepted",
        id: requireRecord(params, "request").id,
        deliveryRoute,
      }),
      [waitDecision]: () => {
        waiting.resolve();
        return decision.promise;
      },
      agent: () => ({ status: "ok" }),
    });
    const tool = approvalTool(externalRoute(channel));
    const controller = new AbortController();
    const resultPromise = tool.execute(
      "discord",
      { command: "printf delayed-ok", workdir: process.cwd() },
      controller.signal,
    );
    await waiting.promise;
    expect(gatewayParams("agent")).toHaveLength(0);
    decision.resolve({ decision: "allow-once" });
    const result = await resultPromise;
    controller.abort();
    expectCompleted(result, "delayed-ok");
    expect(gatewayParams("agent")).toHaveLength(0);
    expect(sendMessage).not.toHaveBeenCalled();
  },
);

it.each(["allow-once", "deny"] as const)(
  "retains the original Discord voice turn for a pre-resolved %s decision",
  async (decision) => {
    const calls = mockApproval(null, {
      [requestApproval]: (params) => ({
        id: requireRecord(params, "request").id,
        decision,
      }),
    });
    const tool = approvalTool(externalRoute("discord-voice"));
    const result = await tool.execute("discord-voice", { command: "echo ok" });
    if (decision === "allow-once") {
      expect(result.details.status).toBe("completed");
      expect(localSpawn).toHaveBeenCalledTimes(1);
    } else {
      expect(result.details).toMatchObject({ status: "failed", exitCode: null, durationMs: 0 });
      expectText(result, "Exec denied", "Command did not run:", "an operator declined");
      expect(localSpawn).not.toHaveBeenCalled();
    }
    expect(calls).not.toContain(waitDecision);
    expect(gatewayParams("agent")).toHaveLength(0);
    expect(sendMessage).not.toHaveBeenCalled();
  },
);

it("requires a separate approval for each elevated command after allow-once", async () => {
  mockApproval("allow-once");
  const tool = createExecTool({ ask: "on-miss", security: "allowlist", elevated });
  const first = await tool.execute("seq1", { command: "printf approval-one", elevated: true });
  const second = await tool.execute("seq2", { command: "printf approval-two", elevated: true });
  expectCompleted(first, "approval-one");
  expectCompleted(second, "approval-two");
  const requests = gatewayParams(requestApproval);
  expect(requests.map((request) => request.command)).toEqual([
    "printf approval-one",
    "printf approval-two",
  ]);
  const ids = requests.map((request) => request.id);
  expect(ids).toHaveLength(2);
  expect(ids[0]).not.toBe(ids[1]);
  expect(gatewayParams(waitDecision).map((request) => request.id)).toEqual(ids);
});

it("runs a direct skill wrapper command without prompting when the wrapper is allowlisted", async () => {
  if (process.platform === "win32") {
    return;
  }
  await fs.mkdir(path.join(tempDir, "bin"));
  const wrapperPath = path.join(tempDir, "bin", "gog-wrapper");
  await fs.writeFile(wrapperPath, "#!/bin/sh\necho '{\"events\":[]}'\n");
  await fs.chmod(wrapperPath, 0o755);
  saveExecApprovals(
    policy({ ...allowlistDefaults, ask: "off" }, [{ pattern: await fs.realpath(wrapperPath) }]),
  );
  const calls = mockGateway();
  const tool = allowlistTool("off");
  const result = await tool.execute("wrapper", {
    command: `${JSON.stringify(wrapperPath)} calendar events primary --today --json`,
    workdir: tempDir,
  });
  expectCompleted(result, '{"events":[]}');
  expect(calls).not.toContain(requestApproval);
});

it("waits for approval registration before returning approval-pending", async () => {
  const registration = createDeferredCore<unknown>();
  const calls = mockGateway({
    [requestApproval]: () => registration.promise,
    [waitDecision]: () => ({ decision: "deny" }),
  });
  const tool = allowlistTool("on-miss", agentFollowup);
  let settled = false;
  const executePromise = tool.execute("registration", { command: "echo register" });
  void executePromise.finally(() => {
    settled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(settled).toBe(false);
  registration.resolve({ status: "accepted", id: "approval-id" });
  const result = await executePromise;
  expect(result.details.status).toBe("approval-pending");
  expect(gatewayParams(requestApproval)[0]?.suppressDelivery).toBeUndefined();
  expect(calls[0]).toBe(requestApproval);
  expect(calls).toContain(waitDecision);
});

it("fails fast when approval registration fails", async () => {
  mockGateway({
    [requestApproval]: () => {
      throw new Error("gateway offline");
    },
  });
  const tool = allowlistTool();
  await expect(tool.execute("offline", { command: "echo fail" })).rejects.toThrow(
    "Exec approval registration failed",
  );
});

it.each([
  { host: "gateway", askFallback: "full" },
  { host: "gateway", askFallback: "deny" },
  { host: "node", askFallback: "deny" },
] as const)(
  "resolves cron $host no-route approvals with fallback=$askFallback",
  async ({ host, askFallback }) => {
    saveExecApprovals(policy({ security: "full", ask: "always", askFallback }));
    const node = nodeFixture();
    const calls = mockNoRoute(host === "node" ? { "node.invoke": node.handle } : {});
    const tool = approvalTool({ host, security: "full", trigger: "cron" });
    const execution = tool.execute("cron", {
      command: askFallback === "full" ? "echo cron-ok" : `echo cron-${host}-denied`,
    });
    if (askFallback === "full") {
      expectCompleted(await execution, "cron-ok");
      const request = vi
        .mocked(callGatewayTool)
        .mock.calls.find(([name]) => name === requestApproval);
      expect(requireRecord(request?.[3], "request options").expectFinal).toBe(false);
      expect(calls).not.toContain(waitDecision);
    } else {
      await expect(execution).rejects.toThrow(
        "Automation runs cannot wait for interactive exec approval",
      );
    }
    expectCronDelivery(host);
    if (host === "node") {
      expect(node.runs).toEqual([]);
    }
  },
);

describe.each(["gateway", "node"] as const)("inline %s denial", (host) => {
  it.each([
    { decision: "deny", reason: "operator", explanation: "an operator declined" },
    { decision: null, reason: "timeout", explanation: "approval timed out" },
    { decision: undefined, reason: "request failure", explanation: "approval request failed" },
  ] as const)(
    "reports $reason without dispatching the command",
    async ({ decision, explanation }) => {
      saveExecApprovals(policy({ security: "full", ask: "always", askFallback: "deny" }));
      const node = nodeFixture();
      mockApproval(decision ?? null, {
        "node.invoke": node.handle,
        "exec.approval.waitDecision": () => {
          if (decision === undefined) {
            throw new Error("approval transport unavailable");
          }
          return { decision };
        },
      });
      const tool = createExecTool({ host, ask: "always", security: "full" });
      const execution = tool.execute("inline-denial", { command: "echo ok" });
      let text: string;
      if (host === "gateway") {
        const result = await execution;
        expect(result.details).toMatchObject({ status: "failed", exitCode: null, durationMs: 0 });
        text = getResultText(result);
        expect(text).toMatch(/^Exec denied \(gateway id=/);
      } else {
        const error = await execution.catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(Error);
        if (!(error instanceof Error)) {
          throw new Error("expected node execution denial");
        }
        text = error.message;
        expect(text).toMatch(/^exec denied:/);
      }
      expect(gatewayParams("exec.approval.request")).toHaveLength(1);
      expect(gatewayParams("exec.approval.waitDecision")).toHaveLength(1);
      expect(localSpawn).not.toHaveBeenCalled();
      expect(node.runs).toHaveLength(0);
      expect(gatewayParams("agent")).toHaveLength(0);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(text).toContain("Command did not run:");
      expect(text).toContain(explanation);
    },
  );
});

describe("placed device sessions", () => {
  function placedTool(placementNodeId: string | undefined, overrides: ToolOptions = {}) {
    const buildExecSpec = vi.fn(async () => ({
      argv: ["/bin/sh", "-lc", "echo ok"],
      env: process.env,
      stdinMode: "pipe-closed" as const,
    }));
    const tool = createExecTool({
      host: "gateway",
      mode: "ask",
      sandbox: {
        containerName: "placed-review-test",
        workspaceDir: tempDir,
        containerWorkdir: "/workspace",
        placement: true,
        ...(placementNodeId ? { placementNodeId } : {}),
        buildExecSpec,
      },
      ...overrides,
    });
    return { tool, buildExecSpec };
  }

  function expectDeviceReview() {
    const [request] = gatewayParams(requestApproval);
    expect(request).toMatchObject({ host: "node", nodeId: "node-1", cwd: "/workspace" });
    expect(request?.unavailableDecisions).toContain("allow-always");
  }

  it.each(["allow-once", "deny"] as const)(
    "reviews an Ask-mode device command on its device, then runs it in the placement (%s)",
    async (decision) => {
      const node = nodeFixture();
      mockApproval(decision, { "node.invoke": node.handle });
      const { tool, buildExecSpec } = placedTool("node-1");
      const execution = tool.execute("placed-review", { command: "echo ok" });
      if (decision === "allow-once") {
        expectCompleted(await execution, "ok");
        expect(buildExecSpec).toHaveBeenCalledOnce();
      } else {
        await expect(execution).rejects.toThrow(/exec denied/);
        expect(buildExecSpec).not.toHaveBeenCalled();
      }
      expectDeviceReview();
      expect(node.runs).toEqual([]);
    },
  );

  it("asks the device for an unbound plan, so an interpreter command still prompts", async () => {
    const node = nodeFixture();
    const prepared: unknown[] = [];
    mockApproval("allow-once", {
      "node.invoke": (params: unknown) => {
        const invoke = requireRecord(params, "node invoke");
        if (invoke.command === "system.run.prepare") {
          const { command, security, ask, env } = requireRecord(invoke.params, "prepare params");
          expect(env).toMatchObject({ PROJECT_NAME: "demo" });
          expect(env).not.toHaveProperty("PYTHONPLATLIBDIR");
          prepared.push({ command, security, ask });
        }
        return node.handle(params);
      },
    });
    const { tool, buildExecSpec } = placedTool("node-1");
    expectCompleted(
      await tool.execute("placed-argv", {
        command: "node --version",
        env: { PYTHONPLATLIBDIR: "lib64", PROJECT_NAME: "demo" },
      }),
      "ok",
    );
    expect(prepared).toEqual([
      { command: expect.arrayContaining(["node --version"]), security: "full", ask: "off" },
    ]);
    expectDeviceReview();
    expect(buildExecSpec).toHaveBeenCalledWith(
      expect.objectContaining({
        env: expect.objectContaining({ PYTHONPLATLIBDIR: "lib64", PROJECT_NAME: "demo" }),
      }),
    );
    expect(buildExecSpec).toHaveBeenCalledOnce();
    expect(node.runs).toEqual([]);
  });

  it.each([
    ["off", 0],
    ["always", 1],
  ] as const)(
    "applies the device's own ask=%s policy to a Full-access placed command",
    async (deviceAsk, prompts) => {
      const node = nodeFixture();
      const calls = mockApproval("deny", {
        "node.invoke": (params: unknown) => {
          const result = node.handle(params);
          return requireRecord(params, "node invoke").command === "system.run.prepare"
            ? {
                ...result,
                payload: {
                  ...requireRecord(requireRecord(result, "prepare").payload, "payload"),
                  execPolicy: { security: "full", ask: deviceAsk },
                },
              }
            : result;
        },
      });
      const { tool, buildExecSpec } = placedTool("node-1", { mode: "full" });
      const execution = tool.execute("placed-full", { command: "echo ok" });
      if (prompts) {
        await expect(execution).rejects.toThrow(/exec denied/);
        expect(buildExecSpec).not.toHaveBeenCalled();
        expectDeviceReview();
      } else {
        expectCompleted(await execution, "ok");
        expect(buildExecSpec).toHaveBeenCalledOnce();
      }
      expect(calls.filter((method) => method === requestApproval)).toHaveLength(prompts);
      expect(node.runs).toEqual([]);
    },
  );

  it.each([
    [true, 0],
    [false, 1],
  ] as const)(
    "applies recorded Full access consent (%s) to a placed inline-eval command",
    async (sessionFullAccessConsent, prompts) => {
      const node = nodeFixture();
      const calls = mockApproval("deny", {
        "node.invoke": (params: unknown) => node.handle(params),
      });
      const { tool, buildExecSpec } = placedTool("node-1", {
        mode: "full",
        strictInlineEval: true,
        sessionFullAccessConsent,
      });
      const execution = tool.execute("placed-inline", { command: "python3 -c 'print(1)'" });
      if (prompts) {
        await expect(execution).rejects.toThrow(/exec denied/);
        expect(buildExecSpec).not.toHaveBeenCalled();
      } else {
        expectCompleted(await execution, "ok");
        expect(buildExecSpec).toHaveBeenCalledOnce();
      }
      expect(calls.filter((method) => method === requestApproval)).toHaveLength(prompts);
      expect(node.runs).toEqual([]);
    },
  );

  it("runs a placed command with no session exec policy like host=node", async () => {
    const node = nodeFixture();
    const calls = mockApproval("deny", { "node.invoke": (params: unknown) => node.handle(params) });
    const { tool, buildExecSpec } = placedTool("node-1", { mode: undefined });
    expectCompleted(await tool.execute("placed-default", { command: "echo ok" }), "ok");
    expect(buildExecSpec).toHaveBeenCalledOnce();
    expect(calls).not.toContain(requestApproval);
    expect(node.runs).toEqual([]);
  });

  it("refuses a Full-access placed command the device can't review", async () => {
    vi.mocked(listNodes).mockResolvedValueOnce([
      { nodeId: "node-1", commands: ["system.run"], connected: true, platform: "darwin" },
    ]);
    const calls = mockApproval("allow-once");
    const { tool, buildExecSpec } = placedTool("node-1", { mode: "full" });
    await expect(tool.execute("placed-no-review", { command: "echo ok" })).rejects.toThrow(
      /needs its command review \(system\.run\.prepare\).*Ask the device's admin/,
    );
    expect(buildExecSpec).not.toHaveBeenCalled();
    expect(calls).not.toContain(requestApproval);
  });

  it("tells the user to reconnect a disconnected placed device", async () => {
    vi.mocked(listNodes).mockResolvedValueOnce([
      { nodeId: "node-1", commands: ["system.run.prepare"], connected: false, platform: "darwin" },
    ]);
    const calls = mockApproval("allow-once");
    const { tool, buildExecSpec } = placedTool("node-1", { mode: "full" });
    const execution = tool.execute("placed-offline", { command: "echo ok" });
    await expect(execution).rejects.toThrow(/isn't connected\. Reconnect the device/);
    await expect(execution).rejects.not.toThrow(/gateway\.nodes\.commands|admin/);
    expect(buildExecSpec).not.toHaveBeenCalled();
    expect(calls).not.toContain(requestApproval);
  });

  it("reviews a placed command on a device that allows only system.run.prepare", async () => {
    vi.mocked(listNodes).mockResolvedValueOnce([
      { nodeId: "node-1", commands: ["system.run.prepare"], connected: true, platform: "darwin" },
    ]);
    const node = nodeFixture();
    mockApproval("allow-once", { "node.invoke": (params: unknown) => node.handle(params) });
    const { tool, buildExecSpec } = placedTool("node-1", { mode: "full" });
    expectCompleted(await tool.execute("placed-prepare-only", { command: "echo ok" }), "ok");
    expect(buildExecSpec).toHaveBeenCalledOnce();
    expect(node.runs).toEqual([]);
  });

  it("runs a device command approved after the tool returned in the placement", async () => {
    const node = nodeFixture();
    const followup = mockFollowup("allow-once", { "node.invoke": node.handle });
    const { elevated: _elevated, ...route } = externalRoute("discord");
    const { tool, buildExecSpec } = placedTool("node-1", { ...agentFollowup, ...route });
    const result = await tool.execute("placed-followup", { command: "echo ok" });
    expect(pendingDetails(result)).toMatchObject({ host: "node", nodeId: "node-1" });
    const message = String((await followup).message);
    expect(message).toContain("Exec finished (node=node-1");
    expect(buildExecSpec).toHaveBeenCalledOnce();
    expectDeviceReview();
    expect(node.runs).toEqual([]);
  });

  it("keeps refusing a reviewed command on an SSH worker", async () => {
    const calls = mockApproval("allow-once");
    const { tool, buildExecSpec } = placedTool(undefined);
    await expect(tool.execute("placed-ssh", { command: "echo ok" })).rejects.toThrow(
      "commands on an SSH worker can't request yet",
    );
    expect(buildExecSpec).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

it("asks for approval with the folder a command named by cwd will run in", async () => {
  mockApproval("deny");
  const [definition] = toToolDefinitions([approvalTool({ cwd: process.cwd() })], {
    agentId: "main",
    sessionKey: "agent:main:main",
  });
  await definition?.execute(
    "cwd-approval",
    { command: "echo ok", cwd: tempDir },
    undefined,
    undefined,
    {} as never,
  );
  expect(gatewayParams(requestApproval)[0]).toMatchObject({ cwd: tempDir });
});
