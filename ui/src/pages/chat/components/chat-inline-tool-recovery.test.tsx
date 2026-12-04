/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { MessageGroup } from "./chat-message-group-view.tsx";
import { createMessageGroup } from "./chat-message.test-support.ts";

it("keeps a mixed assistant bubble mounted while its inline tool retries", async () => {
  // mock-isolation: reject the detail import before its renderer can mount.
  vi.doMock("./chat-tool-card-row.solid.tsx", () => {
    throw new Error("Inline details could not load");
  });
  onTestFinished(() => vi.doUnmock("./chat-tool-card-row.solid.tsx"));
  const group = createMessageGroup(
    {
      role: "assistant",
      content: [
        { type: "text", text: "Checking the result" },
        { type: "toolCall", id: "exec", name: "exec", arguments: { command: "echo ready" } },
      ],
    },
    "assistant",
  );
  const view = mountSolid(() => (
    <MessageGroup
      group={group}
      options={{ bubbleMode: true, runActive: true, showReasoning: false }}
    />
  ));
  onTestFinished(view.unmount);
  flush();
  const bubble = view.getByText("Checking the result");
  const inline = view.container.querySelector(".chat-tools-inline");
  expect(inline?.querySelector(".chat-tool-row")?.textContent).toContain("echo ready");
  await waitForSolid(() => expect(inline?.querySelector('[role="alert"]')).toBeTruthy());
  expect(view.getByText("Checking the result")).toBe(bubble);
  vi.doUnmock("./chat-tool-card-row.solid.tsx");
  inline!.querySelector<HTMLButtonElement>(".lazy-view-error__action")!.click();
  await waitForSolid(() =>
    expect(inline?.querySelector(".chat-tool-row__cmd")?.textContent).toBe("echo ready"),
  );
  expect(view.getByText("Checking the result")).toBe(bubble);
});
