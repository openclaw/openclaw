import fs from "node:fs";
import path from "node:path";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi } from "vitest";
import { resolveEffectiveRunTerminalReplyExpectation } from "../auto-reply/reply/source-reply-delivery-mode.js";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { SessionEntry } from "../config/sessions.js";
import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { markMcpLoopbackToolCallStarted } from "../gateway/mcp-http.loopback-runtime.js";
import { createExecRequestOwner } from "../infra/exec-request-context.js";
import type { CliBackendPlugin } from "../plugins/cli-backend.types.js";
import type { RunExit } from "../process/supervisor/types.js";
import { readAssistantDisplayContent } from "../shared/assistant-display-content.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import {
  claudeBlockStart,
  claudeBlockStop,
  claudeMessageStart,
  claudeMessageStop,
  claudeTextDelta,
} from "./cli-output.test-helpers.js";
import { supervisorSpawnMock, type createManagedRun } from "./cli-runner.test-support.js";
import type { PreparedCliRunContext, RunCliAgentParams } from "./cli-runner/types.js";
import { applyCliSessionBindingResult, getCliSessionBinding } from "./cli-session.js";
import { resolveSourceReplyDelivery } from "./embedded-agent-runner/delivery-evidence.js";
import type { EmbeddedAgentRunResult } from "./embedded-agent-runner/types.js";
import { FailoverError, hasModelFallbackStop } from "./failover-error.js";
import { extractStoredAssistantText } from "./tools/chat-history-text.js";
import { createMessageTool } from "./tools/message-tool-execution.js";

export function registerCliReplyCompletionTests({
  createContext,
  completeToolCall,
  makeManagedRun,
  admitContext,
  run,
  createSessionFixture,
  sessionParams,
  readTranscriptMessages,
}: {
  createContext: (params: Partial<RunCliAgentParams>) => PreparedCliRunContext;
  completeToolCall: (
    call: Parameters<typeof markMcpLoopbackToolCallStarted>[0],
    result: unknown,
  ) => void;
  makeManagedRun: (overrides?: Partial<RunExit>) => ReturnType<typeof createManagedRun>;
  admitContext: (context: PreparedCliRunContext) => Promise<{ close: () => void }>;
  run: (context: PreparedCliRunContext) => Promise<EmbeddedAgentRunResult>;
  createSessionFixture: (params: { sessionKey: string }) => {
    dir: string;
    sessionTarget: SessionTranscriptRuntimeTarget;
  };
  sessionParams: (
    sessionTarget: SessionTranscriptRuntimeTarget,
    workspaceDir: string,
  ) => Partial<RunCliAgentParams>;
  readTranscriptMessages: (sessionTarget: SessionTranscriptRuntimeTarget) => Promise<unknown[]>;
}) {
  type SpawnInput = Parameters<Parameters<typeof supervisorSpawnMock.mockImplementationOnce>[0]>[0];
  const captureMessage = (input: SpawnInput, args: Record<string, unknown>, result: unknown) =>
    completeToolCall(
      { captureKey: input.env?.OPENCLAW_MCP_CLI_CAPTURE_KEY ?? "", toolName: "message", args },
      result,
    );
  const emitResult = (input: SpawnInput, result = SILENT_REPLY_TOKEN) =>
    input.onStdout?.(
      `${JSON.stringify({ type: "result", session_id: "claude-session", result })}\n`,
    );

  it.each([
    { name: "owed", succeeds: true },
    { name: "optional", succeeds: true },
    { name: "empty target", args: { target: "", final: undefined }, succeeds: true },
    { name: "whitespace", args: { target: " " }, text: " no_reply ", succeeds: true },
    {
      name: "direct alias",
      args: { to: "user:123" },
      params: { sessionKey: "agent:main:discord:direct:123", currentChannelId: "user:123" },
      succeeds: true,
    },
    {
      name: "default progress",
      args: { final: undefined },
      params: { messageToolFinalByDefault: false },
    },
    { name: "progress", args: { final: false } },
    { name: "elsewhere", args: { target: "channel:other" } },
    { name: "partial" },
    { name: "pending" },
    { name: "subagent", params: { sessionKey: "agent:main:subagent:child" } },
    { name: "child lane", params: { lane: "subagent" } },
    { name: "private", params: { privateCompletion: true } },
    {
      name: "MCP",
      params: { inputProvenance: { kind: "internal_system", sourceTool: "exec", mcpTask: true } },
    },
    { name: "automatic", params: { sourceReplyDeliveryMode: "automatic" } },
    {
      name: "restart",
      params: {
        inputProvenance: { kind: "internal_system", sourceTool: "restart" },
        execCompletion: undefined,
      },
    },
    { name: "empty output", text: "" },
    { name: "blank output", text: "  " },
  ] as const)(
    "settles a Discord exec send before NO_REPLY ($name)",
    async ({
      name,
      args,
      params,
      text,
      succeeds,
    }: {
      name: string;
      args?: Record<string, unknown>;
      params?: Partial<RunCliAgentParams>;
      text?: string;
      succeeds?: boolean;
    }) => {
      const owner = createExecRequestOwner({ runId: "original" });
      owner.unansweredUserReply = name !== "optional";
      const inputProvenance = { kind: "internal_system", sourceTool: "exec" } as const;
      const terminalReplyExpectation = resolveEffectiveRunTerminalReplyExpectation({
        inputProvenance,
        terminalReplyExpectation: "optional",
        internalEventExecution: {
          execRequestOwners: [owner],
          onStarted: vi.fn(),
          onTerminal: vi.fn(),
        },
      });
      expect(terminalReplyExpectation).toBe(name === "optional" ? "optional" : "result-required");
      const context = createContext({
        sessionKey: "agent:main:discord:channel:room",
        messageChannel: "discord",
        currentChannelId: "channel:room",
        sourceReplyDeliveryMode: "message_tool_only",
        execCompletion: true,
        inputProvenance,
        terminalReplyExpectation,
        ...params,
      });
      context.reusableCliSession = { mode: "reuse", sessionId: "claude-session" };
      context.backendResolved.config.output = "jsonl";
      supervisorSpawnMock.mockImplementationOnce(async (input) => {
        const send = { action: "send", message: "Done", final: true, ...args };
        if (name === "pending") {
          captureMessage(
            input,
            { action: "send", message: "Working", final: false },
            { status: "sent" },
          );
        }
        const current = name !== "elsewhere" && name !== "partial";
        captureMessage(
          input,
          send,
          name === "pending"
            ? { details: { status: "pending" } }
            : {
                details: {
                  sourceReplyRoute: current ? "current-source" : undefined,
                  messageDelivery: {
                    status: "settled",
                    partialDelivery: name === "partial",
                    sourceReplyDelivered: current,
                    createdThreadIds: [],
                  },
                },
              },
        );
        emitResult(input, text);
        return makeManagedRun();
      });

      const result = await run(context);
      expect(supervisorSpawnMock).toHaveBeenCalledOnce();
      if (succeeds) {
        expect(result.didDeliverSourceReplyViaMessageTool).toBe(true);
        expect(result.messagingToolSentTargets?.[0]?.sourceReplyFinal).toBe(true);
        expect(resolveSourceReplyDelivery(result)).toBe("delivered");
        expect(result.payloads).toBeUndefined();
        expect(result.meta.error).toBeUndefined();
      } else {
        expect(result.meta.error).toMatchObject({ kind: "incomplete_turn", fallbackSafe: false });
      }
    },
  );

  it("recognizes a WhatsApp LID media delivery before NO_REPLY", async () => {
    const { createChannelHandler } = await import("../infra/outbound/deliver-channel.js");
    const { annotateSourceDelivery } =
      await import("../infra/outbound/message-action-result-acceptance.js");
    const { buildGatewayDeliveryPayload } =
      await import("../gateway/server-methods/message-operation-result.js");
    const channelRuntimeContext = await import("../infra/channel-runtime-context.js");
    const {
      captureActivePluginRegistrySnapshot,
      restoreActivePluginRegistrySnapshot,
      setActivePluginRegistry,
    } = await import("../plugins/runtime.js");
    const { createTestRegistry } = await import("../test-utils/channel-plugins.js");
    const { whatsappPlugin } = await loadBundledPluginFacade<{ whatsappPlugin: ChannelPlugin }>({
      pluginId: "whatsapp",
      artifactBasename: "channel-plugin-api.js",
    });
    const to = "+15551234567";
    const sessionKey = `agent:main:whatsapp:direct:${to}`;
    const { dir } = createSessionFixture({ sessionKey });
    const mediaUrl = path.join(dir, "report.pdf");
    fs.writeFileSync(mediaUrl, "%PDF-1.4\nsynthetic report\n%%EOF");
    const cfg: OpenClawConfig = {
      channels: {
        whatsapp: {
          accounts: { default: { authDir: path.join(dir, "auth") } },
          allowFrom: [to],
        },
      },
    };
    const controller = {
      getActiveListener: () => ({
        sendComposingTo: async () => {},
        sendMessage: async () => ({
          kind: "media",
          messageId: "wa-lid-reply",
          keys: [{ id: "wa-lid-reply", remoteJid: "987654321@lid", fromMe: true }],
          providerAccepted: true,
        }),
      }),
      getCurrentSock: () => ({
        signalRepository: {
          lidMapping: {
            getPNForLID: async (jid: string) =>
              jid === "987654321@lid" ? "15551234567@s.whatsapp.net" : null,
          },
        },
      }),
    };
    const runtimeContext = vi
      .spyOn(channelRuntimeContext, "getChannelRuntimeContext")
      .mockImplementation(({ channelId, accountId }) =>
        channelId === "whatsapp" && accountId === "default" ? controller : undefined,
      );
    const registrySnapshot = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "whatsapp", source: "test", plugin: whatsappPlugin }]),
    );
    onTestFinished(() => {
      runtimeContext.mockRestore();
      restoreActivePluginRegistrySnapshot(registrySnapshot);
    });
    const handler = await createChannelHandler({
      cfg,
      channel: "whatsapp",
      to,
      mediaAccess: { localRoots: [dir] },
    });
    const toolContext = {
      currentChannelProvider: "whatsapp",
      currentChannelId: to,
      currentMessagingTarget: to,
      currentChatType: "direct" as const,
    };
    const args = { action: "send", message: "Report", media: mediaUrl };
    const context = createContext({
      sessionKey,
      runId: "whatsapp-lid-source-reply",
      config: cfg,
      messageChannel: "whatsapp",
      currentChannelId: to,
      sourceReplyDeliveryMode: "automatic",
      terminalReplyExpectation: "required",
      trigger: "user",
    });
    context.backendResolved.config.output = "jsonl";
    let deliveredPayload: unknown;
    supervisorSpawnMock.mockImplementationOnce(async (input) => {
      const delivery = await handler.sendMedia(args.message, mediaUrl);
      const result = await annotateSourceDelivery(
        {
          kind: "send",
          channel: "whatsapp",
          action: "send",
          handledBy: "core",
          to,
          payload: {
            channel: "whatsapp",
            to,
            result: buildGatewayDeliveryPayload({
              runId: "whatsapp-lid-source-reply",
              channel: "whatsapp",
              result: { ...delivery },
            }),
          },
          dryRun: false,
        },
        {
          cfg,
          params: { ...args, target: to },
          channel: "whatsapp",
          channelPlugin: whatsappPlugin,
          mediaAccess: { localRoots: [dir] },
          dryRun: false,
          input: {
            cfg,
            action: "send",
            params: args,
            sessionKey,
            sourceReplySessionKey: sessionKey,
            messageActionAuthorization: { toolContext },
          },
        },
        false,
      );
      deliveredPayload = result.payload;
      captureMessage(input, args, { details: result.payload });
      input.onStdout?.(`${JSON.stringify({ type: "result", result: SILENT_REPLY_TOKEN })}\n`);
      return makeManagedRun();
    });

    const result = await run(context);

    expect(deliveredPayload).toMatchObject({ sourceReplyRoute: "current-source" });
    expect(result.didDeliverSourceReplyViaMessageTool).toBe(true);
    expect(result.meta.error).toBeUndefined();
    expect(result.meta.terminalReply).toEqual({ disposition: "silent" });
    expect(result.payloads).toBeUndefined();
  });

  it.each([
    { raw: "NO_REPLY\nNO_REPLY", visible: "NO_REPLY" },
    { raw: "NO_REPLY\nNO_REPLY\nVisible answer", visible: "NO_REPLY\nVisible answer" },
  ])("preserves raw CLI output through stored-history reload: $raw", async ({ raw, visible }) => {
    const sessionKey = "agent:main:telegram:direct:cli-raw-history";
    const { dir, sessionTarget } = createSessionFixture({ sessionKey });
    const context = createContext({
      sessionKey,
      runId: "cli-raw-history",
      ...sessionParams(sessionTarget, dir),
      storePath: sessionTarget.storePath,
      persistAssistantTranscript: true,
      messageChannel: "telegram",
    });
    supervisorSpawnMock.mockResolvedValueOnce(makeManagedRun({ stdout: raw }));

    const result = await run(context);
    const messages = await readTranscriptMessages(sessionTarget);

    expect(result.meta.terminalReply).toEqual({ disposition: "visible", text: visible });
    expect(result.payloads).toEqual([{ text: visible }]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: raw }],
    });
    expect(extractStoredAssistantText(messages[0])).toBe(visible);
  });

  it.each(["abort", "timeout", "session-expired", "fork-abort"] as const)(
    "does not replay delivery and resumes valid history after %s",
    async (failure) => {
      supervisorSpawnMock.mockImplementationOnce(async (input) => {
        captureMessage(
          input,
          {
            action: "send",
            channel: "telegram",
            target: "chat123",
            message: "progress before interruption",
            mediaUrl: "https://example.com/done.png",
            final: false,
          },
          { status: "sent" },
        );
        if (failure === "fork-abort") {
          input.onStdout?.(
            `${JSON.stringify({ type: "system", subtype: "init", session_id: "fork-successor" })}\n`,
          );
        }
        if (failure === "abort" || failure === "fork-abort") {
          throw new DOMException("Stopped by user", "AbortError");
        }
        if (failure === "session-expired") {
          throw new FailoverError("Native session expired", { reason: "session_expired" });
        }
        return makeManagedRun({
          reason: "no-output-timeout",
          exitCode: null,
          exitSignal: "SIGKILL",
          durationMs: 200,
          timedOut: true,
          noOutputTimedOut: true,
        });
      });
      const context = createContext({
        sessionKey: "agent:main:delivered-interruption",
        runId: "run-delivered-interruption",
      });
      context.reusableCliSession = { mode: "reuse", sessionId: "retained-cli-session" };
      context.openClawHistoryPrompt = "Earlier conversation history";
      const binding = { sessionId: "retained-cli-session", resumeCheckpointId: "prior-answer" };
      const entry: SessionEntry = {
        sessionId: "s1",
        updatedAt: 1,
        cliSessionBindings: { "claude-cli": binding },
      };

      if (failure === "fork-abort") {
        context.preparedBackend.backend.resumeArgs = ["--resume", "{sessionId}"];
        context.preparedBackend.backend.forkArg = "--fork-session";
        context.preparedBackend.backend.output = "jsonl";
        context.params.forkCliSessionOnResume = true;
        context.params.claimCliSessionFork = async () => true;
        context.params.persistCliSessionForkSuccessor = async (sessionId) => {
          entry.cliSessionBindings = { "claude-cli": { sessionId } };
        };
        onTestFinished((await admitContext(context)).close);
      }
      const result = await run(context);
      if (failure === "fork-abort") {
        expect(getCliSessionBinding(entry, "claude-cli")?.sessionId).toBe("fork-successor");
      }
      applyCliSessionBindingResult(entry, "claude-cli", result.meta.agentMeta);

      expect(result.didSendViaMessagingTool).toBe(true);
      expect(result.messagingToolSentTexts).toEqual(["progress before interruption"]);
      expect(result.messagingToolSentMediaUrls).toEqual(["https://example.com/done.png"]);
      expect(result.messagingToolSentTargets).toEqual([
        expect.objectContaining({ tool: "message", provider: "telegram", to: "chat123" }),
      ]);
      expect(result.meta.executionTrace?.attempts?.[0]?.result).toBe("error");
      expect(result.meta.agentMeta?.contextTokens).toBe(150_000);
      expect(supervisorSpawnMock).toHaveBeenCalledTimes(1);
      const retained = getCliSessionBinding(entry, "claude-cli");
      const invalidated = failure === "session-expired" || failure === "fork-abort";
      expect(retained).toEqual(invalidated ? undefined : binding);

      supervisorSpawnMock.mockImplementationOnce(async () => makeManagedRun({ stdout: "status" }));
      const next = createContext({});
      next.reusableCliSession = retained
        ? { mode: "reuse", sessionId: retained.sessionId }
        : { mode: "none" };
      next.preparedBackend.backend.resumeArgs = ["--resume", "{sessionId}"];
      await run(next);
      const spawn = supervisorSpawnMock.mock.calls[1]?.[0];
      if (spawn?.mode !== "child") {
        throw new Error("Expected the next CLI turn to spawn a child process");
      }
      const argv = spawn.argv;
      if (invalidated) {
        expect(argv).not.toContain("--resume");
      } else {
        expect(argv).toEqual(expect.arrayContaining(["--resume", "retained-cli-session"]));
      }
    },
  );

  it.each([
    { name: "source progress", expected: "success", text: SILENT_REPLY_TOKEN },
    { name: "empty source progress", expected: "error", text: "" },
  ] as const)("settles $name without replaying a send", async ({ expected, text }) => {
    supervisorSpawnMock.mockImplementationOnce(async (input) => {
      captureMessage(
        input,
        {
          action: "send",
          channel: "telegram",
          target: "chat123",
          message: "sent without a terminal reply",
          final: false,
        },
        { status: "sent" },
      );
      emitResult(input, text);
      return makeManagedRun();
    });
    const context = createContext({
      sessionKey: "agent:main:telegram:direct:chat123",
      runId: "run-required-source-delivery",
      sourceReplyDeliveryMode: "message_tool_only",
      messageChannel: "telegram",
      currentChannelId: "chat123",
      terminalReplyExpectation: "required",
      trigger: "user",
    });
    context.backendResolved.config.output = "jsonl";

    const result = await run(context);

    expect(result.didSendViaMessagingTool).toBe(true);
    if (expected === "success") {
      expect(result.meta.terminalReply).toEqual({ disposition: "silent" });
      expect(result.payloads).toBeUndefined();
    } else {
      expect(result.meta.error).toMatchObject({ kind: "incomplete_turn", fallbackSafe: false });
      expect(result.payloads).toEqual([
        {
          text: "No answer was returned. Ask again if you still need one.",
          isError: true,
          isStatusNotice: true,
        },
      ]);
    }
  });

  it("does not mistake internal CLI WebChat progress for a final result", async () => {
    const sessionKey = "agent:main:webchat:dm:cli-internal-source";
    const { dir, sessionTarget } = createSessionFixture({ sessionKey });
    const config: OpenClawConfig = {
      agents: { entries: { main: { workspace: dir } } },
    };
    setRuntimeConfigSnapshot(config);
    const context = createContext({
      sessionKey,
      runId: "cli-internal-source",
      ...sessionParams(sessionTarget, dir),
      config,
      messageChannel: "webchat",
      messageProvider: "webchat",
      sourceReplyDeliveryMode: "message_tool_only",
      inputProvenance: { kind: "internal_system" },
    });
    context.backendResolved.config.output = "jsonl";
    const tool = createMessageTool({
      config,
      preparedMessageToolCatalog: { version: 0, channels: [], getChannel: () => undefined },
      currentChannelProvider: "webchat",
      sourceReplyDeliveryMode: "message_tool_only",
      agentSessionKey: sessionKey,
      runSessionKey: sessionKey,
      sessionId: sessionTarget.sessionId,
      agentId: "main",
      runId: context.params.runId,
    });
    const text = "Checking…";
    supervisorSpawnMock.mockImplementationOnce(async (input) => {
      const args = { action: "send", message: text, final: false };
      const toolResult = await tool.execute("cli-internal-source-send", args);
      expect(toolResult.details).toMatchObject({
        deliveryStatus: "sent",
        sourceReplySink: "internal-ui",
        sourceReplyTranscriptOwner: true,
      });
      captureMessage(input, args, toolResult);
      emitResult(input);
      return makeManagedRun();
    });

    const result = await run(context);

    const assistantMessages = (await readTranscriptMessages(sessionTarget)).filter(
      (message) => isRecord(message) && message.role === "assistant",
    );
    expect(assistantMessages.map(readAssistantDisplayContent)).toEqual([[{ type: "text", text }]]);
    expect(result.payloads).toEqual([{ text }]);
    expect(result.didSendViaMessagingTool).toBe(true);
    expect(result.messagingToolSentTexts).toEqual([text]);
    expect(result.meta.error).toMatchObject({ kind: "incomplete_turn", fallbackSafe: false });
    expect(result.meta.terminalReply).toEqual({ disposition: "empty" });
  });

  it("ends a Control UI child-result turn at its final message-tool answer", async () => {
    const sessionKey = "agent:main:dashboard:cli-child-result";
    const { dir, sessionTarget } = createSessionFixture({ sessionKey });
    const config: OpenClawConfig = { agents: { entries: { main: { workspace: dir } } } };
    setRuntimeConfigSnapshot(config);
    const inputProvenance = {
      kind: "inter_session" as const,
      sourceSessionKey: "agent:main:subagent:child",
      sourceTool: "subagent_announce",
    };
    const context = createContext({
      sessionKey,
      runId: "cli-child-result",
      ...sessionParams(sessionTarget, dir),
      config,
      messageChannel: "webchat",
      messageProvider: "webchat",
      sourceReplyDeliveryMode: "automatic",
      terminalReplyExpectation: "required",
      inputProvenance,
    });
    context.backendResolved.config.output = "jsonl";
    const tool = createMessageTool({
      config,
      preparedMessageToolCatalog: { version: 0, channels: [], getChannel: () => undefined },
      currentChannelProvider: "webchat",
      sourceReplyDeliveryMode: "automatic",
      agentSessionKey: sessionKey,
      runSessionKey: sessionKey,
      sessionId: sessionTarget.sessionId,
      agentId: "main",
      runId: context.params.runId,
      inputProvenance,
    });
    const text = "Your corrected dates are in.";
    supervisorSpawnMock.mockImplementationOnce(async (input) => {
      const args = { action: "send", message: text, final: true };
      const toolResult = await tool.execute("cli-child-result-send", args);
      expect(toolResult.content).toEqual([
        {
          type: "text",
          text: "Sent visible reply to the current source conversation via internal-ui.",
        },
      ]);
      captureMessage(input, args, toolResult);
      emitResult(input);
      return makeManagedRun();
    });

    const result = await run(context);

    expect(result.meta.executionTrace?.attempts?.[0]?.result).toBe("success");
    expect(result.meta.error).toBeUndefined();
    const assistantMessages = (await readTranscriptMessages(sessionTarget)).filter(
      (message) => isRecord(message) && message.role === "assistant",
    );
    expect(assistantMessages.map(readAssistantDisplayContent)).toEqual([[{ type: "text", text }]]);
  });

  it("keeps the final answer after WebChat progress in message_tool_only", async () => {
    const sessionKey = "agent:main:main";
    const { dir, sessionTarget } = createSessionFixture({ sessionKey });
    const config: OpenClawConfig = { agents: { entries: { main: { workspace: dir } } } };
    setRuntimeConfigSnapshot(config);
    const context = createContext({
      sessionKey,
      runId: "cli-webchat-progress",
      ...sessionParams(sessionTarget, dir),
      persistAssistantTranscript: true,
      config,
      messageChannel: "webchat",
      messageProvider: "webchat",
      sourceReplyDeliveryMode: "message_tool_only",
    });
    context.backendResolved.config.output = "jsonl";
    const tool = createMessageTool({
      config,
      preparedMessageToolCatalog: { version: 0, channels: [], getChannel: () => undefined },
      currentChannelProvider: "webchat",
      sourceReplyDeliveryMode: "message_tool_only",
      agentSessionKey: sessionKey,
      runSessionKey: sessionKey,
      sessionId: sessionTarget.sessionId,
      agentId: "main",
      runId: context.params.runId,
    });
    const [progress, answer] = ["Build started.", "Build installed."];
    supervisorSpawnMock.mockImplementationOnce(async (input) => {
      const args = { action: "send", message: progress, final: false };
      captureMessage(input, args, await tool.execute("cli-webchat-progress", args));
      emitResult(input, answer);
      return makeManagedRun();
    });

    const result = await run(context);

    const transcriptTexts = (await readTranscriptMessages(sessionTarget))
      .filter((message) => isRecord(message) && message.role === "assistant")
      .map((message) => extractStoredAssistantText(message));
    expect(transcriptTexts).toEqual([progress, answer]);
    expect(result.payloads?.map((payload) => payload.text)).toContain(answer);
  });

  it.each(["mcp__openclaw__web_fetch", "WebSearch"])(
    "marks saved replies after %s until the next turn",
    async (toolName) => {
      const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
        buildAnthropicCliBackend: () => CliBackendPlugin;
      }>({ pluginId: "anthropic", artifactBasename: "api.js" });
      const sessionKey = "agent:main:cli-web-reply";
      const { dir, sessionTarget } = createSessionFixture({ sessionKey });
      const frame = (uuid: string, type: "assistant" | "user", block: Record<string, unknown>) =>
        `${JSON.stringify({ type, uuid, session_id: "claude-session", message: { id: uuid, role: type, content: [block] } })}\n`;
      const line = (event: unknown) => `${JSON.stringify(event)}\n`;
      const said = (id: string, text: string) => [
        line(claudeMessageStart(id)),
        line(claudeTextDelta(text)),
        frame(id, "assistant", { type: "text", text }),
        line(claudeMessageStop()),
      ];
      const unsaved = (id: string, text: string, toolId: string, name: string) =>
        [
          claudeMessageStart(id),
          claudeTextDelta(text),
          claudeBlockStart({ type: "tool_use", id: toolId, name, input: {} }, 1),
          claudeBlockStop(1),
          claudeMessageStop(),
        ].map(line);
      const turn = async (runId: string, ...frames: string[]) => {
        const context = createContext({
          sessionKey,
          runId,
          ...sessionParams(sessionTarget, dir),
          persistAssistantTranscript: true,
        });
        context.backendResolved.config.output = "jsonl";
        context.backendResolved.projectNativeToolAuthority =
          buildAnthropicCliBackend().projectNativeToolAuthority;
        context.resultContentSourceByToolName = new Map([["web_fetch", "network"]]);
        supervisorSpawnMock.mockImplementationOnce(async (input) => {
          frames.forEach((frameLine) => input.onStdout?.(frameLine));
          return makeManagedRun();
        });
        await run(context);
      };
      const result = (text: string) =>
        `${JSON.stringify({ type: "result", session_id: "claude-session", result: text })}\n`;
      await turn(
        "web",
        ...said("before", "Opening the page."),
        ...unsaved("web-call", "Checking the docs.", "web-1", toolName),
        frame("page", "user", { type: "tool_result", tool_use_id: "web-1", content: "Page text" }),
        ...unsaved("local-call", "The docs agree.", "read-1", "Read"),
        frame("file", "user", { type: "tool_result", tool_use_id: "read-1", content: "Notes" }),
        ...said("after", "The page says hello."),
        result("The page says hello."),
      );
      await turn("ordinary", ...said("next", "Teal it is."), result("Teal it is."));

      const replies = (await readTranscriptMessages(sessionTarget)).filter(
        (message) => isRecord(message) && message.role === "assistant",
      );
      expect(
        replies.map((message) => [
          asOptionalRecord(message)?.content,
          asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.turnTainted,
        ]),
      ).toEqual([
        [[expect.objectContaining({ text: "Opening the page." })], undefined],
        [[expect.objectContaining({ text: "Checking the docs." })], undefined],
        [[expect.objectContaining({ text: "The docs agree." })], true],
        [[expect.objectContaining({ text: "The page says hello." })], true],
        [[expect.objectContaining({ text: "Teal it is." })], undefined],
      ]);
    },
  );

  it.each([false, true])(
    "requires a real child result even when continuation custody is %s",
    async (expectsCompletionMessage) => {
      const child = {
        runId: "spawned-cli-child",
        childSessionKey: "agent:main:subagent:spawned-cli-child",
        expectsCompletionMessage,
      };
      supervisorSpawnMock.mockImplementationOnce(async (input) => {
        completeToolCall(
          {
            captureKey: input.env?.OPENCLAW_MCP_CLI_CAPTURE_KEY,
            toolName: "sessions_spawn",
            args: { task: "review", expectsCompletionMessage },
          },
          { details: { status: "accepted", ...child } },
        );
        return makeManagedRun({ stdout: " \tNO_REPLY\n" });
      });
      const context = createContext({
        sessionKey: "agent:main:subagent:cli-parent",
        lane: "subagent",
        inputProvenance: { kind: "inter_session", sourceTool: "sessions_spawn" },
      });

      const error = await run(context).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ name: "FailoverError", reason: "empty_response" });
      expect(hasModelFallbackStop(error)).toBe(true);
      expect(supervisorSpawnMock).toHaveBeenCalledOnce();
    },
  );
}
