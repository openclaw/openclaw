// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { t } from "../../i18n/index.ts";
import { readChatOutboxRecovery } from "../../lib/chat/outbox-recovery.ts";
import {
  notifyStoredChatOutboxChanges,
  storageTargetForGateway,
} from "../../lib/chat/outbox-store.ts";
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
// mock-isolation: The healthy durable draft source is independent of the failed chunk.
vi.mock("../../lib/chat/composer-draft-store.runtime.ts", () => ({
  prepareDurableComposerRecovery: recoveryIo.prepare,
}));

it.each(["retirement import", "outbox read"] as const)(
  "shows only independently verifiable drafts when %s fails",
  async (failure) => {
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
        recovery:
          failure === "outbox read"
            ? {
                "transfer:invalid-json": {
                  sourceVersion: 4,
                  sourceScopeKey: "agent:main:main\u0000agent:main",
                  session: { updatedAt: 1, draft: "Unreadable recovery" },
                },
              }
            : {},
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
          scopeKey: "chat:v3:agent:main:main:thread:$ab\u0000agent:main",
          revision: 1,
          writeId: "old",
          updatedAt: 1,
          text: "",
          attachmentNames: ["old.png"],
        },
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
    const before = failure === "outbox read" ? null : readChatOutboxRecovery(host);
    const view = mountSolid(PaneOutboxRecovery, {
      state: host,
      identity: "failure",
      onRestored: vi.fn(),
    });
    document.body.append(view.container);
    try {
      await waitForSolid(() => {
        expect(view.container.textContent).toContain("Independent saved draft");
        expect(view.container.textContent?.includes("old.png")).toBe(failure !== "outbox read");
        if (failure === "retirement import") {
          expect(view.container.textContent).toContain("Saved queued input");
        }
        expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(
          t("chat.outboxRecoveryStorageFailed"),
        );
      });
      expect(recoveryIo.prepare).toHaveBeenCalledWith(
        expect.objectContaining({ gatewayOwner: host.settings.gatewayUrl }),
      );
      if (before) {
        expect(readChatOutboxRecovery(host)).toEqual(before);
      } else {
        expect(() => readChatOutboxRecovery(host)).toThrow();
        const unreadable = sessionStorage.getItem(target.key)!;
        sessionStorage.removeItem(target.key);
        notifyStoredChatOutboxChanges();
        await waitForSolid(() => expect(view.container.textContent).toContain("old.png"));
        sessionStorage.setItem(target.key, unreadable);
        recoveryIo.prepare.mockResolvedValue({ status: "storage-failed" });
        notifyStoredChatOutboxChanges();
        await waitForSolid(() => expect(view.container.textContent).not.toContain("old.png"));
        expect(view.container.textContent).toContain("Independent saved draft");
      }
      expect(host.chatMessage).toBe("Current composer");
    } finally {
      view.dispose();
      vi.unstubAllGlobals();
    }
  },
);
