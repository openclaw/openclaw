/* @vitest-environment jsdom */
import { createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { prepareChatMessageRender } from "../../../lib/chat/message-display.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { GroupedMessage } from "./chat-message-bubble-view.tsx";
import { createToolResultMessage } from "./chat-message.test-support.ts";
import { settleToolBridges } from "./chat-tool-render.test-support.ts";

it("loads the review panel only when a standalone result gains a valid review", async () => {
  const load = vi.fn(() => {
    throw new Error("Review panel unavailable");
  });
  // mock-isolation: Simulate a failed download without loading the real review module.
  vi.doMock("./chat-tool-cards.solid.tsx", load);
  onTestFinished(() => vi.doUnmock("./chat-tool-cards.solid.tsx"));
  const result = (details?: unknown) =>
    prepareChatMessageRender(createToolResultMessage("call", "exec", "hello", { details }));
  const [message, setMessage] = createSignal(result());
  const view = mountSolid(() => (
    <GroupedMessage
      preparation={message()}
      messageKey="tool-result"
      options={{ isStreaming: false, showReasoning: false }}
    />
  ));
  onTestFinished(view.unmount);
  await settleToolBridges(view.container);
  expect(view.getByText("Tool output")).toBeTruthy();
  setMessage(result({ approvalReviews: [{}] }));
  await settleToolBridges(view.container);
  expect(load).not.toHaveBeenCalled();
  expect(view.queryByRole("alert")).toBeNull();

  vi.doUnmock("./chat-tool-cards.solid.tsx");
  setMessage(
    result({ approvalReviews: [{ id: "review", label: "Guardian", status: "timed_out" }] }),
  );
  await waitForSolid(() => expect(view.getByText("Review by Guardian timed out")).toBeTruthy());
  setMessage(result());
  flush();
  expect(view.queryByText("Review by Guardian timed out")).toBeNull();
});

it("identifies each failed activity row even when the same tool runs twice", async () => {
  // mock-isolation: Exercise recovery for a failed deferred activity module.
  vi.doMock("./chat-message-activity-operation.tsx", () => {
    throw new Error("Activity unavailable");
  });
  onTestFinished(() => vi.doUnmock("./chat-message-activity-operation.tsx"));
  const { PreparedActivityRow } = await import("./chat-message-bubble-tools.tsx");
  const view = mountSolid(() => (
    <>
      <PreparedActivityRow
        activity={{ itemId: "first", phase: "start", kind: "tool", title: "Search" }}
        position={1}
        options={{}}
      />
      <PreparedActivityRow
        activity={{ itemId: "second", phase: "start", kind: "tool", title: "Search" }}
        position={2}
        options={{}}
      />
    </>
  ));
  onTestFinished(view.unmount);
  await waitForSolid(() =>
    expect(view.container.querySelectorAll('[role="alert"]')).toHaveLength(2),
  );
  expect(view.getByRole("button", { name: "Retry · Search (1)" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Retry · Search (2)" })).toBeTruthy();
});
