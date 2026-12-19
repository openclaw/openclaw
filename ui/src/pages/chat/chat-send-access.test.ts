import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
// @vitest-environment node
import type { CyberAccessProgram, GatewaySessionRow } from "../../api/types.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import {
  captureChatOutboxAdmission,
  readStoredOutboxStore,
  storageTargetForGateway,
} from "../../lib/chat/outbox-store.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { getChatAttachmentDataUrl } from "./attachment-payload-store.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { findChatSendPayload, makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

const attachmentDataUrl = "data:application/pdf;base64,JVBERi0xLjQK";
const accessError = "Your operator role requires a sandboxed session.";
const sendStarted = { "chat.send": { status: "started" } };
const sessions = (...rows: GatewaySessionRow[]) => ({
  ...createSessionsListResult(),
  sessions: rows,
});
const sessionRow = (sendDisabledReason: string | null = null): GatewaySessionRow => ({
  key: "agent:main",
  kind: "direct",
  sendDisabledReason,
});
function attachmentHost(overrides: NonNullable<Parameters<typeof makeChatHost>[0]>) {
  const attachment = createStagedAttachment("held-att");
  const host = makeChatHost({
    chatAttachments: [attachment],
    ...overrides,
    requestHandlers: overrides.requestHandlers ?? sendStarted,
  });
  return { host, attachment };
}

useChatSendBrowserFixture();

it.each<{
  selected?: CyberAccessProgram;
  programs: CyberAccessProgram[];
  expected: CyberAccessProgram;
}>([
  { selected: "daybreak_blue", programs: ["standard"], expected: "standard" },
  { selected: "daybreak_red", programs: ["standard", "daybreak_blue"], expected: "daybreak_blue" },
  { selected: "daybreak_blue", programs: ["standard", "daybreak_red"], expected: "standard" },
  { programs: ["standard"], expected: "standard" },
])(
  "downgrades $selected Access before sending on $programs",
  async ({ selected, programs, expected }) => {
    const row = {
      ...sessionRow(),
      sessionId: "access-repair",
      modelProvider: "openai",
      model: "sample-model",
      cyberAccessProgram: selected,
    };
    const host = makeChatHost({
      chatMessage: "Complete this task",
      currentSessionId: row.sessionId,
      sessionsResult: sessions(row),
      chatModelCatalog: [
        {
          id: row.model,
          provider: row.modelProvider,
          name: "Sample model",
          available: true,
          availableAccessPrograms: { cyber: programs },
          cyberAccessProgramDefault: "daybreak_blue",
        },
      ],
      requestHandlers: {
        ...sendStarted,
        "sessions.list": sessions({ ...row, cyberAccessProgram: expected }),
        "sessions.patch": {
          ok: true,
          path: "",
          key: row.key,
          entry: { sessionId: row.sessionId, cyberAccessProgram: expected },
        },
      },
    });
    await handleSendChat(host);
    const calls = host.request.mock.calls.filter(
      ([method]) => method === "sessions.patch" || method === "chat.send",
    );
    expect(calls.map(([method]) => method)).toEqual(["sessions.patch", "chat.send"]);
    expect(calls[0]?.[1]).toMatchObject({ key: row.key, cyberAccessProgram: expected });
    expect(findChatSendPayload(host)).toMatchObject({ message: "Complete this task" });
  },
);

it.each(["standard", "daybreak_blue"] as const)(
  "never escalates %s to daybreak_red before sending on a Red-only model",
  async (selected) => {
    const row = {
      ...sessionRow(),
      sessionId: "access-no-escalate",
      modelProvider: "openai",
      model: "sample-cyber",
      cyberAccessProgram: selected,
    };
    const host = makeChatHost({
      chatMessage: "Do not escalate",
      currentSessionId: row.sessionId,
      sessionsResult: sessions(row),
      chatModelCatalog: [
        {
          id: row.model,
          provider: row.modelProvider,
          name: "Sample cyber",
          available: true,
          availableAccessPrograms: { cyber: ["daybreak_red"] },
          cyberAccessProgramDefault: "standard",
        },
      ],
      requestHandlers: sendStarted,
    });
    await handleSendChat(host);
    expect(requestCalls(host.request, "sessions.patch")).toHaveLength(0);
    expect(findChatSendPayload(host)).toMatchObject({ message: "Do not escalate" });
  },
);

it("keeps a compatible Daybreak default inherited when sending", async () => {
  const row = {
    ...sessionRow(),
    modelProvider: "openai",
    model: "sample-model",
  };
  const host = makeChatHost({
    chatMessage: "Use the configured default",
    sessionsResult: sessions(row),
    chatModelCatalog: [
      {
        id: row.model,
        provider: row.modelProvider,
        name: "Sample model",
        available: true,
        availableAccessPrograms: { cyber: ["standard", "daybreak_blue"] },
        cyberAccessProgramDefault: "daybreak_blue",
      },
    ],
    requestHandlers: sendStarted,
  });

  await handleSendChat(host);

  expect(requestCalls(host.request, "sessions.patch")).toHaveLength(0);
  expect(findChatSendPayload(host)).toMatchObject({ message: "Use the configured default" });
});

it.each(["access", "recovery", "session"])("retains the composer behind %s", async (hold) => {
  const message = hold === "recovery" ? "" : "keep this draft";
  const earlierError = hold === "access" ? "Earlier request failed" : undefined;
  const replyTarget =
    hold === "session"
      ? { messageId: "reply-1", sourceMessageId: "source-1", text: "original message" }
      : null;
  const { host, attachment } = attachmentHost({
    sessionKey: hold === "session" ? "" : "agent:main",
    chatMessage: message,
    chatReplyTarget: replyTarget,
    lastError: earlierError ?? null,
    chatError: earlierError,
    sessionsResult: sessions(sessionRow(hold === "access" ? accessError : null)),
  });
  const readiness =
    hold === "recovery"
      ? vi.spyOn(host.client!, "recoveryScopeReady", "get").mockReturnValue(false)
      : undefined;
  await handleSendChat(host);
  expect(host).toMatchObject({ chatMessage: message, chatQueue: [] });
  expect(host.chatAttachments).toEqual([attachment]);
  expect(getChatAttachmentDataUrl(attachment)).toBe(attachmentDataUrl);
  expect(host.chatReplyTarget).toEqual(replyTarget);
  expect(host.request).not.toHaveBeenCalled();
  const error =
    hold === "session" ? "Couldn’t open the active session. Refresh and try again." : earlierError;
  expect([host.chatError, host.lastError]).toEqual([error, error ?? null]);
  if (hold === "recovery") {
    readiness!.mockReturnValue(true);
    await handleSendChat(host);
    expect(findChatSendPayload(host)).toMatchObject({
      message,
      attachments: [{ fileName: "brief.pdf" }],
    });
  }
});

it("keeps the draft until a cold Gateway connection establishes outbox ownership", async () => {
  const message = "Send after the first connection";
  const host = makeChatHost({
    connected: false,
    chatMessage: message,
    requestHandlers: sendStarted,
  });
  const readiness = vi.spyOn(host.client!, "recoveryScopeReady", "get").mockReturnValue(false);
  const scope = vi.spyOn(host.client!, "recoveryScope", "get").mockReturnValue("");

  await handleSendChat(host);
  expect(host).toMatchObject({ chatMessage: message, chatQueue: [], lastError: null });
  expect(host.request).not.toHaveBeenCalled();

  host.connected = true;
  readiness.mockReturnValue(true);
  scope.mockReturnValue("test-recovery-scope");
  await handleSendChat(host);
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  expect(findChatSendPayload(host)).toMatchObject({ message });
});

it.each([true, false])(
  "queues later text and attachments behind an initial turn (connected: %s)",
  async (connected) => {
    let pending = true;
    const { host } = attachmentHost({
      connected,
      chatMessage: "keep this later draft",
      requestHandlers: {
        "chat.history": {
          messages: [],
          sessionInfo: { key: "agent:main", status: "done", hasActiveRun: false },
        },
        ...sendStarted,
      },
      hasPendingInitialTurn: () => pending,
      hasPendingStoredInitialTurn: () => pending,
      chatFollowUpMode: connected ? "steer" : "interrupt",
    });
    await handleSendChat(host);
    expect(host).toMatchObject({ chatMessage: "", chatAttachments: [] });
    expect(host.chatQueue).toMatchObject([{ text: "keep this later draft", sendAttempts: 0 }]);
    expect(host.chatQueue[0]).not.toHaveProperty("queueMode");
    const queuedId = host.chatQueue[0]!.sendRunId;
    expect(host.request).not.toHaveBeenCalledWith(
      "chat.send",
      expect.anything(),
      expect.anything(),
    );
    host.chatMessage = "next unfinished draft";
    host.connected = true;
    pending = false;
    await resumeStoredChatOutboxes(host);
    expect(findChatSendPayload(host)).toMatchObject({
      message: "keep this later draft",
      idempotencyKey: queuedId,
      attachments: [{ fileName: "brief.pdf" }],
    });
    expect(host.chatMessage).toBe("next unfinished draft");
  },
);

it.each(["initial-turn", "recovery-scope", "send-access"])(
  "rechecks %s after settings settle without sending an admitted later turn",
  async (hold) => {
    const settingsPatch = createDeferred<boolean>();
    let pending = false;
    const admitted = createDeferred();
    const row = {
      ...sessionRow(),
      sessionId: "pending-settings-test",
      updatedAt: 1,
    };
    const { host, attachment } = attachmentHost({
      chatMessage: "later turn",
      pendingSettingsPatches: { "agent:main": settingsPatch.promise },
      hasPendingInitialTurn: () => pending,
      hasPendingStoredInitialTurn: () => pending,
      ...(hold === "send-access" ? { sessionsResult: sessions(row) } : {}),
    });
    const send = handleSendChat(host, undefined, { onOutboxAdmitted: () => admitted.resolve() });
    await admitted.promise;
    const original = host.chatQueue[0]!;
    const readiness = vi.spyOn(host.client!, "recoveryScopeReady", "get");
    if (hold === "initial-turn") {
      pending = true;
    } else if (hold === "recovery-scope") {
      readiness.mockReturnValue(false);
    } else {
      host.sessions.captureReconcile()({ ...row, updatedAt: 2, sendDisabledReason: accessError });
    }
    host.chatMessage = "newer draft";
    settingsPatch.resolve(true);
    await send;
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    const sendState = hold === "recovery-scope" ? "failed" : "waiting-idle";
    const target = storageTargetForGateway(
      host.settings?.gatewayUrl,
      original.attachmentPayload?.recoveryScope,
    );
    const stored = readStoredOutboxStore(sessionStorage, target);
    const retained = Object.values(stored.sessions).flatMap((session) => session.queue ?? []);
    const expectedRow = { id: original.id, text: "later turn", sendAttempts: 0, sendState };
    const { sendRunId, attachmentPayload } = original;
    expect(retained).toMatchObject([{ ...expectedRow, sendRunId, attachmentPayload }]);
    if (hold === "send-access") {
      expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject(retained);
    }
    if (hold === "recovery-scope") {
      expect(retained[0]?.sendError).toBe(
        "Couldn’t update session settings. The update was interrupted. Review the settings before trying again.",
      );
      expect(host.chatQueue).toEqual([]);
      readiness.mockReturnValue(true);
      chatOutboxOwner(host).syncHost(host);
    }
    expect(host.chatQueue).toMatchObject([expectedRow]);
    expect(host.chatMessage).toBe("newer draft");
    expect(getChatAttachmentDataUrl(attachment)).toBe(attachmentDataUrl);
  },
);

it.each([true, false])(
  "uses the background global session's send access (blocked: %s)",
  async (blocked) => {
    const writer = {
      key: "global",
      agentId: "writer",
      kind: "global" as const,
      sendDisabledReason: blocked ? "Writer global session is read-only." : null,
    };
    const host = makeChatHost({
      sessionKey: "global",
      assistantAgentId: "main",
      sessionsResultAgentId: "main",
      sessionsResult: sessions(
        {
          ...writer,
          agentId: "main",
          sendDisabledReason: blocked ? null : "Main global session is read-only.",
        },
        writer,
      ),
      requestHandlers: {
        "chat.history": { messages: [], sessionInfo: writer },
        "chat.send": { status: "started", runId: "writer-run" },
      },
    });
    const queued = {
      id: "background-writer-input",
      text: "Send to the writer global session",
      createdAt: 1,
      sessionKey: "global",
      agentId: "writer",
      sendRunId: "writer-run",
      sendAttempts: 0,
      sendState: "waiting-idle" as const,
    };
    const admission = captureChatOutboxAdmission(host, "global", "writer");
    expect(chatOutboxOwner(host).admit(host, admission, queued)).toBe("admitted");
    await resumeStoredChatOutboxes(host);
    if (blocked) {
      expect(host.request).not.toHaveBeenCalled();
      expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([queued]);
    } else {
      expect(findChatSendPayload(host)).toMatchObject({
        sessionKey: "global",
        agentId: "writer",
        message: queued.text,
      });
    }
  },
);

it.each(["scope missing", "scope revoked", "equivalent alias", "run started"])(
  "sends reset through its FIFO owner when %s",
  async (outcome) => {
    const confirmation = createDeferred<boolean>();
    const confirming = createDeferred();
    const host = makeChatHost({
      chatMessage: "/reset now",
      sessionKey: "main",
      hello: {
        ...gatewayHelloForMethods(
          ["chat.send"],
          outcome === "scope missing" ? ["operator.read"] : ["operator.admin"],
        ),
        snapshot: {
          sessionDefaults: {
            defaultAgentId: "main",
            mainKey: "main",
            mainSessionKey: "agent:main:main",
            scope: "per-sender",
          },
        },
      },
      requestHandlers: sendStarted,
      confirmConversationReset: () => {
        confirming.resolve();
        return confirmation.promise;
      },
    });
    const sending = handleSendChat(host);
    if (outcome !== "scope missing") {
      await confirming.promise;
      if (outcome === "scope revoked") {
        host.hello = {
          ...host.hello!,
          auth: { role: "operator", scopes: ["operator.write"] },
        };
      } else if (outcome === "equivalent alias") {
        host.sessionKey = "agent:main:main";
      } else if (outcome === "run started") {
        host.chatRunId = "run-started-during-confirmation";
      }
      confirmation.resolve(true);
    }
    await sending;

    if (outcome === "equivalent alias") {
      expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
      expect(findChatSendPayload(host)).toMatchObject({ message: "/reset now" });
    } else {
      expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
      expect(listStoredChatOutboxes(host)[0]?.queue[0]).toMatchObject({
        localCommandName: "reset",
        sendState: outcome === "run started" ? "waiting-idle" : "failed",
      });
      if (outcome !== "run started") {
        expect(host.lastError).toBe("You don’t have permission to do this.");
      }
    }
  },
);
