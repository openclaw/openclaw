import { createSignal } from "solid-js";
import { describe, expect, it } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { compareChatQueueOrder, reorderChatQueueItems } from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { createChatAttachmentDropHandlers } from "./components/chat-attachments.ts";
import { renderChatQueueSolid as ChatQueue } from "./components/chat-composer-queue.tsx";
import "../../test-helpers/load-styles.ts";

// Owns the queue like the pane does: moves rewrite order keys and the view
// re-renders from the updated array, so assertions see the stored order.
function mountQueue(surface: "isolated" | "chat", onEdit?: (id: string) => void) {
  const [queue, setQueue] = createSignal<ChatQueueItem[]>(
    ["a", "b", "c"].map((id, index) => ({
      id,
      text: `Prompt ${id}`,
      createdAt: index + 1,
      sendState: "waiting-idle",
    })),
  );
  const moves: string[][] = [];
  const onQueueMove = (id: string, targetId: string) => {
    moves.push([id, targetId]);
    const current = queue();
    const changes = reorderChatQueueItems(
      current,
      id,
      current.findIndex((item) => item.id === targetId),
    );
    const changed = new Map(changes.map((item) => [item.id, item]));
    setQueue(current.map((item) => changed.get(item.id) ?? item).toSorted(compareChatQueueOrder));
  };
  // The chat page wraps the composer in the attachment drop surface, which
  // cancels non-file drops it does not own.
  const drop = createChatAttachmentDropHandlers({ canCompose: true });
  const { container } = mountSolid(() => (
    <section
      class="chat"
      onDrop={surface === "chat" ? drop.onDrop : undefined}
      onDragEnter={surface === "chat" ? drop.onDragenter : undefined}
      onDragLeave={surface === "chat" ? drop.onDragleave : undefined}
      onDragOver={surface === "chat" ? drop.onDragover : undefined}
    >
      <div
        class="foreign"
        draggable="true"
        style={{ height: "24px" }}
        onDragStart={(event) => event.dataTransfer?.setData("text/plain", "c")}
      >
        Foreign
      </div>
      <ChatQueue
        queue={queue()}
        onQueueMove={onQueueMove}
        onQueueRemove={() => {}}
        queuedEdit={onEdit ? { editingId: null, onEdit, onCancel: () => {} } : undefined}
      />
    </section>
  ));
  flush();
  const row = (id: string) =>
    container.querySelector<HTMLElement>(`[data-chat-queue-item="${id}"]`)!;
  return {
    container,
    moves,
    row,
    domOrder: () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-chat-queue-item]"), (item) =>
        item.getAttribute("data-chat-queue-item"),
      ),
    stateOrder: () => queue().map((item) => item.id),
  };
}

it("drives a native drag and drop through the real mouse path (positive control)", async () => {
  const seen: string[] = [];
  const { container } = mountSolid(() => (
    <div>
      <div
        data-testid="source"
        draggable="true"
        style={{ width: "120px", height: "32px" }}
        onDragStart={(event) => {
          event.dataTransfer?.setData("text/plain", "control");
          seen.push("dragstart");
        }}
      >
        Drag me
      </div>
      <div
        data-testid="target"
        style={{ width: "120px", height: "32px", "margin-top": "40px" }}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          seen.push(`drop:${event.dataTransfer?.getData("text/plain")}`);
        }}
      >
        Drop here
      </div>
    </div>
  ));
  await userEvent.dragAndDrop(
    page.elementLocator(container.querySelector('[data-testid="source"]')!),
    page.elementLocator(container.querySelector('[data-testid="target"]')!),
  );
  expect(seen).toEqual(["dragstart", "drop:control"]);
});

describe.each(["isolated", "chat"] as const)(
  "queued message mouse reorder (%s surface)",
  (surface) => {
    it.each([
      ["grip", ".chat-queue__grip"],
      ["row body", ".chat-queue__copy"],
    ])("moves the last message to the top by dragging its %s", async (_name, part) => {
      const queue = mountQueue(surface);
      expect(queue.domOrder()).toEqual(["a", "b", "c"]);
      await userEvent.dragAndDrop(
        page.elementLocator(queue.row("c").querySelector(part)!),
        page.elementLocator(queue.row("a").querySelector(".chat-queue__copy")!),
      );
      flush();
      expect(queue.moves).toEqual([["c", "a"]]);
      expect(queue.stateOrder()).toEqual(["c", "a", "b"]);
      expect(queue.domOrder()).toEqual(["c", "a", "b"]);
    });
  },
);

describe("queued message drags that must not reorder", () => {
  it("ignores a drag started on a card control", async () => {
    const queue = mountQueue("chat");
    await userEvent.dragAndDrop(
      page.elementLocator(queue.row("c").querySelector(".chat-queue__remove")!),
      page.elementLocator(queue.row("a").querySelector(".chat-queue__copy")!),
    );
    flush();
    expect(queue.moves).toEqual([]);
    expect(queue.domOrder()).toEqual(["a", "b", "c"]);
  });

  // Isolated: the chat surface would cancel these before the queue sees them.
  it("ignores a foreign page drag and an external text drop", async () => {
    const queue = mountQueue("isolated");
    const target = queue.row("a").querySelector<HTMLElement>(".chat-queue__copy")!;
    await userEvent.dragAndDrop(
      page.elementLocator(queue.container.querySelector(".foreign")!),
      page.elementLocator(target),
    );
    const rect = target.getBoundingClientRect();
    const session = cdp();
    for (const type of ["dragEnter", "dragOver", "drop"] as const) {
      await session.send("Input.dispatchDragEvent", {
        type,
        x: rect.left + 8,
        y: rect.top + rect.height / 2,
        data: { items: [{ mimeType: "text/plain", data: "c" }], dragOperationsMask: 16 },
      });
    }
    flush();
    expect(queue.moves).toEqual([]);
    expect(queue.domOrder()).toEqual(["a", "b", "c"]);
  });
});

it("keeps keyboard reorder and double-click edit on a draggable card", async () => {
  const edits: string[] = [];
  const queue = mountQueue("chat", (id) => edits.push(id));
  expect(queue.row("b").draggable).toBe(true);
  queue.row("c").querySelector<HTMLButtonElement>(".chat-queue__grip")!.focus();
  await userEvent.keyboard("{ArrowUp}");
  flush();
  expect(queue.domOrder()).toEqual(["a", "c", "b"]);
  expect(queue.stateOrder()).toEqual(["a", "c", "b"]);
  await userEvent.dblClick(page.elementLocator(queue.row("a").querySelector(".chat-queue__copy")!));
  expect(edits).toEqual(["a"]);
});
