import { setImmediate } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished, vi, type Mock } from "vitest";
import type { EventFrame } from "../../packages/gateway-protocol/src/index.js";
import { GatewayClientRequestError } from "../gateway/client.js";
import { LOGIN_APPROVAL_WARNING, LOGIN_STARTUP_WARNING } from "../infra/exec-approvals-core.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { AcpGatewayAgent } from "./translator.js";
import { createPromptScenario, expectSingleCall } from "./translator.scenario.test-support.js";

const SESSION_KEY = "agent:main:main";

function agentEvent(runId: string, stream: string, data: Record<string, unknown>): EventFrame {
  return {
    type: "event",
    event: "agent",
    payload: { runId, sessionKey: SESSION_KEY, stream, data },
  };
}

function approval(runId: string, approvalId = "approval-1", toolCallId?: string): EventFrame {
  return agentEvent(runId, "approval", {
    phase: "requested",
    kind: "exec",
    status: "pending",
    title: "Command approval requested",
    approvalId,
    toolCallId,
    command: "echo event",
    host: "gateway",
  });
}

function rawApproval(id: string, toolCallId?: string): EventFrame {
  const request = { command: "echo raw", host: "gateway", sessionKey: SESSION_KEY, toolCallId };
  return { type: "event", event: "exec.approval.requested", payload: { id, request } };
}

function tool(runId: string, toolCallId: string, name = "exec", command?: string): EventFrame {
  return agentEvent(runId, "tool", {
    phase: "start",
    name,
    toolCallId,
    args: command ? { command } : {},
  });
}

async function createHarness(
  params: {
    sessions?: string[];
    pendingApprovals?: Array<{ id: string; request: { sessionKey: string; runId?: string } }>;
    lookup?: Promise<unknown>;
    lookupErrors?: ReadonlyMap<unknown, Error>;
    allowedDecisions?: string[];
    requestPermission?: Mock;
    resolveApproval?: (params?: Record<string, unknown>) => unknown;
  } = {},
) {
  const requestPermission =
    params.requestPermission ??
    vi.fn(async () => ({ outcome: { outcome: "selected", optionId: "allow-once" } }));
  const sessions = params.sessions ?? ["session-1"];
  const h = createPromptScenario({
    sessions,
    requestPermission,
    send: (sendParams) => ({ status: "started", runId: sendParams?.idempotencyKey }),
    request: (method, requestParams) => {
      if (method === "exec.approval.list") {
        return params.pendingApprovals ?? [];
      }
      if (method === "exec.approval.get") {
        if (params.lookup) {
          return params.lookup;
        }
        const error = params.lookupErrors?.get(requestParams?.id);
        if (error) {
          throw error;
        }
        return {
          commandText: "echo hydrated",
          allowedDecisions: params.allowedDecisions ?? ["allow-once", "allow-always", "deny"],
          host: "gateway",
        };
      }
      return method === "exec.approval.resolve" && params.resolveApproval
        ? params.resolveApproval(requestParams)
        : {};
    },
  });
  const prompts = sessions.map((sessionId) => h.prompt(sessionId));
  await vi.waitFor(() => expect(h.runIds).toHaveLength(sessions.length));
  const cleanup = async () => {
    for (const sessionId of sessions) {
      await h.agent.cancel({ sessionId });
    }
    await Promise.all(prompts);
  };
  onTestFinished(cleanup);
  const resolutions = () =>
    h.request.mock.calls.filter(([method]) => method === "exec.approval.resolve");
  return {
    ...h,
    requestPermission,
    resolutions,
    send: h.agent.handleGatewayEvent.bind(h.agent),
    async expectResolution(id: string, decision = "allow-once", attempts = 1) {
      await vi.waitFor(() => {
        expect(requestPermission).toHaveBeenCalledTimes(1);
        expect(resolutions()).toEqual(
          Array.from({ length: attempts }, () => ["exec.approval.resolve", { id, decision }]),
        );
      });
    },
    runId: expectDefined(h.runIds[0], "first Gateway run id"),
    cleanup,
  };
}

function disconnectedResolution() {
  return vi.fn().mockRejectedValueOnce(new Error("gateway not connected")).mockResolvedValue({});
}

function approvalRelay(agent: AcpGatewayAgent, approvalId: string) {
  const internal = agent as unknown as {
    approvalRelays: Map<string, { pendingDecision?: unknown }>;
  };
  return internal.approvalRelays.get(approvalId);
}

it.each([
  ["explicit deny", { outcome: "selected", optionId: "deny" }],
  ["cancelled", { outcome: "cancelled" }],
  ["unknown option", { outcome: "selected", optionId: "not-a-real-option" }],
  ["client throws", new Error("client closed")],
] as const)("relays %s as deny to Gateway approval resolution", async (_name, outcome) => {
  const requestPermission =
    outcome instanceof Error
      ? vi.fn().mockRejectedValue(outcome)
      : vi.fn().mockResolvedValue({ outcome });
  const h = await createHarness({ requestPermission });
  await h.send(approval(h.runId));
  await h.expectResolution("approval-1", "deny");
});

it.each([
  { choice: "once", decisions: ["allow-once", "deny"] },
  { choice: "repeat", decisions: ["allow-once", "allow-always", "deny"] },
  { choice: "incomplete", decisions: ["allow-once", "deny"] },
])(
  "limits ACP login disclosure and decisions to the $choice offer",
  async ({ choice, decisions }) => {
    const h = await createHarness({
      lookup: Promise.resolve({
        id: "approval-1",
        sessionKey: SESSION_KEY,
        host: "gateway",
        agentId: "main",
        commandText: '/bin/sh -lc "echo  ok"',
        warningText:
          choice === "incomplete" ? "partial" : LOGIN_APPROVAL_WARNING + "\nExtra warning",
        loginOperation: "a".repeat(64),
        cwd: "/work/report dev ",
        scope: {
          kind: "standing-grant",
          automation: "Nightly",
          command: "echo ok",
          expiresInDays: 7,
        },
        expiresAtMs: Date.now() + 60_000,
        allowedDecisions: decisions,
      }),
    });
    await h.send(approval(h.runId));
    await vi.waitFor(() => expect(h.resolutions()).toHaveLength(1));
    const request = h.requestPermission.mock.calls[0]?.[0];
    if (choice !== "incomplete") {
      expect(request.options).toMatchObject(decisions.map((optionId) => ({ optionId })));
      const notice = choice === "repeat" ? LOGIN_APPROVAL_WARNING : LOGIN_STARTUP_WARNING;
      expect(request.toolCall.content[0].content.text).toContain(notice + "\nExtra warning");
      expect(request.toolCall.content[0].content.text).toContain('/bin/sh -lc "echo  ok"');
      expect(request.toolCall.content[0].content.text).toContain('CWD: "/work/report dev "');
      expect(request.toolCall.content[0].content.text).toContain("Nightly");
      expect(request.toolCall.content[0].content.text).toContain("7 days (revocable)");
      expect(h.resolutions()[0]?.[1]).toEqual({
        id: "approval-1",
        decision: "allow-once",
        reviewedOperation: "dynamic-login",
      });
    } else {
      expect(request.options).toMatchObject([{ optionId: "deny" }]);
      expect(request.toolCall.content[0].content.text).toContain("Review the full request");
      await h.expectResolution("approval-1", "deny");
    }
  },
);

it.each(["current", "expired", "changed", "uncertain"])(
  "rechecks %s login decisions on reconnect",
  async (state) => {
    const details = {
      id: "approval-1",
      sessionKey: SESSION_KEY,
      runId: "",
      host: "gateway",
      agentId: "main",
      commandText: "/bin/sh -lc true",
      loginOperation: "a".repeat(64),
      warningText: LOGIN_APPROVAL_WARNING,
      cwd: "/work",
      allowedDecisions: ["allow-once", "deny"],
      expiresAtMs: Date.now() + 60000,
    };
    const resolveApproval = vi
      .fn()
      .mockRejectedValueOnce(new Error(state === "uncertain" ? "timeout" : "gateway not connected"))
      .mockResolvedValue({});
    const h = await createHarness({ lookup: Promise.resolve(details), resolveApproval });
    details.runId = h.runId;
    await h.send(approval(h.runId));
    await vi.waitFor(() => expect(resolveApproval).toHaveBeenCalledTimes(1));
    if (state === "expired") {
      details.expiresAtMs = Date.now() - 1;
    }
    if (state === "changed") {
      details.runId = "replacement";
    }
    h.agent.handleGatewayReconnect();
    await vi.waitFor(() =>
      expect(h.request.mock.calls.some(([method]) => method === "exec.approval.list")).toBe(true),
    );
    expect(h.resolutions()).toEqual(
      Array.from({ length: state === "current" ? 2 : 1 }, () => [
        "exec.approval.resolve",
        { id: details.id, decision: "allow-once", reviewedOperation: "dynamic-login" },
      ]),
    );
    expect(h.requestPermission).toHaveBeenCalledTimes(1);
    if (state !== "current") {
      expect(h.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            content: {
              type: "text",
              text: expect.stringContaining("Could not confirm the login decision"),
            },
          }),
        }),
      );
    }
  },
);

it("relays raw approval requests once before the later agent approval event", async () => {
  const h = await createHarness();
  await h.send(rawApproval("approval-raw"));
  await h.send(approval(h.runId, "approval-raw", "tool-late"));
  await h.expectResolution("approval-raw");
  expectSingleCall(h.requestPermission, {
    sessionId: "session-1",
    toolCall: {
      toolCallId: "exec:approval-raw",
      title: "exec: command: echo hydrated, host: gateway",
      content: [
        {
          type: "content",
          content: { type: "text", text: "Command: echo hydrated\nHost: gateway" },
        },
      ],
      rawInput: { command: "echo hydrated" },
    },
  });
});

it("routes an MCP approval to its ACP turn by run ID despite different tool IDs", async () => {
  const h = await createHarness({ sessions: ["session-1", "session-2"] });
  const secondRun = expectDefined(h.runIds[1], "second Gateway run id");
  await h.send(tool(h.runId, "toolu_first"));
  await h.send(tool(secondRun, "toolu_second"));
  const send = (id: string, runId?: string, sessionKey = SESSION_KEY) =>
    h.send({
      type: "event",
      event: "exec.approval.requested",
      payload: {
        id,
        request: { sessionKey, runId, toolCallId: "mcp-exec", command: "echo actual" },
      },
    });

  await send("no-run");
  await send("stale-run", "finished");
  await send("wrong-session", secondRun, "agent:main:elsewhere");
  expect(h.requestPermission).not.toHaveBeenCalled();
  await send("approval-mcp", secondRun);
  await h.expectResolution("approval-mcp");
  expectSingleCall(h.requestPermission, {
    sessionId: "session-2",
    toolCall: { toolCallId: "mcp-exec" },
  });
});

it("correlates concurrent approvals by a unique execute tool call and fails closed otherwise", async () => {
  const h = await createHarness({
    sessions: ["session-1", "session-2"],
    allowedDecisions: ["allow-once", "deny"],
  });
  const secondRun = expectDefined(h.runIds[1], "second Gateway run id");
  await h.send(approval("other-run"));
  await h.send(rawApproval("approval-without-tool-id"));
  expect(h.requestPermission).not.toHaveBeenCalled();
  expect(h.resolutions()).toHaveLength(0);
  await h.send(tool(secondRun, "tool-second", "exec", "echo second"));
  expect(h.requestPermission).not.toHaveBeenCalled();
  await h.send(rawApproval("approval-shared", "tool-second"));
  await h.expectResolution("approval-shared");
  expectSingleCall(h.requestPermission, {
    sessionId: "session-2",
    toolCall: {
      toolCallId: "tool-second",
      title: "exec: command: echo hydrated, host: gateway",
      rawInput: { command: "echo hydrated" },
    },
  });
  await h.send(rawApproval("approval-mismatch", "tool-missing"));
  for (const runId of h.runIds) {
    await h.send(tool(runId, "tool-duplicate"));
  }
  await h.send(rawApproval("approval-duplicate", "tool-duplicate"));
  await h.send(tool(h.runId, "tool-read", "read"));
  await h.send(rawApproval("approval-read", "tool-read"));
  expect(h.requestPermission).toHaveBeenCalledTimes(1);
  expect(h.resolutions()).toHaveLength(1);
});

it("recovers only the waiting run's missed permission request after reconnect", async () => {
  const request = { sessionKey: SESSION_KEY, runId: "previous-run" };
  const pendingApprovals = [
    { id: "stale", request: { ...request } },
    { id: "unbound", request: { sessionKey: SESSION_KEY } },
    { id: "missed", request },
  ];
  const h = await createHarness({ pendingApprovals });
  h.agent.handleGatewayDisconnect("1006: connection lost");
  request.runId = h.runId;
  h.agent.handleGatewayReconnect();
  await h.expectResolution("missed");
});

it("does not ask the editor about settled approvals from a stale reconnect list", async () => {
  const request = { sessionKey: SESSION_KEY, runId: "" };
  const lookupErrors = new Map([
    [
      "answered",
      new GatewayClientRequestError({
        code: "INVALID_REQUEST",
        message: "unknown or expired approval id",
        details: { reason: "APPROVAL_NOT_FOUND" },
      }),
    ],
    ["expired", new Error("unknown or expired approval id")],
    ["pending", new Error("gateway unavailable")],
  ]);
  const h = await createHarness({
    pendingApprovals: [...lookupErrors.keys()].map((id) => ({ id, request })),
    lookupErrors,
  });
  h.agent.handleGatewayDisconnect("1006: connection lost");
  request.runId = h.runId;
  h.agent.handleGatewayReconnect();
  await h.expectResolution("pending");
});

it.each(["duplicate event", "gateway reconnect"])(
  "retries the recorded decision on %s without re-asking",
  async (trigger) => {
    const permission = createDeferredCore<unknown>();
    const resolveApproval = disconnectedResolution();
    const h = await createHarness({
      resolveApproval,
      requestPermission: vi.fn(() => permission.promise),
    });
    const event = approval(h.runId, "approval-retry");
    await h.send(event);
    await vi.waitFor(() => expect(h.requestPermission).toHaveBeenCalledTimes(1));
    if (trigger === "gateway reconnect") {
      h.agent.handleGatewayDisconnect("1006: connection lost");
    }
    permission.resolve({ outcome: { outcome: "selected", optionId: "allow-once" } });
    await vi.waitFor(() =>
      expect(approvalRelay(h.agent, "approval-retry")?.pendingDecision).toBe("allow-once"),
    );
    expect(resolveApproval).toHaveBeenCalledTimes(1);
    if (trigger === "gateway reconnect") {
      h.agent.handleGatewayReconnect();
    } else {
      await h.send(event);
    }
    await h.expectResolution("approval-retry", "allow-once", 2);
  },
);

it("replaces an undelivered allow with only a denial after cancellation", async () => {
  const resolveApproval = disconnectedResolution().mockRejectedValueOnce(
    new Error("gateway not connected"),
  );
  const h = await createHarness({ resolveApproval });
  const approvalId = "approval-revoked";
  await h.send(approval(h.runId, approvalId));
  await vi.waitFor(() =>
    expect(approvalRelay(h.agent, approvalId)?.pendingDecision).toBe("allow-once"),
  );
  h.agent.handleGatewayDisconnect("1006: connection lost");
  await h.cleanup();
  expect(approvalRelay(h.agent, approvalId)?.pendingDecision).toBe("deny");
  h.agent.handleGatewayReconnect();
  await setImmediate();
  expect(resolveApproval.mock.calls).toEqual([
    [{ id: approvalId, decision: "allow-once" }],
    [{ id: approvalId, decision: "deny" }],
    [{ id: approvalId, decision: "deny" }],
  ]);
  expect(approvalRelay(h.agent, approvalId)).toBeUndefined();
});

it("denies once when approval details arrive after cancellation", async () => {
  const lookup = createDeferredCore<unknown>();
  const h = await createHarness({ lookup: lookup.promise });
  await h.send(approval(h.runId));
  await h.cleanup();
  lookup.resolve({ host: "gateway" });
  await setImmediate();
  expect(h.requestPermission).not.toHaveBeenCalled();
  expect(h.resolutions()).toEqual([
    ["exec.approval.resolve", { id: "approval-1", decision: "deny" }],
  ]);
});

it("cancels the editor request and denies once despite a late permission response", async () => {
  const permission = createDeferredCore<unknown>();
  const h = await createHarness({ requestPermission: vi.fn(() => permission.promise) });
  const requests = vi.spyOn(h.connection, "request");
  await h.send(approval(h.runId));
  await vi.waitFor(() => expect(h.requestPermission).toHaveBeenCalledTimes(1));
  await h.cleanup();
  const cancelled = requests.mock.calls[0]?.[2]?.cancellationSignal?.aborted;
  permission.resolve({ outcome: { outcome: "selected", optionId: "allow-once" } });
  await setImmediate();
  expect(h.resolutions()).toEqual([
    ["exec.approval.resolve", { id: "approval-1", decision: "deny" }],
  ]);
  expect(cancelled).toBe(true);
});

it.each(["delivered", "expired", "already resolved"])(
  "retries an offline cancellation without a run ID and drops it once %s",
  async (outcome) => {
    const permission = createDeferredCore<unknown>();
    const resolveApproval = vi.fn().mockRejectedValueOnce(new Error("gateway not connected"));
    if (outcome !== "delivered") {
      resolveApproval.mockRejectedValueOnce(
        new GatewayClientRequestError({
          code: "INVALID_REQUEST",
          message: "approval unavailable",
          details: {
            reason: outcome === "expired" ? "APPROVAL_NOT_FOUND" : "APPROVAL_ALREADY_RESOLVED",
          },
        }),
      );
    }
    const h = await createHarness({
      requestPermission: vi.fn(() => permission.promise),
      resolveApproval,
    });
    await h.send(rawApproval("offline"));
    await vi.waitFor(() => expect(h.requestPermission).toHaveBeenCalledTimes(1));
    h.agent.handleGatewayDisconnect("1006: connection lost");
    await h.cleanup();
    h.agent.handleGatewayReconnect();
    await setImmediate();
    await h.expectResolution("offline", "deny", 2);
    expect(approvalRelay(h.agent, "offline")).toBeUndefined();
    permission.resolve({ outcome: { outcome: "selected", optionId: "allow-once" } });
    await setImmediate();
    h.agent.handleGatewayReconnect();
    await setImmediate();
    expect(resolveApproval).toHaveBeenCalledTimes(2);
  },
);

it("keeps a cancelled approval away from a replacement prompt during recovery", async () => {
  const permission = createDeferredCore<unknown>();
  const retry = createDeferredCore<unknown>();
  const resolveApproval = vi
    .fn()
    .mockRejectedValueOnce(new Error("gateway not connected"))
    .mockReturnValue(retry.promise);
  const h = await createHarness({
    requestPermission: vi.fn(() => permission.promise),
    resolveApproval,
  });
  const event = rawApproval("old");
  await h.send(event);
  await vi.waitFor(() => expect(h.requestPermission).toHaveBeenCalledTimes(1));
  h.agent.handleGatewayDisconnect("1006: connection lost");
  await h.cleanup();
  permission.resolve({ outcome: { outcome: "selected", optionId: "allow-once" } });
  await setImmediate();
  h.agent.handleGatewayReconnect();
  const next = await h.active();
  await h.send(event);
  retry.resolve({});
  await setImmediate();
  await h.finish(next, { message: { role: "assistant", content: [] } });
  await h.expectResolution("old", "deny", 2);
});
