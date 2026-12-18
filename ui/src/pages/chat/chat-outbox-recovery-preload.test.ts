/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import { protectChatOutboxFromReload } from "./chat-outbox-reload-recovery.ts";

const recoveryLoaded = vi.hoisted(() => vi.fn());
vi.mock("./private-draft-review.ts", async (load) => {
  const recovery = await load<typeof import("./private-draft-review.ts")>();
  recoveryLoaded(recovery);
  return recovery;
});

it("warms private draft action and modal for memory-only input before review", async () => {
  const { gateway } = createApplicationGateway(createApplicationGatewaySnapshot());
  const inputs = new Map<string, { item: ChatQueueItem }>();
  const retainedAttachmentIds = () => new Set<string>();
  const recovery = protectChatOutboxFromReload({
    ownerKey: () => "test-outbox",
    inputs,
    discard: () => null,
    retainedAttachmentIds,
  });
  onTestFinished(() => recovery.dispose());
  recovery.bind({ gateway, retainedAttachmentIds });
  await vi.dynamicImportSettled();
  expect(recoveryLoaded).not.toHaveBeenCalled();

  inputs.set("pending", { item: { id: "pending", text: "Unsent input", createdAt: 0 } });
  recovery.changed();
  await vi.dynamicImportSettled();
  expect(recoveryLoaded).toHaveBeenCalledWith(
    expect.objectContaining({
      recoverPrivateDraft: expect.any(Function),
    }),
  );
  expect(customElements.get("openclaw-modal-dialog")).toBeDefined();
});
