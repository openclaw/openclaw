import path from "node:path";
import { vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import type { runPreparedReply } from "./get-reply-run.js";
import { finalizeInboundContextForSdk } from "./inbound-context.js";
import type { buildInboundUserContext } from "./inbound-meta.js";
import { createModelSelectionStateFixture } from "./model-selection.test-support.js";
import { prepareReplyConversation } from "./prompt-session-context.js";

const replyRunTempDirs = createTempDirTracker();

export function resetPreparedReplySessionStore() {
  vi.mocked(resolveSessionStorePathCore).mockReturnValue(
    path.join(replyRunTempDirs.make("openclaw-reply-run-"), "session-store"),
  );
}

const activePreparedFixtures: ReturnType<typeof createReplyOperation>[] = [];

export function activatePreparedRun(sessionKey = "session-key") {
  const operation = createReplyOperation({
    sessionKey,
    sessionId: "active-session",
    resetTriggered: false,
  });
  operation.setPhase("running");
  activePreparedFixtures.push(operation);
  return operation;
}

export async function cleanupPreparedReplyFixtures() {
  for (const operation of activePreparedFixtures.splice(0)) {
    operation.complete();
    await operation.ownerSettlement;
  }
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  replyRunTempDirs.cleanup();
}

export function createInboundUserContextMock(builder: typeof buildInboundUserContext) {
  return (text: string, hasHistory = false) =>
    vi.mocked(builder).mockReturnValueOnce({ text, hasHistory });
}

export function jsonContext(label: string, value: unknown) {
  return [label, "```json", JSON.stringify(value, null, 2), "```"].join("\n");
}

export function createInboundBody<T extends string>(body: T) {
  return { Body: body, RawBody: body, CommandBody: body };
}

export function createSessionBody<T extends string>(body: T) {
  return { Body: body, BodyStripped: body };
}

export function createProviderSurface<T extends string>(provider: T) {
  return { Provider: provider, Surface: provider };
}

export function createPreparedReplyTurn(
  body: string,
  common: Parameters<typeof runPreparedReply>[0]["ctx"],
  session: Partial<Parameters<typeof runPreparedReply>[0]["sessionCtx"]> = {},
  inbound: Partial<Parameters<typeof runPreparedReply>[0]["ctx"]> = {},
) {
  return {
    ctx: { ...createInboundBody(body), ...common, ...inbound },
    sessionCtx: { ...createSessionBody(body), ...common, ...session },
  };
}

export function createTelegramGroupSession(): SessionEntry {
  return {
    sessionId: "session-telegram-group",
    updatedAt: 1,
    systemSent: true,
    chatType: "group",
    delivery: normalizeSessionDeliveryState({
      context: { channel: "telegram", to: "-100123" },
      origin: { provider: "telegram", surface: "telegram", chatType: "group", to: "-100123" },
    }),
  };
}

export function createInboundTurn<
  TBody extends string,
  TProvider extends string,
  TChatType extends string,
>(body: TBody, provider: TProvider, chatType: TChatType) {
  return { ...createInboundBody(body), ...createProviderSurface(provider), ChatType: chatType };
}

export function createSessionTurn<
  TBody extends string,
  TProvider extends string,
  TChatType extends string,
>(body: TBody, provider: TProvider, chatType: TChatType) {
  return { ...createSessionBody(body), ...createProviderSurface(provider), ChatType: chatType };
}

export function baseParams(
  overrides: Partial<Parameters<typeof runPreparedReply>[0]> = {},
): Parameters<typeof runPreparedReply>[0] {
  const route = {
    ThreadHistoryBody: "Earlier message in this thread",
    OriginatingChannel: "slack",
    OriginatingTo: "C123",
    ChatType: "group",
  };
  const defaults = {
    ctx: { ...createInboundBody(""), ...route },
    sessionCtx: {
      ...createSessionBody(""),
      ...route,
      media: [{ path: "/tmp/input.png" }],
      Provider: "slack",
    },
    cfg: { session: {}, channels: {}, agents: { defaults: {} } },
    agentId: "default",
    agentDir: "/tmp/agent",
    agentCfg: {},
    sessionCfg: {},
    commandAuthorized: true,
    command: {
      surface: "slack",
      channel: "slack",
      isAuthorizedSender: true,
      abortKey: "session-key",
      ownerList: [],
      senderIsOwner: false,
      rawBodyNormalized: "",
      commandBodyNormalized: "",
    } as never,
    commandSource: "",
    allowTextCommands: true,
    directives: { hasThinkDirective: false, thinkLevel: undefined } as never,
    defaultActivation: "always",
    resolvedThinkLevel: "high",
    resolvedVerboseLevel: "off",
    resolvedReasoningLevel: "off",
    resolvedElevatedLevel: "off",
    elevatedEnabled: false,
    elevatedAllowed: false,
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end",
    modelState: {
      allowedModelCatalog: [],
      resolveDefaultThinkingLevel: async () => "medium",
      resolvePreparedThinkingDefault: async (
        _selection: unknown,
        preparedModelProfile: unknown,
      ) => ({
        level: "medium",
        preparedModelProfile,
      }),
      resolveThinkingCatalog: async () => [],
    } as never,
    provider: "anthropic",
    model: "claude-opus-4-1",
    typing: {
      onReplyStart: vi.fn().mockResolvedValue(undefined),
      cleanup: vi.fn(),
    } as never,
    defaultModel: "claude-opus-4-1",
    timeoutMs: 30_000,
    isNewSession: true,
    resetTriggered: false,
    systemSent: true,
    sessionKey: "session-key",
    workspaceDir: "/tmp/workspace",
    abortedLastRun: false,
  };
  const ctx: Parameters<typeof runPreparedReply>[0]["ctx"] = overrides.ctx ?? defaults.ctx;
  const sessionCtx = overrides.sessionCtx ?? defaults.sessionCtx;
  const sessionKey = overrides.sessionKey ?? ctx.SessionKey ?? defaults.sessionKey;
  const agentId =
    overrides.agentId ?? parseAgentSessionKey(sessionKey)?.agentId ?? defaults.agentId;
  const resolveTestCanonicalText = (value: Record<string, unknown>) => {
    const { commandText, agentText, rawText } = finalizeInboundContextForSdk({ ...value });
    return { commandText, agentText, rawText };
  };
  const sessionText = resolveTestCanonicalText(sessionCtx);
  return {
    ...defaults,
    ...overrides,
    sessionKey,
    agentId,
    conversation:
      overrides.conversation ??
      prepareReplyConversation({
        ctx: sessionCtx,
        sessionEntry: overrides.sessionStore?.[sessionKey] ?? overrides.sessionEntry,
      }),
    ctx: { ...ctx, ...resolveTestCanonicalText(ctx) },
    sessionCtx: {
      ...sessionCtx,
      ...sessionText,
      agentText:
        typeof sessionCtx.BodyStripped === "string"
          ? sessionCtx.BodyStripped
          : sessionText.agentText,
    },
  } as Parameters<typeof runPreparedReply>[0];
}

export function ownerParams(): Parameters<typeof runPreparedReply>[0] {
  const params = baseParams();
  params.command.senderIsOwner = true;
  return params;
}

export function nonReasoningModelState(): Parameters<typeof runPreparedReply>[0]["modelState"] {
  return {
    ...createModelSelectionStateFixture({ agentCfg: {}, provider: "openai", model: "chat-latest" }),
    resolveDefaultThinkingLevel: async () => "high",
    resolvePreparedThinkingDefault: async (_selection, preparedModelProfile) => ({
      level: "high",
      preparedModelProfile,
    }),
    resolveThinkingCatalog: async () => [
      { provider: "openai", id: "chat-latest", name: "Chat Latest", reasoning: false },
    ],
    allowedModelCatalog: [{ provider: "openai", id: "chat-latest", name: "Chat Latest" }],
  };
}

export function preparedTarget(sessionId: string) {
  return captureSessionTarget({
    storeScope: resolveSessionStorePathCore(undefined, { agentId: "default" }),
    sessionKey: "session-key",
    incarnation: sessionId,
    agentId: "default",
  });
}
