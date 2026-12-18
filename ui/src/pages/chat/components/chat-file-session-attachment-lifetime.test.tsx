/* @vitest-environment jsdom */
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { SessionFileDownload } from "../../../api/session-file-download.ts";
import type { ChatAttachment } from "../../../lib/chat/chat-types.ts";
import { createTestGatewayClient } from "../../../test-helpers/gateway-client.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { getChatAttachmentDataUrl } from "../attachment-payload-store.ts";
import { createComposerProps, resetComposerFixture } from "../chat-composer.test-support.ts";
import { createTestChatPane, getPaneTestRuntime } from "../chat-pane.test-support.ts";
import { removeDraftAttachment } from "./chat-attachment-draft.ts";
import { appendChatAttachmentFiles } from "./chat-attachments.ts";
import type { ChatComposerProps } from "./chat-composer-types.ts";
import { createChatSidebarContainer } from "./chat-sidebar.test-support.ts";
import "./chat-detail-panel.tsx";

afterEach(async () => {
  document.body.replaceChildren();
  await resetComposerFixture();
  vi.unstubAllGlobals();
});

async function startHeldTransfer(overrides: Partial<ChatComposerProps> = {}) {
  const held = Promise.withResolvers<SessionFileDownload | null>();
  const fetcher = vi.fn(
    async () =>
      new Response("Synthetic file bytes", {
        headers: { "Content-Type": "application/octet-stream" },
      }),
  );
  vi.stubGlobal("fetch", fetcher);
  const attachments: ChatAttachment[] = [];
  const observation: { balance: number; signal?: AbortSignal } = { balance: 0 };
  const chat = createComposerProps({
    getAttachments: () => attachments,
    onAttachmentsChange: (next) => {
      attachments.splice(0, attachments.length, ...next);
    },
    onPendingReadsChange: (delta) => {
      observation.balance += delta;
    },
    ...overrides,
  });
  const panel = document.createElement("openclaw-chat-detail-panel");
  panel.attachmentRuntime = { connectionEpoch: 1 };
  panel.attachmentChat = chat;
  panel.content = {
    kind: "markdown",
    content: "Synthetic file preview",
    fileDownload: {
      path: "notes.md",
      name: "notes.md",
      download: (nextSignal) => {
        observation.signal = nextSignal;
        return held.promise;
      },
    },
  };
  const container = createChatSidebarContainer();
  container.append(panel);
  document.body.append(container);
  await panel.updateComplete;
  await waitForSolid(() =>
    expect(panel.querySelector('[aria-label="More file actions"]')).not.toBeNull(),
  );
  panel.querySelector<HTMLButtonElement>('[aria-label="More file actions"]')!.click();
  const attach = await waitForSolid(() => {
    const action = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent?.includes("Attach to session"),
    );
    expect(action).toBeDefined();
    return action!;
  });
  attach.click();
  expect(chat.attachmentReads?.pendingReads ?? observation.balance).toBe(1);
  const finish = () =>
    held.resolve({
      filename: "notes.md",
      url: "/api/artifacts/download/synthetic-notes/synthetic-ticket",
    });
  return { held, finish, fetcher, attachments, chat, panel, container, observation };
}

it.each(["content", "destination", "reparent"] as const)(
  "settles a held native transfer after %s changes",
  async (change) => {
    const { held, finish, fetcher, attachments, chat, panel, container, observation } =
      await startHeldTransfer();
    const retained = change === "reparent";
    if (change === "content") {
      panel.content = { kind: "markdown", content: "Replacement preview" };
    } else if (change === "destination") {
      panel.attachmentChat = { ...chat, sessionKey: "agent:main:replacement" };
    } else {
      container.appendChild(document.createElement("section")).append(panel);
      await panel.updateComplete;
    }
    expect(observation).toMatchObject({
      signal: { aborted: !retained },
      balance: retained ? 1 : 0,
    });
    await panel.updateComplete;
    finish();
    await held.promise;
    await Promise.resolve();
    await waitForSolid(() => {
      expect(attachments).toHaveLength(retained ? 1 : 0);
      expect(observation.balance).toBe(0);
    });
    expect(fetcher).toHaveBeenCalledTimes(retained ? 1 : 0);
  },
);

it.each(["before", "after"] as const)(
  "settles a sidebar acquisition retired %s Goal Cancel without reviving it",
  async (retirement) => {
    const { pane, state } = createTestChatPane({
      client: createTestGatewayClient(async () => ({})),
    });
    const owner = getPaneTestRuntime(pane).chatState;
    onTestFinished(() => owner.dispose());
    const original = "data:text/plain;base64," + btoa("Original file");
    state.chatAttachments = [{ id: "original", mimeType: "text/plain", dataUrl: original }];
    state.handleChatDraftChange("Original caption");
    const props = owner.attachmentInputProps(state);
    const { panel, finish, held, fetcher, observation } = await startHeldTransfer(props);
    onTestFinished(finish);
    owner.setGoalDraftMode({
      action: "edit",
      goalId: "goal",
      previousDraft: { chatMessage: "Original caption" },
    });
    if (retirement === "after") {
      const acquisition = owner.attachmentReads
        .project(state.chatAttachments)
        .find(({ state: readState }) => readState === "reading")!;
      owner.attachmentReads.remove(acquisition);
      owner.setGoalDraftMode(null);
    }
    panel.content = { kind: "markdown", content: "Replacement preview" };
    await panel.updateComplete;
    expect(observation.signal?.aborted).toBe(true);
    if (retirement === "before") {
      owner.setGoalDraftMode(null);
    }
    expect(state.chatMessage).toBe("Original caption");
    expect(owner.attachmentReads.pendingReads).toBe(0);
    expect(owner.attachmentReads.project(state.chatAttachments)).toMatchObject([
      { state: "ready", attachment: { id: "original" } },
    ]);
    expect(
      appendChatAttachmentFiles(
        [new File(["Later file"], "later.txt", { type: "text/plain" })],
        props,
      ),
    ).toBe(1);
    const expected = [original, "data:text/plain;base64," + btoa("Later file")];
    await waitForSolid(() =>
      expect(state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(expected),
    );
    finish();
    await held.promise;
    await Promise.resolve();
    expect(fetcher).not.toHaveBeenCalled();
    expect(state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(expected);
  },
);

it("restores a sidebar transfer accepted before Edit Goal when its completed file was hidden", async () => {
  const { pane, state } = createTestChatPane({ client: createTestGatewayClient(async () => ({})) });
  const owner = getPaneTestRuntime(pane).chatState;
  onTestFinished(() => owner.dispose());
  const props = owner.attachmentInputProps(state);
  const { finish } = await startHeldTransfer(props);
  owner.setGoalDraftMode({
    action: "edit",
    goalId: "goal",
    previousDraft: { chatMessage: "Original caption" },
  });
  finish();
  await waitForSolid(() => expect(state.chatAttachments).toHaveLength(1));
  const attachment = state.chatAttachments[0]!;
  const bytes = getChatAttachmentDataUrl(attachment);
  expect(bytes).toBe("data:application/octet-stream;base64,U3ludGhldGljIGZpbGUgYnl0ZXM=");
  removeDraftAttachment(attachment, props);
  expect(state.chatAttachments).toEqual([]);
  owner.setGoalDraftMode(null);
  expect(state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([bytes]);
});
