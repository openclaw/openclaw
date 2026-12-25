/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { ActivityGroup } from "./chat-message-group-view.tsx";
import {
  createToolResultMessage,
  createAssistantMessage,
  createMessageEntry,
  createToolCall,
  createToolGroup,
} from "./chat-message.test-support.ts";
import { settleToolBridges } from "./chat-tool-render.test-support.ts";

it("keeps launch results visible if the grouped subagent view fails", async () => {
  // mock-isolation: only the grouped lifecycle module fails to load.
  vi.doMock("./chat-message-activity-operation.tsx", () => {
    throw new Error("Lifecycle unavailable");
  });
  onTestFinished(() => vi.doUnmock("./chat-message-activity-operation.tsx"));
  const group = createToolGroup("launch", [
    createMessageEntry(
      "call",
      createAssistantMessage([
        createToolCall("spawn", "sessions_spawn", { label: "Worker01", task: "Review." }),
      ]),
    ),
    createMessageEntry(
      "result",
      createToolResultMessage(
        "spawn",
        "sessions_spawn",
        JSON.stringify({
          status: "accepted",
          runId: "child",
          childSessionKey: "agent:main:subagent:w",
        }),
      ),
    ),
  ]);
  const view = mountSolid(() => (
    <ActivityGroup
      groups={[group]}
      presentation="standalone"
      options={{ showToolCalls: true, showReasoning: true, isToolMessageExpanded: () => true }}
    />
  ));
  onTestFinished(view.unmount);
  await waitForSolid(() => expect(view.getAllByRole("alert")).toHaveLength(2));
  await settleToolBridges(view.container);
  expect(view.container.textContent).toContain("Worker01");
});

it("shows the recorded delivery error on the first expanded activity render", async () => {
  // mock-isolation: an optional automation label must not suspend a sibling's error.
  vi.doMock("./chat-tool-operation-copy.ts", () => {
    throw new Error("Operation labels unavailable");
  });
  onTestFinished(() => vi.doUnmock("./chat-tool-operation-copy.ts"));
  const group = createToolGroup("delivery", [
    createMessageEntry("failed", {
      role: "custom",
      customType: "subagent-delivery-failed",
      content: [],
      activity: [
        {
          itemId: "auto",
          kind: "tool",
          name: "automations",
          title: "automations",
          phase: "end",
          status: "completed",
        },
        {
          itemId: "failed",
          kind: "subagent-delivery",
          phase: "end",
          status: "failed",
          title: "Subagent result delivery failed",
          error: "Could not deliver the news summary",
        },
      ],
    }),
  ]);
  const view = mountSolid(() => (
    <ActivityGroup
      groups={[group]}
      presentation="standalone"
      options={{ showToolCalls: true, showReasoning: true, isToolMessageExpanded: () => true }}
    />
  ));
  onTestFinished(view.unmount);
  flush();
  expect(view.getByText("Could not deliver the news summary")).toBeTruthy();
  await waitForSolid(() => expect(view.getByText("automations")).toBeTruthy());
  expect(view.getByText("Could not deliver the news summary")).toBeTruthy();
});
