import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import {
  ErrorCodes,
  GatewayErrorDetailCodes,
} from "../../../packages/gateway-protocol/src/gateway-error-details.js";
import { withGroupThreadTurn } from "../../auto-reply/group-thread-context.js";
import { markInboundContextLabel } from "../../auto-reply/reply/inbound-context-marker.js";
import { resolveReactionMessageId } from "../../channels/plugins/actions/reaction-message-id.js";
import type {
  ChannelMessageActionContext,
  ChannelMessageActionName,
  ChannelPlugin,
} from "../../channels/plugins/types.public.js";
import * as commandSecretGateway from "../../cli/command-secret-gateway.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  clearBootEchoContextForSession,
  setBootEchoContextForSession,
} from "../../gateway/boot-echo-guard.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import type {
  MessageActionInput,
  MessageActionResult,
} from "../../infra/outbound/message-action-contracts.js";
import * as messageActionRunner from "../../infra/outbound/message-action-runner.js";
import {
  workspaceConfig,
  workspaceTestPlugin,
} from "../../infra/outbound/message-action-runner.test-support.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type { HookResult } from "../../plugins/hook-runner-types.js";
import { createHookRunner } from "../../plugins/hooks.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { withSessionControllerOwner } from "../../sessions/session-controller.context.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createChannelTestPluginBase } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createOperationalRunInstanceRef } from "../admitted-run-context.js";
import { finalizeAgentToolAvailability } from "../agent-tool-availability.js";
import { wrapToolWithBeforeToolCallHook } from "../agent-tools.before-tool-call.js";
import { readEmbeddedMessageDeliveryFact } from "../embedded-agent-message-delivery.js";
import { isDeliveredMessageToolOnlySourceReplyResult } from "../embedded-agent-message-tool-source-reply.js";
import { resolveSettledTurnFinalizationRequest } from "../embedded-agent-runner/run/incomplete-turn-recovery.js";
import { resolveEmbeddedRunAttemptTerminalState } from "../embedded-agent-runner/run/terminal-outcome.js";
import {
  buildEmbeddedRunnerAssistant,
  makeEmbeddedRunnerAttempt,
} from "../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { readToolResultDetails } from "../tool-result-error.js";
import { jsonResult } from "./common.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { createMessageTool } from "./message-tool-execution.js";
import {
  registerMessageChannel,
  stubMessageSecrets,
} from "./message-tool-execution.test-support.js";
import { SessionAccessTargetChangedError } from "./scoped-session-access.js";

type MessageSendingHookResult = HookResult<"message_sending">;

const EMPTY_CATALOG = {
  version: 0,
  channels: [],
  getChannel: () => undefined,
} as const;

beforeEach(() => {
  stubMessageSecrets();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
});

describe("registered message action source completion", () => {
  afterEach(() => resetPluginRuntimeStateForTest());

  const cases: Array<{
    action: ChannelMessageActionName;
    mode: string;
    target?: string;
    delivery?: Record<string, unknown>;
    media?: boolean;
    collision?: "before" | "during" | "replacement" | "unbound";
    expected?: true;
  }> = [
    ...(
      [
        "send",
        "poll",
        "reply",
        "thread-reply",
        "upload-file",
        "sendAttachment",
        "sendWithEffect",
      ] as const
    ).map((action) => ({ action, mode: "implicit target", expected: true as const })),
    { action: "send", mode: "explicit target", target: "channel:C123", expected: true },
    {
      action: "upload-file",
      mode: "different delivered recipient",
      target: "C123",
      delivery: { toJid: "C999" },
    },
    { action: "send", mode: "media", media: true, expected: true },
    { action: "send", mode: "redirected media", media: true, delivery: { channelId: "C999" } },
    { action: "upload-file", mode: "other destination", target: "C999" },
    {
      action: "upload-file",
      mode: "other request returning source",
      target: "C999",
      delivery: { toJid: "C123" },
    },
    ...["chatId", "channelId", "roomId", "conversationId"].map((field) => ({
      action: "upload-file" as const,
      mode: `reported ${field}`,
      delivery: { [field]: "C999" },
    })),
    {
      action: "upload-file",
      mode: "canonical target",
      delivery: { target: { kind: "chat", id: "C999" } },
    },
    {
      action: "upload-file",
      mode: "normalized recipient",
      delivery: { toJid: "channel:C123" },
      expected: true,
    },
    {
      action: "sendWithEffect",
      mode: "legacy result without recipient",
      delivery: {},
      expected: true,
    },
    {
      action: "upload-file",
      mode: "nested result",
      delivery: { result: { messageId: "native-message-1", roomId: "C999" } },
    },
    {
      action: "upload-file",
      mode: "mixed receipt parts",
      delivery: {
        receipt: {
          parts: [
            { platformMessageId: "native-message-1", raw: { channelId: "C123" } },
            { platformMessageId: "native-message-2", raw: { channelId: "C999" } },
          ],
        },
      },
    },
    ...["failure", "partial", "dry run", "progress", "throw"].map((mode) => ({
      action: "upload-file" as const,
      mode,
      target: "C123",
    })),
    { action: "react", mode: "non-reply mutation", target: "C123" },
    {
      action: "upload-file",
      mode: "colliding run-scoped source under another ambient owner",
      collision: "before",
      expected: true,
    },
    {
      action: "upload-file",
      mode: "colliding ambient owner without the requested run binding",
      collision: "unbound",
      expected: true,
    },
    {
      action: "upload-file",
      mode: "colliding unscoped source during delivery",
      collision: "during",
      expected: true,
    },
    {
      action: "upload-file",
      mode: "colliding successor before unscoped invocation",
      collision: "replacement",
      expected: true,
    },
  ];

  it.each(cases)(
    "records only eligible source completion for $action ($mode)",
    async ({ action, mode, target, delivery, media, collision, expected }) => {
      const sessionId = "source-completion-session";
      let competingOperation: ReturnType<typeof createReplyOperation> | undefined;
      const handleAction = vi.fn(async ({ params }: ChannelMessageActionContext) => {
        if (collision === "during") {
          createCollision();
        }
        if (mode === "throw") {
          throw new Error("synthetic upload failure");
        }
        return jsonResult({
          ok: mode !== "failure",
          messageId: "native-message-1",
          ...(delivery ?? { toJid: params.to }),
          ...(action === "thread-reply" ? { receipt: { replyToId: "inbound-message" } } : {}),
          ...(mode === "partial" ? { sentBeforeError: true } : {}),
        });
      });
      registerMessageChannel({
        ...workspaceTestPlugin,
        actions: {
          describeMessageTool: () => ({ actions: [action] }),
          handleAction,
        },
      } satisfies ChannelPlugin);
      const identity = {
        agentId: "main",
        runId: "source-completion-run",
        sessionKey: "agent:main:workspace:group:C123",
      };
      const source = {
        currentChannelProvider: "workspace",
        currentChannelId: "C123",
        currentMessagingTarget: "C123",
        currentMessageId: "inbound-message",
      };
      const capability = mintMessageActionTurnCapability({
        ...identity,
        requesterAccountId: "default",
        toolContext: source,
      });
      const operation = createReplyOperation({
        sessionKey: identity.sessionKey,
        sessionId,
        resetTriggered: false,
        ...(collision && {
          target: captureSessionTarget({
            storeScope: "/stores/message-source.sqlite",
            sessionKey: identity.sessionKey,
            incarnation: sessionId,
          }),
        }),
      });
      const createCollision = (storeScope = "/stores/message-other.sqlite") => {
        competingOperation = createReplyOperation({
          sessionKey: identity.sessionKey,
          sessionId,
          resetTriggered: false,
          target: captureSessionTarget({
            storeScope,
            sessionKey: identity.sessionKey,
            incarnation: sessionId,
          }),
        });
      };
      if (collision === "before") {
        operation.attachBackend({ kind: "embedded", runId: identity.runId, cancel() {} });
      }
      if (collision === "before" || collision === "unbound") {
        createCollision();
      }
      try {
        const config: OpenClawConfig = {
          ...workspaceConfig,
          tools: { message: { crossContext: { allowWithinProvider: true } } },
        };
        setRuntimeConfigSnapshot(config);
        const createTool = () =>
          createMessageTool({
            config,
            ...source,
            agentId: identity.agentId,
            runId: identity.runId,
            sessionId: operation.sessionId,
            agentSessionKey: identity.sessionKey,
            agentAccountId: "default",
            messageActionTurnCapability: capability,
            sourceReplyDeliveryMode: "automatic",
          });
        const ambientOperation = competingOperation;
        const tool =
          (collision === "before" || collision === "unbound") && ambientOperation
            ? await withGatewayToolCallerIdentity(
                {
                  ...identity,
                  operationalRunInstance: createOperationalRunInstanceRef(identity.runId),
                },
                () => withSessionControllerOwner(ambientOperation, createTool),
              )
            : createTool();
        if (collision === "replacement") {
          operation.complete();
          createCollision("/stores/message-source.sqlite");
        }
        const execution = tool.execute("source-upload", {
          action,
          message: "Uploaded source reply",
          ...(media ? { media: "https://example.invalid/source.png" } : {}),
          ...(action === "reply" ? { messageId: "inbound-message" } : {}),
          ...(action === "poll" ? { pollQuestion: "Ready?", pollOption: ["Yes", "No"] } : {}),
          ...(target ? { target } : {}),
          ...(mode === "progress" ? { final: false } : {}),
          ...(mode === "dry run" ? { dryRun: true } : {}),
        });
        let result;
        if (mode === "throw") {
          await expect(execution).rejects.toThrow("synthetic upload failure");
        } else {
          result = await execution;
        }
        expect(handleAction).toHaveBeenCalledTimes(mode === "dry run" ? 0 : 1);
        if (mode !== "dry run") {
          expect(handleAction.mock.calls[0]?.[0]).toMatchObject({
            accountId: "default",
            params: { to: target === "C999" ? "C999" : "C123" },
          });
        }
        if (result) {
          const deliveryFact = readEmbeddedMessageDeliveryFact(
            (result.details as { messageDelivery?: unknown }).messageDelivery,
          );
          expect(deliveryFact?.sourceReplyDelivered).toBe(expected);
          expect(operation.sourceReplyDelivered).toBe(expected === true && collision !== "unbound");
          if (competingOperation) {
            expect(competingOperation.sourceReplyDelivered).toBe(false);
          }
          if (expected) {
            expect(deliveryFact).toMatchObject({
              status: "settled",
              primaryPlatformMessageId: "native-message-1",
              partialDelivery: false,
            });
          }
        }
      } finally {
        operation.complete();
        competingOperation?.complete();
        revokeMessageActionTurnCapability(capability);
      }
    },
  );
});

it("preserves literal folder names and their order in a poll", async ({ onTestFinished }) => {
  onTestFinished(resetPluginRuntimeStateForTest);
  const received: unknown[] = [];
  registerMessageChannel({
    ...workspaceTestPlugin,
    actions: {
      describeMessageTool: () => ({ actions: ["poll"] }),
      handleAction: async ({ params }) => {
        received.push({ question: params.pollQuestion, options: params.pollOption });
        return jsonResult({ ok: true });
      },
    },
  });
  setRuntimeConfigSnapshot(workspaceConfig);
  const tool = createMessageTool({ config: workspaceConfig });
  const folder = String.raw`C:\notes`;
  const question = `Choose a folder under ${folder}`;
  const prefix = String.raw`Reasoning:\n_Comparing folders_\n`;
  const options = [String.raw`C:\nest`, String.raw`C:\rest`, String.raw`C:\nest`];
  await tool.execute("poll-folders", {
    action: "poll",
    channel: "workspace",
    target: "C123",
    pollQuestion: prefix + question + "\n",
    pollOption: [...options, prefix + folder + String.raw`\n`],
  });
  expect(received).toEqual([{ question, options: [...options, folder] }]);
});

function createFailingMessageTool(error: Error) {
  const runMessageAction = vi
    .spyOn(messageActionRunner, "runMessageAction")
    .mockRejectedValue(error);
  setRuntimeConfigSnapshot({});
  const tool = createMessageTool({
    config: {},
    runId: "run-queued-delivery",
    preparedMessageToolCatalog: EMPTY_CATALOG,
    sourceReplyOnly: true,
    sourceReplyDeliveryMode: "message_tool_only",
    currentChannelProvider: "telegram",
    currentChannelId: "chat-123",
    currentMessagingTarget: "chat-123",
  });
  return { tool, runMessageAction };
}

function sentIdempotencyKey(
  runMessageAction: MockInstance<typeof messageActionRunner.runMessageAction>,
  call: number,
) {
  const request = runMessageAction.mock.calls[call]?.[0] as
    | { params?: { idempotencyKey?: string } }
    | undefined;
  return request?.params?.idempotencyKey;
}

it("runs the bound session only after a settled, opted-in send", async ({ onTestFinished }) => {
  onTestFinished(resetPluginRuntimeStateForTest);
  await withOpenClawTestState({ prefix: "send-run-" }, async (state) => {
    const channel = "nextcloud-talk",
      accountId = "work",
      to = "nextcloud-talk:reviewroom";
    const sessionKey = "agent:main:nextcloud-talk:group:reviewroom";
    const storePath = state.agentDir() + "/openclaw-agent.sqlite";
    const config = { session: { store: storePath }, channels: { [channel]: { enabled: true } } };
    setRuntimeConfigSnapshot(config);
    const { nextcloudTalkPlugin } = await loadBundledPluginFacade<{
      nextcloudTalkPlugin: ChannelPlugin;
    }>({ pluginId: channel, artifactBasename: "api.js" });
    const post = vi.fn(
      async (): Promise<{ channel: string; messageId: string; roomId?: string }> => ({
        channel,
        messageId: "1",
        roomId: "reviewroom",
      }),
    );
    registerMessageChannel({
      ...createChannelTestPluginBase({
        id: channel,
        capabilities: { chatTypes: ["group"] },
        config: {
          listAccountIds: () => [accountId],
          defaultAccountId: () => accountId,
          resolveAccount: () => ({ enabled: true }),
          isConfigured: () => true,
        },
      }),
      messaging: nextcloudTalkPlugin.messaging,
      actions: {
        describeMessageTool: () => ({ actions: ["send"], singleLiteralText: true }),
      },
      outbound: { deliveryMode: "direct", chunker: (text) => [text], sendText: post },
    });
    await replaceSessionEntry(
      { agentId: "main", storePath, sessionKey },
      {
        sessionId: "bound",
        updatedAt: 1,
        chatType: "group",
        delivery: {
          kind: "external",
          route: { channel, accountId, target: { to } },
          context: { channel, accountId, to },
          origin: { provider: channel, accountId, to, chatType: "group" },
        },
      },
    );
    const sessionsSend = vi.fn(async (_id: string, _args: unknown) =>
      jsonResult({ status: "accepted" }),
    );
    const tool = createMessageTool({
      config,
      agentId: "main",
      agentSessionKey: "agent:main:main",
    });
    const sender = { ...tool, name: "sessions_send", label: "Sessions", execute: sessionsSend };
    const args = { action: "send", channel, target: to, message: "Review the agenda." };
    await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: "agent:main:main", assertToolAllowed: vi.fn() },
      async () => {
        await tool.execute("plain", args);
        expect(sessionsSend).not.toHaveBeenCalled();
        const stable = JSON.stringify(tool.parameters);
        expect(tool.parameters).toHaveProperty("properties.run");
        finalizeAgentToolAvailability([tool, sender]);
        await expect(tool.execute("raw", { ...args, run: true })).rejects.toThrow("sessions_send");
        const wrapped = wrapToolWithBeforeToolCallHook(sender, { config });
        for (const restricted of [true, false, false, true]) {
          finalizeAgentToolAvailability([tool, wrapped], {
            toolExecutionAllow: restricted ? ["message"] : ["message", "sessions_send"],
          });
          expect(JSON.stringify(tool.parameters)).toBe(stable);
          if (restricted) {
            await expect(tool.execute("limited", { ...args, run: true })).rejects.toThrow(
              "sessions_send",
            );
          } else {
            await expect(
              tool.execute("allowed", { ...args, run: true, message: "x".repeat(281) }),
            ).rejects.toThrow("shorten the request");
          }
        }
        finalizeAgentToolAvailability([tool]);
        expect(JSON.stringify(tool.parameters)).toBe(stable);
        await expect(tool.execute("filtered", { ...args, run: true })).rejects.toThrow(
          "sessions_send",
        );
        finalizeAgentToolAvailability([tool, wrapped]);
        expect(JSON.stringify(tool.parameters)).toBe(stable);
        await expect(
          tool.execute("long", { ...args, run: true, message: "x".repeat(281) }),
        ).rejects.toThrow("shorten the request or omit run");
        await expect(
          tool.execute("explicit-thread", { ...args, run: true, threadId: "topic-1" }),
        ).rejects.toThrow(
          "Nothing was posted; choose a bound group without a thread or omit run for a plain send.",
        );
        const postsBeforeMissing = post.mock.calls.length;
        await expect(
          tool.execute("missing", { ...args, run: true, target: "nextcloud-talk:unbound" }),
        ).rejects.toThrow(
          new Error(
            "Run needs one already bound conversation. Nothing was posted; choose a different bound group or omit run for a plain send.",
          ),
        );
        expect(post).toHaveBeenCalledTimes(postsBeforeMissing);
        expect(sessionsSend).not.toHaveBeenCalled();
        await expect(
          tool.execute("voice", {
            ...args,
            run: true,
            message: args.message + " [[audio_as_voice]]",
          }),
        ).rejects.toThrow("single text post");
        await expect(
          tool.execute("table", {
            ...args,
            run: true,
            message: "| Task | Owner |\n| --- | --- |\n| Agenda | Sam |",
          }),
        ).rejects.toThrow("without tables");
        initializeGlobalHookRunner(
          createMockPluginRegistry([
            { hookName: "message_sending", handler: () => ({ content: "x".repeat(281) }) },
          ]),
        );
        try {
          await expect(tool.execute("expanded", { ...args, run: true })).rejects.toThrow(
            "shorten the request or omit run",
          );
        } finally {
          resetGlobalHookRunner();
        }
        await expect(
          tool.execute("spoiler", { ...args, run: true, message: "Review ||draft||" }),
        ).rejects.toThrow("spoilers");
        initializeGlobalHookRunner(
          createMockPluginRegistry([
            { hookName: "message_sending", handler: () => ({ cancel: true }) },
          ]),
        );
        try {
          const cancelled = await tool.execute("suppressed", { ...args, run: true });
          expect(cancelled.details).toMatchObject({
            post: "not_posted",
            session: "not_started",
            notice: expect.stringContaining("Nothing was posted"),
          });
          expect(sessionsSend).not.toHaveBeenCalled();
        } finally {
          resetGlobalHookRunner();
        }
        const metadata = [
          markInboundContextLabel("Conversation info:"),
          "```json",
          JSON.stringify({ chat_id: "group:test", sender_id: "test-sender" }),
          "```",
        ].join("\n");
        const filtered = await tool.execute("early", { ...args, message: metadata, run: true });
        expect(filtered.details).toMatchObject({
          status: "suppressed",
          reason: "inbound_metadata_echo",
          post: "not_posted",
          session: "not_started",
        });
        const plain = await tool.execute("early-plain", { ...args, message: metadata });
        expect(plain.details).not.toHaveProperty("post");
        expect(plain.details).not.toHaveProperty("session");
        expect(sessionsSend).not.toHaveBeenCalled();
        expect(post).toHaveBeenCalledOnce();
        const result = await tool.execute("opt-in", {
          ...args,
          target: "room:reviewroom",
          message: "<think>private</think>" + args.message,
          run: true,
        });
        expect(result.details).toMatchObject({ post: "confirmed", session: "accepted" });
        expect(sessionsSend.mock.calls[0]?.slice(0, 2)).toEqual([
          "opt-in:run",
          { sessionKey, message: args.message, mode: "followup", timeoutSeconds: 0 },
        ]);
        expect(post).toHaveBeenCalledBefore(sessionsSend);
        for (const patch of [
          { message: "different text" },
          { sessionKey: "agent:main:nextcloud-talk:group:elsewhere" },
        ]) {
          const change = vi.fn(() => ({ params: patch }));
          initializeGlobalHookRunner(
            createMockPluginRegistry([{ hookName: "before_tool_call", handler: change }]),
          );
          try {
            const adjusted = await tool.execute("changed-" + Object.keys(patch)[0], {
              ...args,
              run: true,
              message: "Keep the post unchanged.",
            });
            expect(change).toHaveBeenCalledOnce();
            expect(adjusted.details).toMatchObject({
              post: "confirmed",
              session: "not_started",
              notice: expect.stringMatching(/do not repeat/i),
            });
            expect(sessionsSend).toHaveBeenCalledOnce();
          } finally {
            resetGlobalHookRunner();
          }
        }
        post.mockResolvedValueOnce({ channel, messageId: "2", roomId: "differentroom" });
        const mismatch = await tool.execute("mismatch", {
          ...args,
          run: true,
          message: "No turn for this receipt.",
        });
        expect(mismatch.details).toMatchObject({
          post: "unconfirmed",
          session: "not_started",
          notice: expect.stringContaining("Do not resend"),
        });
        expect(sessionsSend).toHaveBeenCalledOnce();
        post.mockResolvedValueOnce({ channel, messageId: "unlocated" });
        const unlocated = await tool.execute("id-only", {
          ...args,
          run: true,
          message: "A post without a room receipt.",
        });
        expect(unlocated.details).toMatchObject({
          post: "unconfirmed",
          session: "not_started",
          notice: expect.stringContaining("Do not resend"),
        });
        expect(sessionsSend).toHaveBeenCalledOnce();
        post.mockResolvedValueOnce({ channel, messageId: "unknown" });
        const unconfirmed = await tool.execute("unknown", {
          ...args,
          run: true,
          message: "Second agenda.",
        });
        expect(unconfirmed.details).toMatchObject({ post: "unconfirmed", session: "not_started" });
        const reset = Object.assign(new Error("connection dropped"), { code: "ECONNRESET" });
        post.mockRejectedValueOnce(reset);
        const dropped = await tool.execute("lost-ack", {
          ...args,
          run: true,
          message: "Review the follow-up.",
        });
        expect(dropped.details).toMatchObject({
          post: "unconfirmed",
          session: "not_started",
          notice: expect.stringContaining("Do not resend"),
        });
        expect(sessionsSend).toHaveBeenCalledOnce();
        post.mockRejectedValueOnce(Object.assign(new Error("upstream error"), { status: 502 }));
        const proxy = await tool.execute("proxy", {
          ...args,
          run: true,
          message: "Review the proxy case.",
        });
        expect(proxy.details).toMatchObject({
          post: "unconfirmed",
          session: "not_started",
          notice: expect.stringContaining("Do not resend"),
        });
        post.mockRejectedValueOnce(
          Object.assign(new Error("permission denied"), {
            status: 403,
            deliveryStatus: "rejected",
          }),
        );
        const denied = await tool.execute("refused", {
          ...args,
          run: true,
          message: "Rejected post.",
        });
        expect(denied.details).toMatchObject({
          post: "not_posted",
          session: "not_started",
          notice: expect.stringContaining("permission denied"),
        });
        post.mockRejectedValueOnce(
          new PlatformMessageNotDispatchedError("blocked before request", {
            cause: new Error("network policy"),
          }),
        );
        const blocked = await tool.execute("network-policy", {
          ...args,
          run: true,
          message: "Check the delivery.",
        });
        expect(blocked.details).toMatchObject({
          post: "not_posted",
          session: "not_started",
          notice: expect.stringContaining("blocked before request"),
        });
        expect(sessionsSend).toHaveBeenCalledOnce();
        vi.spyOn(messageActionRunner, "runMessageAction").mockRejectedValueOnce(reset);
        await expect(tool.execute("before-dispatch", { ...args, run: true })).rejects.toThrow(
          "connection dropped",
        );
        vi.mocked(messageActionRunner.runMessageAction).mockResolvedValueOnce({
          kind: "send",
          action: "send",
          channel,
          to,
          accountId,
          handledBy: "core",
          dryRun: false,
          payload: { ok: false, sentBeforeError: true, messageId: "part-1" },
          sendResult: {
            channel,
            to,
            via: "direct",
            mediaUrl: null,
            deliveryStatus: "partial_failed",
          },
        });
        const partial = await tool.execute("partial", { ...args, run: true });
        expect(partial.details).toMatchObject({
          post: "partial",
          session: "not_started",
          notice: expect.stringContaining("Do not resend"),
        });
        expect(sessionsSend).toHaveBeenCalledOnce();
        sessionsSend.mockRejectedValueOnce(
          new SessionAccessTargetChangedError("private stale session key"),
        );
        const replaced = await tool.execute("replaced", {
          ...args,
          run: true,
          message: "Check the latest agenda.",
        });
        expect(replaced.details).toMatchObject({
          post: "confirmed",
          session: "not_started",
          notice: expect.stringContaining("destination session changed"),
        });
        expect(JSON.stringify(replaced.details)).not.toContain("private stale session key");
        sessionsSend.mockRejectedValueOnce(new Error("unclassified after dispatch"));
        const uncertain = await tool.execute("uncertain", {
          ...args,
          run: true,
          message: "Check remaining work.",
        });
        expect(uncertain.details).toMatchObject({ post: "confirmed", session: "unknown" });
        const calls = sessionsSend.mock.calls.length;
        const acknowledged = {
          channel,
          messageId: "",
          target: { kind: "room", id: "reviewroom", acknowledgedWithoutId: true },
        } as const;
        for (const receipt of [
          { ...acknowledged, target: { kind: "room", id: "reviewroom" } },
          { ...acknowledged, roomId: "wrongroom" },
          { ...acknowledged, target: { ...acknowledged.target, id: "wrongroom" } },
          { ...acknowledged, messageId: "unknown" },
          { ...acknowledged, outcome: "not_sent" },
        ]) {
          post.mockResolvedValueOnce(receipt);
          const refused = await tool.execute("no-proof", { ...args, run: true });
          expect(refused.details).toMatchObject({ session: "not_started" });
        }
        expect(sessionsSend).toHaveBeenCalledTimes(calls);
        post.mockResolvedValueOnce(acknowledged);
        const created = await tool.execute("created-without-id", { ...args, run: true });
        expect(created.details).toMatchObject({ post: "confirmed", session: "accepted" });
        expect(sessionsSend).toHaveBeenCalledTimes(calls + 1);
        expect(sessionsSend.mock.calls.at(-1)?.slice(0, 2)).toEqual([
          "created-without-id:run",
          expect.objectContaining({ message: args.message, sessionKey }),
        ]);
      },
    );
  });
});

describe("message tool queued gateway delivery", () => {
  it.each([true, false])("preserves retry ownership for queued=%s", async (queued) => {
    const error = new GatewayClientRequestError({
      code: ErrorCodes.UNAVAILABLE,
      message: "connect ECONNREFUSED",
      ...(queued ? { details: { code: GatewayErrorDetailCodes.OUTBOUND_DELIVERY_QUEUED } } : {}),
    });
    const { tool, runMessageAction } = createFailingMessageTool(error);
    const pending = tool.execute("send", { action: "send", message: "hello" });
    if (!queued) {
      await expect(pending).rejects.toBe(error);
      return;
    }
    expect(await pending).toMatchObject({
      details: {
        status: "delivery_queued",
        delivered: false,
        message:
          "Delivery is pending: connect ECONNREFUSED. The gateway owns retry or reconciliation; delivery is not yet confirmed. Do not resend it.",
      },
    });
    await tool.execute("send-again", { action: "send", message: "hello" });
    expect(sentIdempotencyKey(runMessageAction, 0)).toBeDefined();
    expect(sentIdempotencyKey(runMessageAction, 1)).toBe(sentIdempotencyKey(runMessageAction, 0));
  });
});

it.each(["read", "edit", "delete", "pin", "unpin"] as const)(
  "rejects a missing scheduled account before resolving another provider's credentials for %s",
  async (action) => {
    const cfg: OpenClawConfig = {
      channels: {
        discord: { accounts: { creator: { token: "synthetic-creator-token" } } },
        slack: { botToken: "synthetic-root-slack-token" },
      },
    };
    const plugin = createChannelTestPluginBase({
      id: "slack",
      config: { listAccountIds: () => ["default"], resolveAccount: () => ({ enabled: true }) },
    });
    registerMessageChannel(plugin);
    const identity = {
      agentId: "main",
      runId: "scheduled-account-selection",
      sessionKey: "agent:main:cron:account-selection",
    };
    const token = mintMessageActionTurnCapability({
      ...identity,
      scheduled: {
        policy: {
          version: 1,
          mode: "account",
          ownerSessionKey: "agent:main:local-creator",
          ownerAccountId: "creator",
          ownerOrigin: { kind: "local" },
        },
        assertCurrent: () => {},
      },
    });
    const resolveSecrets = vi
      .spyOn(commandSecretGateway, "resolveCommandSecretRefsViaGateway")
      .mockRejectedValue(new Error("Credential preparation must not run for a missing account"));
    try {
      setRuntimeConfigSnapshot(cfg);
      const tool = createMessageTool({
        config: cfg,
        agentId: identity.agentId,
        runId: identity.runId,
        agentSessionKey: identity.sessionKey,
        agentAccountId: "creator",
        currentChannelProvider: "discord",
        messageActionTurnCapability: token,
        preparedMessageToolCatalog: EMPTY_CATALOG,
        admitScheduledInvocation: () => cfg,
      });
      await expect(
        tool.execute(action, {
          action,
          channel: "slack",
          target: "channel:C123",
          ...(action === "read" ? {} : { messageId: "100000000000000002" }),
          ...(action === "edit" ? { message: "Updated scheduled message" } : {}),
        }),
      ).rejects.toThrow('Unknown account "creator" for channel slack');
      expect(resolveSecrets).not.toHaveBeenCalled();
    } finally {
      revokeMessageActionTurnCapability(token);
      resetPluginRuntimeStateForTest();
    }
  },
);

describe("message tool prompt-cache contract", () => {
  it.each([false, true])(
    "preserves the serialized definition across delivery modes with sourceReplyOnly=%s",
    (sourceReplyOnly) => {
      const definitions = (["automatic", "message_tool_only", "automatic"] as const).map(
        (sourceReplyDeliveryMode) => {
          const tool = createMessageTool({
            config: {},
            preparedMessageToolCatalog: EMPTY_CATALOG,
            currentChannelProvider: "telegram",
            sourceReplyOnly,
            sourceReplyDeliveryMode,
          });
          return JSON.stringify({ description: tool.description, parameters: tool.parameters });
        },
      );

      expect(definitions[1]).toBe(definitions[0]);
      expect(definitions[2]).toBe(definitions[0]);
    },
  );
});

describe("message tool terminal source actions", () => {
  let turnCapability: string;
  afterEach(() => {
    revokeMessageActionTurnCapability(turnCapability);
    resetPluginRuntimeStateForTest();
  });

  it.each<{
    name: string;
    args: Record<string, unknown>;
    chatType?: "group";
    payload?: Record<string, unknown>;
    completes: boolean;
  }>([
    {
      name: "explicit terminal reaction",
      args: { messageId: "inbound-1", final: true },
      completes: true,
    },
    { name: "implicit current-message reaction", args: { final: true }, completes: true },
    {
      name: "normalized current conversation",
      args: { target: "channel:C12345678", final: true },
      completes: true,
    },
    {
      name: "normalized other conversation",
      args: { target: "channel:C87654321", final: true },
      completes: false,
    },
    { name: "group terminal reaction", args: { final: true }, chatType: "group", completes: true },
    { name: "acknowledgment reaction", args: {}, completes: false },
    { name: "nonterminal reaction", args: { final: false }, completes: false },
    {
      name: "added reaction receipt",
      args: { final: true },
      payload: { ok: true, added: "👍" },
      completes: true,
    },
    {
      name: "native WhatsApp/Telegram removal receipt",
      args: { final: true, remove: true },
      payload: { ok: true, removed: true },
      completes: false,
    },
    {
      name: "native empty-emoji removal receipt",
      args: { final: true, emoji: "" },
      payload: { ok: true, removed: true },
      completes: false,
    },
    {
      name: "provider-neutral removal success",
      args: { final: true, remove: true },
      payload: { ok: true },
      completes: false,
    },
    { name: "blank reaction", args: { final: true, emoji: "  " }, completes: false },
    { name: "missing reaction", args: { final: true, emoji: undefined }, completes: false },
    {
      name: "another message",
      args: { messageId: "other-message", final: true },
      completes: false,
    },
    { name: "another conversation", args: { target: "C87654321", final: true }, completes: false },
    { name: "failed reaction", args: { final: true }, payload: { ok: false }, completes: false },
    {
      name: "partial reaction",
      args: { final: true },
      payload: { ok: false, sentBeforeError: true },
      completes: false,
    },
    {
      name: "no-op reaction",
      args: { final: true },
      payload: { ok: true, applied: false },
      completes: false,
    },
    { name: "dry-run reaction", args: { final: true, dryRun: true }, completes: false },
    {
      name: "terminal send",
      args: { action: "send", message: "Done", final: true },
      completes: true,
    },
  ])("records completion only for $name", async ({ args, chatType, payload, completes }) => {
    const handleAction = vi.fn(
      async ({ action, params, toolContext }: ChannelMessageActionContext) => {
        if (action === "react") {
          expect(resolveReactionMessageId({ args: params, toolContext })).toBe(
            args.messageId ?? "inbound-1",
          );
        }
        return jsonResult(payload ?? { ok: true });
      },
    );
    registerMessageChannel(
      {
        ...workspaceTestPlugin,
        actions: {
          describeMessageTool: () => ({ actions: ["send", "react"] }),
          providerOwnedReadGates: true,
          handleAction,
        },
      },
      "bundled",
    );
    const source = {
      currentChannelProvider: "workspace",
      currentChannelId: "C12345678",
      currentMessagingTarget: "C12345678",
      currentMessageId: "inbound-1",
      currentChatType: chatType ?? ("direct" as const),
    };
    const sessionKey = `agent:main:workspace:${source.currentChatType}:C12345678`;
    turnCapability = mintMessageActionTurnCapability({
      agentId: "main",
      runId: "terminal-action",
      sessionKey,
      requesterAccountId: "default",
      toolContext: source,
    });
    setRuntimeConfigSnapshot(workspaceConfig);
    const tool = createMessageTool({
      config: workspaceConfig,
      agentSessionKey: sessionKey,
      agentId: "main",
      runId: "terminal-action",
      agentAccountId: "default",
      messageActionTurnCapability: turnCapability,
      ...source,
      sourceReplyDeliveryMode: "automatic",
    });

    const result = await tool.execute("terminal-action", { action: "react", emoji: "👍", ...args });

    expect(handleAction).toHaveBeenCalledTimes(args.dryRun ? 0 : 1);
    if (completes) {
      expect(result.details).toHaveProperty("messageDelivery.sourceReplyDelivered", true);
    } else {
      expect(result.details).not.toHaveProperty("messageDelivery.sourceReplyDelivered");
    }
    expect(
      isDeliveredMessageToolOnlySourceReplyResult({
        sourceReplyDeliveryMode: "automatic",
        toolName: "message",
        args: { action: "react", ...args },
        result,
      }),
    ).toBe(completes);
    if (!args.dryRun) {
      const assistant = buildEmbeddedRunnerAssistant({
        content: [{ type: "text", text: "NO_REPLY" }],
      });
      const delivery = readEmbeddedMessageDeliveryFact(
        readToolResultDetails(result)?.messageDelivery,
      );
      const attempt = makeEmbeddedRunnerAttempt({
        assistantTexts: ["NO_REPLY"],
        lastAssistant: assistant,
        currentAttemptAssistant: assistant,
        sourceReplyDelivered: delivery?.sourceReplyDelivered,
        toolMetas: [{ toolName: "message", replaySafe: false }],
        itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
      });
      const finalization = resolveSettledTurnFinalizationRequest({
        runParams: {
          sessionId: "terminal-action",
          runId: "terminal-action",
          workspaceDir: "/tmp/openclaw-test",
          prompt: "React to this message without a text reply",
          timeoutMs: 60_000,
          trigger: "user",
          terminalReplyExpectation: "required",
        },
        attempt,
        activeErrorContext: { provider: "openai", model: "gpt-5.6-luna" },
        modelApi: "openai-responses",
        executionContract: undefined,
        payloadsWithToolMedia: [],
        hasTerminalToolPresentation: false,
        terminalState: resolveEmbeddedRunAttemptTerminalState({ attempt, assistant }),
        settledTurnFinalizationAvailable: true,
      });
      expect(finalization).toBeNull();
    }
  });
});

describe("message tool group thread replies", () => {
  const sessionKey = "agent:main:workspace:group:C12345678:thread:42";
  const bootPrompt =
    "When you wake up each morning, send a thoughtful greeting to the operator over the configured channel.";
  afterEach(() => {
    resetPluginRuntimeStateForTest();
    clearBootEchoContextForSession(sessionKey);
  });

  it.each([
    { name: "no accompanying text", message: undefined },
    { name: "boot echo", message: bootPrompt },
    {
      name: "internal runtime context",
      message:
        "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nBOOT.md:\nWake up and report.\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
    },
    {
      name: "inbound delivery metadata",
      message:
        "Delivery: Final assistant text is not automatically delivered in this run. Use the `message` tool to send user-visible output.",
    },
  ])("sends a native location without an attribution caption after $name", async ({ message }) => {
    setBootEchoContextForSession(sessionKey, bootPrompt);
    const received: Record<string, unknown>[] = [];
    registerMessageChannel({
      ...workspaceTestPlugin,
      actions: {
        describeMessageTool: () => ({ actions: ["send"] }),
        handleAction: async ({ params }) => {
          received.push(params);
          return jsonResult({ ok: true, messageId: "location-1" });
        },
      },
    } satisfies ChannelPlugin);
    setRuntimeConfigSnapshot(workspaceConfig);
    const tool = createMessageTool({
      config: workspaceConfig,
      agentSessionKey: sessionKey,
      currentChannelProvider: "workspace",
      currentChannelId: "C12345678",
      currentMessagingTarget: "C12345678",
      currentThreadTs: "42",
    });
    const participant = { agentId: "reviewer", name: "Reviewer" };
    const location = { latitude: 48.858844, longitude: 2.294351 };
    await withGroupThreadTurn(
      {
        turn: { ...participant, round: 1, messageId: "inbound-1" },
        participant,
        formatReply: (text, agent) => `**${agent.name}**\n${text}`,
        recordReply: vi.fn(),
      },
      () => tool.execute("source-location", { action: "send", message, location }),
    );

    expect(received).toEqual([expect.objectContaining({ message: "", location })]);
  });

  it.each(["telegram", "slack", "discord"] as const)(
    "labels source replies and observes only successful final text in the originating %s thread",
    async (channel) => {
      const sourceThread = channel === "discord" ? "123" : "42";
      registerMessageChannel({
        ...createChannelTestPluginBase({ id: channel }),
        threading: { threadAddressing: channel === "slack" ? "message" : "address" },
        actions: {
          describeMessageTool: () => ({ actions: ["send", "edit"] }),
          messageActionTargetAliases: {
            edit: { aliases: ["messageId"], deliveryTargetAliases: [] },
          },
        },
      } satisfies ChannelPlugin);
      const delivered: unknown[] = [];
      const recordReply = vi.fn();
      const sendingHook = vi.fn<() => MessageSendingHookResult>();
      const hookRunner = createHookRunner(
        createMockPluginRegistry([{ hookName: "message_sending", handler: sendingHook }]),
      );
      setRuntimeConfigSnapshot({});
      vi.spyOn(messageActionRunner, "runMessageAction").mockImplementation(
        async ({ action, params }: MessageActionInput): Promise<MessageActionResult> => {
          if (action !== "send" && action !== "edit") {
            throw new Error(`Unexpected fixture action: ${action}`);
          }
          const target = typeof params.target === "string" ? params.target : "123";
          if (String(params.message).includes("Failed reply")) {
            throw new Error("delivery failed");
          }
          let hookResult: MessageSendingHookResult | undefined;
          if (String(params.message).includes("hook")) {
            sendingHook.mockReturnValue(
              String(params.message).includes("Cancelled")
                ? { cancel: true }
                : String(params.message).includes("Pass-through")
                  ? {}
                  : { content: "Rewritten visible final" },
            );
            hookResult = await hookRunner.runMessageSending(
              {
                to: target,
                content: String(params.message),
                ...(channel === "discord"
                  ? {}
                  : {
                      [channel === "slack" ? "replyToId" : "threadId"]:
                        typeof params.threadId === "string" ? params.threadId : sourceThread,
                    }),
              },
              { channelId: channel },
            );
            if (String(params.message).includes("Original before hook")) {
              sendingHook.mockReturnValue({ content: "Nested rewritten notification" });
              const nested = await hookRunner.runMessageSending(
                { to: "999", content: "Nested notification", threadId: "42" },
                { channelId: channel },
              );
              delivered.push(nested?.content);
            }
          }
          if (!hookResult?.cancel) {
            delivered.push(hookResult?.content ?? params.message);
          }
          const common = {
            channel,
            handledBy: "plugin" as const,
            payload: {
              ok: true,
              messageId: hookResult?.cancel ? "suppressed" : "outbound-1",
              receipt: {
                threadId: params.threadId === null ? undefined : (params.threadId ?? sourceThread),
              },
            },
            dryRun: false,
          };
          return action === "send"
            ? {
                ...common,
                kind: "send",
                action,
                to: String(params.message).includes("Redirected reply") ? "999" : target,
              }
            : { ...common, kind: "action", action };
        },
      );
      const tool = createMessageTool({
        config: {},
        agentSessionKey: `agent:reviewer:${channel}:group:123:thread:${sourceThread}`,
        currentChannelProvider: channel,
        currentChannelId: "123",
        currentMessagingTarget: "123",
        currentThreadTs: sourceThread,
      });
      const participant = { agentId: "reviewer", name: "Reviewer" };
      await withGroupThreadTurn(
        {
          turn: { ...participant, round: 1, messageId: "inbound-1" },
          participant,
          formatReply: (text, agent) => `**${agent.name}**\n${text}`,
          recordReply,
        },
        async () => {
          const send = (args: Record<string, unknown>) =>
            tool.execute("source-reply", { action: "send", ...args });
          await send({ message: "Final reply" });
          await send({ message: "Progress", final: false });
          await send({ message: "Original before hook" });
          await send({ message: "Other room before hook", target: "999" });
          await send({ message: `${"a".repeat(3_986)}🥐 Pass-through hook` });
          await send({ message: "Cancelled by hook" });
          await send({ message: "Other room", target: "999" });
          await send({ message: "Other thread", target: "123", threadId: "99" });
          await send({ message: "Top-level send", target: "123", threadId: null });
          await send({ message: "Redirected reply" });
          await send({ message: "NO_REPLY" });
          await send({ mediaUrl: "https://example.com/group-thread.png" });
          await send({
            action: "edit",
            message: "Edited final",
            target: "123",
            threadId: sourceThread,
            messageId: "outbound-1",
          });
          await send({
            action: "edit",
            message: "Unplaced edit",
            target: "123",
            messageId: "other-message",
          });
          await expect(send({ message: "Failed reply" })).rejects.toThrow("delivery failed");
        },
      );
      expect(delivered).toEqual([
        "**Reviewer**\nFinal reply",
        "**Reviewer**\nProgress",
        "Nested rewritten notification",
        "**Reviewer**\nRewritten visible final",
        "Rewritten visible final",
        `**Reviewer**\n${"a".repeat(3_986)}🥐 Pass-through hook`,
        "Other room",
        "Other thread",
        "Top-level send",
        "**Reviewer**\nRedirected reply",
        "**Reviewer**\nNO_REPLY",
        "**Reviewer**\n",
        "**Reviewer**\nEdited final",
        "Unplaced edit",
      ]);
      expect(recordReply.mock.calls).toEqual([
        [{ text: "Final reply" }],
        [{ text: "**Reviewer**\nRewritten visible final" }],
        [{ text: `**Reviewer**\n${"a".repeat(3_986)}` }],
        [{ text: "NO_REPLY" }],
        [{ mediaUrl: "https://example.com/group-thread.png" }],
        [{ text: "Edited final" }],
      ]);
    },
  );
});
