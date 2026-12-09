/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { findRequestPayload, makeChatHost } from "./chat-host.test-support.ts";
import { row } from "./chat-outbox-recovery.test-support.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { installOutboxBrowserStorage } from "./outbox-browser.test-support.ts";

beforeEach(() => {
  installOutboxBrowserStorage();
  vi.stubGlobal("sessionStorage", createStorageMock());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps a run known only from its session row after steering into it", async () => {
  // An automation turn has no local run id; Stop must target the session, not the steer.
  const host = makeChatHost({
    requestHandlers: {
      "chat.send": { status: "started", runId: "steer-input" },
    },
    chatMessage: "also report the time",
  });
  host.sessionsResult = {
    ...sessionsResult(
      [row(host.sessionKey, { hasActiveRun: true, status: "running", updatedAt: 10 })],
      0,
    ),
    path: "",
  };

  await handleSendChat(host, undefined, { followUpMode: "steer" });

  expect(findRequestPayload(host.request, "chat.send", "steer payload")).toMatchObject({
    queueMode: "steer",
  });
  expect(host.chatRunId).toBeNull();
});
