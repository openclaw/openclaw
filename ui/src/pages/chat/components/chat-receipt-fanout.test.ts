/* @vitest-environment jsdom */
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { updateLinkReaderDisplay } from "../../../components/markdown-link-display.ts";
import { extractText } from "../../../lib/chat/message-extract.ts";
import type { ChatDisplayFacts, ChatRowDisplayFacts } from "../../../lib/chat/row-display-facts.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { queued } from "../chat-thread-fixtures.test-support.ts";
import { createProps } from "../chat-thread.test-support.ts";
import { buildCachedChatItems } from "../chat-thread.ts";
import { render } from "../test-helpers/chat-transcript-native.tsx";
import * as activityProjection from "./chat-activity-projection.ts";
import { settleToolBridges } from "./chat-tool-render.test-support.ts";
import { threadFixture } from "./chat-transcript-fixture.test-support.tsx";
import {
  flushDeferredRowPrune,
  threadProps,
  transcriptMessage as msg,
  requireElement as required,
  useTranscriptDom,
} from "./chat-transcript.test-support.ts";
const click = (root: ParentNode, selector: string) => required(root, selector).click();
const selectedSession = (props: ReturnType<typeof threadProps>) => ({
  key: props.sessionKey,
  kind: "direct" as const,
  updatedAt: 1,
});
function updatingThread(props: ReturnType<typeof threadProps>) {
  const { transcript, container, rerender } = threadFixture(props);
  onTestFinished(() => {
    render(null, container);
    transcript.dispose();
  });
  function update() {
    rerender();
    transcript.update();
  }
  update();
  transcript.start();
  return { container, rerender: update };
}
useTranscriptDom();
describe("receipt fanout", () => {
  it("numbers only visible Retry targets when no Edit action is available", async () => {
    const retry = vi.fn();
    const discard = vi.fn();
    const second = queued("second", "Second message", 3, "failed", {
      sendAttempts: 1,
      sendRunId: "second-run",
    });
    const props = threadProps("retry-targets", "agent:main:retry-targets", [], {
      queue: [
        queued("shelf", "On the queue shelf", 1, "failed"),
        queued("first", "First message", 2, "failed", { sendAttempts: 1, sendRunId: "first-run" }),
        second,
      ],
      onRetryQueuedMessage: retry,
      onDiscardQueuedMessage: discard,
    });
    const { container, rerender } = updatingThread(props);
    const names = () =>
      Array.from(container.querySelectorAll(".chat-send-status__retry"), (button) =>
        button.getAttribute("aria-label"),
      );
    await waitForSolid(() =>
      expect(names()).toEqual(["Retry queued message 1 of 2", "Retry queued message 2 of 2"]),
    );
    click(container, '[aria-label="Retry queued message 2 of 2"]');
    expect(retry).toHaveBeenCalledExactlyOnceWith("second");

    props.queue = [
      queued("first", "First message", 2, "failed", {
        sendAttempts: 0,
        sendSubmittedAtMs: 1,
        sendRunId: "first-run",
      }),
      second,
    ];
    props.editingQueuedMessageId = "first";
    rerender();
    await waitForSolid(() => expect(names()).toEqual(["Retry queued message"]));
    click(container, '[aria-label="Retry queued message"]');
    expect(retry.mock.calls).toEqual([["second"], ["second"]]);
    expect(container.querySelectorAll(".chat-send-status__discard")).toHaveLength(1);
    click(container, ".chat-send-status__discard");
    expect(discard).toHaveBeenCalledExactlyOnceWith("second");
  });

  it("keeps unrelated tool rows idle and discards through the current owner", async () => {
    const firstDiscard = vi.fn();
    const currentDiscard = vi.fn();
    const props = threadProps(
      "retained-discard",
      "agent:main:direct:retained-discard",
      [
        msg("user", "Pending submission", 1_000, {
          __openclaw: { id: "pending-send", kind: "pending-send", state: "failed" },
        }),
        msg("user", "Inspect the workspace", 2_000, {
          __openclaw: { id: "tool-request", idempotencyKey: "tools:user" },
        }),
      ],
      {
        onDiscardQueuedMessage: firstDiscard,
        runId: "tools",
        runActive: true,
        runWorking: true,
        showToolCalls: true,
      },
    );
    const { container, rerender } = updatingThread(props);
    const discard = await waitForSolid(() => required(container, ".chat-send-status__discard"));

    for (const index of [1, 2, 3]) {
      const narration = `Checking file ${index}`;
      props.onDiscardQueuedMessage = vi.fn();
      props.messages = [
        ...props.messages,
        msg(
          "assistant",
          [
            { type: "text", text: narration },
            {
              type: "toolCall",
              id: `read-${index}`,
              name: "read",
              arguments: { path: `file-${index}.txt` },
            },
          ],
          3_000 + index * 2,
          { __openclaw: { id: `call-${index}`, runId: "tools" } },
        ),
        msg("toolResult", `File ${index} contents`, 3_001 + index * 2, {
          toolCallId: `read-${index}`,
          toolName: "read",
          __openclaw: { id: `result-${index}`, runId: "tools" },
        }),
      ];
      rerender();
      await waitForSolid(() => expect(container.textContent).toContain(narration));
      expect(required(container, ".chat-send-status__discard")).toBe(discard);
    }

    await settleToolBridges(container);
    const segmentActivity = vi.spyOn(activityProjection, "segmentActivityGroup");
    onTestFinished(() => segmentActivity.mockRestore());
    props.onDiscardQueuedMessage = currentDiscard;
    props.messages = [
      ...props.messages.slice(0, -1),
      msg("toolResult", "Updated third result", 3_007, {
        toolCallId: "read-3",
        toolName: "read",
        __openclaw: { id: "result-3", runId: "tools" },
      }),
    ];
    rerender();
    await settleToolBridges(container);
    expect(segmentActivity).toHaveBeenCalledOnce();

    discard.click();
    expect(currentDiscard).toHaveBeenCalledExactlyOnceWith("pending-send");
    expect(firstDiscard).not.toHaveBeenCalled();
  });

  it("keeps tool identity, focus and disclosure state while dispatching current file actions", async () => {
    const readPair = (id: string, output: string, at: number) =>
      [
        msg(
          "assistant",
          [
            { type: "text", text: `Inspect the ${id} file.` },
            { type: "toolCall", id, name: "read", arguments: { path: `src/${id}.ts` } },
          ],
          at,
          { __openclaw: { id: `${id}-call`, runId: "tools" } },
        ),
        msg("toolResult", output, at + 1_000, {
          toolCallId: id,
          toolName: "read",
          __openclaw: { id: `${id}-result`, runId: "tools" },
        }),
      ] as const;
    const [first, firstResult] = readPair("first", "First output", 1_000);
    const [second, secondResult] = readPair("second", "Second output", 3_000);
    const oldOpen = vi.fn();
    const newOpen = vi.fn();
    const props = threadProps(
      "current-tool-actions",
      "agent:main:direct:tool-actions",
      [first, firstResult, second, secondResult],
      {
        runId: "tools",
        runActive: true,
        runWorking: true,
        showToolCalls: true,
        onOpenWorkspaceFile: oldOpen,
      },
    );
    props.selectedSession = selectedSession(props);
    const { container, rerender } = updatingThread(props);
    await settleToolBridges(container);
    const summary = await waitForSolid(() => {
      const element = required(container, ".chat-activity-group__summary");
      expect(element.closest("[hidden]")).toBeNull();
      return element;
    });
    summary.click();
    await settleToolBridges(container);
    const tools = () => [
      ...container.querySelectorAll<HTMLElement>(".chat-tool-msg-collapse--manual"),
    ];
    await waitForSolid(() =>
      expect(container.querySelectorAll(".chat-tool-row__toggle")).toHaveLength(2),
    );
    for (const tool of tools()) {
      click(tool, ".chat-tool-row__toggle");
    }
    await settleToolBridges(container);
    const firstTool = tools()[0]!;
    const firstToggle = required(firstTool, ".chat-tool-row__toggle");
    const firstLink = required(firstTool, ".chat-tool-card__detail-link");
    firstToggle.focus();
    firstLink.click();
    expect(oldOpen).toHaveBeenCalledWith(expect.objectContaining({ path: "src/first.ts" }));
    props.onOpenWorkspaceFile = newOpen;
    props.messages = [
      first,
      firstResult,
      second,
      { ...secondResult, content: "Second output updated" },
    ];
    rerender();
    await settleToolBridges(container);
    await waitForSolid(() => expect(tools()[1]?.textContent).toContain("Second output updated"));
    expect(tools()[0]).toBe(firstTool);
    expect(required(firstTool, ".chat-tool-row__toggle")).toBe(firstToggle);
    expect(document.activeElement).toBe(firstToggle);
    expect(firstToggle.getAttribute("aria-expanded")).toBe("true");
    firstLink.click();
    expect(newOpen).toHaveBeenCalledWith(expect.objectContaining({ path: "src/first.ts" }));
    expect(oldOpen).toHaveBeenCalledOnce();
    props.messages = [
      first,
      { ...firstResult, isError: true, content: "First read failed" },
      second,
      { ...secondResult, content: "Second output updated" },
    ];
    rerender();
    await settleToolBridges(container);
    await waitForSolid(() =>
      expect(required(firstTool, ".chat-tool-card__outcome").textContent).toContain("failed"),
    );
    expect(tools()[0]).toBe(firstTool);
    expect(document.activeElement).toBe(firstToggle);
    expect(firstToggle.getAttribute("aria-expanded")).toBe("true");
    props.onOpenWorkspaceFile = undefined;
    rerender();
    await settleToolBridges(container);
    await waitForSolid(() =>
      expect(container.querySelector(".chat-tool-card__detail-link")).toBeNull(),
    );
    expect(container.querySelector(".chat-tool-row__file-link")).toBeNull();
    firstLink.click();
    expect(newOpen).toHaveBeenCalledOnce();
  });

  it("keeps retained link facts attached to the current same-scope display owner", async () => {
    const url = "https://github.com/example/project/pull/42";
    let facts: ChatRowDisplayFacts = {
      links: {
        [`pr:${url}`]: { title: "Synthetic change", badge: { label: "Open", tone: "positive" } },
      },
    };
    const oldWrite = vi.fn();
    const newWrite = vi.fn((update: Partial<ChatRowDisplayFacts>) => {
      facts = { ...facts, ...update };
    });
    const displayOwner = (
      write: (update: Partial<ChatRowDisplayFacts>) => void,
      scope = "same-owner-scope",
    ): ChatDisplayFacts => ({
      forRow: (id) =>
        id ? { read: () => ({ scope: `${scope}:${id}`, facts }), write } : undefined,
    });
    const first = msg("assistant", url, 1_000, {
      __openclaw: { id: "linked-answer", runId: "links" },
    });
    const second = msg("assistant", "Still working.", 2_000, {
      __openclaw: { id: "later-answer", runId: "links" },
    });
    const props = threadProps(
      "current-display-owner",
      "agent:main:direct:display-owner",
      [first, second],
      {
        runId: "links",
        runActive: true,
        displayFacts: displayOwner(oldWrite),
      },
    );
    const { container, rerender } = updatingThread(props);
    const link = await waitForSolid(() => required(container, "a.markdown-github-item"));
    expect(link.getAttribute("aria-description")).toBe("Open");
    props.displayFacts = displayOwner(newWrite);
    props.messages = [first, { ...second, content: "Later answer updated." }];
    rerender();
    await waitForSolid(() => expect(container.textContent).toContain("Later answer updated."));
    expect(required(container, "a.markdown-github-item")).toBe(link);
    updateLinkReaderDisplay(link, {
      url,
      title: "Synthetic change",
      badge: { label: "Merged", tone: "accent" },
    });
    expect(oldWrite).not.toHaveBeenCalled();
    expect(newWrite).toHaveBeenCalledOnce();
    expect(facts.links?.[`pr:${url}`]?.badge?.label).toBe("Merged");
    facts = {
      links: {
        [`pr:${url}`]: { title: "Current owner", badge: { label: "Closed", tone: "neutral" } },
      },
    };
    updateLinkReaderDisplay(link);
    expect(link.getAttribute("aria-description")).toBe("Closed");
    const differentScopeWrite = vi.fn();
    props.displayFacts = displayOwner(differentScopeWrite, "different-session");
    rerender();
    await flushDeferredRowPrune();
    updateLinkReaderDisplay(link, {
      url,
      title: "Stale completion",
      badge: { label: "Open", tone: "positive" },
    });
    expect(differentScopeWrite).not.toHaveBeenCalled();
    props.displayFacts = undefined;
    rerender();
    await flushDeferredRowPrune();
    updateLinkReaderDisplay(link, {
      url,
      title: "Synthetic change",
      badge: { label: "Closed", tone: "neutral" },
    });
    expect(newWrite).toHaveBeenCalledOnce();
  });

  it("retains narration while a sibling tool result changes", () => {
    const history = msg(
      "assistant",
      [
        { type: "text", text: "First narration" },
        { type: "toolCall", id: "first", name: "exec", arguments: {} },
      ],
      1_000,
      { runId: "tools" },
    );
    const result = (content: string) =>
      msg("toolResult", content, 2_000, { toolCallId: "first", toolName: "exec", runId: "tools" });
    const input = createProps({
      messages: [msg("user", "Run tools", 500), history],
      toolMessages: [result("old output")],
    });
    const narration = (items: ReturnType<typeof buildCachedChatItems>) =>
      items
        .flatMap((item) => (item.kind === "group" ? item.messages : []))
        .find((item) => extractText(item.message) === "First narration")?.message;
    const initial = narration(buildCachedChatItems(input));
    expect(initial).toBeDefined();
    expect(
      narration(buildCachedChatItems({ ...input, toolMessages: [result("new output")] })),
    ).toBe(initial);
  });

  it("updates an unloaded reply when its own lookup settles", async () => {
    const lookup: { status: "pending" | "missing"; message?: unknown } = { status: "pending" };
    const access = {
      revision: 0,
      navigationId: null,
      read: () => lookup.message,
      status: () => lookup.status,
      open: vi.fn(),
    };
    const props = threadProps(
      "unloaded-reply-receipt",
      "agent:main:direct:unloaded-reply",
      [
        msg("user", "Current prompt", 1_500, { __openclaw: { id: "current-prompt" } }),
        msg("assistant", "Current answer", 2_000, {
          __openclaw: { id: "answer", replyToId: "older" },
        }),
      ],
      { replyMessageAccess: access },
    );
    const { container, rerender } = updatingThread(props);
    await waitForSolid(() =>
      expect(container.querySelector(".chat-reply-attribution--pending")).not.toBeNull(),
    );
    lookup.status = "missing";
    access.revision++;
    rerender();
    await waitForSolid(() =>
      expect(container.querySelector(".chat-reply-attribution__unavailable")?.textContent).toBe(
        "Original message unavailable",
      ),
    );
    lookup.message = msg("user", "Recovered original", 1_000, { __openclaw: { id: "older" } });
    access.revision++;
    rerender();
    await waitForSolid(() =>
      expect(container.querySelector(".chat-reply-attribution__excerpt")?.textContent).toBe(
        "Recovered original",
      ),
    );
  });
});
