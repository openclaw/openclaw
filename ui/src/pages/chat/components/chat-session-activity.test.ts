/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { buildChatItems } from "../chat-thread-build.ts";
import { resetChatThreadState } from "../chat-thread.ts";
import { isSessionConversationGroup } from "../chat-turn-boundary.ts";
import { createMessageGroupHarness } from "./chat-message-native.test-support.tsx";
import { createReplyPreviewResolver } from "./chat-reply-preview.ts";
import { latestTranscriptAnnouncement } from "./chat-transcript-announcement.ts";
import {
  expandReplyTargetWork,
  projectTranscriptChain,
  projectTranscriptIndex,
} from "./chat-transcript-message-index.ts";

const sessionKey = "agent:main:dashboard:activity-preview";
const sourceKey = "agent:main:dashboard:icon-work";
const options = { sessionKey, runWorking: false, searchActive: false };
const container = document.createElement("div");
const view = createMessageGroupHarness(container);

function update(id: string, source = sourceKey) {
  return {
    role: "assistant",
    content: "Original receipt " + id + ": " + "verification detail ".repeat(90) + "END " + id,
    timestamp: 1000,
    senderSession: { sessionKey: source, agentId: "main", label: "Visualize tool icons" },
    provenance: { kind: "inter_session", sourceTool: "sessions_send", sourceSessionKey: source },
    __openclaw: { id, runId: "run-" + id, turnBoundary: true },
  };
}
function chain(
  messages: unknown[],
  searchActive = false,
  showToolCalls = true,
  toolMessages: unknown[] = [],
) {
  return projectTranscriptChain(
    buildChatItems({
      paneId: "activity-test",
      sessionKey,
      messages,
      toolMessages,
      streamSegments: [],
      stream: null,
      streamStartedAt: null,
      showToolCalls,
    }),
    { ...options, searchActive },
  );
}
afterEach(() => {
  view.unmount();
  resetChatThreadState();
});

function automation(id: string, jobId = "daily", source = sessionKey) {
  return {
    ...update(id, source),
    senderSession: { sessionKey: source, agentId: "main", label: "Daily report" },
    provenance: {
      kind: "internal_system",
      sourceTool: "cron",
      jobId,
      runId: id,
      sourceSessionKey: source,
    },
  };
}

describe("session activity", () => {
  it("collapses recorded automation inputs and reveals their exact run from the shared disclosure", () => {
    const input = automation("execution");
    const projection = chain([input]);
    const group = projection.transcriptItems[0];
    if (group?.kind !== "group") {
      throw new Error("expected automation activity group");
    }
    const expanded = new Map<string, boolean>();
    const draw = () =>
      view.render(group, {
        showReasoning: false,
        showToolCalls: false,
        agentId: "main",
        isToolMessageExpanded: (id) => expanded.get(id),
        onToggleToolMessageExpanded: (id, previous) => {
          expanded.set(id, !previous);
          draw();
        },
      });
    draw();
    const disclosure = container.querySelector<HTMLDetailsElement>(".chat-session-activity");
    expect(disclosure).not.toBeNull();
    expect(disclosure?.open).toBe(false);
    expect(disclosure?.querySelector("summary")?.textContent).toContain("Daily report");
    expect(disclosure?.querySelector("summary a[data-cron-run-link]")?.getAttribute("href")).toBe(
      "/automations?job=daily&run=execution",
    );
    expect(container.textContent).not.toContain("Original receipt");
    expect(
      container.querySelector(".chat-avatar, .chat-group--forwarded, .chat-bubble"),
    ).toBeNull();
    expect(
      projectTranscriptIndex(projection, expanded, { assistantName: "OpenClaw" }).positionIndex
        .markers,
    ).toHaveLength(0);
    expect(latestTranscriptAnnouncement(projection.collapsedItems)?.text).toBe(
      "1 update from Daily report",
    );
    expandReplyTargetWork(projection.transcriptItems, expanded, "execution");
    draw();
    expect(disclosure?.open).toBe(true);
    expect(container.textContent).toContain("END execution");
    expect(disclosure?.querySelector("a[data-cron-run-link]")?.getAttribute("href")).toBe(
      "/automations?job=daily&run=execution",
    );
    expect(disclosure?.querySelector(".chat-message-disclosure__toggle")).toBeNull();
    expect(
      projectTranscriptIndex(projection, expanded, { assistantName: "OpenClaw" }).positionIndex
        .markers,
    ).toHaveLength(1);
  });
  it.each([
    { jobId: "other", runId: "execution" },
    { jobId: "daily", runId: "another-run" },
    { jobId: "daily", runId: "execution" },
  ])("never coalesces automation inputs sharing a session: %j", (identity) => {
    const first = automation("execution");
    const last = automation("next");
    last.provenance = { ...last.provenance, ...identity };
    // Old envelopes can lack the projection marker and share a session-incarnation run ID.
    const messages = [first, last].map((message) =>
      Object.assign({}, message, { __openclaw: { id: message["__openclaw"].id } }),
    );
    const projection = chain(messages);
    expect(projection.transcriptItems).toHaveLength(2);
    for (const [index, group] of projection.transcriptItems.entries()) {
      if (group.kind !== "group") {
        throw new Error("expected automation group");
      }
      expect(group.messages.map((entry) => entry.message)).toEqual([messages[index]]);
    }
  });

  it.each([
    { kind: "internal_system", sourceTool: "cron" },
    {
      kind: "internal_system",
      sourceTool: "cron",
      jobId: "daily",
      runId: 42,
      sourceSessionKey: sessionKey,
    },
    {
      kind: "internal_system",
      sourceTool: "hook",
      jobId: "daily",
      runId: "execution",
      sourceSessionKey: sessionKey,
    },
  ])("does not disguise incomplete or unrelated system input as automation: %j", (provenance) => {
    const group = chain([{ ...automation("input"), provenance }]).transcriptItems[0];
    if (group?.kind !== "group") {
      throw new Error("expected input group");
    }
    view.render(group, { showReasoning: false });
    expect(container.querySelector(".chat-session-activity")).toBeNull();
  });

  it("keeps same-source inputs as individual chronological messages", () => {
    const messages = [update("first"), update("second"), update("third")];
    const projection = chain(messages);
    expect(projection.transcriptItems).toHaveLength(3);
    expect(
      projection.transcriptItems.flatMap((item) =>
        item.kind === "group" ? item.messages.map((entry) => entry.message) : [],
      ),
    ).toEqual(messages);
  });

  it.each(["assistant", "custom"])(
    "shows recorded %s session sends between incoming messages",
    (role) => {
      const projection = chain([
        update("first"),
        {
          id: "sent",
          role,
          timestamp: 2,
          ...(role === "custom" ? { parentToolCallId: "exec-parent" } : {}),
          content: [
            {
              type: "toolCall",
              id: "send-call",
              name: "sessions_send",
              arguments: { sessionKey: sourceKey, message: "Please verify the result." },
            },
          ],
        },
        update("last"),
      ]);
      const messages = projection.transcriptItems.filter(
        (item) => item.kind === "group" && isSessionConversationGroup(item),
      );
      expect(messages).toHaveLength(3);
      expect(messages[1]).toMatchObject({
        sessionTarget: { sessionKey: sourceKey },
        messages: [{ message: { content: [{ type: "text", text: "Please verify the result." }] } }],
      });
    },
  );

  it("retains outgoing conversation when tool diagnostics are hidden", () => {
    const projection = chain(
      [
        {
          role: "custom",
          parentToolCallId: "exec",
          content: [
            {
              type: "toolCall",
              id: "send",
              name: "sessions_send",
              arguments: { label: "Peer", message: "  Exact text\ncontinued  " },
            },
          ],
        },
      ],
      false,
      false,
    );
    const messages = projection.transcriptItems.filter(
      (item) => item.kind === "group" && isSessionConversationGroup(item),
    );
    expect(messages).toMatchObject([
      {
        role: "assistant",
        sessionTarget: { label: "Peer" },
        messages: [{ message: { content: [{ text: "  Exact text\ncontinued  " }] } }],
      },
    ]);
  });

  it("shows live sends with diagnostics hidden and reconciles their history receipt once", () => {
    const send = {
      role: "custom",
      parentToolCallId: "exec",
      runId: "live",
      content: [
        {
          type: "toolCall",
          id: "send-live",
          name: "sessions_send",
          arguments: { sessionKey: sourceKey, message: "Live message" },
        },
      ],
    };
    for (const history of [[], [send]]) {
      const projection = chain(history, false, false, [send]);
      const outgoing = projection.transcriptItems.filter(
        (item) => item.kind === "group" && item.sessionTarget,
      );
      expect(outgoing).toHaveLength(1);
    }
  });

  it("labels a keyless outgoing destination without exposing invalid reply actions", () => {
    const projection = chain([
      {
        role: "custom",
        content: [
          {
            type: "toolCall",
            id: "send",
            name: "sessions_send",
            arguments: { label: "Peer", message: "A short outgoing note" },
          },
        ],
      },
    ]);
    const group = projection.transcriptItems.find(
      (item) => item.kind === "group" && item.sessionTarget,
    );
    if (group?.kind !== "group") {
      throw new Error("expected outgoing conversation");
    }
    view.render(group, { showReasoning: false, onReply: vi.fn() });
    expect(container.querySelector(".chat-session-conversation--outgoing")).not.toBeNull();
    expect(container.querySelector(".chat-reply-attribution")?.textContent).toContain("To");
    expect(container.querySelector(".chat-reply-attribution")?.textContent).toContain("Peer");
    expect(container.querySelector(".chat-reply-btn")).toBeNull();
    expect(container.textContent).toContain("A short outgoing note");
  });

  it("does not turn executable source or a failed tool result into a sent message", () => {
    const projection = chain([
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "exec",
            name: "exec",
            arguments: { code: 'sessions_send({ sessionKey: "peer", message: "not recorded" })' },
          },
        ],
      },
      {
        role: "toolResult",
        toolName: "sessions_send",
        toolCallId: "send",
        isError: true,
        content: [{ type: "text", text: "Message was not delivered" }],
      },
    ]);
    expect(
      projection.transcriptItems.filter(
        (item) => item.kind === "group" && isSessionConversationGroup(item),
      ),
    ).toHaveLength(0);
  });

  it.each([
    { role: "user", content: "A human intervened", timestamp: 1001 },
    { role: "assistant", content: "A local answer", timestamp: 1001 },
    update("other-source", "agent:main:dashboard:other"),
    {
      ...update("automation"),
      provenance: {
        kind: "internal_system",
        sourceTool: "cron",
        jobId: "job",
        runId: "run",
        sourceSessionKey: sourceKey,
      },
    },
  ])(
    "never folds across a different source or visible conversation boundary: $role",
    (boundary) => {
      const projection = chain([update("first"), boundary, update("last")]);
      expect(projection.transcriptItems).toHaveLength(3);
    },
  );

  it("shows each original receipt and expands only its text", () => {
    const group = chain([update("first")]).transcriptItems[0];
    if (group?.kind !== "group") {
      throw new Error("expected conversation group");
    }
    const expanded = new Map<string, boolean>();
    const draw = () =>
      view.render(group, {
        showReasoning: false,
        isUserMessageExpanded: (id) => expanded.get(id) ?? false,
        onToggleUserMessageExpanded: (id) => {
          expanded.set(id, !expanded.get(id));
          draw();
        },
      });
    draw();
    expect(container.querySelector("details")).toBeNull();
    expect(container.querySelector(".chat-session-conversation--incoming")).not.toBeNull();
    expect(container.textContent).toContain("Original receipt first");
    expect(container.querySelector("a[data-session-key]")?.getAttribute("data-session-key")).toBe(
      sourceKey,
    );
    const toggle = container.querySelector<HTMLButtonElement>(".chat-message-disclosure__toggle");
    expect(toggle?.textContent).toContain("Show more");
    toggle?.click();
    expect(container.querySelector(".chat-message-disclosure.is-expanded")).not.toBeNull();
    expect(container.textContent).toContain("Show less");
  });

  it("retains a focused action while a same-key forwarded message refreshes", () => {
    const message = update("retained");
    const onReply = vi.fn();
    const draw = (content: string) => {
      const group = chain([{ ...message, content }]).transcriptItems[0];
      if (group?.kind !== "group") {
        throw new Error("expected activity group");
      }
      view.render(group, {
        showReasoning: false,
        isToolMessageExpanded: () => true,
        onReply,
      });
    };
    document.body.append(container);
    try {
      draw(message.content);
      const action = container.querySelector<HTMLButtonElement>(
        ".chat-group-footer-actions .chat-reply-btn",
      );
      expect(action).not.toBeNull();
      action!.focus();
      expect(document.activeElement).toBe(action);
      draw("refreshed " + message.content);
      expect(container.textContent).toContain("refreshed");
      expect(container.querySelector(".chat-group-footer-actions .chat-reply-btn")).toBe(action);
      expect(document.activeElement).toBe(action);
      action!.click();
      expect(onReply).toHaveBeenCalledOnce();
      expect(onReply.mock.calls[0]?.[0].text).toContain("refreshed");
    } finally {
      container.remove();
    }
  });

  it("keeps reply-bearing receipts separate and preserves navigation to their original", () => {
    const reply = update("reply");
    const messages = [
      update("first"),
      { ...reply, __openclaw: { ...reply["__openclaw"], replyToId: "older" } },
      update("last"),
    ];
    const projection = chain(messages);
    expect(projection.transcriptItems).toHaveLength(3);
    const group = projection.transcriptItems[1];
    if (group?.kind !== "group") {
      throw new Error("expected reply activity group");
    }
    const onOpenReply = vi.fn();
    const resolveReplyPreview = createReplyPreviewResolver(
      new Map([
        [
          "older",
          {
            message: {
              role: "user",
              content: "Earlier question",
              __openclaw: { id: "older", senderId: "alice", senderName: "Alice" },
            },
            messageId: "older-render",
            senderLabel: "Alice",
          },
        ],
      ]),
      { assistantName: "Assistant" },
    );
    view.render(group, {
      showReasoning: false,
      isToolMessageExpanded: () => true,
      resolveReplyPreview,
      onOpenReply,
    });
    const target = container.querySelector<HTMLButtonElement>(
      '.chat-reply-attribution button[aria-label="Replying to Alice"]',
    );
    expect(target).not.toBeNull();
    target?.click();
    expect(onOpenReply).toHaveBeenCalledWith("older");
  });

  it("shows matching text immediately in transcript search", () => {
    const projection = chain([update("search")], true);
    const group = projection.transcriptItems[0];
    if (group?.kind !== "group") {
      throw new Error("expected search group");
    }
    view.render(group, {
      showReasoning: false,
      searchResult: true,
      isToolMessageExpanded: () => false,
    });
    expect(container.querySelector(".chat-session-activity")).toBeNull();
    expect(container.querySelector(".chat-message-disclosure__toggle")).toBeNull();
    expect(container.textContent).toContain("END search");
    expect(container.querySelectorAll(".chat-reply-attribution")).toHaveLength(1);
    const sourceLink = container.querySelector("a[data-session-key]");
    expect(sourceLink).not.toBeNull();
    const sourceClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    sourceLink?.dispatchEvent(sourceClick);
    expect(sourceClick.defaultPrevented).toBe(false);
    const collapsed = new Map([["session-activity:" + group.key, false]]);
    expect(
      projectTranscriptIndex(projection, collapsed, { assistantName: "Assistant" }).positionIndex
        .markers,
    ).toHaveLength(1);
    expect(collapsed.get("session-activity:" + group.key)).toBe(false);
    expect(container.querySelector("summary")).toBeNull();
  });
});
