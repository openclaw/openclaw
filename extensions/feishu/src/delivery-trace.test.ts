import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import {
  deliveryTraceScenarios,
  expectDeliveryTraceMatchesGolden,
  runDeliveryTraceScenario,
  type DeliveryTraceInStep,
  type DeliveryTraceScenarioName,
  type WireRecorder,
} from "openclaw/plugin-sdk/channel-contract-testing";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { withFetchPreconnect } from "openclaw/plugin-sdk/test-env";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FeishuConfigSchema } from "./config-schema.js";
import type { ResolvedFeishuAccount } from "./types.js";

type RecordedWireCall = Parameters<WireRecorder["recordWireCall"]>[0];
type CreateFeishuReplyDispatcher =
  typeof import("./reply-dispatcher.js").createFeishuReplyDispatcher;
type StreamingStartBackoffMap =
  typeof import("./reply-dispatcher-state.js").streamingStartBackoffUntilByAccount;

type FeishuTraceState = {
  recordWireCall: (call: RecordedWireCall) => void;
  account: ResolvedFeishuAccount | null;
  larkClient: unknown;
  cardKitFetch: typeof fetch | null;
  messageCount: number;
  reactionCount: number;
  cardCount: number;
  cardContents: Map<string, string>;
  setupCount: number;
  loadedMedia: { buffer: Buffer; fileName: string; contentType: string } | null;
  omitNextMessageReceipt: boolean;
  wireFaults: Array<{ fault: "rate-limit"; retryAfterMs: number }>;
};

const traceState = vi.hoisted((): FeishuTraceState => ({
  recordWireCall: () => {},
  account: null,
  larkClient: null,
  cardKitFetch: null,
  messageCount: 0,
  reactionCount: 0,
  cardCount: 0,
  cardContents: new Map(),
  setupCount: 0,
  loadedMedia: null,
  omitNextMessageReceipt: false,
  wireFaults: [],
}));

vi.mock("./accounts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./accounts.js")>();
  const resolveTraceAccount = () => {
    if (!traceState.account) {
      throw new Error("trace account not initialized");
    }
    return traceState.account;
  };
  return {
    ...actual,
    resolveFeishuAccount: resolveTraceAccount,
    resolveFeishuRuntimeAccount: resolveTraceAccount,
  };
});

vi.mock("./client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client.js")>();
  return {
    ...actual,
    createFeishuClient: () => {
      if (!traceState.larkClient) {
        throw new Error("trace Lark client not initialized");
      }
      return traceState.larkClient;
    },
  };
});

vi.mock("./runtime.js", async () => {
  const replyChunking = await import("openclaw/plugin-sdk/reply-chunking");
  const textChunking = await import("openclaw/plugin-sdk/text-chunking");
  const markdownTables = await import("openclaw/plugin-sdk/markdown-table-runtime");
  const runtime = {
    media: {
      loadWebMedia: async () => {
        if (!traceState.loadedMedia) {
          throw new Error("trace media not initialized");
        }
        return traceState.loadedMedia;
      },
    },
    channel: {
      text: {
        resolveTextChunkLimit: replyChunking.resolveTextChunkLimit,
        resolveChunkMode: replyChunking.resolveChunkMode,
        chunkTextWithMode: replyChunking.chunkTextWithMode,
        chunkMarkdownTextWithMode: replyChunking.chunkMarkdownTextWithMode,
        convertMarkdownTables: textChunking.convertMarkdownTables,
        resolveMarkdownTableMode: markdownTables.resolveMarkdownTableMode,
      },
    },
    logging: { shouldLogVerbose: () => false },
  };
  return {
    getFeishuRuntime: () => runtime,
    setFeishuRuntime: () => {},
  };
});

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    fetchWithSsrFGuard: (params: Parameters<typeof actual.fetchWithSsrFGuard>[0]) => {
      if (!params.auditContext?.startsWith("feishu.streaming-card.")) {
        return actual.fetchWithSsrFGuard(params);
      }
      if (!traceState.cardKitFetch) {
        throw new Error("trace CardKit fetch not initialized");
      }
      return actual.fetchWithSsrFGuard({ ...params, fetchImpl: traceState.cardKitFetch });
    },
  };
});

let createFeishuReplyDispatcher: CreateFeishuReplyDispatcher;
let feishuOutbound: typeof import("./outbound.js").feishuOutbound;
let feishuPlugin: typeof import("./channel.js").feishuPlugin;
let streamingStartBackoffUntilByAccount: StreamingStartBackoffMap;

beforeAll(async () => {
  vi.resetModules();
  ({ createFeishuReplyDispatcher } = await import("./reply-dispatcher.js"));
  ({ feishuOutbound } = await import("./outbound.js"));
  ({ feishuPlugin } = await import("./channel.js"));
  ({ streamingStartBackoffUntilByAccount } = await import("./reply-dispatcher-state.js"));
});

afterAll(() => {
  vi.doUnmock("./accounts.js");
  vi.doUnmock("./client.js");
  vi.doUnmock("./runtime.js");
  vi.doUnmock("openclaw/plugin-sdk/ssrf-runtime");
  vi.resetModules();
});

afterEach(() => {
  traceState.account = null;
  traceState.larkClient = null;
  traceState.cardKitFetch = null;
  traceState.omitNextMessageReceipt = false;
  traceState.loadedMedia = null;
  traceState.wireFaults = [];
  streamingStartBackoffUntilByAccount.clear();
});

function jsonResponse(payload: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") {
    throw new Error("expected JSON string body");
  }
  return JSON.parse(value) as Record<string, unknown>;
}

function nextMessageId(): string {
  traceState.messageCount += 1;
  return `om-${traceState.messageCount}`;
}

function createRecordingLarkClient() {
  const messageSendResult = (messageId: string) => {
    const data = traceState.omitNextMessageReceipt ? {} : { message_id: messageId };
    traceState.omitNextMessageReceipt = false;
    return { code: 0, msg: "ok", data };
  };
  return {
    im: {
      file: {
        create: (args: { data: { file_name: string; file_type: string } }) => {
          traceState.recordWireCall({
            method: "im.file.create",
            payload: { file_name: args.data.file_name, file_type: args.data.file_type },
            result: { file_key: "file-trace" },
          });
          return Promise.resolve({ file_key: "file-trace" });
        },
      },
      message: {
        create: (args: {
          params: { receive_id_type: string };
          data: { receive_id: string; msg_type: string; content: string; root_id?: string };
        }) => {
          const messageId = nextMessageId();
          const response = messageSendResult(messageId);
          traceState.recordWireCall({
            method: "im.message.create",
            target: args.data.receive_id,
            payload: {
              receive_id_type: args.params.receive_id_type,
              msg_type: args.data.msg_type,
              content: parseJsonRecord(args.data.content),
              ...(args.data.root_id ? { root_id: args.data.root_id } : {}),
            },
            result: response.data,
          });
          return Promise.resolve(response);
        },
        reply: (args: {
          path: { message_id: string };
          data: { msg_type: string; content: string; reply_in_thread?: boolean };
        }) => {
          const messageId = nextMessageId();
          const response = messageSendResult(messageId);
          traceState.recordWireCall({
            method: "im.message.reply",
            target: args.path.message_id,
            payload: {
              msg_type: args.data.msg_type,
              content: parseJsonRecord(args.data.content),
              ...(args.data.reply_in_thread ? { reply_in_thread: true } : {}),
            },
            result: response.data,
          });
          return Promise.resolve(response);
        },
        patch: (args: { path: { message_id: string }; data: { content: string } }) => {
          traceState.recordWireCall({
            method: "im.message.patch",
            target: args.path.message_id,
            payload: parseJsonRecord(args.data.content),
            result: { code: 0 },
          });
          return Promise.resolve({ code: 0 });
        },
        delete: (args: { path: { message_id: string } }) => {
          traceState.recordWireCall({
            method: "im.message.delete",
            target: args.path.message_id,
            result: { code: 0 },
          });
          return Promise.resolve({ code: 0, msg: "ok" });
        },
      },
      messageReaction: {
        create: (args: {
          path: { message_id: string };
          data: { reaction_type: { emoji_type: string } };
        }) => {
          traceState.reactionCount += 1;
          const reactionId = `reaction-${traceState.reactionCount}`;
          traceState.recordWireCall({
            method: "im.messageReaction.create",
            target: args.path.message_id,
            payload: { emoji_type: args.data.reaction_type.emoji_type },
            result: { reaction_id: reactionId },
          });
          return Promise.resolve({ code: 0, msg: "ok", data: { reaction_id: reactionId } });
        },
        delete: (args: { path: { message_id: string; reaction_id: string } }) => {
          traceState.recordWireCall({
            method: "im.messageReaction.delete",
            target: args.path.message_id,
            payload: { reaction_id: args.path.reaction_id },
            result: { code: 0 },
          });
          return Promise.resolve({ code: 0, msg: "ok", data: {} });
        },
      },
    },
  };
}

function createRecordingCardKitFetch(): typeof fetch {
  return withFetchPreconnect(
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const method = init?.method ?? "GET";
      const wirePath = url.pathname.replace(/^\/open-apis/, "");
      const record = (payload: unknown, result: unknown) => {
        traceState.recordWireCall({ method: `${method} ${wirePath}`, payload, result });
      };
      const acceptCardContent = (content: unknown) => {
        const cardId = wirePath.split("/")[4];
        if (!cardId || !traceState.cardContents.has(cardId) || typeof content !== "string") {
          throw new Error("Invalid CardKit content update");
        }
        traceState.cardContents.set(cardId, content);
      };
      if (wirePath === "/auth/v3/tenant_access_token/internal") {
        record(undefined, { code: 0 });
        return jsonResponse({
          code: 0,
          msg: "ok",
          tenant_access_token: "tat-dummy",
          expire: 7200,
        });
      }
      if (wirePath === "/cardkit/v1/cards") {
        traceState.cardCount += 1;
        const cardId = `card-${traceState.cardCount}`;
        traceState.cardContents.set(cardId, "");
        const body = parseJsonRecord(init?.body);
        record({ type: body.type, card: parseJsonRecord(body.data) }, { code: 0, card_id: cardId });
        return jsonResponse({ code: 0, msg: "ok", data: { card_id: cardId } });
      }
      if (wirePath.endsWith("/elements/content/content")) {
        const body = parseJsonRecord(init?.body);
        const fault = traceState.wireFaults.shift();
        if (fault) {
          record(body, { status: 429, retryAfterMs: fault.retryAfterMs });
          return jsonResponse({ code: 99991400, msg: "rate limited" }, 429, {
            "retry-after": String(Math.ceil(fault.retryAfterMs / 1000)),
          });
        }
        acceptCardContent(body.content);
        record(body, { code: 0 });
        return jsonResponse({ code: 0, msg: "ok" });
      }
      if (wirePath.endsWith("/elements/content")) {
        const body = parseJsonRecord(init?.body);
        acceptCardContent(parseJsonRecord(body.element).content);
        record(
          { element: parseJsonRecord(body.element), sequence: body.sequence, uuid: body.uuid },
          { code: 0 },
        );
        return jsonResponse({ code: 0, msg: "ok" });
      }
      if (wirePath.endsWith("/elements/note/content")) {
        record(parseJsonRecord(init?.body), { code: 0 });
        return jsonResponse({ code: 0, msg: "ok" });
      }
      if (wirePath.endsWith("/settings")) {
        const body = parseJsonRecord(init?.body);
        record(
          { settings: parseJsonRecord(body.settings), sequence: body.sequence, uuid: body.uuid },
          { code: 0 },
        );
        return jsonResponse({ code: 0, msg: "ok" });
      }
      throw new Error(`Unexpected CardKit request: ${method} ${url.pathname}`);
    }),
  ) as typeof fetch;
}

function makeTraceAccount(scenario: DeliveryTraceScenarioName): ResolvedFeishuAccount {
  traceState.setupCount += 1;
  return {
    accountId: "main",
    enabled: true,
    configured: true,
    appId: `app-${scenario}-${traceState.setupCount}`,
    appSecret: "test-secret",
    domain: "feishu",
    config: FeishuConfigSchema.parse({ renderMode: "auto", streaming: { mode: "partial" } }),
  };
}

function createTraceDispatcher(replyToMessageId?: string, runtime = {}) {
  return createFeishuReplyDispatcher({
    cfg: {} as never,
    agentId: "agent",
    runtime: runtime as never,
    chatId: "oc-trace-chat",
    sendTarget: "oc-trace-chat",
    ...(replyToMessageId ? { replyToMessageId } : {}),
  });
}

function setupPdfTrace(recorder: WireRecorder) {
  setupFeishuTrace(recorder, "final-only");
  traceState.loadedMedia = {
    buffer: Buffer.from("%PDF-1.7 trace document"),
    fileName: "report.pdf",
    contentType: "application/pdf",
  };
  traceState.account = {
    ...makeTraceAccount("final-only"),
    config: FeishuConfigSchema.parse({ renderMode: "raw", streaming: { mode: "off" } }),
  };
}

function setupFeishuTrace(recorder: WireRecorder, scenario: DeliveryTraceScenarioName) {
  traceState.recordWireCall = recorder.recordWireCall;
  traceState.messageCount = 0;
  traceState.reactionCount = 0;
  traceState.cardCount = 0;
  traceState.cardContents.clear();
  traceState.wireFaults = [];
  traceState.account = makeTraceAccount(scenario);
  traceState.larkClient = createRecordingLarkClient();
  traceState.cardKitFetch = createRecordingCardKitFetch();

  const created = createTraceDispatcher("om-inbound", { log: () => {}, error: () => {} });
  const options = created.dispatcherOptions;
  let completedText = "";

  return async (step: DeliveryTraceInStep) => {
    switch (step.kind) {
      case "reply-start":
        await options.onReplyStart?.();
        break;
      case "partial":
        created.replyOptions.onPartialReply?.({ text: `${completedText}${step.text}` });
        break;
      case "block-final":
        await created.delivery.deliver({ text: step.text }, { kind: "block" });
        completedText += step.text;
        break;
      case "tool-progress":
        await created.replyOptions.onItemEvent?.({
          itemId: `tool:${step.name}`,
          kind: "tool",
          name: step.name,
          title: step.name,
          phase: step.phase === "start" ? "start" : "end",
          status: step.phase === "start" ? "running" : "completed",
        });
        break;
      case "final":
        await created.delivery.deliver(
          {
            ...(step.text !== undefined ? { text: step.text } : {}),
            ...(step.mediaUrls ? { mediaUrls: step.mediaUrls } : {}),
            ...(step.isError ? { isError: true } : {}),
          },
          { kind: "final" },
        );
        break;
      case "cancel":
        break;
      case "idle":
        await options.onIdle?.();
        options.onCleanup?.();
        break;
      case "wire-fault":
        if (step.fault !== "rate-limit") {
          throw new Error("feishu trace scenarios script only rate-limit wire faults");
        }
        traceState.wireFaults.push({ fault: step.fault, retryAfterMs: step.retryAfterMs });
        break;
    }
  };
}

const FEISHU_TRACE_SCENARIOS: readonly DeliveryTraceScenarioName[] = [
  "streaming-happy",
  "cancel-mid-stream",
  "rate-limit-during-preview",
  "overflow-pagination",
];

describe("feishu delivery trace goldens", () => {
  it("scopes message-tool streaming cards to active source replies", async () => {
    const text = "The answer is ready.";
    const sessionKey = "agent:main:feishu:direct:ou_peer";
    const events = await runDeliveryTraceScenario({
      scenario: { name: "feishu-message-tool-answer", steps: [{ kind: "final", text }] },
      setup: (recorder) => {
        setupFeishuTrace(recorder, "final-only");
        const plan = createFeishuReplyDispatcher({
          cfg: {},
          agentId: "main",
          runtime: { log: () => {}, error: () => {}, exit: () => {} },
          chatId: "oc_chat",
          sendTarget: "oc_chat",
          sourceTarget: "user:ou_peer",
          replyToMessageId: "om_inbound",
          skipReplyToInMessages: true,
          accountId: "main",
          sessionKey,
        });
        const options: GetReplyOptions = plan.replyOptions;
        const send = (to = "user:ou_peer", key = sessionKey, final = true, explicit = false) =>
          feishuPlugin.actions!.handleAction!({
            cfg: {},
            channel: "feishu",
            accountId: "main",
            sessionKey: key,
            action: "send",
            params: { to, message: text, final },
            ...(to === "user:ou_peer"
              ? {
                  reply: explicit
                    ? { replyToId: "om_inbound", source: "explicit" }
                    : { replyToId: "om_inbound", source: "implicit", mode: "first" },
                }
              : {}),
            toolContext: { currentChannelProvider: "feishu", currentChannelId: "oc_chat" },
          });
        return async () => {
          options.onPreparedAgentRunStart?.({ runId: "card-turn", transcriptStart: null });
          await plan.dispatcherOptions.onReplyStart?.();
          try {
            await send("oc_chat", "agent:other:feishu:direct:ou_peer");
            await send("oc_other");
            await send("oc_chat", sessionKey, false);
            await send("user:ou_peer", sessionKey, true, true);
            const result = await send();
            expect(result.details).toMatchObject({
              ok: true,
              messageId: "om-5",
              chatId: "ou_peer",
            });
            options.onPreparedAgentRunStart?.({ runId: "no-answer-turn", transcriptStart: null });
            options.onAgentRunTerminalOutcome?.("completed");
            await send();
          } finally {
            options.onAgentRunTerminalOutcome?.("completed");
            await plan.dispatcherOptions.onIdle?.();
            plan.dispatcherOptions.onCleanup?.();
          }
        };
      },
    });
    const sends = events.filter(
      (event) => event.kind === "im.message.create" || event.kind === "im.message.reply",
    );
    expect(sends).toMatchObject([
      { data: { target: "oc_chat", payload: { msg_type: "post" } } },
      { data: { target: "oc_other", payload: { msg_type: "post" } } },
      { data: { target: "oc_chat", payload: { msg_type: "post" } } },
      { kind: "im.message.reply", data: { target: "om_inbound", payload: { msg_type: "post" } } },
      {
        data: {
          target: "oc_chat",
          payload: { msg_type: "interactive", content: { type: "card" } },
        },
      },
      { kind: "im.message.reply", data: { target: "om_inbound", payload: { msg_type: "post" } } },
    ]);
    expect(events.find((event) => event.kind.endsWith("/settings"))).toMatchObject({
      data: {
        payload: { settings: { config: { streaming_mode: false, summary: { content: text } } } },
      },
    });
  });

  it("preserves group destinations and both parallel message-tool answers", async () => {
    const sessionKey = "agent:main:feishu:group:oc_chat";
    const events = await runDeliveryTraceScenario({
      scenario: { name: "feishu-parallel-tool-answers", steps: [{ kind: "final" }] },
      setup: (recorder) => {
        setupFeishuTrace(recorder, "final-only");
        const plan = createFeishuReplyDispatcher({
          cfg: {},
          agentId: "main",
          accountId: "main",
          sessionKey,
          runtime: { log: () => {}, error: () => {}, exit: () => {} },
          chatId: "oc_chat",
          sendTarget: "oc_chat",
          replyToMessageId: "om_inbound",
        });
        const options: GetReplyOptions = plan.replyOptions;
        const send = (text: string, reply?: ChannelMessageActionContext["reply"]) =>
          feishuPlugin.actions!.handleAction!({
            cfg: {},
            channel: "feishu",
            accountId: "main",
            sessionKey,
            action: "send",
            params: { to: "oc_chat", message: text, final: true },
            reply,
          });
        return async () => {
          options.onPreparedAgentRunStart?.({ runId: "group-turn", transcriptStart: null });
          await plan.dispatcherOptions.onReplyStart?.();
          try {
            await send("Top-level answer");
            await send("Other quote", { source: "explicit", replyToId: "om_other" });
            const replies = await Promise.all(
              ["first-parallel-answer", "second-parallel-answer"].map((text) =>
                send(text, { source: "implicit", replyToId: "om_inbound", mode: "all" }),
              ),
            );
            expect(replies).toMatchObject([
              { details: { receipt: { parts: [{ kind: "card" }] } } },
              { details: { ok: true } },
            ]);
          } finally {
            options.onAgentRunTerminalOutcome?.("completed");
            await plan.dispatcherOptions.onIdle?.();
            plan.dispatcherOptions.onCleanup?.();
          }
        };
      },
    });
    const sends = events.filter(
      (event) => event.kind === "im.message.create" || event.kind === "im.message.reply",
    );
    expect(sends.slice(0, 2)).toMatchObject([
      { kind: "im.message.create", data: { target: "oc_chat", payload: { msg_type: "post" } } },
      { kind: "im.message.reply", data: { target: "om_other", payload: { msg_type: "post" } } },
    ]);
    const visible = JSON.stringify([...traceState.cardContents.values(), ...sends]);
    for (const answer of ["first-parallel-answer", "second-parallel-answer"]) {
      expect(visible.split(answer)).toHaveLength(2);
    }
  });

  it.each([
    { preFinal: true, withPartials: false },
    { preFinal: true, withPartials: true },
    { preFinal: false, withPartials: true },
    { preFinal: false, withPartials: true, silentContinuation: true },
  ])(
    "retains pre-tool prose in CardKit updates and close for %o",
    async ({ preFinal, withPartials, silentContinuation }) => {
      const expected = "I will check.\n\nFound the answer.";
      const events = await runDeliveryTraceScenario({
        scenario: { name: "feishu-pre-tool-text", steps: [{ kind: "final" }] },
        setup: (recorder) => {
          setupFeishuTrace(recorder, "final-only");
          const created = createTraceDispatcher(undefined, { log: () => {}, error: () => {} });
          return async () => {
            await created.dispatcherOptions.onReplyStart?.();
            created.replyOptions.onAssistantMessageStart?.(1);
            created.replyOptions.onPartialReply?.({ text: "I will check." });
            if (preFinal) {
              await created.delivery.deliver({ text: "I will check." }, { kind: "final" });
            }
            await created.replyOptions.onItemEvent?.({
              itemId: "tool:lookup",
              kind: "tool",
              name: "web_search",
              phase: "end",
              status: "completed",
            });
            created.replyOptions.onAssistantMessageStart?.(2);
            if (withPartials) {
              created.replyOptions.onPartialReply?.({ text: "Found" });
              created.replyOptions.onPartialReply?.({ text: "Found the answer." });
            }
            if (silentContinuation) {
              created.replyOptions.onAssistantMessageStart?.(3);
            }
            await created.delivery.deliver(
              { text: "Found the answer." },
              { kind: "final", assistantMessageIndex: 2 },
            );
            await created.dispatcherOptions.onIdle?.();
            created.dispatcherOptions.onCleanup?.();
          };
        },
      });
      const close = events.find((event) => event.kind.endsWith("/settings"));
      expect(close).toMatchObject({
        data: {
          payload: {
            settings: {
              config: {
                streaming_mode: false,
                summary: { content: "I will check.  Found the answer." },
              },
            },
          },
        },
      });
      const lastWrite = events.findLast((event) =>
        /\/elements\/content(?:\/content)?$/.test(event.kind),
      );
      expect(lastWrite).toMatchObject({
        data: {
          payload: lastWrite?.kind.endsWith("/content/content")
            ? { content: expected }
            : { element: { content: expected } },
        },
      });
      expect(events.filter((event) => event.kind === "im.message.create")).toHaveLength(1);
    },
  );

  it("edits one progress card and returns only the separate reply receipt", async () => {
    const events = await runDeliveryTraceScenario({
      scenario: { name: "feishu-progress", steps: [{ kind: "final" }] },
      setup: (recorder) => {
        setupFeishuTrace(recorder, "final-only");
        traceState.account = {
          ...makeTraceAccount("final-only"),
          config: FeishuConfigSchema.parse({
            typingIndicator: false,
            streaming: { mode: "progress" },
          }),
        };
        const plan = createTraceDispatcher("om-inbound", { log: vi.fn(), error: vi.fn() });
        const { replyOptions, dispatcherOptions, delivery } = plan;
        const update = Promise.withResolvers<void>();
        traceState.recordWireCall = (call) => {
          recorder.recordWireCall(call);
          if (call.method === "im.message.patch") {
            update.resolve();
          }
        };
        return async () => {
          await dispatcherOptions.onReplyStart?.();
          for (const progressText of [
            "Checked all 48 responses.",
            "Counted 36 votes for Saturday.",
          ]) {
            await replyOptions.onItemEvent?.({ kind: "preamble", phase: "end", progressText });
          }
          await update.promise;
          replyOptions.onAgentRunTerminalOutcome?.("completed");
          const payload = { text: "Saturday won with 75%." };
          const result = await delivery.deliver(payload, { kind: "final" });
          expect(result?.receipt?.primaryPlatformMessageId).toBe("om-2");
          expect(result?.messageIds).toEqual(["om-2"]);
          await delivery.onDelivered?.(payload, { kind: "final" }, result);
          await dispatcherOptions.onIdle?.();
          await dispatcherOptions.onSettled?.();
          dispatcherOptions.onCleanup?.();
        };
      },
    });
    const first = "💬 Checked all 48 responses.";
    const both = first + "\n💬 Counted 36 votes for Saturday.";
    const card = (content: string) => ({
      config: { update_multi: true },
      body: { elements: [{ tag: "markdown", content }] },
    });
    expect(events.filter((event) => event.kind.startsWith("im.message."))).toMatchObject([
      {
        kind: "im.message.reply",
        data: { target: "om-inbound", payload: { msg_type: "interactive", content: card(first) } },
      },
      { kind: "im.message.patch", data: { target: "om-1", payload: card(both) } },
      {
        kind: "im.message.reply",
        data: {
          target: "om-inbound",
          payload: {
            msg_type: "post",
            content: { zh_cn: { content: [[{ tag: "md", text: "Saturday won with 75%." }]] } },
          },
        },
      },
      {
        kind: "im.message.patch",
        data: { target: "om-1", payload: card(both + "\n\n✅ Reply sent separately.") },
      },
    ]);
  });

  it("replaces cumulative finals within the same streaming card", async () => {
    const text = "First paragraph. Second paragraph.";
    const events = await runDeliveryTraceScenario({
      scenario: {
        name: "feishu-cumulative-finals",
        steps: [
          { kind: "reply-start" },
          { kind: "final", text: "First paragraph." },
          { kind: "final", text },
          { kind: "idle" },
        ],
      },
      setup: (recorder) => setupFeishuTrace(recorder, "final-only"),
    });
    expect(events.find((event) => event.kind.endsWith("/settings"))).toMatchObject({
      data: {
        payload: { settings: { config: { streaming_mode: false, summary: { content: text } } } },
      },
    });
    expect(events.filter((event) => event.kind === "im.message.reply")).toHaveLength(1);
  });

  it("updates the accepted card without a duplicate send when its message receipt is absent", async () => {
    const events = await runDeliveryTraceScenario({
      scenario: deliveryTraceScenarios["final-only"],
      setup: (recorder) => {
        const dispatch = setupFeishuTrace(recorder, "final-only");
        traceState.omitNextMessageReceipt = true;
        return dispatch;
      },
    });
    const messages = events.filter(
      (event) => event.kind === "im.message.reply" || event.kind === "im.message.create",
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ data: { result: {} } });
    expect(
      events.some((event) =>
        event.kind.startsWith("PUT /cardkit/v1/cards/card-1/elements/content/content"),
      ),
    ).toBe(true);
    expect(events.some((event) => event.kind === "PATCH /cardkit/v1/cards/card-1/settings")).toBe(
      true,
    );
    expect(streamingStartBackoffUntilByAccount.has("main")).toBe(false);
  });

  it.each(["outbound", "dispatcher"] as const)(
    "preserves caption visibility when %s voice-looking media resolves to a PDF",
    async (surface) => {
      const acceptedMessageIds: string[] = [];
      const events = await runDeliveryTraceScenario({
        scenario: {
          name: `feishu-${surface}-authoritative-voice-media`,
          steps: [{ kind: "final", text: "Critical caption must remain visible" }],
        },
        setup: (recorder) => {
          setupPdfTrace(recorder);
          return async (step) => {
            if (step.kind !== "final") {
              throw new Error("unexpected authoritative-media trace step");
            }
            if (surface === "outbound") {
              await feishuOutbound.sendMedia?.({
                cfg: {},
                to: "oc-trace-chat",
                text: step.text ?? "",
                mediaUrl: "https://example.com/download.ogg",
                onDeliveryResult: async (result) => {
                  acceptedMessageIds.push(result.messageId);
                },
              });
              return;
            }
            const dispatcher = createTraceDispatcher();
            await dispatcher.delivery.deliver(
              { text: step.text, mediaUrl: "https://example.com/download.ogg" },
              { kind: "final" },
            );
          };
        },
      });
      const sends = events.filter((event) => event.kind === "im.message.create");

      expect(events.find((event) => event.kind === "im.file.create")).toMatchObject({
        data: { payload: { file_name: "report.pdf", file_type: "pdf" } },
      });
      expect(sends).toHaveLength(2);
      expect(sends).toMatchObject([
        { data: { payload: { msg_type: "file" } } },
        {
          data: {
            payload: {
              msg_type: "post",
              content: {
                zh_cn: { content: [[{ tag: "md", text: "Critical caption must remain visible" }]] },
              },
            },
          },
        },
      ]);
      if (surface === "outbound") {
        expect(acceptedMessageIds).toEqual(["om-1", "om-2"]);
      }
    },
  );

  it.each([
    { label: "inferred native voice", audioAsVoice: false },
    { label: "explicit voice intent", audioAsVoice: true },
  ])("does not repeat visible TTS text when $label resolves to a PDF", async (voice) => {
    const events = await runDeliveryTraceScenario({
      scenario: {
        name: `feishu-visible-tts-${voice.audioAsVoice ? "explicit" : "inferred"}`,
        steps: [{ kind: "final", text: "Already-visible TTS answer" }],
      },
      setup: (recorder) => {
        setupPdfTrace(recorder);
        const dispatcher = createTraceDispatcher();
        return async (step) => {
          if (step.kind !== "final") {
            throw new Error("unexpected visible-TTS trace step");
          }
          await dispatcher.delivery.deliver(
            {
              text: step.text,
              mediaUrl: "https://example.com/download.ogg",
              ...(voice.audioAsVoice ? { audioAsVoice: true } : {}),
              ttsSupplement: {
                spokenText: step.text ?? "",
                visibleTextAlreadyDelivered: true,
              },
            },
            { kind: "final" },
          );
        };
      },
    });

    const sends = events.filter((event) => event.kind === "im.message.create");
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ data: { payload: { msg_type: "file" } } });
  });

  for (const scenarioName of FEISHU_TRACE_SCENARIOS) {
    it(`records ${scenarioName}`, async () => {
      const events = await runDeliveryTraceScenario({
        scenario: deliveryTraceScenarios[scenarioName],
        setup: (recorder) => setupFeishuTrace(recorder, scenarioName),
      });
      expectDeliveryTraceMatchesGolden({
        goldenUrl: new URL(`./__traces__/${scenarioName}.trace.jsonl`, import.meta.url),
        events,
      });
    });
  }
});
