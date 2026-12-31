import { jsonResult, readStringParam } from "openclaw/plugin-sdk/channel-actions";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import * as fetchRuntime from "openclaw/plugin-sdk/fetch-runtime";
import { hasOutboundReplyContent, type ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import { mockPinnedHostnameResolution } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { a2aChannelPlugin } from "./channel.js";
import { a2aMessageActions, describeMessageTool } from "./message-actions.js";
import { handleA2aTaskAction as handleRead } from "./task-actions.js";
import {
  a2aPeerScope,
  currentReceiptGeneration,
  endSessionTasks,
  issueTaskReadId,
  prepareTaskSend,
  startTaskReceipts,
  stopTaskReceipts,
} from "./task-receipts.js";
import type { A2aCoreConfig } from "./types.js";

const readIds = new Map<string, string>();

async function handleA2aTaskAction(ctx: ChannelMessageActionContext) {
  if (ctx.action !== "send") {
    return handleRead(ctx);
  }
  const to = readStringParam(ctx.params, "to", { required: true });
  const text = readStringParam(ctx.params, "message", { required: true, trim: false });
  const payload = await a2aMessageActions.prepareSendPayload!({ ctx, to, payload: { text } });
  return jsonResult(await deliver(ctx, payload ?? { text }));
}

async function deliver(ctx: ChannelMessageActionContext, payload: ReplyPayload) {
  const { cfg, accountId } = ctx;
  const to = readStringParam(ctx.params, "to", { required: true });
  const { messageId, ...sent } = await a2aChannelPlugin.message!.send!.text!({
    cfg,
    accountId,
    to,
    text: payload.text ?? "",
    sessionKey: ctx.sessionKey ?? undefined,
    assertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff,
  });
  const meta = "meta" in sent ? (sent.meta as { taskId?: string; readId?: string }) : {};
  await a2aChannelPlugin.outbound!.afterDeliverPayload!({
    cfg,
    target: { channel: "a2a", to },
    payload,
    results: [{ channel: "a2a", messageId: messageId!, meta }],
  });
  if (meta.taskId && meta.readId) {
    readIds.set(meta.taskId, meta.readId);
  }
  return { ok: true, messageId, readAvailable: "readId" in meta, ...meta };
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
  vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
  const read = (messageId = "task-1", overrides: Partial<ChannelMessageActionContext> = {}) =>
    handleA2aTaskAction({
      ...context,
      ...overrides,
      action: "read",
      params: { to: "alpha", messageId: readIds.get(messageId) ?? messageId, ...overrides.params },
    });
  return {
    cfg,
    context,
    tasks,
    methods,
    fetchMock,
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

beforeEach(() => {
  readIds.clear();
  startTaskReceipts();
});

afterEach(() => {
  stopTaskReceipts();
  vi.restoreAllMocks();
});

describe("A2A task reads", () => {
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
    await expect(f.read("uncorrelated-task")).rejects.toThrow("requires the readId");
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it("invalidates a prior delegated receipt when a legacy send reuses its task ID", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockResolvedValueOnce(Response.json({ result: { task: { id: "task-1" } } }));
    const accepted = await handleA2aTaskAction(f.context);
    expect(accepted.details).toMatchObject({ messageId: "task-1", readAvailable: false });
    f.fetchMock.mockClear();
    await expect(f.read()).rejects.toThrow("requires the readId");
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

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
    await expect(f.read()).rejects.toThrow("requires the readId");
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it("settles a send without a read ID when the peer's task ID is too long to keep", async () => {
    const f = fixture();
    const taskId = "t".repeat(513);
    f.fetchMock.mockImplementationOnce(async (_url, init) => {
      const { id } = JSON.parse(requestBodyText(init?.body)) as { id: string };
      return reply(id, { task: { id: taskId, contextId: "ctx-oc-alpha" } });
    });
    const sent = await handleA2aTaskAction(f.context);
    expect(sent.details).toMatchObject({ ok: true, messageId: taskId, readAvailable: false });
  });

  it("reads a task whose peer IDs are not ASCII", async () => {
    const f = fixture();
    const task = { id: "tâche-é", contextId: "контекст 1" };
    f.fetchMock.mockImplementationOnce(async (_url, init) => {
      const { id } = JSON.parse(requestBodyText(init?.body)) as { id: string };
      return reply(id, { task });
    });
    const sent = await handleA2aTaskAction(f.context);
    expect(sent.details).toMatchObject({ messageId: task.id, readAvailable: true });
    f.fetchMock.mockImplementationOnce(async (_url, init) => {
      const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string; params: unknown };
      expect(rpc.params).toEqual({ id: task.id, historyLength: 0 });
      return reply(rpc.id, { ...task, status: { state: "TASK_STATE_COMPLETED" } });
    });
    expect((await f.read(task.id)).details).toMatchObject({ state: "completed" });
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
      /synthetic read timeout.*Retry the same read; do not resend/,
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
    { agentId: "tech-docs" },
    { sessionKey: "agent:main:webchat:other", sessionId: "incarnation-2" },
    { sessionId: undefined },
    { params: { to: "beta" } },
    { accountId: "other" },
  ])("denies a read ID to another agent, session, peer or account: %j", async (overrides) => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear();
    await expect(f.read("task-1", overrides)).rejects.toThrow();
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["main", "agent:main:main"],
    ["global", "agent:main:telegram:direct:fixture"],
    ["agent:main:cron:job", "agent:main:cron:job:run:1"],
  ])(
    "reads its own task when the send has session key %s and the read has %s",
    async (sendKey, readKey) => {
      const f = fixture();
      const sent = await handleA2aTaskAction({ ...f.context, sessionKey: sendKey });
      expect(sent.details).toMatchObject({ ok: true, readAvailable: true });
      expect((await f.read("task-1", { sessionKey: readKey })).details).toMatchObject({
        taskId: "task-1",
      });
    },
  );

  it.each(["before", "during"])(
    "ends the read IDs of tasks sent %s a reset that keeps the session ID",
    async (order) => {
      const f = fixture();
      if (order === "during") {
        const answer = f.fetchMock.getMockImplementation()!;
        f.fetchMock.mockImplementationOnce(async (...request) => {
          endSessionTasks("incarnation-1");
          return await answer(...request);
        });
      }
      await handleA2aTaskAction(f.context);
      endSessionTasks("incarnation-1");
      f.fetchMock.mockClear();
      await expect(f.read()).rejects.toThrow("requires the readId");
      await handleA2aTaskAction(f.context);
      expect((await f.read("task-2")).details).toMatchObject({ taskId: "task-2" });
      await expect(f.read()).rejects.toThrow("requires the readId");
    },
  );

  it("gives a read ID to one delivery of a prepared send only", async () => {
    const f = fixture();
    const text = "Synthetic task";
    const prepare = (payload: object, ctx = f.context) =>
      a2aMessageActions.prepareSendPayload!({ ctx, to: "alpha", payload: { text, ...payload } });
    expect(await prepare({}, { ...f.context, dryRun: true })).toBeUndefined();
    const prepared = (await prepare({}))!;
    const readAvailable = async (payload: object) => {
      f.tasks.clear();
      return (await deliver(f.context, payload)).readAvailable;
    };
    expect(await readAvailable({ text })).toBe(false);
    expect(await readAvailable({ text, channelData: { a2a: { sendId: "guessed" } } })).toBe(false);
    expect(await readAvailable(prepared)).toBe(true);
    expect(await readAvailable(prepared)).toBe(false);
    const captioned = (await prepare({ mediaUrl: "file:///report.pdf" }))!;
    expect(await readAvailable(captioned)).toBe(true);
  });

  it("keeps read IDs and prepared sends when 500 other sessions prepare sends that fail", async () => {
    const f = fixture();
    const failOtherSends = () => {
      for (let index = 0; index <= 500; index += 1) {
        prepareTaskSend({ agentId: "main", sessionId: `other-${index}` });
      }
    };
    const answer = f.fetchMock.getMockImplementation()!;
    f.fetchMock.mockImplementationOnce(async (...request) => {
      failOtherSends();
      return await answer(...request);
    });
    await handleA2aTaskAction(f.context);
    failOtherSends();
    expect((await f.read()).details).toMatchObject({ taskId: "task-1" });
  });

  it("drops the oldest of 500 read IDs only for a send that gets one", async () => {
    const f = fixture();
    for (let index = 0; index < 500; index += 1) {
      await handleA2aTaskAction(f.context);
    }
    const operator = { ...f.context, gatewayClientScopes: ["operator.write"] };
    expect((await handleA2aTaskAction(operator)).details).toMatchObject({ readAvailable: false });
    expect((await f.read()).details).toMatchObject({ taskId: "task-1" });
    expect((await handleA2aTaskAction(f.context)).details).toMatchObject({ readAvailable: true });
    await expect(f.read()).rejects.toThrow("requires the readId");
    expect((await f.read("task-2")).details).toMatchObject({ taskId: "task-2" });
  });

  it.each([
    { gatewayClientScopes: ["operator.write"] },
    { gatewayClientScopes: [] },
    { conversationReadOrigin: "direct-operator" as const },
  ])("delivers an operator's send in a session's name without a read ID: %j", async (caller) => {
    const f = fixture();
    const sent = await handleA2aTaskAction({ ...f.context, ...caller });
    expect(sent.details).toEqual({
      ok: true,
      messageId: "task-1",
      readAvailable: false,
      taskId: "task-1",
      contextId: "ctx-oc-alpha",
    });
    expect(f.methods).toEqual(["SendMessage"]);
  });

  it("refuses a read it can't allow while the peer still answers another message", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    const pending = await heldAnswers(f).send("held", "incarnation-6");
    f.methods.length = 0;
    for (const caller of [
      { gatewayClientScopes: ["operator.write"] },
      { conversationReadOrigin: "direct-operator" as const },
      { sessionId: "incarnation-2" },
      { params: { messageId: "guessed" } },
    ]) {
      await expect(f.read("task-1", caller)).rejects.toThrow("requires the readId");
    }
    expect(f.methods).toEqual([]);
    pending.answer({ id: "task-2", contextId: "ctx-oc-alpha" });
    expect((await pending.sent).details).toMatchObject({ readAvailable: true });
    expect((await f.read()).details).toMatchObject({ taskId: "task-1" });
  });

  it("bounds sends that are prepared but never delivered, and expires them", async () => {
    const f = fixture();
    const prepare = async () =>
      (await a2aMessageActions.prepareSendPayload!({
        ctx: f.context,
        to: "alpha",
        payload: { text: "Synthetic task" },
      }))!;
    const readAvailable = async (payload: ReplyPayload) => {
      f.tasks.clear();
      return (await deliver(f.context, payload)).readAvailable;
    };
    const abandoned = await prepare();
    for (let index = 0; index < 5_000; index += 1) {
      prepareTaskSend({ agentId: "main", sessionId: "other" });
    }
    const latest = await prepare();
    expect(await readAvailable(abandoned)).toBe(false);
    expect(await readAvailable(latest)).toBe(true);
    const late = await prepare();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 60 * 60 * 1000);
    expect(await readAvailable(late)).toBe(false);
  });

  it("keeps a presentation on the send, with and without a read ID", async () => {
    const f = fixture();
    const presentation = {
      title: "Weekly orders",
      blocks: [{ type: "table" as const, caption: "Orders", headers: ["Day"], rows: [["Monday"]] }],
    };
    const prepare = (payload: ReplyPayload, ctx = f.context) =>
      a2aMessageActions.prepareSendPayload!({ ctx, to: "alpha", payload });
    const channelData = { a2a: { sendId: expect.any(String) } };
    const described = { text: "Weekly orders", presentation };
    expect(await prepare(described)).toEqual({ ...described, channelData });
    const bare = (await prepare({ presentation }))!;
    expect(bare).toEqual({ presentation, channelData });
    expect(a2aChannelPlugin.outbound!.normalizePayload!({ payload: bare, cfg: f.cfg })).toEqual(
      bare,
    );
    expect(await prepare(described, { ...f.context, sessionId: undefined })).toEqual(described);
  });

  it.each(["headers", "body"])(
    "holds a read until another send's late HTTP 200 %s report its task as reassigned",
    async (late) => {
      const f = fixture();
      await handleA2aTaskAction(f.context);
      const started = createDeferred<void>();
      const answer = createDeferred<void>();
      f.fetchMock.mockImplementationOnce(async (_url, init) => {
        const { id } = JSON.parse(requestBodyText(init?.body)) as { id: string };
        const result = { task: { id: "task-1", contextId: "ctx-oc-alpha" } };
        started.resolve();
        if (late === "headers") {
          await answer.promise;
          return reply(id, result);
        }
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            await answer.promise;
            const text = JSON.stringify({ jsonrpc: "2.0", id, result });
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
          },
        });
        return new Response(body);
      });
      const other = { sessionKey: "agent:main:webchat:other", sessionId: "incarnation-5" };
      const send = handleA2aTaskAction({ ...f.context, ...other });
      await started.promise;
      f.fetchMock.mockClear();
      const read = f.read();
      const refused = expect(read).rejects.toThrow("requires the readId");
      answer.resolve();
      await refused;
      await send;
      expect(f.fetchMock).not.toHaveBeenCalled();
    },
  );

  function heldAnswers(f: ReturnType<typeof fixture>) {
    const answers = new Map<string, ReturnType<typeof createDeferred<object | Error>>>();
    f.fetchMock.mockImplementation(async (_url, init) => {
      const rpc = JSON.parse(requestBodyText(init?.body)) as {
        id: string;
        method: string;
        params: { message: { parts: { text: string }[] } };
      };
      f.methods.push(rpc.method);
      if (rpc.method !== "SendMessage") {
        return reply(rpc.id, { ...reassigned, status: { state: "TASK_STATE_COMPLETED" } });
      }
      const answer = createDeferred<object | Error>();
      answers.set(rpc.params.message.parts[0]!.text, answer);
      const result = await answer.promise;
      return result instanceof Error
        ? new Response(new ReadableStream({ start: (stream) => stream.error(result) }))
        : reply(rpc.id, { task: result });
    });
    const reassigned = { id: "task-1", contextId: "ctx-oc-alpha" };
    const answerTo = (message: string) =>
      vi.waitFor(() => {
        const answer = answers.get(message);
        expect(answer).toBeDefined();
        return answer!;
      });
    return {
      reassigned,
      answerTo,
      send: async (message: string, sessionId: string) => {
        const sent = handleA2aTaskAction({
          ...f.context,
          sessionId,
          params: { to: "alpha", message },
        });
        sent.catch(() => undefined);
        const answer = await answerTo(message);
        return { sent, answer: (result: object | Error) => answer.resolve(result) };
      },
    };
  }

  it("holds a read behind sends that start while it waits", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.methods.length = 0;
    const held = heldAnswers(f);
    const first = await held.send("first", "incarnation-5");
    const refused = expect(f.read()).rejects.toThrow("requires the readId");
    const second = await held.send("second", "incarnation-6");
    first.answer({ id: "task-9", contextId: "ctx-oc-alpha" });
    await first.sent;
    second.answer(held.reassigned);
    await Promise.all([refused, second.sent]);
    expect(f.methods).toEqual(["SendMessage", "SendMessage"]);
  });

  it.each(["another session's answer", "a torn answer", "a reset of the new owner"])(
    "gives no read ID to a delayed answer after %s",
    async (event) => {
      const f = fixture();
      const reset = event === "a reset of the new owner";
      if (!reset) {
        await handleA2aTaskAction(f.context);
      }
      const held = heldAnswers(f);
      const delayed = await held.send("delayed", "incarnation-1");
      const other = await held.send("other", "incarnation-5");
      other.answer(event === "a torn answer" ? new Error("cut") : held.reassigned);
      await other.sent.catch(() => undefined);
      if (reset) {
        endSessionTasks("incarnation-5");
      }
      delayed.answer(held.reassigned);
      expect((await delayed.sent).details).toMatchObject({ ok: true, readAvailable: false });
      const fresh = await held.send("fresh", "incarnation-1");
      fresh.answer(held.reassigned);
      expect((await fresh.sent).details).toMatchObject({ readAvailable: true });
    },
  );

  it("marks only its own send ID as part of plain text", () => {
    const isTextOnly = a2aChannelPlugin.message!.durableFinal!.isTextOnlyChannelData!;
    expect(isTextOnly({ a2a: { sendId: "prepared" } })).toBe(true);
    for (const channelData of [
      { a2a: { sendId: "prepared", card: {} } },
      { a2a: { sendId: "prepared" }, other: {} },
      { a2a: {} },
      { other: { sendId: "prepared" } },
    ]) {
      expect(isTextOnly(channelData)).toBe(false);
    }
  });

  it("changes only the send ID of a payload that has nothing to say", () => {
    const f = fixture();
    const normalize = (payload: ReplyPayload) =>
      a2aChannelPlugin.outbound!.normalizePayload!({ payload, cfg: f.cfg });
    const voice = { mediaUrl: "file:///voice.ogg", text: "Listen", audioAsVoice: true };
    const channelData = { a2a: { sendId: "prepared" } };
    expect(normalize({ ...voice, channelData })).toEqual({ ...voice, channelData });
    expect(normalize({ text: "  ", channelData })).toEqual({ text: "  " });
    const other = { text: "", channelData: { other: {} } };
    expect(normalize(other)).toEqual(other);
  });

  it("replaces the read ID when a peer reports the same task to the same session", async () => {
    const f = fixture();
    const sent = await handleA2aTaskAction(f.context);
    const { readId } = sent.details as { readId: string };
    f.tasks.clear();
    const again = await handleA2aTaskAction(f.context);
    expect(again.details).toMatchObject({ taskId: "task-1", readAvailable: true });
    expect((await f.read()).details).toMatchObject({ taskId: "task-1" });
    await expect(f.read(readId)).rejects.toThrow("requires the readId");
  });

  it("checks the receipt again when a send starts before the read reaches the peer", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    const held = heldAnswers(f);
    f.methods.length = 0;
    let send: Promise<unknown> | undefined;
    f.assertCurrent
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        const request = { cfg: f.cfg, to: "alpha", text: "second" };
        send = Promise.resolve(a2aChannelPlugin.message!.send!.text!(request));
      });
    const refused = expect(f.read()).rejects.toThrow("requires the readId");
    (await held.answerTo("second")).resolve(held.reassigned);
    await Promise.all([refused, send]);
    expect(f.methods).toEqual(["SendMessage"]);
  });

  it.each(["before", "after"])(
    "withholds an answer when the task moves to another session %s the answer arrives",
    async (order) => {
      const f = fixture();
      await handleA2aTaskAction(f.context);
      const asked = createDeferred<void>();
      const answer = createDeferred<void>();
      const accepted = createDeferred<void>();
      let answered = false;
      f.fetchMock.mockImplementation(async (_url, init) => {
        const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string; method: string };
        const task = { id: "task-1", contextId: "ctx-oc-alpha" };
        if (rpc.method === "SendMessage") {
          await accepted.promise;
          return reply(rpc.id, { task });
        }
        asked.resolve();
        await answer.promise;
        answered = true;
        const artifacts = [{ parts: [{ text: "Another session's answer" }] }];
        return reply(rpc.id, { ...task, status: { state: "TASK_STATE_COMPLETED" }, artifacts });
      });
      const read = f.read().then(
        (result) => JSON.stringify(result),
        (error: unknown) => String(error),
      );
      await asked.promise;
      const send = handleA2aTaskAction({ ...f.context, sessionId: "incarnation-2" });
      if (order === "before") {
        accepted.resolve();
        await send;
        answer.resolve();
      } else {
        answer.resolve();
        await vi.waitFor(() => expect(answered).toBe(true));
        accepted.resolve();
      }
      expect(await read).toContain("requires the readId");
      expect(await read).not.toContain("Another session");
      expect((await send).details).toMatchObject({ readAvailable: false });
    },
  );

  it.each(["expires", "is withdrawn"])(
    "does not repeat a read by the older method once its receipt %s",
    async (event) => {
      const f = fixture();
      await handleA2aTaskAction(f.context);
      f.fetchMock.mockClear().mockImplementationOnce(async (_url, init) => {
        const { id } = JSON.parse(requestBodyText(init?.body)) as { id: string };
        if (event === "expires") {
          vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 60 * 60 * 1000);
        } else {
          endSessionTasks("incarnation-1");
        }
        const error = { code: -32601, message: "Method not found" };
        return Response.json({ jsonrpc: "2.0", id, error });
      });
      await expect(f.read()).rejects.toThrow("requires the readId");
      expect(f.fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("keeps earlier read IDs when a send stops before its repeat by the older method", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockImplementationOnce(async (_url, init) => {
      const { id } = JSON.parse(requestBodyText(init?.body)) as { id: string };
      const error = { code: -32601, message: "Method not found" };
      return Response.json({ jsonrpc: "2.0", id, error });
    });
    const handoff = vi.fn(() => {
      if (handoff.mock.calls.length > 1) {
        throw new Error("run ended");
      }
    });
    await expect(
      handleA2aTaskAction({ ...f.context, assertDirectAdapterHandoff: handoff }),
    ).rejects.toThrow("run ended");
    expect((await f.read()).details).toMatchObject({ taskId: "task-1" });
  });

  it("bounds the disputed tasks it remembers while sends overlap", async () => {
    const f = fixture();
    const held = heldAnswers(f);
    const open = await held.send("open", "incarnation-1");
    const { url, outboundToken } = f.cfg.channels!.a2a!.peers!.alpha!;
    const peerScope = a2aPeerScope({
      accountId: "default",
      peerName: "alpha",
      url: url!,
      outboundToken: outboundToken as string,
    });
    for (let index = 0; index <= 1001; index += 1) {
      issueTaskReadId({
        peerScope,
        taskId: `other-task-${index}`,
        contextId: "ctx-oc-alpha",
        generation: currentReceiptGeneration(),
      });
    }
    open.answer(held.reassigned);
    expect((await open.sent).details).toMatchObject({ readAvailable: false });
    const fresh = await held.send("fresh", "incarnation-1");
    fresh.answer(held.reassigned);
    expect((await fresh.sent).details).toMatchObject({ readAvailable: true });
  });

  it.each([
    ["ECONNREFUSED", true],
    ["ECONNRESET", false],
  ])("after a send fails with %s, earlier read IDs work: %s", async (code, readable) => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    const cause = Object.assign(new Error(code), { code });
    f.fetchMock.mockRejectedValueOnce(new TypeError("fetch failed", { cause }));
    await expect(handleA2aTaskAction(f.context)).rejects.toThrow();
    const read = f.read();
    await (readable
      ? expect(read).resolves.toMatchObject({ details: { taskId: "task-1" } })
      : expect(read).rejects.toThrow("requires the readId"));
  });

  it("runs reads beside the read IDs, where no Gateway result can be replayed", () => {
    expect(a2aMessageActions.resolveExecutionMode?.({ action: "read", args: {} }) ?? "local").toBe(
      "local",
    );
  });

  it("leaves nothing to deliver when a hook clears the text of a prepared send", async () => {
    const f = fixture();
    const prepared = (await a2aMessageActions.prepareSendPayload!({
      ctx: f.context,
      to: "alpha",
      payload: { text: "Synthetic task" },
    }))!;
    const normalize = (payload: ReplyPayload) =>
      a2aChannelPlugin.outbound!.normalizePayload!({ payload, cfg: f.cfg });
    expect(normalize(prepared)).toEqual(prepared);
    const cleared = normalize({ ...prepared, text: " \n " })!;
    expect(hasOutboundReplyContent(cleared, { trimText: true })).toBe(false);
  });

  it("accepts neither a task ID nor caller-authored identity as read authority", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    const readId = readIds.get("task-1");
    f.fetchMock.mockClear();
    await expect(f.read("task-1", { params: { messageId: "task-1" } })).rejects.toThrow(
      "requires the readId",
    );
    await expect(
      f.read("task-1", {
        agentId: "other",
        params: { messageId: readId, agentId: "main", conversationReadOrigin: "direct-operator" },
      }),
    ).rejects.toThrow("requires the readId");
    for (const caller of [
      { conversationReadOrigin: "direct-operator" as const },
      { gatewayClientScopes: [] },
      { gatewayClientScopes: ["operator.write"] },
    ]) {
      for (const messageId of ["task-1", readId]) {
        const copied = { ...caller, params: { messageId } };
        await expect(f.read("task-1", copied)).rejects.toThrow("requires the readId");
      }
    }
    vi.mocked(fetchRuntime.captureChannelReadAuthority).mockReturnValue(undefined);
    await expect(f.read()).rejects.toThrow("requires the readId");
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it("invalidates receipts after restart/expiry or endpoint and credential changes", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear();
    const peer = f.cfg.channels!.a2a!.peers!.alpha!;
    const token = peer.outboundToken;
    peer.outboundToken = "rotated-fixture";
    await expect(f.read()).rejects.toThrow("requires the readId");
    peer.outboundToken = token;
    const endpoint = peer.url;
    peer.url = "https://changed.example.test/a2a/v1";
    await expect(f.read()).rejects.toThrow("requires the readId");
    peer.url = endpoint;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 24 * 60 * 60 * 1000);
    await expect(f.read()).rejects.toThrow("requires the readId");
    stopTaskReceipts();
    await expect(f.read()).rejects.toThrow("do not resend");
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [-32601, "Method not found"],
    [-32009, "A2A version 1.0 is not supported"],
  ])("reads by the older method after rejection %i", async (code, message) => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear().mockImplementationOnce(async (_url, init) => {
      const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string; method: string };
      expect(rpc.method).toBe("GetTask");
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code, message },
        }),
      );
    });
    await f.read();
    expect(f.fetchMock).toHaveBeenCalledTimes(2);
    const versions = f.fetchMock.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get("A2A-Version"),
    );
    expect(versions).toEqual(["1.0", null]);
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

  it("keeps a throttled read retryable without resending", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear().mockImplementationOnce(async (_url, init) => {
      const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string; params: { id: string } };
      expect(rpc.params.id).toBe("task-1");
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        error: { code: -32000, message: "Peer is rate limited" },
      });
    });
    const error = await f.read().catch((failure: unknown) => failure);
    expect(String(error)).toMatch(
      /rate limited.*limit to clear.*Retry the same read.*do not resend/i,
    );
    expect(f.fetchMock).toHaveBeenCalledOnce();
    expect((await f.read()).details).toMatchObject({ taskId: "task-1" });
    expect(f.fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    { code: -32000, message: "other failure" },
    { code: -32602, message: "Peer is rate limited" },
  ])("does not classify unrelated RPC errors as throttling", async ({ code, message }) => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear().mockImplementationOnce(async (_url, init) => {
      const rpc = JSON.parse(requestBodyText(init?.body)) as { id: string };
      return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code, message } });
    });
    const error = await f.read().catch((failure: unknown) => failure);
    expect(String(error)).toMatch(/operator to reconcile.*do not resend/i);
    expect(String(error)).not.toMatch(/Retry the same read|other failure/);
    expect(f.fetchMock).toHaveBeenCalledOnce();
  });

  it("does not trust a throttling error without a correlated response", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockClear().mockResolvedValueOnce(
      Response.json({
        jsonrpc: "2.0",
        id: "another-request",
        error: { code: -32000, message: "Peer is rate limited" },
      }),
    );
    const error = await f.read().catch((failure: unknown) => failure);
    expect(String(error)).toMatch(/uncorrelated.*operator to reconcile/i);
    expect(String(error)).not.toMatch(/Retry the same read|rate limited/);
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
      expect(message.includes("Retry the same read")).toBe(status === 503);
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

  it.each(["matching", "wrong task", "wrong context", "transport error"])(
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
      await expect(f.read()).rejects.toThrow("requires the readId");
      expect(f.fetchMock).toHaveBeenCalledOnce();
      expect(
        issueTaskReadId({
          peerScope: "another peer",
          taskId: "unrelated",
          contextId: "unrelated",
          generation: currentReceiptGeneration(),
        }),
      ).toBeDefined();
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
        } else {
          await expect(read).rejects.toThrow("mismatched task/context");
        }
      }
      await expect(f.read()).rejects.toThrow("requires the readId");
      expect(f.fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("checks the caller up to the request and keeps the transport error", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.assertCurrent.mockClear();
    f.fetchMock.mockClear().mockImplementationOnce(async () => {
      f.revoke();
      throw new Error("fixture peer unavailable");
    });

    await expect(f.read()).rejects.toThrow("fixture peer unavailable");
    expect(f.assertCurrent).toHaveBeenCalledTimes(3);

    await expect(f.read()).rejects.toThrow("authority revoked");
    expect(f.fetchMock).toHaveBeenCalledOnce();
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
    stopTaskReceipts();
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
    await expect(f.read()).rejects.toThrow("requires the readId");
    await expect(
      handleA2aTaskAction({
        ...f.context,
        ...other,
        action: "read",
        params: { to: "alpha", messageId: readIds.get("task-1") },
      }),
    ).rejects.toThrow("requires the readId");
    expect(f.fetchMock).not.toHaveBeenCalled();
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
    ["over the byte limit", "é".repeat(257)],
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
      await expect(f.read("task-big")).rejects.toThrow("requires the readId");
    },
  );

  it("revokes an earlier receipt when a receipt-less send reports the same task ID", async () => {
    const f = fixture();
    expect((await handleA2aTaskAction(f.context)).details).toMatchObject({
      messageId: "task-1",
      readAvailable: true,
    });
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
    await expect(f.read()).rejects.toThrow("requires the readId");
    expect(f.fetchMock).not.toHaveBeenCalled();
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
    await expect(f.read()).rejects.toThrow("requires the readId");
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a prior session once a rejected send reports its task as reassigned", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockImplementationOnce(async (_url, init) => {
      const { id } = JSON.parse(requestBodyText(init?.body)) as { id: string };
      return Response.json({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "Peer refused" },
        result: { task: { id: "task-1", contextId: "ctx-oc-alpha" } },
      });
    });
    const other = { sessionKey: "agent:main:webchat:other", sessionId: "incarnation-5" };
    await expect(handleA2aTaskAction({ ...f.context, ...other })).rejects.toThrow("Peer refused");
    f.fetchMock.mockClear();
    await expect(f.read()).rejects.toThrow("requires the readId");
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it("holds a read until an HTTP error's late body reports its task as reassigned", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    let finishBody: (() => void) | undefined;
    f.fetchMock.mockImplementationOnce(async (_url, init) => {
      const { id } = JSON.parse(requestBodyText(init?.body)) as { id: string };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          finishBody = () => {
            const result = { task: { id: "task-1", contextId: "ctx-oc-alpha" } };
            controller.enqueue(
              new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id, result })),
            );
            controller.close();
          };
        },
      });
      return new Response(body, { status: 500 });
    });
    const other = { sessionKey: "agent:main:webchat:other", sessionId: "incarnation-5" };
    await expect(handleA2aTaskAction({ ...f.context, ...other })).rejects.toThrow("HTTP 500");
    f.fetchMock.mockClear();
    const read = f.read();
    finishBody!();
    await expect(read).rejects.toThrow("requires the readId");
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [200, "malformed JSON response"],
    [502, "HTTP 502"],
  ])(
    "keeps the read ID when a proxy's complete HTTP %i page names no task",
    async (status, failure) => {
      const f = fixture();
      await handleA2aTaskAction(f.context);
      f.fetchMock.mockResolvedValueOnce(new Response("<html>Bad gateway</html>", { status }));
      await expect(handleA2aTaskAction(f.context)).rejects.toThrow(failure);
      expect((await f.read()).details).toMatchObject({ taskId: "task-1" });
    },
  );

  it.each([200, 500])(
    "ends the read IDs of a peer whose HTTP %i body breaks off",
    async (status) => {
      const f = fixture();
      await handleA2aTaskAction(f.context);
      const body = new ReadableStream({ start: (stream) => stream.error(new Error("cut")) });
      f.fetchMock.mockResolvedValueOnce(new Response(body, { status }));
      await expect(handleA2aTaskAction(f.context)).rejects.toThrow();
      f.fetchMock.mockClear();
      await expect(f.read()).rejects.toThrow("requires the readId");
      expect(f.fetchMock).not.toHaveBeenCalled();
    },
  );

  it("stops waiting for an unfinished HTTP error at the read's deadline or cancellation", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    let page: ReadableStreamDefaultController | undefined;
    const body = new ReadableStream({ start: (stream) => void (page = stream) });
    f.fetchMock.mockResolvedValueOnce(new Response(body, { status: 502 }));
    await expect(handleA2aTaskAction(f.context)).rejects.toThrow("HTTP 502");
    f.fetchMock.mockClear();
    await expect(f.read("task-1", { params: { timeoutMs: 20 } })).rejects.toThrow(
      /Retry the same read/,
    );
    const caller = new AbortController();
    const cancelled = f.read("task-1", { abortSignal: caller.signal });
    caller.abort(new Error("caller cancelled"));
    await expect(cancelled).rejects.toThrow("caller cancelled");
    expect(f.fetchMock).not.toHaveBeenCalled();
    page!.close();
    expect((await f.read()).details).toMatchObject({ taskId: "task-1" });
  });

  it("gives the peer the read's own deadline and keeps the default for sends", async () => {
    const f = fixture();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await handleA2aTaskAction({ ...f.context, params: { ...f.context.params, timeoutMs: 60_000 } });
    await f.read("task-1", { params: { timeoutMs: 60_000 } });
    await f.read();
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([30_000, 60_000, 30_000]);
  });

  it("stops a slow read at its deadline or when the caller cancels", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    f.fetchMock.mockImplementation(
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          const { signal } = init!;
          signal!.addEventListener("abort", () => reject(signal!.reason as Error), { once: true });
        }),
    );
    await expect(f.read("task-1", { params: { timeoutMs: 20 } })).rejects.toThrow(
      /Retry the same read/,
    );
    const caller = new AbortController();
    const cancelled = f.read("task-1", { abortSignal: caller.signal });
    await vi.waitFor(() => expect(f.fetchMock).toHaveBeenCalledTimes(3));
    caller.abort(new Error("caller cancelled"));
    await expect(cancelled).rejects.toThrow("caller cancelled");
  });

  it("applies the read deadline and cancellation to a slow response body", async () => {
    const f = fixture();
    await handleA2aTaskAction(f.context);
    const bodies: (() => void)[] = [];
    f.fetchMock.mockImplementation(async (_url, init) => {
      const { id } = JSON.parse(requestBodyText(init?.body)) as { id: string };
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
            bodies.push(() => {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({ jsonrpc: "2.0", id, result: f.tasks.get("task-1") }),
                ),
              );
              controller.close();
            });
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const slow = f.read("task-1", { params: { timeoutMs: 60_000 } });
      await vi.waitFor(() => expect(bodies).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(35_000);
      bodies[0]!();
      expect((await slow).details).toMatchObject({ taskId: "task-1", state: "working" });

      const caller = new AbortController();
      const cancelled = f.read("task-1", { abortSignal: caller.signal });
      await vi.waitFor(() => expect(bodies).toHaveLength(2));
      caller.abort(new Error("caller cancelled"));
      await expect(cancelled).rejects.toThrow("caller cancelled");
    } finally {
      vi.useRealTimers();
    }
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
