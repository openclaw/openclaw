// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { t } from "../../i18n/index.ts";
import { readChatOutboxRecovery } from "../../lib/chat/outbox-recovery.ts";
import { storageTargetForGateway } from "../../lib/chat/outbox-store.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { PaneOutboxRecovery } from "./chat-outbox-recovery.tsx";

const recoveryIo = vi.hoisted(() => ({
  prepare:
    vi.fn<
      (typeof import("../../lib/chat/composer-draft-store.runtime.ts"))["prepareDurableComposerRecovery"]
    >(),
}));
// mock-isolation: Fail only retirement code loading; keep real session-storage discovery.
vi.mock("../../lib/chat/outbox-recovery-mutations.runtime.ts", () => {
  throw new Error("Synthetic recovery mutation chunk failure");
});
// mock-isolation: Expose discovered rows without importing unavailable action controls.
vi.mock("./chat-outbox-recovery-content.tsx", () => ({
  ChatOutboxRecoveryContent:
    (props: { rows: Array<{ text: string } | { session: { queue?: Array<{ text: string }> } }> }) =>
    () =>
      props.rows
        .map((row) => ("session" in row ? row.session.queue?.[0]?.text : row.text))
        .join("|"),
}));
// mock-isolation: The healthy durable draft source is independent of the failed chunk.
vi.mock("../../lib/chat/composer-draft-store.runtime.ts", () => ({
  prepareDurableComposerRecovery: recoveryIo.prepare,
}));

it("discovers durable drafts when receipt retirement cannot load", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const host: Parameters<typeof PaneOutboxRecovery>[0]["state"] = {
    settings: { gatewayUrl: "ws://recovery-import-failure.test" },
    connected: true,
    client: createTestGatewayClient(vi.fn(async () => ({}))),
    agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender" },
    sessionKey: "agent:main:main",
    currentSessionId: "current-session",
    connectionEpoch: 1,
    chatMessage: "Current composer",
    chatAttachments: [],
    chatQueue: [],
    chatMessages: [],
  };
  const target = storageTargetForGateway(host.settings.gatewayUrl);
  sessionStorage.setItem(
    target.key,
    JSON.stringify({
      version: 4,
      gatewayOwner: target.gatewayOwner,
      recovery: {},
      sessions: {
        "agent:main:main\u0000agent:main": {
          updatedAt: 1,
          queue: [
            { id: "receipt", text: "Saved queued input", createdAt: 1, sendRunId: "pending" },
          ],
        },
      },
    }),
  );
  recoveryIo.prepare.mockImplementation(async (owner) => ({
    status: "ready",
    entries: [
      {
        owner,
        scopeKey: "recovery:draft",
        revision: 1,
        writeId: "saved-draft",
        updatedAt: 1,
        text: "Independent saved draft",
        attachmentNames: [],
      },
    ],
  }));
  const before = readChatOutboxRecovery(host);
  const view = mountSolid(PaneOutboxRecovery, {
    state: host,
    identity: "failure",
    onRestored: vi.fn(),
  });
  document.body.append(view.container);
  try {
    await waitForSolid(() => {
      expect(view.container.textContent).toContain("Independent saved draft");
      expect(view.container.textContent).toContain("Saved queued input");
      expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(
        t("chat.outboxRecoveryStorageFailed"),
      );
    });
    expect(recoveryIo.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ gatewayOwner: host.settings.gatewayUrl }),
    );
    expect(readChatOutboxRecovery(host)).toEqual(before);
    expect(host.chatMessage).toBe("Current composer");
  } finally {
    view.dispose();
    vi.unstubAllGlobals();
  }
});
