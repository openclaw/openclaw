// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { LOGIN_APPROVAL_WARNING } from "../../../src/infra/exec-approvals-core.ts";
import { createDeferred } from "../../../test/helpers/promise.js";
import { readApprovalOutcome, resolveApprovalRequest } from "./approval-records.ts";
import {
  clearExecApprovalTimers,
  clearResolvedExecApprovalPrompt,
  enqueueExecApprovalPrompt,
  parseApprovalRequestedEvent,
  refreshPendingApprovalQueue,
  type ExecApprovalPromptState,
  type ExecApprovalRequest,
} from "./exec-approval.ts";

const timing = vi.hoisted(() => ({ finish: vi.fn(), cancel: vi.fn() }));
vi.mock("./interaction-timing.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./interaction-timing.ts")>()),
  beginControlUiInteraction: () => timing,
}));

const parseExecApprovalRequested = (payload: unknown) =>
  parseApprovalRequestedEvent("exec.approval.requested", payload);
const parsePluginApprovalRequested = (payload: unknown) =>
  parseApprovalRequestedEvent("plugin.approval.requested", payload);
const parseSystemAgentApprovalRequested = (payload: unknown) =>
  parseApprovalRequestedEvent("openclaw.approval.requested", payload);

type RequestFn = (method: string, params?: unknown) => Promise<unknown>;

function createExecApproval(overrides: Partial<ExecApprovalRequest> = {}): ExecApprovalRequest {
  return {
    id: "approval-1",
    kind: "exec",
    request: { command: "echo hello" },
    createdAtMs: 1000,
    expiresAtMs: Date.now() + 60_000,
    ...overrides,
  };
}

function createPromptState(
  request: RequestFn,
  queue: ExecApprovalRequest[] = [createExecApproval()],
): ExecApprovalPromptState {
  return {
    client: { request },
    execApprovalQueue: queue,
    execApprovalBusy: false,
    execApprovalErrors: new Map(),
  };
}

function createGatewayError(message: string, details?: unknown): Error {
  const err = new Error(message);
  Object.defineProperty(err, "gatewayCode", {
    value: "INVALID_REQUEST",
    enumerable: true,
  });
  Object.defineProperty(err, "details", {
    value: details,
    enumerable: true,
  });
  return err;
}

function decisionRequest() {
  return vi.fn<RequestFn>(async (_method, params) => {
    const { id, decision } = params as { id: string; decision: string };
    return {
      applied: true,
      approval: { id, decision, status: decision === "deny" ? "denied" : "allowed" },
    };
  });
}

it("matches the same login scope from replay and live approval regardless of field order", async () => {
  const request = decisionRequest();
  const scope = {
    kind: "standing-grant" as const,
    command: "./report",
    automation: "Nightly report",
    expiresInDays: 7,
  };
  const shown = createExecApproval({
    request: {
      command: scope.command,
      cwd: "/work",
      host: "gateway",
      warningText: LOGIN_APPROVAL_WARNING,
      scope,
    },
  });
  const live = parseExecApprovalRequested(shown);
  if (!live) {
    throw new Error("Expected a live approval");
  }
  for (const change of [{ automation: "Different job" }, { expiresInDays: 14 }]) {
    const changed = { ...shown, request: { ...shown.request, scope: { ...scope, ...change } } };
    await expect(resolveApprovalRequest({ request }, live, "allow-once", changed)).rejects.toThrow(
      "approval changed",
    );
  }
  await expect(resolveApprovalRequest({ request }, live, "allow-once", shown)).resolves.toBeNull();
  expect(request).toHaveBeenCalledExactlyOnceWith("approval.resolve", {
    id: live.id,
    kind: "exec",
    decision: "allow-once",
  });
});

it("limits login grants to the displayed operation and selected duration", async () => {
  const request = decisionRequest();
  const entry = createExecApproval({
    request: {
      command: "echo ok",
      host: "gateway",
      cwd: "/work",
      warningText: LOGIN_APPROVAL_WARNING,
    },
  });
  await expect(resolveApprovalRequest({ request }, entry, "allow-once")).rejects.toThrow(
    "approval changed",
  );
  const incomplete = { ...entry, request: { ...entry.request, cwd: null } };
  await expect(
    resolveApprovalRequest({ request }, incomplete, "allow-once", incomplete),
  ).rejects.toThrow("approval changed");
  const missing = { ...entry, request: { ...entry.request, host: "node" } };
  await expect(resolveApprovalRequest({ request }, missing, "allow-once", missing)).rejects.toThrow(
    "approval changed",
  );
  const stale = { ...entry, request: { ...entry.request, warningText: "Other warning" } };
  await expect(resolveApprovalRequest({ request }, entry, "allow-once", stale)).rejects.toThrow(
    "approval changed",
  );
  await expect(resolveApprovalRequest({ request }, stale, "allow-always", entry)).rejects.toThrow(
    "approval changed",
  );
  expect(request).not.toHaveBeenCalled();
  await resolveApprovalRequest({ request }, entry, "allow-once", entry);
  expect(request).toHaveBeenCalledWith("approval.resolve", {
    id: entry.id,
    kind: "exec",
    decision: "allow-once",
  });
  await resolveApprovalRequest({ request }, entry, "allow-always", entry);
  expect(request).toHaveBeenLastCalledWith("approval.resolve", {
    id: entry.id,
    kind: "exec",
    decision: "allow-always",
    loginGrant: "startup",
  });
  const terminal = {
    ...entry,
    request: {
      ...entry.request,
      loginInput: "terminal" as const,
      warningText:
        LOGIN_APPROVAL_WARNING +
        "\nThis command runs in a writable terminal. The agent can send input while it runs.",
    },
  };
  const fixed = { ...terminal, request: { ...terminal.request, loginInput: "closed" as const } };
  await expect(resolveApprovalRequest({ request }, terminal, "allow-once", fixed)).rejects.toThrow(
    "approval changed",
  );
  await resolveApprovalRequest({ request }, terminal, "allow-once", terminal);
  expect(request).toHaveBeenLastCalledWith("approval.resolve", {
    id: entry.id,
    kind: "exec",
    decision: "allow-once",
    loginGrant: "terminal",
  });
  request.mockClear();
  await resolveApprovalRequest({ request }, missing, "deny");
  await resolveApprovalRequest({ request }, { ...entry, kind: "plugin" }, "allow-once");
  for (const warning of [
    "Review the whole login operation.",
    "Your shell configuration can change what runs.\n\nThis approval includes commands your shell runs automatically. For example, changing PATH can cause the same command to launch a different executable.\n\nAlways allow saves this exact command and its starting conditions for this agent on this host, even if the underlying code changes.\n\nStartup files and helpers, including files the agent can edit, can change the directory, environment, code, script contents and arguments.",
    LOGIN_APPROVAL_WARNING.split("\n\n")[0],
    LOGIN_APPROVAL_WARNING.slice(0, -1),
    LOGIN_APPROVAL_WARNING + "... ",
  ]) {
    entry.request.warningText = warning;
    await resolveApprovalRequest({ request }, entry, "allow-always", entry);
  }
  entry.request.warningText = LOGIN_APPROVAL_WARNING + "\nOther…[truncated]";
  await expect(resolveApprovalRequest({ request }, entry, "allow-always", entry)).rejects.toThrow(
    "approval changed",
  );
  for (const [, params] of request.mock.calls) {
    expect(params).not.toHaveProperty("loginGrant");
  }
});

describe("parseExecApprovalRequested", () => {
  it("preserves environment key names but ignores values and malformed key lists", () => {
    const payload = {
      id: "env-review",
      createdAtMs: 1000,
      expiresAtMs: 2000,
      request: {
        command: "pwd",
        envKeys: ["NODE_OPTIONS"],
        env: { NODE_OPTIONS: "private-value" },
      },
    };
    const request = parseExecApprovalRequested(payload)?.request;
    expect(request?.envKeys).toEqual(["NODE_OPTIONS"]);
    expect(request).not.toHaveProperty("env");
    for (const envKeys of [undefined, { TOKEN: "private-value" }, [42]]) {
      expect(
        parseExecApprovalRequested({ ...payload, request: { ...payload.request, envKeys } })
          ?.request.envKeys,
      ).toBeUndefined();
    }
  });

  it("keeps bounded turn attribution without treating it as authority", () => {
    const request = { command: "pwd", turnActor: { id: "profile:pat", label: "Pat", secret: "x" } };
    const payload = { id: "exec-1", request, createdAtMs: 1000, expiresAtMs: 2000 };
    expect(parseExecApprovalRequested(payload)?.request.turnActor).toEqual({
      id: "profile:pat",
      label: "Pat",
    });
    expect(
      parseExecApprovalRequested({
        ...payload,
        request: { ...request, turnActor: { label: "Pat" } },
      })?.request.turnActor,
    ).toBeUndefined();
  });

  it("preserves allowed approval decisions", () => {
    const result = parseExecApprovalRequested({
      id: "exec-1",
      request: {
        command: "pwd",
        acceptsNote: true,
        allowedDecisions: ["allow-once", "bad", "deny", "allow-always"],
      },
      createdAtMs: 1000,
      expiresAtMs: 2000,
    });

    expect(result?.request).not.toHaveProperty("acceptsNote");
    expect(result).toMatchObject({
      kind: "exec",
      request: { allowedDecisions: ["allow-once", "deny", "allow-always"] },
    });
  });

  it("preserves the originating engine run id", () => {
    const result = parseExecApprovalRequested({
      id: "exec-1",
      request: { command: "pwd", runId: "engine-run-1" },
      createdAtMs: 1000,
      expiresAtMs: 2000,
    });

    expect(result?.request.runId).toBe("engine-run-1");
  });
});

describe("parsePluginApprovalRequested", () => {
  const validPayload = {
    id: "plugin-1",
    createdAtMs: 1000,
    expiresAtMs: 120_000,
    request: {
      title: "Dangerous command detected",
      description: "chmod 777 script.sh modifies file permissions",
      severity: "high",
      pluginId: "sage",
      agentId: "agent-1",
      sessionKey: "sess-1",
    },
  };

  it("parses a valid payload", () => {
    const result = parsePluginApprovalRequested(validPayload);
    expect(result?.kind).toBe("plugin");
    expect(result?.pluginTitle).toBe("Dangerous command detected");
    expect(result?.pluginDescription).toBe("chmod 777 script.sh modifies file permissions");
    expect(result?.pluginSeverity).toBe("high");
    expect(result?.pluginId).toBe("sage");
    expect(result?.request.command).toBe("Dangerous command detected");
    expect(result?.request.agentId).toBe("agent-1");
    expect(result?.request.sessionKey).toBe("sess-1");
    expect(result?.createdAtMs).toBe(1000);
    expect(result?.expiresAtMs).toBe(120_000);
  });

  it("returns null when title is missing from request", () => {
    const {
      request: { title: _, ...restRequest },
      ...rest
    } = validPayload;
    expect(parsePluginApprovalRequested({ ...rest, request: restRequest })).toBeNull();
  });

  it("returns null when request is missing entirely", () => {
    const { request: _, ...noRequest } = validPayload;
    expect(parsePluginApprovalRequested(noRequest)).toBeNull();
  });

  it("returns null when id is missing", () => {
    const { id: _, ...noId } = validPayload;
    expect(parsePluginApprovalRequested(noId)).toBeNull();
  });

  it("returns null when timestamps are missing", () => {
    const { createdAtMs: _, expiresAtMs: __, ...noTimestamps } = validPayload;
    expect(parsePluginApprovalRequested(noTimestamps)).toBeNull();
  });

  it("returns null for null payload", () => {
    expect(parsePluginApprovalRequested(null)).toBeNull();
  });

  it("returns null for non-object payload", () => {
    expect(parsePluginApprovalRequested("not an object")).toBeNull();
  });

  it("handles missing optional fields gracefully", () => {
    const minimal = {
      id: "plugin-2",
      createdAtMs: 500,
      expiresAtMs: 60_000,
      request: { title: "Alert" },
    };
    const result = parsePluginApprovalRequested(minimal);
    expect(result?.kind).toBe("plugin");
    expect(result?.pluginTitle).toBe("Alert");
    expect(result?.pluginDescription).toBeNull();
    expect(result?.pluginSeverity).toBeNull();
    expect(result?.pluginId).toBeNull();
    expect(result?.request.agentId).toBeNull();
    expect(result?.request.sessionKey).toBeNull();
  });
});

describe("parseSystemAgentApprovalRequested", () => {
  it("keeps the exact proposal and only safe prompt fields", () => {
    const result = parseSystemAgentApprovalRequested({
      id: "system-agent:1",
      createdAtMs: 1000,
      expiresAtMs: 2000,
      request: {
        title: "OpenClaw change",
        description: "Set gateway.port to 19001",
        command: "Set gateway.port to 19001",
        proposalHash: "a".repeat(64),
        agentId: "main",
        sessionKey: "agent:main:main",
        allowedDecisions: ["allow-once", "deny", "allow-always"],
      },
    });

    expect(result).toMatchObject({
      id: "system-agent:1",
      kind: "system-agent",
      pluginTitle: "OpenClaw change",
      pluginDescription: "Set gateway.port to 19001",
      proposalHash: "a".repeat(64),
      request: {
        command: "Set gateway.port to 19001",
        agentId: "main",
        sessionKey: "agent:main:main",
        allowedDecisions: ["allow-once", "deny"],
      },
    });
  });
});

describe("parseExecApprovalRequested command spans", () => {
  it("preserves command text spacing for span offsets", () => {
    const parsed = parseExecApprovalRequested({
      id: "approval-spaces-1",
      request: { command: "  python -c 'print(1)'" },
      createdAtMs: 1,
      expiresAtMs: 2,
    });

    expect(parsed?.request.command).toBe("  python -c 'print(1)'");
  });

  it("rejects whitespace-only command text", () => {
    expect(
      parseExecApprovalRequested({
        id: "approval-blank-1",
        request: { command: "   " },
        createdAtMs: 1,
        expiresAtMs: 2,
      }),
    ).toBeNull();
  });

  it("preserves valid command spans from exec approval events", () => {
    const parsed = parseExecApprovalRequested({
      id: "approval-explain-1",
      request: {
        command: "ls | grep stuff",
        commandSpans: [
          { startIndex: 0, endIndex: 2 },
          { startIndex: 5, endIndex: 9 },
          { startIndex: 10, endIndex: 15 },
          { startIndex: 16, endIndex: 20 },
          { startIndex: -1, endIndex: 2 },
          { startIndex: 8, endIndex: 8 },
        ],
      },
      createdAtMs: 1,
      expiresAtMs: 2,
    });

    expect(parsed?.request.commandSpans).toEqual([
      { startIndex: 0, endIndex: 2 },
      { startIndex: 5, endIndex: 9 },
      { startIndex: 10, endIndex: 15 },
    ]);
  });
});

describe("readApprovalOutcome", () => {
  it.each([
    ["approval already resolved", { reason: "APPROVAL_ALREADY_RESOLVED" }, true],
    ["unknown or expired approval id", undefined, true],
    ["approval not found", { reason: "APPROVAL_NOT_FOUND" }, true],
    ["gateway unavailable", undefined, false],
  ])("reports %j as gone=%s", async (message, details, expected) => {
    const error = createGatewayError(message, details);
    const request = vi.fn(async () => {
      throw error;
    });
    const outcome = readApprovalOutcome({ request }, "approval-1", 1_000);
    await (expected
      ? expect(outcome).resolves.toEqual({ status: "gone" })
      : expect(outcome).rejects.toBe(error));
  });
});

describe("approval queue ordering and countdown timer", () => {
  it("keeps newly received approvals oldest-first", () => {
    vi.useFakeTimers();
    try {
      const state = createPromptState(
        vi.fn<RequestFn>(async () => ({})),
        [],
      );
      enqueueExecApprovalPrompt(
        state,
        createExecApproval({ id: "approval-newer", createdAtMs: 2_000 }),
      );
      enqueueExecApprovalPrompt(
        state,
        createExecApproval({ id: "approval-oldest", createdAtMs: 1_000 }),
      );

      expect(state.execApprovalQueue.map((entry) => entry.id)).toEqual([
        "approval-oldest",
        "approval-newer",
      ]);
      clearExecApprovalTimers(state);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not change approval errors when another request arrives", () => {
    vi.useFakeTimers();
    try {
      const state = createPromptState(
        vi.fn<RequestFn>(async () => ({})),
        [],
      );
      enqueueExecApprovalPrompt(
        state,
        createExecApproval({ id: "approval-a", createdAtMs: 1_000 }),
      );
      state.execApprovalErrors.set("approval-a", "Approval failed: Error: gateway unavailable");

      enqueueExecApprovalPrompt(
        state,
        createExecApproval({ id: "approval-b", createdAtMs: 2_000 }),
      );
      expect(state.execApprovalErrors.get("approval-a")).toBe(
        "Approval failed: Error: gateway unavailable",
      );
      clearExecApprovalTimers(state);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not publish shared countdown ticks", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T00:00:00.000Z"));
    try {
      const state = createPromptState(
        vi.fn<RequestFn>(async () => ({})),
        [],
      );
      state.execApprovalExpiryTimers = new Map();
      state.execApprovalChanged = vi.fn();
      enqueueExecApprovalPrompt(state, createExecApproval({ expiresAtMs: Date.now() + 60_000 }));

      vi.advanceTimersByTime(1_000);
      expect(state.execApprovalChanged).not.toHaveBeenCalled();

      clearExecApprovalTimers(state);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

it.each([
  ["approval.get", "decided"],
  ["approval.get", "gone"],
  ["approval.get", "toString"],
  ["approval.get", undefined],
  ["approval.resolve", "decided"],
  ["approval.resolve", "pending"],
])("rejects an answer to %s with the status %s", async (method, status) => {
  const approval = createExecApproval();
  const { client } = createPromptState(async () => ({
    applied: true,
    approval: { id: approval.id, status, decision: "allow-once" },
  }));
  await expect(
    method === "approval.get"
      ? readApprovalOutcome(client!, approval.id, 1_000)
      : resolveApprovalRequest(client!, approval, "allow-once"),
  ).rejects.toThrow("invalid approval record");
});

it("does not time an invalid decision answer as a success", async () => {
  timing.finish.mockClear();
  const { client } = createPromptState(async () => ({ applied: true }));
  await expect(resolveApprovalRequest(client!, createExecApproval(), "allow-once")).rejects.toThrow(
    "invalid approval record",
  );
  expect(timing.finish).not.toHaveBeenCalledWith("ok");
});

describe("refreshPendingApprovalQueue", () => {
  it("sorts refreshed approvals oldest-first", async () => {
    const request = vi.fn<RequestFn>(async (method) => {
      if (method === "exec.approval.list") {
        return [
          createExecApproval({ id: "approval-newer", createdAtMs: 2_000 }),
          createExecApproval({ id: "approval-oldest", createdAtMs: 1_000 }),
        ];
      }
      return [];
    });
    const state = createPromptState(request, []);

    await refreshPendingApprovalQueue(state);

    expect(state.execApprovalQueue.map((entry) => entry.id)).toEqual([
      "approval-oldest",
      "approval-newer",
    ]);
    clearExecApprovalTimers(state);
  });

  it("keeps approvals received while a refresh is in flight", async () => {
    const { promise: execApprovalList, resolve: resolveExecList } = createDeferred<unknown[]>();
    const request = vi.fn<RequestFn>(async (method) => {
      if (method === "exec.approval.list") {
        return execApprovalList;
      }
      if (method === "plugin.approval.list") {
        return [];
      }
      return {};
    });
    const state = createPromptState(request, []);

    const refreshPromise = refreshPendingApprovalQueue(state);
    enqueueExecApprovalPrompt(
      state,
      createExecApproval({ id: "approval-arrived-during-refresh", createdAtMs: 2000 }),
    );
    resolveExecList([]);
    await refreshPromise;

    expect(state.execApprovalQueue.map((entry) => entry.id)).toEqual([
      "approval-arrived-during-refresh",
    ]);
    clearResolvedExecApprovalPrompt(state, "approval-arrived-during-refresh");
  });

  it("does not requeue approvals resolved while a refresh is in flight", async () => {
    const { promise: execApprovalList, resolve: resolveExecList } = createDeferred<unknown[]>();
    const request = vi.fn<RequestFn>(async (method) => {
      if (method === "exec.approval.list") {
        return execApprovalList;
      }
      if (method === "plugin.approval.list") {
        return [];
      }
      return {};
    });
    const resolvingApproval = createExecApproval({ id: "approval-resolving" });
    const state = createPromptState(request, [resolvingApproval]);

    const refreshPromise = refreshPendingApprovalQueue(state);
    clearResolvedExecApprovalPrompt(state, "approval-resolving");
    resolveExecList([resolvingApproval]);
    await refreshPromise;

    expect(state.execApprovalQueue).toEqual([]);
  });

  it("does not requeue new approvals resolved before refresh completes", async () => {
    const { promise: execApprovalList, resolve: resolveExecList } = createDeferred<unknown[]>();
    const { promise: pluginApprovalList, resolve: resolvePluginList } = createDeferred<unknown[]>();
    const request = vi.fn<RequestFn>(async (method) => {
      if (method === "exec.approval.list") {
        return execApprovalList;
      }
      if (method === "plugin.approval.list") {
        return pluginApprovalList;
      }
      return {};
    });
    const state = createPromptState(request, []);
    const transientApproval = createExecApproval({ id: "approval-transient" });

    const refreshPromise = refreshPendingApprovalQueue(state);
    enqueueExecApprovalPrompt(state, transientApproval);
    resolveExecList([transientApproval]);
    clearResolvedExecApprovalPrompt(state, "approval-transient");
    resolvePluginList([]);
    await refreshPromise;

    expect(state.execApprovalQueue).toEqual([]);
  });

  it("clears an expired approval's error without disturbing the queue", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T00:00:00.000Z"));
    try {
      const activeExpiresAtMs = Date.now() + 1_000;
      const queuedExpiresAtMs = Date.now() + 60_000;
      const request = vi.fn<RequestFn>(async (method) => {
        if (method === "exec.approval.list") {
          return [
            {
              id: "approval-active-expiring",
              request: { command: "pnpm check:changed" },
              createdAtMs: Date.now(),
              expiresAtMs: activeExpiresAtMs,
            },
            {
              id: "approval-queued",
              request: { command: "pnpm test" },
              createdAtMs: Date.now() + 1,
              expiresAtMs: queuedExpiresAtMs,
            },
          ];
        }
        if (method === "plugin.approval.list") {
          return [];
        }
        return {};
      });
      const state = createPromptState(request, []);

      await refreshPendingApprovalQueue(state);
      state.execApprovalErrors.set(
        "approval-active-expiring",
        "Approval failed: Error: gateway unavailable",
      );

      vi.advanceTimersByTime(1_500);

      expect(state.execApprovalQueue.map((entry) => entry.id)).toEqual(["approval-queued"]);
      expect(state.execApprovalErrors.has("approval-active-expiring")).toBe(false);
      clearExecApprovalTimers(state);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not requeue expired approvals returned by refresh lists", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T00:00:00.000Z"));
    try {
      const request = vi.fn<RequestFn>(async (method) => {
        if (method === "exec.approval.list") {
          return [
            {
              id: "approval-expired-1",
              request: { command: "pnpm check:changed" },
              createdAtMs: Date.now() - 2_000,
              expiresAtMs: Date.now() - 1_000,
            },
          ];
        }
        if (method === "plugin.approval.list") {
          return [];
        }
        return {};
      });
      const state = createPromptState(request, []);

      await refreshPendingApprovalQueue(state);

      expect(state.execApprovalQueue).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
