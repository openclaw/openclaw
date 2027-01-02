import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  GatewayProtocolRequestError,
  retainGatewayResponsePayload,
} from "../../packages/gateway-client/src/protocol-request.js";
import { GatewayCredentialsRequiredError } from "../gateway/call-device-auth.js";
import {
  createGatewayTimeoutTransportError,
  createGatewayUnreachableTransportError,
} from "../gateway/transport-error.js";
import {
  formatNodeInvokeFailureFollowup,
  formatNodeInvokeFailureToolResult,
  invokeNodeSystemRun,
} from "./bash-tools.exec-host-node-failure.js";
import {
  analyzeNodeApprovalRequirement,
  dispatchNodeSystemRun,
  prepareNodeSystemRun,
  resolveNodeExecutionTarget,
} from "./bash-tools.exec-host-node-phases.js";
import type { NodeListNode } from "./tools/nodes-utils.js";

const callGatewayToolMock = vi.hoisted(() => vi.fn());

function executableNode(nodeId: string, overrides: Partial<NodeListNode> = {}): NodeListNode {
  return { nodeId, connected: true, commands: ["system.run"], ...overrides };
}

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: callGatewayToolMock,
}));

function gatewayNodeInvokeError(params: {
  code?: string;
  message?: string;
  nodeCommandDispatched?: boolean;
  requestSent?: boolean;
}): Error {
  return Object.assign(new Error(params.message ?? "node invoke failed"), {
    name: "GatewayClientRequestError",
    gatewayCode: "UNAVAILABLE",
    details: {
      nodeError: {
        ...(params.code ? { code: params.code } : {}),
        message: params.message ?? "node invoke failed",
      },
      ...(params.nodeCommandDispatched !== undefined
        ? { nodeCommandDispatched: params.nodeCommandDispatched }
        : {}),
    },
    ...(params.requestSent !== undefined ? { requestSent: params.requestSent } : {}),
  });
}

async function invokeFailure(error: unknown, approvalSource?: string) {
  callGatewayToolMock.mockRejectedValueOnce(error);
  const result = await invokeNodeSystemRun({
    invokeWaitMs: 1_000,
    invoke: { nodeId: "node-1", command: "system.run", params: { approvalSource } },
  });
  if (result.ok) {
    throw new Error("expected node invoke failure");
  }
  return result.failure;
}

describe("invokeNodeSystemRun failure classification", () => {
  function refusal(details: Record<string, unknown>, message = "approval source invalid") {
    const error = new GatewayProtocolRequestError({ code: "INVALID_REQUEST", message, details });
    retainGatewayResponsePayload(error, undefined);
    return error;
  }

  it.each([
    ["NODE_ALLOWLIST_REQUIRED", "Update the node"],
    ["INVALID_APPROVAL_SOURCE", "Update the Gateway"],
  ])("explains %s before dispatch for inline and deferred commands", async (code, recovery) => {
    const failure = await invokeFailure(refusal({ code }), "ask-fallback-allowlist");
    expect(failure).toMatchObject({
      reason: "policy-denied",
      nodeCommandDispatched: false,
      retrySafe: false,
    });
    const params = { failure, nodeId: "node-1", command: "tool --version" };
    const inline = formatNodeInvokeFailureToolResult({ ...params, startedAt: 0, cwd: undefined });
    const deferred = formatNodeInvokeFailureFollowup({ ...params, approvalId: "approval-1" });
    for (const expected of ["denied before execution on node-1", recovery]) {
      expect(inline.content).toMatchObject([
        { type: "text", text: expect.stringContaining(expected) },
      ]);
      expect(deferred).toContain(expected);
    }
  });

  it("keeps other approval and ambiguous dispatch failures uncertain", async () => {
    const code = "INVALID_APPROVAL_SOURCE";
    const restricted = "ask-fallback-allowlist";
    for (const error of [
      refusal({ code, runId: "approval-1" }, "approval record source invalid"),
      refusal({ code }, "other approval error"),
      refusal({ code, nodeCommandDispatched: true }),
      refusal({ code, nodeError: { code: "INVALID_REQUEST" } }),
      new GatewayProtocolRequestError({ code: "INVALID_REQUEST", details: { code } }),
    ]) {
      expect((await invokeFailure(error, restricted)).reason).toBe("outcome-unknown");
    }
    expect((await invokeFailure(refusal({ code }), "ask-fallback")).reason).toBe("outcome-unknown");
  });

  it("returns a permission card without labeling rejected execution as an unknown outcome", async () => {
    const permissionMissing = {
      nodeId: "mac-node",
      command: "system.run",
      capabilities: ["screenRecording"],
      state: "denied",
    };
    const message =
      "PERMISSION_MISSING: Screen Recording required on node mac-node. The user has been shown a Grant card in the chat. Do not retry until the user confirms that access has been granted.";
    const error = Object.assign(new Error(message), {
      details: { nodeError: { code: "PERMISSION_MISSING" }, permissionMissing },
    });
    const failure = await invokeFailure(error);
    const result = formatNodeInvokeFailureToolResult({
      failure,
      nodeId: "mac-node",
      command: "screencapture",
      startedAt: 0,
      cwd: undefined,
      warnings: ["Warning: running synchronously."],
    });
    expect(result.details).toMatchObject({ reason: "permission-missing", permissionMissing });
    expect(result.details).toHaveProperty("warningText", "Warning: running synchronously.");
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining(message) }]);
    expect(result.content).not.toEqual([
      { type: "text", text: expect.stringContaining("may have executed") },
    ]);
  });
  it("classifies only proven pre-dispatch NOT_CONNECTED as retry-safe", async () => {
    await expect(
      invokeFailure(
        gatewayNodeInvokeError({
          code: "NOT_CONNECTED",
          message: "node not connected",
          nodeCommandDispatched: false,
          requestSent: true,
        }),
      ),
    ).resolves.toEqual({
      reason: "not-dispatched",
      retrySafe: true,
      code: "NOT_CONNECTED",
      message: "node not connected",
      nodeCommandDispatched: false,
      requestSent: true,
    });
  });

  it.each([
    ["missing dispatch provenance", gatewayNodeInvokeError({ code: "NOT_CONNECTED" })],
    [
      "client timeout before request bytes crossed send",
      Object.assign(new Error("gateway request timeout for node.invoke"), {
        name: "GatewayClientRequestTimeoutError",
        requestSent: false,
      }),
    ],
    ["malformed failure", { message: 42 }],
  ])("classifies %s as outcome-unknown", async (_name, error) => {
    await expect(invokeFailure(error)).resolves.toMatchObject({
      reason: "outcome-unknown",
      retrySafe: false,
    });
  });
});

describe("node execution target resolution", () => {
  beforeEach(() => {
    callGatewayToolMock.mockReset();
  });

  it("retains the shipped marker transport for nodes without execution-context support", async () => {
    callGatewayToolMock.mockResolvedValueOnce({
      nodes: [
        executableNode("legacy-windows", {
          platform: "win32",
          commands: ["system.run", "system.run.prepare"],
          caps: ["system"],
        }),
      ],
    });
    const target = await resolveNodeExecutionTarget({
      ...createDirectNodeRun().request,
      requestedEnv: { CUSTOM: "unchanged" },
      executionContext: { senderId: "sender-1", subagent: true },
    });
    expect(target.executionContext).toBeUndefined();
    expect(target.argv).toEqual(["cmd.exe", "/d", "/s", "/c", "tool --version"]);
    expect(target.env).toEqual({
      CUSTOM: "unchanged",
      OPENCLAW_CHANNEL_CONTEXT: '{"sender":{"id":"sender-1"}}',
      OPENCLAW_SUBAGENT_EXEC: "1",
    });
  });

  it.each([
    {
      name: "no paired nodes",
      nodes: [],
      error: "requires a paired node (none available). This lasts until the operator pairs",
    },
    {
      name: "no executable nodes",
      nodes: [{ nodeId: "node-1", platform: "linux" }],
      error: /supports system.run/,
    },
    {
      name: "multiple executable nodes despite recency and active flags",
      nodes: [
        executableNode("mac-a", {
          displayName: "Desk Mac",
          platform: "macos",
          caps: ["canvas"],
          connectedAtMs: 1_000,
          active: true,
        }),
        executableNode("mac-b", {
          displayName: "Travel Mac",
          platform: "macos",
          caps: ["canvas"],
          connectedAtMs: 2_000,
        }),
      ],
      error: /multiple.*mac-a.*mac-b/i,
    },
    {
      name: "ambiguous binding before executable filtering",
      boundNode: "build-worker",
      nodes: [
        executableNode("node-shared-exec", {
          displayName: "build-worker",
          clientId: "openclaw-macos",
        }),
        executableNode("node-shared-canvas", {
          displayName: "build-worker",
          clientId: "node-host",
          commands: ["canvas.present"],
        }),
      ],
      error: /ambiguous node/,
    },
  ])("rejects $name", async ({ nodes, error, boundNode }) => {
    callGatewayToolMock.mockResolvedValueOnce({ nodes });
    await expect(
      resolveNodeExecutionTarget({ ...createDirectNodeRun().request, boundNode }),
    ).rejects.toThrow(error);
    expect(callGatewayToolMock.mock.calls.map(([method]) => method)).toEqual(["node.list"]);
  });

  it("honors an explicit executable node among multiple candidates", async () => {
    callGatewayToolMock.mockResolvedValueOnce({
      nodes: [executableNode("node-a"), executableNode("node-b")],
    });

    await expect(
      resolveNodeExecutionTarget({ ...createDirectNodeRun().request, requestedNode: "node-a" }),
    ).resolves.toMatchObject({ nodeId: "node-a" });
  });

  const connectionDetails = { url: "ws://127.0.0.1:18789", urlSource: "test", message: "test" };

  it.each([
    [
      "missing credentials",
      new GatewayCredentialsRequiredError({
        method: "node.list",
        configPath: "/tmp/openclaw.json",
      }),
    ],
    [
      "refused connection",
      createGatewayUnreachableTransportError({
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:18789"), {
          code: "ECONNREFUSED",
        }),
        connectionDetails,
      }),
    ],
    [
      "timeout",
      createGatewayTimeoutTransportError({
        timeoutMs: 10_000,
        connectionDetails,
        requestDispatched: false,
      }),
    ],
  ])("refuses with both next steps when node.list fails on %s", async (_name, error) => {
    callGatewayToolMock.mockRejectedValueOnce(error);
    await expect(
      resolveNodeExecutionTarget({ ...createDirectNodeRun().request, requestedNode: "unknown" }),
    ).rejects.toMatchObject({
      message:
        "exec host=node needs a reachable Gateway to list paired nodes, and this run cannot reach one. Omit node and host to run the command on the configured exec host (this machine unless that host is node), or tell the user to start the Gateway and pair a node.",
    });
  });

  it("passes a reachable Gateway's own node.list error through", async () => {
    const denied = Object.assign(new Error("missing scope: operator.read"), {
      name: "GatewayClientRequestError",
      gatewayCode: "INVALID_REQUEST",
      retryable: false,
    });
    callGatewayToolMock.mockRejectedValueOnce(denied);
    await expect(
      resolveNodeExecutionTarget({ ...createDirectNodeRun().request, requestedNode: "node-a" }),
    ).rejects.toBe(denied);
  });

  it("rethrows the abort when the turn stops during node.list", async () => {
    const controller = new AbortController();
    callGatewayToolMock.mockImplementationOnce(
      (_method, _opts, _params, extra: { signal: AbortSignal }) => {
        const { promise, reject } = Promise.withResolvers<never>();
        extra.signal.addEventListener("abort", () => reject(extra.signal.reason));
        return promise;
      },
    );
    const pending = resolveNodeExecutionTarget(createDirectNodeRun(controller.signal).request);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
  });
});

type DirectNodeRun = Parameters<typeof dispatchNodeSystemRun>[0];

function createDirectNodeRun(signal?: AbortSignal): DirectNodeRun {
  return {
    invoke: {
      nodeId: "node-1",
      command: "system.run",
      params: { command: ["tool", "--version"], rawCommand: "tool --version" },
    },
    request: {
      command: "tool --version",
      workdir: "/tmp/work",
      env: {},
      security: "full",
      ask: "off",
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      ...(signal ? { signal } : {}),
    },
    invokeWaitMs: 35_000,
    target: {
      nodeId: "node-1",
      argv: ["tool", "--version"],
      env: undefined,
      supportsSystemRunPrepare: true,
    },
  };
}

it.each(["darwin", "linux"])(
  "reviews the prepared %s shell argument verbatim",
  async (platform) => {
    const { request, target } = createDirectNodeRun();
    const command = "cat report\u00a0";
    const argv = ["/bin/sh", platform === "darwin" ? "-c" : "-lc", command];
    const commandText = argv.slice(0, 2).join(" ") + ' "' + command + '"';
    const result = await analyzeNodeApprovalRequirement({
      request: { ...request, command },
      target: { ...target, platform, argv },
      prepared: {
        argv,
        rawCommand: commandText,
        cwd: request.workdir,
        agentId: undefined,
        sessionKey: undefined,
        plan: { argv, commandText, cwd: request.workdir ?? null, agentId: null, sessionKey: null },
      },
      hostSecurity: "full",
      hostAsk: "off",
    });
    expect(result.autoReviewArgv).toEqual(["cat", "report\u00a0"]);
  },
);

it.each([
  { args: ["./named.sh"], commandText: '/bin/sh -lc "./named.sh"', allowed: true },
  { args: ["./named.sh\u00a0"], commandText: '/bin/sh -lc "./named.sh\u00a0"', allowed: false },
  { args: ["./named.sh", ""], commandText: '/bin/sh -lc ./named.sh ""', allowed: false },
])(
  "checks the complete prepared invocation $commandText",
  async ({ args, commandText, allowed }) => {
    const { request, target } = createDirectNodeRun();
    const command = "./named.sh";
    const argv = ["/bin/sh", "-lc", ...args];
    callGatewayToolMock.mockResolvedValueOnce({
      file: { version: 1, agents: { main: { allowlist: [{ pattern: "/tmp/work/named.sh" }] } } },
    });
    const result = await analyzeNodeApprovalRequirement({
      request: { ...request, command },
      target: { ...target, platform: "linux", argv: ["/bin/sh", "-lc", command] },
      prepared: {
        argv,
        rawCommand: commandText,
        cwd: request.workdir,
        agentId: "main",
        sessionKey: undefined,
        plan: {
          argv,
          commandText,
          commandPreview: command,
          cwd: request.workdir ?? null,
          agentId: "main",
          sessionKey: null,
        },
      },
      hostSecurity: "allowlist",
      hostAsk: "on-miss",
    });
    expect(result.allowlistSatisfied).toBe(allowed);
  },
);

it.each(["pwsh.exe", "powershell.exe", "bash.exe"])(
  "inspects the prepared Windows %s payload before requesting approval",
  async (shell) => {
    const { request, target } = createDirectNodeRun();
    const direct = shell === "bash.exe";
    const script = "printf 'part*'\nnode -p 278";
    const command = direct ? script : "bash.exe -c '" + script.replaceAll("'", "''") + "'";
    const argv = [shell, direct ? "-c" : "-Command", command];
    const result = await analyzeNodeApprovalRequirement({
      request: { ...request, command, strictInlineEval: true },
      target: { ...target, platform: "win32", argv },
      prepared: {
        argv,
        rawCommand: command,
        cwd: request.workdir,
        agentId: undefined,
        sessionKey: undefined,
        plan: {
          argv,
          commandText: command,
          cwd: request.workdir ?? null,
          agentId: null,
          sessionKey: null,
        },
      },
      hostSecurity: "full",
      hostAsk: "off",
    });
    expect(result.inlineEvalHit?.argv).toEqual(["node", "-p", "278"]);
    expect(result.allowlistSatisfied).toBe(false);
  },
);

describe("direct node run", () => {
  beforeEach(() => {
    callGatewayToolMock.mockReset();
    callGatewayToolMock.mockResolvedValue({
      payload: { success: true, stdout: "ok", stderr: "", exitCode: 0 },
    });
  });

  it.each([
    ["linux", "/srv/reports/", "/srv/reports", true],
    ["linux", "/var/run/lock", "/run/lock", true],
    ["linux", "/var/run/lock/reports/", "/run/lock/reports", true],
    ["linux", "/var/run/lock/reports", "/run/lock/reports-old", false],
    ["linux", "/var/run/../run/lock", "/run/lock", true],
    ["linux", "/var/runtime/reports", "/runtime/reports", false],
    ["darwin", "/var/run/lock", "/run/lock", false],
    ["linux", "./reports/", "/srv/reports", true],
    ["linux", "reports/../reports", "/srv/reports", true],
    ["linux", "reports/../../reports", "/srv/reports", false],
    ["linux", "reports/../daily", "/srv/reports", false],
    ["linux", "reports", "/srv/other-reports", false],
    ["linux", "reports", "reports", false],
    ["linux", "reports", "/srv/../reports", false],
    ["linux", "reports", "C:\\reports", false],
    ["darwin", "q:reports", "/srv/q:reports", true],
    ["darwin", "q:reports", "/srv/reports", false],
    ["win32", "reports/daily", "C:\\work\\reports\\daily", true],
    ["win32", "reports\\old/../daily", "C:\\work\\reports\\daily", true],
    ["win32", "..\\reports", "C:\\work\\reports", false],
    ["win32", "C:reports\\daily", "C:\\work\\reports\\daily", true],
    ["win32", "c:reports/old/../daily", "C:\\work\\reports\\daily", true],
    ["win32", "C:reports", "D:\\reports", false],
    ["win32", "C:reports", "C:reports", false],
    ["win32", "C:reports\\daily", "C:\\work\\other\\daily", false],
    ["win32", "C:..\\reports", "C:\\work\\reports", false],
    ["win32", "\\reports\\daily", "C:\\reports\\daily", true],
    ["win32", "/reports/./daily", "D:\\reports\\daily", true],
    ["win32", "\\reports\\daily", "C:\\work\\reports\\daily", false],
    ["win32", "\\reports\\daily", "\\reports\\daily", false],
    ["win32", "/reports/daily", "\\\\files\\reports\\daily", false],
    ["win32", "/old/../reports", "C:\\reports", true],
    ["win32", "/old/../reports", "C:\\old\\reports", false],
    ["linux", "node://node-1/skills/demo", "/srv/skills/demo", true],
    ["linux", "node://node-2/skills/demo", "/srv/skills/demo", false],
    ["linux", "node://node-1/skills/../demo", "/srv/skills/demo", false],
    ["linux", "node://node-1/skills/demo", "relative", false],
    ["linux", "node://node-1/skills/demo", "/srv/link/../demo", false],
    ["darwin", "/srv/./reports//", "/srv/reports", true],
    ["darwin", "/tmp/reports", "/private/tmp/reports", true],
    ["darwin", "/var/tmp/team/", "/private/var/tmp/team", true],
    ["macos", "/etc/ssh", "/private/etc/ssh", true],
    ["darwin", "/var/tmp/team", "/private/var/tmp/team2", false],
    ["darwin", "/var/tmp/old/../team", "/private/var/tmp/team", true],
    ["darwin", "/tmp/../reports", "/private/reports", false],
    ["darwin", "/tmp-backup/team", "/private/tmp-backup/team", false],
    ["linux", "/tmp/reports", "/private/tmp/reports", false],
    ["win32", "C:/reports/./", "C:\\reports", true],
    ["win32", "\\\\files\\reports\\team\\", "\\\\files\\reports\\team", true],
    ["win32", "//files/reports/./team/", "\\\\files\\reports\\team", true],
    ["win32", "//files/reports", "\\\\files\\reports\\", true],
    ["win32", "//files/reports/team/", "\\\\other\\reports\\team", false],
    ["win32", "//files/reports/team/", "\\\\files\\other\\team", false],
    ["win32", "//files/reports/team/", "\\\\files\\reports\\other", false],
    ["win32", "//files/reports/link/../team", "\\\\files\\reports\\team", true],
    ["win32", "//files/reports/link/../team", "\\\\files\\other\\team", false],
    ["win32", "//files/../team", "\\\\files\\..\\team", false],
    ["win32", "//?/C:/team/", "\\\\?\\C:\\team", false],
    ["win32", "//./pipe/team/", "\\\\.\\pipe\\team", false],
    ["win32", "//files/./team/", "\\\\files\\.\\team", false],
    ["win32", "//files/", "\\files", false],
    ["linux", "/srv/link/../reports", "/srv/reports", true],
    ["linux", "/srv/team/absent/../reports/./daily", "/srv/other/reports/daily", false],
    ["linux", "/srv/link/../reports", "/srv/link/../reports", false],
    ["linux", "/srv/bad\0name/../reports", "/srv/reports", false],
    ["linux", "/srv\\reports/", "/srv/reports", false],
    ["linux", "C:/reports/", "C:\\reports", false],
    ["win32", "C:/reports/", "D:\\reports", false],
    ["win32", "C:\\link\\..\\reports", "C:\\reports", true],
    ["win32", "C:\\link\\..\\reports", "D:\\reports", false],
    ["win32", "/reports/", "/reports", false],
    ["linux", "//host/reports/", "/host/reports", true],
    ["linux", "//srv//reports/./dept", "/srv/reports/dept", true],
    ["linux", "///srv/reports/dept", "/srv/reports/dept", true, "off"],
    ["linux", "//srv/reports/dept", "/other/srv/reports/dept", false],
    ["linux", "//srv/reports/dept", "/srv/reports/dept-old", false],
    ["darwin", "//host/reports/", "/host/reports", false],
    ["unknown", "//host/reports/", "/host/reports", false],
    ["linux", "/srv/jobs/../reports", "/srv/reports", true, "off"],
    ["linux", "/srv/jobs/../reports", "/other/reports", false, "off"],
    ["linux", "/srv/jobs/../reports", "/srv/jobs/../reports", false, "off"],
    ["linux", "/var/run/./lock", "/run/lock", true, "off"],
    ["linux", "/var/run/../run/lock", "/run/lock", true, "off"],
    ["linux", "/var/run/../run/lock", "/run/other/lock", false, "off"],
    ["darwin", "/var/tmp/old/../team", "/private/var/tmp/team", true, "off"],
    ["darwin", "/var/tmp/old/../team", "/private/var/other/team", false, "off"],
    ["win32", "C:/jobs/../reports", "C:\\reports", true, "off"],
    ["win32", "//files/data/old/../team", "\\\\files\\data\\team", true, "off"],
    ["win32", "/jobs/../reports", "C:\\reports", false, "off"],
    ["win32", "C:jobs/../reports", "C:\\reports", false, "off"],
  ] as const)(
    "checks a restrictive legacy %s workdir %s against %s",
    async (platform, workdir, cwd, accepted, ask?: "off") => {
      const { request, target } = createDirectNodeRun();
      callGatewayToolMock.mockResolvedValueOnce({
        payload: {
          plan: { argv: target.argv, commandText: request.command, cwd },
          execPolicy: ask ? { security: "allowlist", ask } : { security: "full", ask: "always" },
        },
      });
      const result = prepareNodeSystemRun({
        request: { ...request, workdir },
        target: { ...target, platform },
      });
      if (accepted) {
        await expect(result).resolves.toMatchObject({ cwd, plan: { cwd } });
      } else {
        await expect(result).rejects.toThrow("invalid system.run.prepare response");
      }
    },
  );

  it.each(["timeout", "malformed response"])("keeps %s outcomes ambiguous", async (kind) => {
    if (kind === "timeout") {
      callGatewayToolMock.mockRejectedValueOnce(
        gatewayNodeInvokeError({
          code: "TIMEOUT",
          nodeCommandDispatched: true,
        }),
      );
    } else {
      callGatewayToolMock.mockResolvedValueOnce({ payload: { stdout: "partial" } });
    }
    const result = await dispatchNodeSystemRun(createDirectNodeRun());
    expect(result.details).toMatchObject({
      status: "failed",
      reason: "outcome-unknown",
      nodeId: "node-1",
    });
    expect(result.content).toEqual([
      expect.objectContaining({
        text: expect.stringContaining(
          "The command may have executed. Do not rerun it automatically.",
        ),
      }),
    ]);
  });

  it("combines stdout, stderr, and the node error", async () => {
    const stdout = "small stdout";
    const stderr = "node stderr";
    const errorText = "node command failed";
    callGatewayToolMock.mockResolvedValueOnce({
      payload: {
        success: false,
        stdout,
        stderr,
        error: errorText,
        exitCode: 1,
      },
    });

    const result = await dispatchNodeSystemRun(createDirectNodeRun());
    const visibleText = result.content[0]?.type === "text" ? result.content[0].text : "";

    const output = `${stdout}\n${stderr}\n${errorText}\n(Command exited with code 1)`;
    expect(visibleText).toBe(`Node: node-1\n${output}`);
    expect(result.details).toMatchObject({
      status: "failed",
      exitCode: 1,
      aggregated: output,
      nodeId: "node-1",
    });
  });

  it("renders a timeout marker and records timedOut in details", async () => {
    callGatewayToolMock.mockResolvedValueOnce({
      payload: { success: false, stdout: "", stderr: "", error: null, timedOut: true },
    });

    const result = await dispatchNodeSystemRun(createDirectNodeRun());
    const visibleText = result.content[0]?.type === "text" ? result.content[0].text : "";

    expect(visibleText).toContain("Command timed out.");
    expect(visibleText).toContain("Node: node-1");
    expect(result.details).toMatchObject({ status: "failed", timedOut: true });
  });

  it("never dispatches a direct node run after cancellation", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled before direct node dispatch");
    controller.abort(reason);

    await expect(dispatchNodeSystemRun(createDirectNodeRun(controller.signal))).rejects.toBe(
      reason,
    );
    expect(callGatewayToolMock).not.toHaveBeenCalled();
  });
});
