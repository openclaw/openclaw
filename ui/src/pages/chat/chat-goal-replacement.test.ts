// @vitest-environment jsdom
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { SessionGoal } from "../../api/types.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import {
  createModalDialogTestFixture,
  waitForConfirmDialogActions,
} from "../../test-helpers/modal-dialog.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { chatGoalCreationObjective, chatGoalPending } from "./chat-goals.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { createChatSelectionAttachment } from "./components/chat-selection-attachment.ts";

let dialogs: ReturnType<typeof createModalDialogTestFixture>;
beforeEach(() => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  dialogs = createModalDialogTestFixture();
});
afterEach(async () => {
  await dialogs.cleanup();
  vi.unstubAllGlobals();
});
const goal: SessionGoal = {
  schemaVersion: 1,
  id: "goal-a",
  objective: "Review the deployment",
  status: "paused",
  createdAt: 1,
  updatedAt: 2,
  pausedAt: 2,
  tokenStart: 100,
  tokensUsed: 12_400,
  tokenBudget: 50_000,
  continuationTurns: 3,
};
function fixture(
  update: unknown = {
    status: "updated",
    goalId: goal.id,
    goal: { ...goal, objective: "Write rollout notes", updatedAt: 3 },
  },
) {
  const row = {
    key: "agent:main:main",
    agentId: "main",
    sessionId: "session-a",
    kind: "direct" as const,
    updatedAt: 2,
    goal: { ...goal },
  };
  const host = makeChatHost({
    sessionKey: row.key,
    currentSessionId: row.sessionId,
    chatMessage: "/goal Write rollout notes",
    sessionsResult: { ...createSessionsListResult(), sessions: [row] },
    requestHandlers: { "sessions.goal.update": update, "chat.send": { status: "started" } },
  });
  onTestFinished(() => host.sessions.dispose());
  return { host, row };
}
async function answer(label: string) {
  const actions = await waitForConfirmDialogActions();
  const control = [...actions.querySelectorAll("button")].find(
    (button) => button.textContent === label,
  );
  expect(control).toBeDefined();
  control!.click();
}
const selectionQuote = {
  text: "Selected line",
  comment: "Keep this comment",
  sessionKey: "agent:main:main",
  messageId: "assistant-1",
  start: 0,
  end: 13,
};
it("sends goal-looking widget text literally while a completed goal is visible", async () => {
  const { host, row } = fixture();
  row.goal.status = "complete";
  const draft = host.chatMessage;
  const message = "/goal start Write rollout notes";
  const pending = dialogs.track(handleSendChat(host, message, { widgetPrompt: true }));
  await vi.dynamicImportSettled();
  expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
  await pending;
  const sends = requestCalls(host.request, "chat.send");
  expect(sends).toHaveLength(1);
  expect(sends[0]?.[1]).toMatchObject({ message, widgetPrompt: true });
  expect(sends[0]?.[1]).not.toHaveProperty("intent");
  expect(host.chatMessage).toBe(draft);
});
it.each(["pasted", "structured"])(
  "refuses %s goal starts without consuming a pasted card or selection comment",
  async (mode) => {
    const { host, row } = fixture();
    row.goal.status = "complete";
    const annotation = expectDefined(
      createChatSelectionAttachment(selectionQuote, {}, 0),
      "selection comment",
    );
    const pasted: ChatAttachment = {
      id: "pasted-goal",
      origin: "paste",
      mimeType: "text/plain",
      fileName: "pasted-text-1.txt",
      dataUrl: "data:text/plain," + encodeURIComponent("/goal start Write rollout notes"),
    };
    host.chatMessage = mode === "pasted" ? "" : "Write rollout notes";
    host.chatAttachments = mode === "pasted" ? [pasted, annotation] : [annotation];
    const pending = dialogs.track(
      handleSendChat(
        host,
        undefined,
        mode === "structured"
          ? {
              intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
            }
          : undefined,
      ),
    );
    await vi.dynamicImportSettled();
    expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
    await pending;
    expect(host.chatError).toContain("Send or remove annotations first");
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    expect(host.chatMessage).toBe(mode === "pasted" ? "" : "Write rollout notes");
    expect(host.chatAttachments).toEqual(mode === "pasted" ? [pasted, annotation] : [annotation]);
  },
);
it.each(["edit", "replace", "structured"] as const)(
  "confirms an existing goal through %s",
  async (mode) => {
    const running = mode !== "edit";
    const { host, row } = fixture({
      status: "updated",
      goalId: goal.id,
      ...(running ? { action: "replace" } : {}),
      goal: {
        ...goal,
        status: running ? "active" : "paused",
        objective: "Write rollout notes",
        updatedAt: 3,
      },
    });
    if (running) {
      row.goal.status = "active";
      host.chatRunId = "original-turn";
      host.chatSending = true;
    }
    if (mode === "structured") {
      host.chatMessage = "Write rollout notes";
    }
    const annotation = expectDefined(
      createChatSelectionAttachment(selectionQuote, {}, 0),
      "selection comment",
    );
    if (mode !== "structured") {
      host.chatAttachments = [annotation];
    }
    const pending = dialogs.track(
      handleSendChat(
        host,
        undefined,
        mode === "structured"
          ? { intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() } }
          : undefined,
      ),
    );
    await answer("Replace objective");
    expect(await pending).toBe(true);
    expect(requestCalls(host.request, "sessions.goal.update")[0]?.[1]).toMatchObject({
      action: running ? "replace" : "edit",
      goalId: goal.id,
      sessionId: "session-a",
      objective: "Write rollout notes",
      ...(running ? { expectedRunId: "original-turn", expectedGoalUpdatedAt: goal.updatedAt } : {}),
    });
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    expect(requestCalls(host.request, "sessions.goal.clear")).toHaveLength(0);
    if (mode !== "structured") {
      expect(host.chatAttachments).toEqual([annotation]);
    }
    if (running) {
      expect(host.chatRunId).toBe("original-turn");
    } else {
      expect(host.chatMessage).toBe("");
    }
  },
);
it("opens confirmation during an executing goal and cancels without stopping work", async () => {
  const { host, row } = fixture();
  row.goal.status = "active";
  host.chatRunId = "running-goal-turn";
  host.chatSending = true;
  const draft = host.chatMessage;
  const pending = dialogs.track(handleSendChat(host));
  await answer("Cancel");
  expect(await pending).toBe(false);
  expect(host.chatRunId).toBe("running-goal-turn");
  expect(host.chatMessage).toBe(draft);
  expect(requestCalls(host.request, "sessions.abort")).toHaveLength(0);
  expect(requestCalls(host.request, "sessions.goal.update")).toHaveLength(0);
});

it("replaces after the confirmed turn finished by editing the idle goal", async () => {
  const { host, row } = fixture();
  row.goal.status = "active";
  host.chatRunId = "original-turn";
  host.chatSending = true;
  const pending = dialogs.track(handleSendChat(host));
  await waitForConfirmDialogActions();
  host.chatRunId = null;
  host.chatSending = false;
  await answer("Replace objective");
  expect(await pending).toBe(true);
  expect(requestCalls(host.request, "sessions.goal.update")[0]?.[1]).toMatchObject({
    action: "edit",
    objective: "Write rollout notes",
  });
});
it("retains the proposal on cancel and a failed edit, then allows another attempt", async () => {
  const failed = createDeferred<never>();
  const { host } = fixture(() => failed.promise);
  const draft = host.chatMessage;
  const cancelled = dialogs.track(handleSendChat(host));
  await answer("Cancel");
  expect(await cancelled).toBe(false);
  expect(host.chatMessage).toBe(draft);
  expect(requestCalls(host.request, "sessions.goal.update")).toHaveLength(0);
  const saving = dialogs.track(handleSendChat(host));
  await answer("Replace objective");
  await vi.waitFor(() => expect(chatGoalPending(host)).toBeDefined());
  failed.reject(new Error("Save failed"));
  expect(await saving).toBe(false);
  expect(host.chatMessage).toBe(draft);
  expect(host.chatError).toContain("Save failed");
  expect(chatGoalPending(host)).toBeUndefined();
  expect(requestCalls(host.request, "sessions.goal.update")).toHaveLength(1);
});
it.each([
  { change: "session", host: { sessionKey: "agent:main:other" } },
  { change: "incarnation", host: { currentSessionId: "session-b" } },
  { change: "connection", host: { connectionEpoch: 1 } },
  { change: "goal", goal: { id: "goal-b" } },
  { change: "objective", goal: { objective: "Newer objective" } },
  { change: "status", goal: { status: "complete" } },
  { change: "revision", goal: { updatedAt: 4 } },
  { change: "offline", host: { connected: false } },
] satisfies Array<{
  change: string;
  host?: Partial<ReturnType<typeof fixture>["host"]>;
  goal?: Partial<SessionGoal>;
}>)("does not apply a pending decision after $change changes", async (change) => {
  const { host, row } = fixture();
  const draft = host.chatMessage;
  const pending = dialogs.track(handleSendChat(host));
  await waitForConfirmDialogActions();
  Object.assign(host, change.host);
  Object.assign(row.goal, change.goal);
  await answer("Replace objective");
  expect(await pending).toBe(false);
  expect(requestCalls(host.request, "sessions.goal.update")).toHaveLength(0);
  expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
  expect(host.chatMessage).toBe(draft);
});
it("preserves a newer composer draft while an accepted edit is saving", async () => {
  const result = createDeferred<unknown>();
  const { host } = fixture(() => result.promise);
  const pending = dialogs.track(handleSendChat(host));
  await answer("Replace objective");
  await vi.waitFor(() => expect(chatGoalPending(host)).toBeDefined());
  host.chatMessage = "A newer conversation draft";
  result.resolve({
    status: "updated",
    goalId: goal.id,
    goal: { ...goal, objective: "Write rollout notes", updatedAt: 3 },
  });
  expect(await pending).toBe(true);
  expect(host.chatMessage).toBe("A newer conversation draft");
});
it.each(["start", "new", "structured"] as const)(
  "uses normal chat.send after confirming a completed-goal %s proposal",
  async (mode) => {
    const { host, row } = fixture();
    row.goal.status = "complete";
    const previous = { ...row.goal };
    const objective = "Write rollout notes";
    host.chatMessage =
      mode === "structured"
        ? objective
        : mode === "new"
          ? "/goal " + objective
          : "/goal start " + objective;
    const pending = dialogs.track(
      handleSendChat(
        host,
        undefined,
        mode === "structured"
          ? {
              intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
            }
          : undefined,
      ),
    );
    await waitForConfirmDialogActions();
    expect(document.body.textContent).toContain(
      "Do you want to replace the current goal with the new goal?",
    );
    await answer("Replace objective");
    await pending;
    expect(requestCalls(host.request, "chat.send").map((call) => call[1])).toEqual([
      expect.objectContaining({
        message: objective,
        sessionId: row.sessionId,
        intent: expect.objectContaining({
          kind: "session-goal-start",
          version: 1,
          expectedCompletedGoal: { id: previous.id, updatedAt: previous.updatedAt },
        }),
      }),
    ]);
    expect(requestCalls(host.request, "sessions.goal.update")).toHaveLength(0);
    expect(requestCalls(host.request, "sessions.goal.clear")).toHaveLength(0);
    expect(row.goal).toEqual(previous);
    expect(host.chatMessage).toBe("");
  },
);
it("preserves a completed goal and its proposal when replacement is cancelled", async () => {
  const { host, row } = fixture();
  row.goal.status = "complete";
  const previous = { ...row.goal };
  const draft = host.chatMessage;
  const pending = dialogs.track(handleSendChat(host));
  await answer("Cancel");
  expect(await pending).toBe(false);
  expect(row.goal).toEqual(previous);
  expect(host.chatMessage).toBe(draft);
  expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
  expect(requestCalls(host.request, "sessions.goal.update")).toHaveLength(0);
  expect(requestCalls(host.request, "sessions.goal.clear")).toHaveLength(0);
});
it("keeps completed-goal replacement valid when the reply finishes while confirming", async () => {
  const { host, row } = fixture();
  row.goal.status = "complete";
  host.chatRunId = "original-turn";
  const pending = dialogs.track(handleSendChat(host));
  await waitForConfirmDialogActions();
  host.chatRunId = null;
  await answer("Replace objective");
  expect(await pending).toBe(true);
  expect(requestCalls(host.request, "chat.send").map((call) => call[1])).toEqual([
    expect.objectContaining({
      message: "Write rollout notes",
      sessionId: row.sessionId,
      intent: expect.objectContaining({
        expectedCompletedGoal: { id: row.goal.id, updatedAt: row.goal.updatedAt },
      }),
    }),
  ]);
  expect(requestCalls(host.request, "sessions.goal.update")).toHaveLength(0);
});
it.each(["session", "incarnation", "connection", "goal", "revision", "status", "run"] as const)(
  "does not restart a completed goal after its %s changes while confirming",
  async (change) => {
    const { host, row } = fixture();
    row.goal.status = "complete";
    const draft = host.chatMessage;
    const pending = dialogs.track(handleSendChat(host));
    await waitForConfirmDialogActions();
    switch (change) {
      case "session":
        host.sessionKey = "agent:main:other";
        break;
      case "incarnation":
        host.currentSessionId = "session-b";
        break;
      case "connection":
        host.connectionEpoch += 1;
        break;
      case "goal":
        row.goal.id = "goal-b";
        break;
      case "revision":
        row.goal.updatedAt += 1;
        break;
      case "status":
        row.goal.status = "active";
        break;
      case "run":
        host.chatRunId = "newer-turn";
        break;
    }
    await answer("Replace objective");
    expect(await pending).toBe(false);
    expect(requestCalls(host.request, "sessions.goal.update")).toHaveLength(0);
    expect(host.chatMessage).toBe(draft);
  },
);
it.each(["status", "edit", "pause", "resume", "complete", "done", "block", "blocked", "clear"])(
  "leaves explicit %s syntax alone",
  (action) => {
    expect(chatGoalCreationObjective("/goal " + action + " note")).toBeUndefined();
  },
);
it.each(["", "start", "set", "create"])(
  "parses creation alias %s as the literal objective",
  (action) => {
    expect(chatGoalCreationObjective(`/goal ${action} Write rollout notes`)).toBe(
      "Write rollout notes",
    );
  },
);
it("preserves literal objective formatting and ignores non-goal commands", () => {
  expect(chatGoalCreationObjective(" /GOAL start First line\n  second   line ")).toBe(
    "First line\n  second   line",
  );
  for (const command of ["/goal", "/goal start", "/goals next", "/goal: next", "ordinary text"]) {
    expect(chatGoalCreationObjective(command)).toBeUndefined();
  }
});
