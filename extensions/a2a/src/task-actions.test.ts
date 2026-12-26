import { jsonResult, readStringParam } from "openclaw/plugin-sdk/channel-actions";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import * as fetchRuntime from "openclaw/plugin-sdk/fetch-runtime";
import { mockPinnedHostnameResolution } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { a2aChannelPlugin } from "./channel.js";
import { describeMessageTool } from "./message-actions.js";
import { clearA2aTaskReadReceipts, handleA2aTaskAction as handleRead } from "./task-actions.js";
import type { A2aCoreConfig } from "./types.js";

// Exercise the actual channel adapter for receipt fixtures; the host suite exercises
// message-tool delivery and policy hooks before reaching this adapter.
async function handleA2aTaskAction(ctx: ChannelMessageActionContext) {
  if (ctx.action !== "send") {
    return handleRead(ctx);
  }
  const send = a2aChannelPlugin.message?.send?.text;
  if (!send) {
    throw new Error("A2A text adapter unavailable");
  }
  const source =
    ctx.agentId && ctx.sessionKey && ctx.sessionId
      ? {
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
          sessionId: ctx.sessionId,
          sessionLifecycleRevision: ctx.sessionLifecycleRevision,
        }
      : undefined;
  const result = await send({
    cfg: ctx.cfg,
    accountId: ctx.accountId,
    to: readStringParam(ctx.params, "to", { required: true }),
    text: readStringParam(ctx.params, "message", { required: true, trim: false }),
    messageActionSource: source,
    assertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff,
  });
  return jsonResult({ ok: true, messageId: result.messageId, ...result.meta });
}

function requestBodyText(body: unknown): string {
  if (typeof body !== "string") {
    throw new Error("expected the request body to be a JSON string");
  }
  return body;
}

type FixturePart = { text: string; kind?: "text" } | { data: unknown; kind?: "data" };

type FixtureTask = {
  id: string;
  contextId: string;
  status: { state: string; message?: { parts: FixturePart[] } };
  artifacts: { parts: FixturePart[] }[];
};

function fixture() {
  mockPinnedHostnameResolution();
  const cfg: A2aCoreConfig = {
    channels: {
      a2a: {
        enabled: true,
        peers: {
          alpha: {
            token: "fixture-inbound-alpha",
            outboundToken: "fixture-outbound-alpha",
            url: "https://peer.example.test/a2a/v1",
          },
          beta: {
            token: "fixture-inbound-beta",
            outboundToken: "fixture-outbound-beta",
            url: "https://other.example.test/a2a/v1",
          },
        },
      },
    },
  };
  const context: ChannelMessageActionContext = {
    cfg,
    channel: "a2a",
    action: "send",
    params: { to: "alpha", message: "Synthetic task" },
    agentId: "main",
    sessionKey: "agent:main:telegram:group:fixture",
    sessionId: "incarnation-1",
    sessionLifecycleRevision: "first",
    accountId: "default",
    conversationReadOrigin: "delegated",
  };
  let current = true;
  const assertCurrent = vi.fn(() => {
    if (!current) {
      throw new Error("fixture authority revoked");
    }
  });
  vi.spyOn(fetchRuntime, "captureChannelReadAuthority").mockReturnValue(assertCurrent);
  const tasks = new Map<string, FixtureTask>();
  const methods: string[] = [];
  const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
    const rpc = JSON.parse(requestBodyText(init?.body)) as {
      id: string;
      method: string;
      params: { message?: { contextId: string }; id?: string };
    };
    methods.push(rpc.method);
    if (rpc.method === "SendMessage") {
      const task: FixtureTask = {
        id: `task-${tasks.size + 1}`,
        contextId: rpc.params.message!.contextId,
        status: { state: "TASK_STATE_WORKING" },
        artifacts: [],
      };
      tasks.set(task.id, task);
      return reply(rpc.id, { task });
    }
    return reply(rpc.id, tasks.get(rpc.params.id!));
  });
  const cardFetch = vi.fn<typeof fetch>().mockImplementation(async () =>
    Response.json({
      supportedInterfaces: [
        {
          url: "https://peer.example.test/a2a/v1",
          protocolBinding: "JSONRPC",
          protocolVersion: "1.0",
        },
      ],
    }),
  );
  vi.spyOn(globalThis, "fetch").mockImplementation((url, init) =>
    init?.method === "GET" ? cardFetch(url, init) : fetchMock(url, init),
  );
  const read = (messageId = "task-1", overrides: Partial<ChannelMessageActionContext> = {}) =>
    handleA2aTaskAction({
      ...context,
      ...overrides,
      action: "read",
      params: { to: "alpha", messageId, ...overrides.params },
    });
  return {
    cfg,
    context,
    tasks,
    methods,
    fetchMock,
    cardFetch,
    assertCurrent,
    read,
    revoke: () => {
      current = false;
    },
  };
}

function reply(id: string, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  clearA2aTaskReadReceipts();
  vi.restoreAllMocks();
});

describe("A2A source-bound task reads", () => {
  it("discovers send/read only with an enabled outbound peer", () => {
    const f = fixture();
    expect(describeMessageTool({ cfg: f.cfg }).actions).toEqual(["send", "read"]);
    expect(describeMessageTool({ cfg: f.cfg, accountId: "other" }).actions).toEqual([]);
    expect(describeMessageTool({ cfg: { channels: { a2a: { enabled: false } } } }).actions).toEqual(
      [],
    );
    expect(
      describeMessageTool({
        cfg: { channels: { a2a: { peers: { alpha: { token: "fixture" } } } } },
      }).actions,
    ).toEqual([]);
  });

  it("preserves a legacy send without granting reads when the RPC correlation is missing", async () => {
    const f = fixture();
    f.fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            result: { task: { id: "uncorrelated-task", contextId: "uncorrelated-context" } },
          }),
        ),
    );
    expect((await handleA2aTaskAction(f.context)).details).toMatchObject({
      messageId: "uncorrelated-task",
      readAvailable: false,
    });
    f.fetchMock.mockClear();
    f.cardFetch.mockClear();
    await expect(f.read("uncorrelated-task")).rejects.toThrow("SendMessage receipt");
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
  });

  it("invalidates a prior delegated receipt when a legacy send reuses its task ID", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockResolvedValueOnce(Response.json({ result: { task: { id: "task-1" } } }));
    const accepted = await handleA2aTaskAction(f.context);
    expect(accepted.details).toMatchObject({ messageId: "task-1", readAvailable: false });
    f.fetchMock.mockClear();
    f.cardFetch.mockClear();
    await expect(f.read()).rejects.toThrow("SendMessage receipt");
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
  });

  it.each(["mismatched", "contradictory"] as const)(
    "revokes a reused task ID from a rejected %s response before read I/O",
    async (kind) => {
      const f = fixture();
      await handleA2aTaskAction(f.context);
      f.fetchMock.mockImplementationOnce(async (_url, init) => {
        const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string };
        return Response.json({
          jsonrpc: "2.0",
          id: kind === "mismatched" ? "other-request" : rpc.id,
          result: { task: { id: "task-1", contextId: "ctx-oc-alpha" } },
          ...(kind === "contradictory"
            ? { error: { code: -32601, message: "Method not found" } }
            : {}),
        });
      });
      await expect(handleA2aTaskAction({ ...f.context, sessionId: "other" })).rejects.toThrow();
      f.fetchMock.mockClear();
      f.cardFetch.mockClear();
      await expect(f.read()).rejects.toThrow("SendMessage receipt");
      expect(f.fetchMock).not.toHaveBeenCalled();
      expect(f.cardFetch).not.toHaveBeenCalled();
    },
  );

  it("reports an accepted task without carrying forward read access on invalid context", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockImplementationOnce(async (_url, init) => {
      const { id } = JSON.parse(requestBodyText(init?.body)) as { id: string };
      return reply(id, { task: { id: "task-1", contextId: 42 } });
    });
    const accepted = await handleA2aTaskAction(f.context);
    expect(accepted.details).toMatchObject({ messageId: "task-1", readAvailable: false });
    expect(accepted.details).not.toHaveProperty("contextId");
    f.fetchMock.mockClear();
    f.cardFetch.mockClear();
    await expect(f.read()).rejects.toThrow("SendMessage receipt");
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
  });

  it("preserves message whitespace and the exact task ID", async () => {
    const f = fixture();
    const message = "  code\n    indented\n  ";
    f.fetchMock.mockImplementationOnce(async (_url, init) => {
      const rpc = JSON.parse(requestBodyText(init?.body)) as {
        id: string;
        params: { message: { parts: { text: string }[] } };
      };
      expect(rpc.params.message.parts[0]?.text).toBe(message);
      return reply(rpc.id, { task: { id: " task-1 ", contextId: "ctx-oc-alpha" } });
    });
    expect(
      (await handleA2aTaskAction({ ...f.context, params: { to: "alpha", message } })).details,
    ).toMatchObject({ ok: true, messageId: " task-1 ", readAvailable: true });
    f.fetchMock.mockImplementationOnce(async (_url, init) => {
      const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string; params: { id: string } };
      expect(rpc.params.id).toBe(" task-1 ");
      return reply(rpc.id, {
        id: " task-1 ",
        contextId: "ctx-oc-alpha",
        status: { state: "working" },
      });
    });
    expect((await f.read(" task-1 ")).details).toMatchObject({ taskId: " task-1 " });
  });

  it.each(["", " ", "unknown", "  UNKNOWN ", "skipped", "suppressed"])(
    "keeps the exact peer task ID %j separate from the accepted delivery ID",
    async (taskId) => {
      const f = fixture();
      f.fetchMock.mockImplementationOnce(async (_url, init) => {
        const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string };
        return reply(rpc.id, { task: { id: taskId, contextId: "ctx-oc-alpha" } });
      });
      const sent = await handleA2aTaskAction(f.context);
      expect(sent.details).toMatchObject({
        ok: true,
        messageId: expect.any(String),
        taskId,
        readAvailable: taskId.length > 0,
      });
      expect((sent.details as { messageId: string }).messageId).not.toBe(taskId);
      if (!taskId) {
        return;
      }
      f.fetchMock.mockImplementationOnce(async (_url, init) => {
        const rpc = JSON.parse(requestBodyText(init?.body)) as {
          id: string;
          params: { id: string };
        };
        expect(rpc.params.id).toBe(taskId);
        return reply(rpc.id, {
          id: taskId,
          contextId: "ctx-oc-alpha",
          status: { state: "working" },
        });
      });
      expect((await f.read(taskId)).details).toMatchObject({ taskId });
    },
  );

  it("does not retry an uncorrelated method-not-found send", async () => {
    const f = fixture();
    f.fetchMock.mockResolvedValueOnce(
      Response.json({ jsonrpc: "2.0", error: { code: -32601, message: "Method not found" } }),
    );
    await expect(handleA2aTaskAction(f.context)).rejects.toThrow("Method not found");
    expect(f.fetchMock).toHaveBeenCalledOnce();
  });

  it("reads a long task repeatedly without starting work or treating timeout as cancellation", async () => {
    const f = fixture();
    expect((await handleA2aTaskAction(f.context)).details).toMatchObject({
      messageId: "task-1",
      readAvailable: true,
    });
    for (let index = 0; index < 7; index += 1) {
      expect((await f.read()).details).toMatchObject({
        taskId: "task-1",
        state: "working",
        terminal: false,
      });
    }
    f.fetchMock.mockRejectedValueOnce(new DOMException("synthetic read timeout", "TimeoutError"));
    await expect(f.read()).rejects.toThrow(
      /synthetic read timeout.*Retry reading the same task ID; do not resend/,
    );
    const task = f.tasks.get("task-1")!;
    task.status.state = "TASK_STATE_COMPLETED";
    task.artifacts = [{ parts: [{ text: "Synthetic late answer" }] }];
    expect((await f.read()).details).toMatchObject({
      taskId: task.id,
      contextId: task.contextId,
      terminal: true,
      state: "completed",
      text: "Synthetic late answer",
    });
    expect(f.methods).toEqual(["SendMessage", ...Array<string>(8).fill("GetTask")]);
  });

  it("isolates parallel task results within the existing peer conversation", async () => {
    const f = fixture();
    await Promise.all([handleA2aTaskAction(f.context), handleA2aTaskAction(f.context)]);
    expect(f.tasks.get("task-1")!.contextId).toBe(f.tasks.get("task-2")!.contextId);
    for (const task of f.tasks.values()) {
      task.status.state = "completed";
      task.artifacts = [{ parts: [{ text: task.id }] }];
    }
    const [second, first] = await Promise.all([f.read("task-2"), f.read("task-1")]);
    expect(second.details).toMatchObject({ taskId: "task-2", text: "task-2" });
    expect(first.details).toMatchObject({ taskId: "task-1", text: "task-1" });
  });

  it.each([
    { sessionKey: "agent:main:telegram:group:other" },
    { sessionId: "reset-incarnation" },
    { sessionLifecycleRevision: "after-reset" },
    { sessionLifecycleRevision: undefined },
    { agentId: "tech-docs" },
    { params: { to: "beta" } },
    { accountId: "other" },
  ])("denies a task ID outside the originating runtime scope: %j", async (overrides) => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear();
    f.cardFetch.mockClear();
    await expect(f.read("task-1", overrides)).rejects.toThrow();
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
  });

  it("does not accept caller-authored identity or a task ID as read authority", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear();
    f.cardFetch.mockClear();
    await expect(
      f.read("task-1", {
        sessionId: "different",
        params: {
          sessionId: f.context.sessionId,
          sessionKey: f.context.sessionKey,
          agentId: f.context.agentId,
          conversationReadOrigin: "direct-operator",
        },
      }),
    ).rejects.toThrow("exact agent/session");
    vi.mocked(fetchRuntime.captureChannelReadAuthority).mockReturnValue(undefined);
    await expect(f.read()).rejects.toThrow("exact agent/session");
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
  });

  it("invalidates receipts after restart/expiry or endpoint and credential changes", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear();
    f.cardFetch.mockClear();
    const peer = f.cfg.channels!.a2a!.peers!.alpha!;
    const token = peer.outboundToken;
    peer.outboundToken = "rotated-fixture";
    await expect(f.read()).rejects.toThrow("exact agent/session");
    peer.outboundToken = token;
    const endpoint = peer.url;
    peer.url = "https://changed.example.test/a2a/v1";
    await expect(f.read()).rejects.toThrow("exact agent/session");
    peer.url = endpoint;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 24 * 60 * 60 * 1000);
    await expect(f.read()).rejects.toThrow("exact agent/session");
    clearA2aTaskReadReceipts();
    await expect(f.read()).rejects.toThrow("do not resend");
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
  });

  it("retries only the legacy GetTask method with the same request binding", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear().mockImplementationOnce(async (_url, init) => {
      const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string; method: string };
      expect(rpc.method).toBe("GetTask");
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code: -32601, message: "Method not found" },
        }),
      );
    });
    await f.read();
    expect(f.fetchMock).toHaveBeenCalledTimes(2);
    const requests = f.fetchMock.mock.calls.map(
      ([, init]) =>
        JSON.parse(requestBodyText(init?.body)) as { method: string; params: unknown; id: string },
    );
    expect(requests.map((request) => request.method)).toEqual(["GetTask", "tasks/get"]);
    expect(requests[0]!.id).toBe(requests[1]!.id);
    expect(requests[0]!.params).toEqual({ id: "task-1", historyLength: 0 });
    expect(requests[1]!.params).toEqual(requests[0]!.params);
  });

  it.each([-32001, -32602])(
    "requires reconciliation for a rejected task read (%i)",
    async (code) => {
      const f = fixture();
      await handleA2aTaskAction(f.context);
      f.fetchMock.mockClear().mockImplementationOnce(async (_url, init) => {
        const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string; method: string };
        expect(rpc.method).toBe("GetTask");
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code, message: "private peer detail" },
        });
      });
      const error = await f.read().catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      if (code === -32001) {
        expect(message).toMatch(/task is unavailable/i);
      }
      expect(message).toContain(`JSON-RPC error ${code}`);
      expect(message).toMatch(/operator to reconcile.*do not resend/i);
      expect(message).not.toMatch(/retry|private peer detail/i);
      expect(f.fetchMock).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      name: "structured",
      message: "private peer detail",
      data: { reason: "rate_limited", secret: "private-data" },
    },
    { name: "released receiver", message: "Peer is rate limited", data: undefined },
  ])("keeps a $name throttled read retryable without resending", async ({ message, data }) => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear().mockImplementationOnce(async (_url, init) => {
      const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string; params: { id: string } };
      expect(rpc.params.id).toBe("task-1");
      return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message, data } });
    });
    const error = await f.read().catch((failure: unknown) => failure);
    expect(String(error)).toMatch(
      /rate limited.*limit to clear.*Retry reading the same task ID.*do not resend/i,
    );
    expect(String(error)).not.toMatch(/private peer detail|private-data/);
    expect(f.fetchMock).toHaveBeenCalledOnce();
    expect((await f.read()).details).toMatchObject({ taskId: "task-1" });
    expect(f.fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    { code: -32000, message: "other failure", data: { reason: "other", secret: "private-data" } },
    { code: -32000, message: "Peer is rate limited", data: { reason: "other" } },
    { code: -32602, message: "other failure", data: { reason: "rate_limited" } },
  ])("does not classify unrelated RPC errors as throttling", async ({ code, message, data }) => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear().mockImplementationOnce(async (_url, init) => {
      const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string };
      return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code, message, data } });
    });
    const error = await f.read().catch((failure: unknown) => failure);
    expect(String(error)).toMatch(/operator to reconcile.*do not resend/i);
    expect(String(error)).not.toMatch(/Retry reading|private-data|other failure/);
    expect(f.fetchMock).toHaveBeenCalledOnce();
  });

  it("does not trust a throttling marker without a correlated response", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear().mockResolvedValueOnce(
      Response.json({
        jsonrpc: "2.0",
        id: "another-request",
        error: { code: -32000, message: "private peer detail", data: { reason: "rate_limited" } },
      }),
    );
    const error = await f.read().catch((failure: unknown) => failure);
    expect(String(error)).toMatch(/uncorrelated.*operator to reconcile/i);
    expect(String(error)).not.toMatch(/Retry reading|private peer detail/);
    expect(f.fetchMock).toHaveBeenCalledOnce();
  });

  it.each([403, 503])(
    "reserves read retry guidance for transient HTTP failures (%i)",
    async (status) => {
      const f = fixture();
      await handleA2aTaskAction(f.context);
      f.fetchMock
        .mockClear()
        .mockResolvedValueOnce(new Response("private peer detail", { status }));
      const error = await f.read().catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain(`HTTP ${status}`);
      expect(message).toContain("do not resend");
      expect(message).not.toContain("private peer detail");
      expect(message.includes("Retry reading the same task ID")).toBe(status === 503);
      expect(f.fetchMock).toHaveBeenCalledOnce();
    },
  );

  it.each(["rpc-id", "task-id", "context-id", "invalid-state"])(
    "rejects mismatched %s without exposing task content",
    async (kind) => {
      const f = fixture();
      await handleA2aTaskAction(f.context);
      f.fetchMock.mockImplementationOnce(async (_url, init) => {
        const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string };
        const task = structuredClone(f.tasks.get("task-1")!);
        if (kind === "task-id") {
          task.id = "other-task";
        }
        if (kind === "context-id") {
          task.contextId = "other-context";
        }
        if (kind === "invalid-state") {
          // A malformed state (not a string) is still rejected; a conforming but
          // unenumerated state is normalized instead, covered separately.
          (task.status as { state?: unknown }).state = 42;
        }
        return reply(kind === "rpc-id" ? "other-request" : rpc.id, task);
      });
      await expect(f.read()).rejects.toThrow(/uncorrelated|mismatched/);
    },
  );

  it("projects only text parts from task artifacts and status messages", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    const task = f.tasks.get("task-1")!;
    const structured = { data: { internal: "not part of the answer" } };
    task.artifacts = [
      { parts: [structured, { text: "first" }] },
      {
        parts: [
          { kind: "data", data: [1, 2] },
          { kind: "text", text: "second" },
        ],
      },
    ];
    task.status.message = { parts: [{ text: "working" }, structured] };
    expect((await f.read()).details).toMatchObject({
      text: "first\nsecond",
      statusText: "working",
    });

    task.artifacts = [{ parts: [structured] }];
    task.status.message = { parts: [structured] };
    expect((await f.read()).details).toMatchObject({ text: "", statusText: "" });
  });

  it("returns bounded text/status, not arbitrary task history or metadata", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.tasks.get("task-1")!.artifacts = [{ parts: [{ text: "😀".repeat(25_000) }] }];
    f.tasks.get("task-1")!.status = {
      state: "TASK_STATE_INPUT_REQUIRED",
      message: { parts: [{ text: "Synthetic clarification?" }] },
    };
    const result = await f.read();
    expect(result.details).toMatchObject({
      state: "input_required",
      inputRequired: true,
      terminal: false,
      statusText: "Synthetic clarification?",
    });
    const data = result.details as { text: string };
    expect(Buffer.byteLength(data.text)).toBeLessThanOrEqual(64 * 1024);
    expect(data.text).toContain("[message truncated");
    f.tasks.get("task-1")!.artifacts = [{ parts: [{ text: "x".repeat(1024 * 1024) }] }];
    await expect(f.read()).rejects.toThrow("exceeds 1048576 bytes");
  });

  it.each(["matching", "wrong task", "wrong context", "transport error", "stop", "replacement"])(
    "admits a pending read once across receipt expiry (%s)",
    async (outcome) => {
      const f = fixture();
      await handleA2aTaskAction(f.context);
      const task = f.tasks.get("task-1")!;
      const started = createDeferred();
      const response = createDeferred<Response>();
      f.fetchMock.mockClear().mockImplementationOnce(async () => {
        started.resolve(undefined);
        return await response.promise;
      });
      const read = f.read();
      await started.promise;
      const rpc = JSON.parse(requestBodyText(f.fetchMock.mock.calls[0]![1]?.body)) as {
        id: string;
      };
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 60 * 60 * 1000 + 1);
      // A second request prunes the expired entry while the first is still in flight.
      await expect(f.read()).rejects.toThrow("SendMessage receipt");
      expect(f.fetchMock).toHaveBeenCalledOnce();
      if (outcome === "stop") {
        clearA2aTaskReadReceipts();
      } else if (outcome === "replacement") {
        f.tasks.clear();
        await handleA2aTaskAction(f.context);
      }
      if (outcome === "transport error") {
        response.reject(new Error("fixture peer unavailable"));
        await expect(read).rejects.toThrow("fixture peer unavailable");
      } else {
        response.resolve(
          reply(rpc.id, {
            ...task,
            ...(outcome === "wrong task" ? { id: "other" } : {}),
            ...(outcome === "wrong context" ? { contextId: "other" } : {}),
          }),
        );
        if (outcome === "matching") {
          expect((await read).details).toMatchObject({ taskId: task.id, state: "working" });
        } else if (outcome === "stop" || outcome === "replacement") {
          await expect(read).rejects.toThrow("replaced or the channel stopped");
        } else {
          await expect(read).rejects.toThrow("mismatched task/context");
        }
      }
      if (outcome !== "replacement") {
        await expect(f.read()).rejects.toThrow("SendMessage receipt");
        expect(f.fetchMock).toHaveBeenCalledOnce();
      }
    },
  );

  it("rechecks live authority before compatibility retry and before publishing a response", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear().mockImplementationOnce(async (_url, init) => {
      const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string };
      f.revoke();
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code: -32601, message: "Method not found" },
        }),
      );
    });
    await expect(f.read()).rejects.toThrow("authority revoked");
    expect(f.fetchMock).toHaveBeenCalledOnce();
  });

  it("does not publish a result after an awaited request loses its authority", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    const started = createDeferred();
    const response = createDeferred<Response>();
    f.fetchMock.mockImplementationOnce(async () => {
      started.resolve(undefined);
      return await response.promise;
    });
    const read = f.read();
    await started.promise;
    f.revoke();
    const rpc = JSON.parse(requestBodyText(f.fetchMock.mock.calls.at(-1)![1]?.body)) as {
      id: string;
    };
    response.resolve(reply(rpc.id, f.tasks.get("task-1")));
    await expect(read).rejects.toThrow("authority revoked");
  });

  it("preserves an accepted send without reviving a receipt after channel shutdown", async () => {
    const f = fixture();
    const started = createDeferred();
    const release = createDeferred();
    const original = f.fetchMock.getMockImplementation()!;
    f.fetchMock.mockImplementationOnce(async (...args) => {
      started.resolve(undefined);
      await release.promise;
      return await original(...args);
    });
    const send = handleA2aTaskAction(f.context);
    await started.promise;
    clearA2aTaskReadReceipts();
    release.resolve(undefined);
    expect((await send).details).toMatchObject({ messageId: "task-1", readAvailable: false });
    await expect(f.read()).rejects.toThrow("do not resend");
    expect(f.methods).toEqual(["SendMessage"]);
  });

  it("revokes an earlier receipt when the peer reassigns the task ID to another source", async () => {
    const f = fixture();
    expect((await handleA2aTaskAction(f.context)).details).toMatchObject({
      messageId: "task-1",
      readAvailable: true,
    });
    // The peer restarts and returns the same task ID for a different originating
    // session; every send to a peer shares one remote context, so the stale receipt
    // must not survive the reassignment.
    f.tasks.clear();
    const other = {
      agentId: "yougile",
      sessionKey: "agent:yougile:webchat:fixture",
      sessionId: "incarnation-2",
    };
    expect((await handleA2aTaskAction({ ...f.context, ...other })).details).toMatchObject({
      messageId: "task-1",
      readAvailable: false,
    });
    f.fetchMock.mockClear();
    f.cardFetch.mockClear();
    await expect(f.read()).rejects.toThrow("SendMessage receipt");
    await expect(
      handleA2aTaskAction({
        ...f.context,
        ...other,
        action: "read",
        params: { to: "alpha", messageId: "task-1" },
      }),
    ).rejects.toThrow("SendMessage receipt");
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
    expect(f.methods).toEqual(["SendMessage", "SendMessage"]);
  });

  it("lets an expired receipt be replaced instead of blocking the next send", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      expect((await handleA2aTaskAction(f.context)).details).toMatchObject({ readAvailable: true });
      vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 1);
      f.tasks.clear();
      const other = {
        agentId: "yougile",
        sessionKey: "agent:yougile:webchat:fixture",
        sessionId: "incarnation-3",
      };
      expect((await handleA2aTaskAction({ ...f.context, ...other })).details).toMatchObject({
        messageId: "task-1",
        readAvailable: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["too long", "c".repeat(4096)],
    ["past the boundary", "c".repeat(513)],
    ["control character", "ctx\npeer"],
    ["empty", ""],
  ])(
    "omits a %s peer context from send metadata and grants no read",
    async (_reason, contextId) => {
      const f = fixture();
      f.fetchMock.mockImplementationOnce(async (_url, init) => {
        const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string };
        return reply(rpc.id, {
          task: {
            id: "task-big",
            contextId,
            status: { state: "TASK_STATE_WORKING" },
            artifacts: [],
          },
        });
      });
      const sent = await handleA2aTaskAction(f.context);
      expect(sent.details).toMatchObject({
        ok: true,
        messageId: "task-big",
        taskId: "task-big",
        readAvailable: false,
      });
      expect(sent.details).not.toHaveProperty("contextId");
      expect(JSON.stringify(sent)).not.toContain("contextId");
      await expect(f.read("task-big")).rejects.toThrow("SendMessage receipt");
    },
  );

  it("revokes an earlier receipt when a receipt-less send reports the same task ID", async () => {
    const f = fixture();
    expect((await handleA2aTaskAction(f.context)).details).toMatchObject({
      messageId: "task-1",
      readAvailable: true,
    });
    // The peer restarts and reports the same task ID for a send that carries no session
    // identity at all (a CLI send or the direct channel-adapter surface), so no
    // replacement receipt can be minted. Every send to a peer shares one remote context,
    // so the stale receipt must not survive; the read must fail before provider I/O.
    f.tasks.clear();
    const receiptless = { ...f.context } as ChannelMessageActionContext & {
      agentId?: undefined;
      sessionKey?: undefined;
      sessionId?: undefined;
    };
    delete receiptless.agentId;
    delete receiptless.sessionKey;
    delete receiptless.sessionId;
    expect((await handleA2aTaskAction(receiptless)).details).toMatchObject({
      messageId: "task-1",
      readAvailable: false,
    });
    f.fetchMock.mockClear();
    f.cardFetch.mockClear();
    await expect(f.read()).rejects.toThrow("SendMessage receipt");
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
  });

  it("revokes an earlier receipt when the replacement send cannot store its peer context", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.tasks.clear();
    f.fetchMock.mockImplementationOnce(async (_url, init) => {
      const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string };
      return reply(rpc.id, { task: { id: "task-1", contextId: "c".repeat(4096) } });
    });
    const other = {
      agentId: "yougile",
      sessionKey: "agent:yougile:webchat:fixture",
      sessionId: "incarnation-4",
    };
    expect((await handleA2aTaskAction({ ...f.context, ...other })).details).toMatchObject({
      messageId: "task-1",
      readAvailable: false,
    });
    f.fetchMock.mockClear();
    f.cardFetch.mockClear();
    await expect(f.read()).rejects.toThrow("SendMessage receipt");
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
  });

  it("normalizes a conforming unknown state as nonterminal instead of rejecting the task", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockImplementationOnce(async (_url, init) => {
      const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string };
      return reply(rpc.id, {
        id: "task-1",
        contextId: "ctx-oc-alpha",
        status: { state: "TASK_STATE_UNSPECIFIED" },
        artifacts: [],
      });
    });
    expect((await f.read()).details).toMatchObject({
      taskId: "task-1",
      state: "unspecified",
      terminal: false,
    });
  });
});
