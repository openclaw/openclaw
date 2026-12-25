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
  // mock-isolation: a missing optional review chunk must not break an ordinary result.
  const load = vi.fn(() => {
    throw new Error("Review panel unavailable");
  });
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
