/* @vitest-environment jsdom */
import { createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { prepareChatMessageRender } from "../../../lib/chat/message-display.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { GroupedMessage } from "./chat-message-bubble-view.tsx";
import { ActivityGroup } from "./chat-message-group-view.tsx";
import {
  createToolResultMessage,
  createAssistantMessage,
  createMessageEntry,
  createToolCall,
  createToolGroup,
} from "./chat-message.test-support.ts";
import { settleToolBridges } from "./chat-tool-render.test-support.ts";

it("shows reviews for separate results from the same tool as standalone rows", async () => {
  const result = (id: string, details?: unknown) =>
    prepareChatMessageRender(createToolResultMessage(id, "exec", "hello", { details }));
  const [message, setMessage] = createSignal(result("first"));
  const second = result("second", {
    approvalReviews: [
      { id: "b", label: "Guardian", status: "timed_out", rationale: "Second result" },
    ],
  });
  const options = { isStreaming: false, showReasoning: false };
  const view = mountSolid(() => (
    <>
      <GroupedMessage preparation={message()} messageKey="first" options={options} />
      <GroupedMessage preparation={second} messageKey="second" options={options} />
    </>
  ));
  onTestFinished(view.unmount);
  await settleToolBridges(view.container);
  expect(view.getAllByText("Tool output")).toHaveLength(2);
  setMessage(result("first", { approvalReviews: [{}] }));
  await settleToolBridges(view.container);
  const initialReviews = view.queryAllByText("Review by Guardian timed out");

  setMessage(
    result("first", {
      approvalReviews: [
        { id: "a", label: "Guardian", status: "timed_out", rationale: "First result" },
      ],
    }),
  );
  await settleToolBridges(view.container);
  expect(view.queryAllByRole("button", { name: /Retry/ }).map((item) => item.textContent)).toEqual(
    [],
  );
  expect(initialReviews).toHaveLength(1);
  expect(view.queryByRole("alert")).toBeNull();
  expect(view.getAllByText("Review by Guardian timed out")).toHaveLength(2);
  expect(view.getByText("First result")).toBeTruthy();
  expect(view.getByText("Second result")).toBeTruthy();
  setMessage(result("first"));
  flush();
  expect(view.queryByText("First result")).toBeNull();
  expect(view.getByText("Second result")).toBeTruthy();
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

it("keeps failed reads distinct across visible assistant text", async () => {
  // mock-isolation: every deferred operation shares the unavailable module.
  vi.doMock("./chat-tool-card-row.solid.tsx", () => {
    throw new Error("Activity unavailable");
  });
  onTestFinished(() => vi.doUnmock("./chat-tool-card-row.solid.tsx"));
  const read = (id: string) =>
    createMessageEntry(id, createAssistantMessage([createToolCall(id, "read", { path: id })]));
  const group = createToolGroup("sources", [
    read("first"),
    createMessageEntry("note", createAssistantMessage("Checking the next article.")),
    read("second"),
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
  expect(view.getByText("Checking the next article.")).toBeTruthy();
  expect(view.getByRole("button", { name: "Retry · Read (1)" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Retry · Read (3)" })).toBeTruthy();
});

it("keeps permissions, reviews and retry labels available when inline tool cards fail", async () => {
  // mock-isolation: reject the shared module before any inline card can render.
  vi.doMock("./chat-tool-card-row.solid.tsx", () => {
    throw new Error("Tool cards unavailable");
  });
  onTestFinished(() => vi.doUnmock("./chat-tool-card-row.solid.tsx"));
  const { InlineToolCards } = await import("./chat-message-bubble-tools.tsx");
  const permissionMissing = {
    nodeId: "example-mac",
    nodeName: "Example Mac",
    command: "screen.capture",
    capabilities: ["screenRecording"],
    state: "denied",
  };
  const view = mountSolid(() => (
    <InlineToolCards
      cards={[
        {
          id: "first",
          name: "read",
          details: {
            approvalReviews: [
              { id: "a", label: "Guardian", status: "denied", rationale: "Private file" },
            ],
          },
        },
        {
          id: "second",
          name: "read",
          details: {
            approvalReviews: [
              { id: "b", label: "Guardian", status: "timed_out", rationale: "No decision" },
            ],
          },
        },
        { id: "hidden", name: "show_widget" },
        { id: "failed", name: "show_widget", isError: true },
        { id: "permission", name: "show_widget", details: { permissionMissing } },
        {
          id: "progress",
          name: "progress_card",
          completed: true,
          args: { plan: [{ step: "Check news sources", status: "completed" }] },
        },
      ]}
      options={{ messageKey: "inline" }}
    />
  ));
  onTestFinished(view.unmount);
  await waitForSolid(() => expect(view.getByText("Grant Screen Recording")).toBeTruthy());
  expect(view.getByText(/OpenClaw needs access on Example Mac/)).toBeTruthy();
  expect(view.getByText(/Grant access in the OpenClaw Mac app/)).toBeTruthy();
  expect(view.getByRole("status").textContent).toContain("Check news sources");
  await waitForSolid(() => expect(view.getAllByRole("alert")).toHaveLength(3));
  expect(view.getByText("Guardian denied")).toBeTruthy();
  expect(view.getByText("Private file")).toBeTruthy();
  expect(view.getByText("Review by Guardian timed out")).toBeTruthy();
  expect(view.getByText("No decision")).toBeTruthy();
  for (const label of ["Read (1)", "Read (2)", "Show Widget (4)"]) {
    expect(view.getByRole("button", { name: `Retry · ${label}` })).toBeTruthy();
  }
});
