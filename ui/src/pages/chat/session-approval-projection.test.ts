import { describe, expect, it, onTestFinished, vi } from "vitest";
import { LOGIN_APPROVAL_WARNING } from "../../../../src/infra/exec-approvals-core.ts";
import { resolveApprovalRequest } from "../../app/approval-records.ts";
import { parseApprovalRequestedEvent, type ExecApprovalRequest } from "../../app/exec-approval.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import { createSessionEventState, emitGatewayEvent } from "./chat-state.test-support.ts";
import {
  applySessionApprovalEvent,
  recordSessionApprovalReplay,
  currentInlineSessionApproval,
  currentParticipantSessionApproval,
  projectSessionApprovalReplay as project,
  reconcileSessionApprovalEvent as reconcile,
} from "./session-approval-projection.ts";

const pendingPluginApproval = {
  id: "plugin:approval-1",
  status: "pending" as const,
  presentation: {
    kind: "plugin" as const,
    title: "Run Codex execution on node",
    description: "Allows node account access",
    detail: "Command: pnpm test\nWorking directory: /workspace",
    severity: "critical" as const,
    pluginId: "codex",
    toolName: null,
    agentId: "main",
    allowedDecisions: ["allow-once", "deny"] as const,
  },
  urlPath: "/approve/plugin%3Aapproval-1",
  createdAtMs: 1_000,
  expiresAtMs: 10_000,
};
const host = "agent:main:host";
const sourceSessionKey = "agent:main:cloud-child";
const replay = (sessionKey = host) => ({
  sessionKey,
  updatedAtMs: 2_000,
  approvals: [pendingPluginApproval],
  truncated: false,
});
const event = (sessionKey = host) => ({
  sessionKey,
  phase: "pending" as const,
  updatedAtMs: 2_000,
  approval: pendingPluginApproval,
});
const projected = (sessionKey = host) => ({
  id: "plugin:approval-1",
  request: { sessionKey },
});
const ancestorProjection = {
  ...projected(),
  kind: "plugin",
  pluginTitle: "Run Codex execution on node",
  pluginDetail: pendingPluginApproval.presentation.detail,
  sourceSessionKey,
};

describe("session approval projection", () => {
  it("shows the matching live login directory before accepting the inline decision", async () => {
    const warningText = LOGIN_APPROVAL_WARNING;
    const session: ExecApprovalRequest = {
      id: "login",
      kind: "exec",
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
      request: {
        command: "./report",
        host: "gateway",
        sessionKey: host,
        agentId: "main",
        warningText,
      },
    };
    const { state } = createSessionEventState({
      sessionKey: host,
      chatSessionApprovalQueue: [session],
    });
    const select = (...queue: ExecApprovalRequest[]) =>
      currentInlineSessionApproval(state, "main", queue, (request) => request.sessionKey === host)
        .inlineApproval;
    const dev = { ...session, request: { ...session.request, cwd: "/work/dev", envKeys: ["TZ"] } };
    const prod = { ...session, request: { ...session.request, cwd: "/work/prod" } };
    expect(select(dev)?.request).toMatchObject({ cwd: "/work/dev", envKeys: ["TZ"] });
    const shown = select(prod);
    expect(shown?.request.cwd).toBe("/work/prod");
    const client = {
      request: vi.fn().mockResolvedValue({
        applied: true,
        approval: { id: session.id, status: "allowed", decision: "allow-once" },
      }),
    };
    await expect(
      resolveApprovalRequest(client, dev, "allow-once", shown ?? undefined),
    ).rejects.toThrow("approval changed");
    await expect(
      resolveApprovalRequest(client, prod, "allow-once", shown ?? undefined),
    ).resolves.toBeNull();
    expect(client.request).toHaveBeenCalledExactlyOnceWith("approval.resolve", {
      id: session.id,
      kind: "exec",
      decision: "allow-once",
      reviewedOperation: "dynamic-login",
    });
    expect(select()?.request.cwd).toBeUndefined();
    expect(select({ ...prod, id: "other" })?.request.cwd).toBeUndefined();
    expect(select({ ...prod, createdAtMs: 1 })?.request.cwd).toBeUndefined();
    expect(select({ ...prod, expiresAtMs: 1 })?.request.cwd).toBeUndefined();
    for (const mismatch of [
      { sessionKey: sourceSessionKey },
      { agentId: "other" },
      { warningText: null },
      { command: "pwd" },
      { host: "node" },
    ]) {
      expect(
        select({ ...prod, request: { ...prod.request, ...mismatch } })?.request.cwd,
      ).toBeUndefined();
    }
  });

  it.each([
    { first: "session", source: host },
    { first: "global", source: host },
    { first: "session", source: sourceSessionKey },
  ])("keeps live override names from $source when $first arrives first", ({ first, source }) => {
    const { state } = createSessionEventState({ sessionKey: host, chatSessionApprovalQueue: [] });
    const approval = {
      id: "exec-1",
      urlPath: "/approve/exec-1",
      status: "pending",
      createdAtMs: 1_000,
      expiresAtMs: 10_000,
      presentation: { kind: "exec", commandText: "pwd", allowedDecisions: ["allow-once", "deny"] },
    };
    const live = parseApprovalRequestedEvent("exec.approval.requested", {
      id: approval.id,
      createdAtMs: approval.createdAtMs,
      expiresAtMs: approval.expiresAtMs,
      request: { command: "pwd", sessionKey: source, envKeys: ["TZ"], cwd: "/work" },
    });
    if (!live) {
      throw new Error("Expected a live exec approval");
    }
    const select = (queue: ExecApprovalRequest[]) =>
      currentInlineSessionApproval(state, "main", queue, (request) => request.sessionKey === host)
        .inlineApproval;
    const pending = {
      ...event(),
      ...(source !== host ? { sourceSessionKey: source } : {}),
      approval: { ...approval, canDecide: false },
    };
    if (first === "global") {
      expect(select([live])?.request.envKeys).toEqual(["TZ"]);
    }
    emitGatewayEvent(state, "session.approval", pending);
    if (first === "session") {
      expect(select([{ ...live, id: "other" }])?.request.envKeys).toBeUndefined();
      expect(select([{ ...live, createdAtMs: 999 }])?.request.envKeys).toBeUndefined();
      const unrelated = { ...live, request: { ...live.request, sessionKey: "agent:main:other" } };
      expect(select([unrelated])?.request.envKeys).toBeUndefined();
    }
    expect(select([live])).toMatchObject({ canDecide: false, request: { envKeys: ["TZ"] } });
    expect(select([live])?.request.cwd).toBeUndefined();
    expect(select([])?.request.envKeys).toBeUndefined();
    recordSessionApprovalReplay(state, { ...replay(), approvals: [approval] }, "main");
    emitGatewayEvent(state, "session.approval", {
      ...pending,
      phase: "terminal",
      updatedAtMs: 3_000,
      approval: {
        ...approval,
        status: "denied",
        decision: "deny",
        reason: "user",
        resolvedAtMs: 3_000,
      },
    });
    expect(select([live])).toBeNull();
  });

  it("preserves exact eligibility and turn attribution in events and replay", () => {
    const turnActor = { id: "profile:pat", label: "Pat" };
    const approval = {
      ...pendingPluginApproval,
      canDecide: true,
      turnActor,
      presentation: { kind: "exec", commandText: "pwd", allowedDecisions: ["allow-once", "deny"] },
    };
    for (const canDecide of [true, false]) {
      const current = { ...approval, canDecide };
      const expected = { canDecide, request: { turnActor } };
      expect(project({ ...replay(), approvals: [current] }, host)[0]).toMatchObject(expected);
      expect(reconcile([], { ...event(), approval: current }, host)?.[0]).toMatchObject(expected);
    }
    for (const invalid of [{ canDecide: "true" }, { unexpected: "private" }]) {
      expect(reconcile([], { ...event(), approval: { ...approval, ...invalid } }, host)).toBeNull();
    }
  });

  it("projects only own-turn status, without creating a reviewable approval or retaining private fields", () => {
    const { state, request } = createSessionEventState({
      sessionKey: host,
      chatSessionApprovalQueue: [],
    });
    const changed = vi.fn();
    onTestFinished(chatRunPresentation(state).subscribeNonText(changed));
    const status = {
      phase: "participant",
      sessionKey: host,
      updatedAtMs: 2_000,
      approvalId: "approval-1",
      runId: "run-1",
      participantId: "profile:pat",
      status: "pending",
      expiresAtMs: Date.now() + 60_000,
    };
    const own = () => currentParticipantSessionApproval(state, "main", "profile:pat");
    expect(
      applySessionApprovalEvent(state, { ...status, command: "secret", detail: "secret" }),
    ).toBe(false);
    emitGatewayEvent(state, "session.approval", status);
    expect(changed).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
    expect(own()).toEqual({
      approvalId: "approval-1",
      runId: "run-1",
      participantId: "profile:pat",
      expiresAtMs: status.expiresAtMs,
    });
    expect(state.chatSessionApprovalQueue).toEqual([]);
    expect(currentParticipantSessionApproval(state, "main", "profile:other")).toBeNull();
    expect(currentParticipantSessionApproval(state, "main", null)).toBeNull();
    expect(applySessionApprovalEvent(state, { ...status, sessionKey: "agent:main:other" })).toBe(
      false,
    );
    expect(applySessionApprovalEvent(state, { ...status, status: "terminal" })).toBe(true);
    expect(own()).toBeNull();
    applySessionApprovalEvent(state, { ...status, expiresAtMs: 1 });
    expect(own()).toBeNull();
    applySessionApprovalEvent(state, status);
    chatHistoryRequests(state).subscriptionGeneration++;
    expect(own()).toBeNull();
  });

  it("replays participant status and lets buffered terminal events win on reconnect", () => {
    const { state } = createSessionEventState({ sessionKey: host });
    const status = {
      phase: "participant",
      sessionKey: host,
      updatedAtMs: 2_000,
      approvalId: "own",
      runId: "run",
      participantId: "pat",
      status: "pending",
      expiresAtMs: Date.now() + 60_000,
    };
    const snapshot = { ...replay(), approvals: [], participantApprovals: [status] };
    const own = () => currentParticipantSessionApproval(state, "main", "pat");
    recordSessionApprovalReplay(state, snapshot, "main");
    expect(own()?.approvalId).toBe("own");
    state.connectionEpoch++;
    expect(own()).toBeNull();
    const requests = chatHistoryRequests(state);
    requests.pendingApprovalReplay = {
      generation: requests.subscriptionGeneration,
      events: new Map(),
    };
    applySessionApprovalEvent(state, { ...status, status: "terminal" }, "main");
    recordSessionApprovalReplay(state, snapshot, "main");
    expect(own()).toBeNull();
    requests.pendingApprovalReplay = undefined;
    recordSessionApprovalReplay(state, snapshot, "main");
    expect(own()?.approvalId).toBe("own");
    recordSessionApprovalReplay(state, { ...snapshot, participantApprovals: [] }, "main");
    expect(own()).toBeNull();
  });

  it("projects replay into the subscribed host session", () => {
    const queue = project(
      { ...replay(), approvals: [{ ...pendingPluginApproval, sourceSessionKey }] },
      host,
    );

    expect(queue).toMatchObject([ancestorProjection]);
  });

  it("ignores malformed replay and live events", () => {
    expect(project({ approvals: [{}] }, host)).toEqual([]);
    expect(reconcile([], { sessionKey: host })).toBeNull();
  });

  it("ignores replay for a different session", () => {
    expect(project(replay("agent:main:other"), host)).toEqual([]);
  });

  it("tracks the source session for a live ancestor projection and removes terminal state", () => {
    const pending = reconcile([], { ...event(), sourceSessionKey });

    expect(pending).toMatchObject([ancestorProjection]);
    expect(
      reconcile(pending ?? [], {
        ...event(),
        sourceSessionKey,
        phase: "terminal",
        updatedAtMs: 3_000,
        approval: {
          ...pendingPluginApproval,
          status: "denied",
          decision: "deny",
          reason: "user",
          resolvedAtMs: 3_000,
        },
      }),
    ).toEqual([]);
  });

  it("keeps global overrides only for the agent named by the approval stream", () => {
    const stream = "agent:main:global";
    const { state } = createSessionEventState({ sessionKey: "global" });
    const approval = {
      ...pendingPluginApproval,
      id: "exec-1",
      urlPath: "/approve/exec-1",
      presentation: { kind: "exec", commandText: "pwd", allowedDecisions: ["allow-once", "deny"] },
    };
    state.chatSessionApprovalQueue = project(
      { ...replay(stream), approvals: [{ ...approval, sourceSessionKey: stream }] },
      "global",
      "main",
    );
    const select = (agentId: string) =>
      currentInlineSessionApproval(
        state,
        "main",
        [
          {
            kind: "exec",
            id: approval.id,
            createdAtMs: approval.createdAtMs,
            expiresAtMs: approval.expiresAtMs,
            request: { command: "pwd", sessionKey: "global", agentId, envKeys: ["TZ"] },
          },
        ],
        (request) => request.agentId === "main",
      ).inlineApproval?.request.envKeys;
    expect(select("other")).toBeUndefined();
    expect(select("main")).toEqual(["TZ"]);
  });

  it("projects only the selected agent's qualified global approval stream", () => {
    const stream = "agent:research:global";
    expect(project(replay(stream), "global", "research")).toMatchObject([projected("global")]);
    expect(project(replay(stream), "global", "main")).toEqual([]);
    expect(reconcile([], event(stream), "global", "research")).toMatchObject([projected("global")]);
    expect(reconcile([], event(stream), "global", "main")).toBeNull();
  });
});
