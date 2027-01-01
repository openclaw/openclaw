/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createNestedToolActivity } from "../../../../../src/sessions/nested-tool-activity.ts";
import {
  sourcePreviewFixture,
  sourcePreviewHistory,
} from "../../../e2e/chat-source-previews.test-support.ts";
import { prepareChatHistoryFixture } from "../../../test-helpers/chat-activity-fixtures.ts";
import { attachHistoryActivity } from "../chat-history-snapshot.ts";
import { buildChatItems } from "../chat-thread-build.ts";
import { persistedMessageEntryId } from "../chat-thread-item-identity.ts";
import { resetChatThreadState } from "../chat-thread.ts";
import {
  createMessageGroupHarness,
  mountTranscriptItems,
} from "./chat-message-native.test-support.tsx";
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
    provenance: {
      kind: "inter_session",
      sourceTool: "sessions_send",
      sourceSessionKey: source,
      sourceSummary: "Receipt " + id + " verified",
    },
    __openclaw: { id, runId: "run-" + id, turnBoundary: true },
  };
}
function chain(messages: unknown[], searchActive = false, showToolCalls = true) {
  return projectTranscriptChain(
    buildChatItems({
      paneId: "activity-test",
      sessionKey,
      messages,
      toolMessages: [],
      streamSegments: [],
      stream: null,
      streamStartedAt: null,
      showToolCalls,
    }),
    { ...options, searchActive, showToolCalls },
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

function drawActivity(group: Parameters<typeof view.render>[0], assistantName?: string) {
  const expanded = new Map<string, boolean>();
  const draw = () =>
    view.render(group, {
      showReasoning: false,
      showToolCalls: false,
      agentId: "main",
      assistantName,
      isToolMessageExpanded: (id) => expanded.get(id),
      onToggleToolMessageExpanded: (id, previous) => {
        expanded.set(id, !previous);
        draw();
      },
    });
  draw();
  return { expanded, draw };
}

describe("session activity", () => {
  it("collapses recorded automation inputs and reveals their exact run from the shared disclosure", () => {
    const input = automation("execution");
    const projection = chain([input]);
    const group = projection.transcriptItems[0];
    if (group?.kind !== "group") {
      throw new Error("expected automation activity group");
    }
    const { expanded, draw } = drawActivity(group);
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

  it("folds adjacent same-source inputs without changing message order or reply identities", () => {
    const messages = [update("first"), update("second"), update("third")];
    const projection = chain(messages);
    expect(projection.transcriptItems).toHaveLength(1);
    const group = projection.transcriptItems[0];
    if (group?.kind !== "group") {
      throw new Error("expected activity group");
    }
    expect(group.messages.map((entry) => entry.message)).toEqual(messages);
    expect(latestTranscriptAnnouncement(projection.collapsedItems)?.text).toBe(
      "Receipt third verified",
    );
    const expansions = new Map<string, boolean>();
    const index = projectTranscriptIndex(projection, expansions, { assistantName: "OpenClaw" });
    expect([...index.messageRowKeysById.values()]).toEqual(messages.map(() => index.rows[0]!.key));
    expect(index.loadedReplySources.get("second")?.message).toBe(messages[1]);
    expect(index.positionIndex.markers).toHaveLength(0);
    expandReplyTargetWork(projection.transcriptItems, expansions, "second");
    expect(expansions.get("session-activity:" + group.messages[1]!.key)).toBe(true);
    expect(
      projectTranscriptIndex(projection, expansions, { assistantName: "OpenClaw" }).positionIndex
        .markers,
    ).toHaveLength(1);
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

  it("expands individual original messages inside native bubbles and retains separate source navigation", () => {
    const group = chain([
      { ...update("first"), timestamp: 1000 },
      { ...update("second"), timestamp: 121000 },
    ]).transcriptItems[0];
    if (group?.kind !== "group") {
      throw new Error("expected activity group");
    }
    drawActivity(group, "OpenClaw");
    const disclosures = container.querySelectorAll(".chat-message-disclosure--description");
    expect(disclosures).toHaveLength(2);
    const first = disclosures[0]!;
    expect(first.parentElement?.classList.contains("chat-bubble")).toBe(true);
    expect(first.querySelector(".chat-message-disclosure__description")?.textContent).toBe(
      "Receipt first verified",
    );
    const source = container.querySelector(".chat-group-messages > .chat-reply-attribution");
    expect(source?.textContent?.replace(/\s+/gu, " ").trim()).toBe("From Visualize tool icons");
    expect(source?.querySelector("a[data-session-key]")?.getAttribute("data-session-key")).toBe(
      sourceKey,
    );
    expect(source?.closest("summary")).toBeNull();
    expect(container.querySelector(".chat-avatar")).not.toBeNull();
    expect(
      Array.from(container.querySelectorAll(".chat-session-activity__meta time")).map((time) =>
        time.getAttribute("datetime"),
      ),
    ).toEqual(["1970-01-01T00:00:01.000Z", "1970-01-01T00:02:01.000Z"]);
    expect(container.textContent).not.toContain("Original receipt");
    first.querySelector<HTMLButtonElement>("button")!.click();
    expect(container.textContent).toContain("END first");
    expect(container.textContent).not.toContain("END second");
    expect(first.querySelector(".chat-message-disclosure__description")?.textContent).toBe(
      "Receipt first verified",
    );
    expect(disclosures[1]!.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
    expect(
      first.querySelector(
        ".chat-message-disclosure__original .chat-bubble, .chat-reply-attribution",
      ),
    ).toBeNull();
    expect(container.querySelectorAll(".chat-reply-attribution")).toHaveLength(1);
    expect(first.querySelector("button")?.textContent).toContain("Show less");
    first.querySelector<HTMLButtonElement>("button")!.click();
    expect(container.textContent).not.toContain("Original receipt");
  });

  it("shows the original message directly when the sender omits a summary", () => {
    const message = update("legacy");
    const { sourceSummary: _summary, ...provenance } = message.provenance;
    const group = chain([{ ...message, provenance }]).transcriptItems[0];
    if (group?.kind !== "group") {
      throw new Error("expected group");
    }
    view.render(group, { showReasoning: false, agentId: "main" });
    expect(container.querySelector(".chat-session-activity")).toBeNull();
    expect(container.textContent).toContain("END legacy");
    expect(container.querySelectorAll(".chat-bubble")).toHaveLength(1);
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

  it("shows matching text immediately in transcript search without a collapse control", () => {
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
    expect(
      container.querySelector(".chat-message-disclosure--description.is-expanded"),
    ).not.toBeNull();
    expect(container.textContent).toContain("END search");
    expect(container.querySelectorAll(".chat-reply-attribution")).toHaveLength(1);
    const sourceLink = container.querySelector(
      ".chat-group-messages > .chat-reply-attribution a[data-session-key]",
    );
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
    expect(container.querySelector(".chat-message-disclosure__toggle")).toBeNull();
  });

  describe("replies sent to a requesting session", () => {
    const requesterKey = "agent:main:dashboard:release-review";
    const replyRecipient = { agentId: "main", sessionKey: requesterKey };
    const { runId } = sourcePreviewFixture;
    const request = {
      ...update("request", requesterKey),
      idempotencyKey: `${runId}:user`,
      __openclaw: { id: "request", idempotencyKey: `${runId}:user` },
    };
    const reply = (metadata: object) => ({
      role: "assistant",
      stopReason: "stop",
      content: "The release notes are ready. ".repeat(90) + "END reply",
      timestamp: 1200,
      __openclaw: { id: "reply", runId, ...metadata },
    });
    const draw = (messages: unknown[], text: string) => {
      const group = chain(messages)
        .transcriptItems.flatMap((item) => (item.kind === "agent-run-frame" ? item.parts : [item]))
        .find((item) => item.kind === "group" && JSON.stringify(item.messages).includes(text));
      if (group?.kind !== "group") {
        throw new Error("expected group with " + text);
      }
      view.render(group, {
        showReasoning: false,
        agentId: "main",
        assistantName: "Home",
        isUserMessageExpanded: () => false,
        onToggleUserMessageExpanded: vi.fn(),
      });
      const row = container.querySelector<HTMLElement>(".chat-group")!;
      return {
        classes: row.className,
        color: row.getAttribute("style"),
        avatars: row.querySelectorAll(":scope > .chat-avatar, :scope > .chat-avatar-slot").length,
        bubble: row.querySelector(".chat-bubble")?.className,
        disclosure: Boolean(row.querySelector(".chat-message-disclosure__toggle")),
      };
    };

    it("shows a reply like the message it answers, even when that message is not loaded", () => {
      const received = draw([request], "END request");
      expect(received).toMatchObject({ avatars: 1, disclosure: true });
      for (const earlier of [[request], []]) {
        expect(draw([...earlier, reply({ replyRecipient })], "END reply")).toEqual(received);
        const attribution = container.querySelector(".chat-reply-attribution");
        expect(attribution?.textContent).toContain("Reply to");
        expect(attribution?.querySelector(`[data-session-key="${requesterKey}"]`)).not.toBeNull();
      }
    });

    it("keeps a reply without a recorded recipient ordinary", () => {
      draw([request, reply({})], "END reply");
      expect(container.querySelector(".chat-group--inter-session")).toBeNull();
      expect(container.textContent).not.toContain("Reply to");
    });

    it.each([
      ["cited sources", true],
      ["no tool details when tools are hidden", false],
    ])("keeps Sign in with the reply and %s", async (_label, showToolCalls) => {
      const authorizationUrl = "https://accounts.fieldnotes.example/sign-in";
      const history = sourcePreviewHistory(`${location.origin}/chat/trip-planning`);
      const answer = history.at(-1)!;
      const messages = [
        request,
        ...history.slice(1, -1),
        {
          role: "toolResult",
          toolName: "fieldnotes__list_items",
          toolCallId: "checklist",
          isError: true,
          content: "Sign-in required.",
          details: { mcpConnect: { serverName: "Fieldnotes", authorizationUrl } },
          timestamp: answer.timestamp - 1,
          __openclaw: { id: "tool", runId },
        },
        { ...answer, __openclaw: { ...answer["__openclaw"], replyRecipient } },
      ];
      const root = mountTranscriptItems(
        container,
        chain(messages, false, showToolCalls).transcriptItems,
        {
          showReasoning: false,
          showToolCalls,
          agentId: "main",
        },
      );
      expect(container.querySelectorAll(`a[href="${authorizationUrl}"]`)).toHaveLength(1);
      const row = container.querySelector(`a[href="${authorizationUrl}"]`)!.closest(".chat-group");
      expect(row?.textContent).toContain("Reply to");
      await vi.waitFor(() =>
        expect(
          [...row!.querySelectorAll(".chat-source-card__title")].map((title) => title.textContent),
        ).toEqual(
          showToolCalls
            ? [sourcePreviewFixture.checklistTitle, sourcePreviewFixture.forecastTitle]
            : [],
        ),
      );
      root.unmount();
    });
  });
});

describe("messages sent to another chat", () => {
  const call = (id: string, name: string, args: unknown) => ({
    role: "assistant",
    stopReason: "toolUse",
    content: [{ type: "toolCall", id, name, arguments: args }],
    timestamp: 1000,
    __openclaw: { id: "call-" + id, runId: "run-send" },
  });
  const result = (id: string, name: string, value: object, isError = false) => ({
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    isError,
    content: [{ type: "text", text: JSON.stringify(value) }],
    details: value,
    timestamp: 1001,
    __openclaw: { id: "result-" + id, runId: "run-send" },
  });
  const args = { sessionKey: sourceKey, message: "The **build** is ready.", timeoutSeconds: 0 };
  const show = (messages: Record<string, unknown>[], prepared = true) => {
    view.unmount();
    const history = prepared
      ? attachHistoryActivity(prepareChatHistoryFixture(messages)).messages
      : messages;
    mountTranscriptItems(container, chain(history).transcriptItems, {
      showReasoning: false,
      showToolCalls: true,
      agentId: "main",
    });
    return container;
  };

  it.each(
    [
      ["sent", { status: "accepted", sessionKey: sourceKey }, "Sent message"] as const,
      ["queued", { status: "queued", sessionKey: sourceKey }, "Queued message"] as const,
      [
        "failed-run",
        { status: "error", error: "lost", sentBeforeError: true, sessionKey: sourceKey },
        "Queued message",
      ] as const,
    ].flatMap(([state, value, label]) => [
      { state, value, label, prepared: true },
      { state, value, label, prepared: false },
    ]),
  )("shows a $state message instead of a tool row (saved: $prepared)", (sent) => {
    const { value, label, prepared } = sent;
    const root = show(
      [call("one", "sessions_send", args), result("one", "sessions_send", value)],
      prepared,
    );
    const card = root.querySelector(".chat-group--inter-session");
    expect(card?.textContent).toContain(label);
    expect(card?.querySelector("strong")?.textContent).toBe("build");
    expect(root.textContent).not.toContain("timeoutSeconds");
    expect(card?.querySelector(".chat-avatar, .chat-avatar-slot")).toBeNull();
    expect(root.querySelector(".chat-tool-row, .chat-activity-group")).toBeNull();
  });

  it("names the chat that received the message, not the one it was addressed by", () => {
    const root = show([
      call("five", "sessions_send", {
        ...args,
        sessionKey: "91ee481c-f60c-42bc-a238-2fb0306e4f55",
        label: "Old name",
      }),
      result("five", "sessions_send", { status: "accepted", sessionKey: sourceKey }),
    ]);
    const text = root.querySelector(".chat-group--inter-session")?.textContent?.toLowerCase();
    expect(text).toContain("icon-work");
    expect(text).not.toContain("91ee481c");
    expect(text).not.toContain("old name");
  });

  it("shows a message sent through the tool dispatcher", () => {
    const root = show([
      call("two", "dispatch_action", { id: "sessions_send", args }),
      result("two", "dispatch_action", { status: "accepted", sessionKey: sourceKey }),
    ]);
    expect(root.querySelector(".chat-group--inter-session strong")?.textContent).toBe("build");
  });

  it.each([
    ["one card for a dispatched send saved with its nested call", "dispatch_action", ["First"]],
    [
      "one card for a dispatched send too long to save twice",
      "dispatch_action",
      ["Long ".repeat(2_000)],
    ],
    ["a card for each send in one script", "exec", ["First", "Second"]],
  ])("shows %s", (_name, tool, sends) => {
    const value = { status: "accepted", sessionKey: sourceKey };
    const input = (message: string) => ({ ...args, message });
    const outer =
      tool === "exec"
        ? { code: "await send()" }
        : { id: "sessions_send", args: input(sends[0] ?? "") };
    const root = show([
      call("outer", tool, outer),
      ...sends.map((message, index) => ({
        ...createNestedToolActivity({
          runId: "run-send",
          scopeId: "scope",
          afterEntryId: "call-outer",
          startOrder: index,
          parentToolCallId: "outer",
          toolCallId: "tool_call:outer:sessions_send:" + index,
          toolName: "sessions_send",
          input: input(message),
          result: { content: [{ type: "text", text: JSON.stringify(value) }], details: value },
          isError: false,
          startedAt: 1000,
          timestamp: 1000,
        }),
        __openclaw: { id: "nested-" + index, runId: "run-send" },
      })),
      result("outer", tool, tool === "exec" ? {} : value),
    ]);
    expect(
      [...root.querySelectorAll(".chat-group--inter-session")].map((card) => card.textContent),
    ).toEqual(sends.map((message) => expect.stringContaining(message.trim())));
  });

  const cliTurn = (turn: string, message: string) => [
    {
      role: "user",
      content: [{ type: "text", text: "Tell the build chat " + turn }],
      timestamp: 1000,
      __openclaw: { id: "ask-" + turn },
    },
    {
      role: "assistant",
      content: [
        { type: "text", text: "I will tell the build chat." },
        {
          type: "tool_use",
          id: "toolu_same",
          name: "mcp__openclaw__sessions_send",
          input: { ...args, message },
        },
      ],
      timestamp: 1001,
      __openclaw: { id: "cli-call-" + turn },
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_same",
          content: JSON.stringify({ status: "accepted", sessionKey: sourceKey }),
        },
      ],
      timestamp: 1002,
      __openclaw: { id: "cli-result-" + turn },
    },
  ];

  it.each([true, false])(
    "shows every message a CLI agent sends beside its own text (saved: %s)",
    (prepared) => {
      const root = show([...cliTurn("one", "First"), ...cliTurn("two", "Second")], prepared);
      const cards = [...root.querySelectorAll(".chat-group--inter-session")];
      expect(cards.map((card) => card.textContent)).toEqual([
        expect.stringContaining("First"),
        expect.stringContaining("Second"),
      ]);
      expect(root.textContent).toContain("I will tell the build chat.");
    },
  );

  it("does not pass a sent message off as a saved one that can be replied to by ID", () => {
    const groups = chain([
      ...cliTurn("one", "Same"),
      ...cliTurn("two", "Same"),
    ]).transcriptItems.flatMap((item) =>
      item.kind === "group" && item.recipientSession ? [item] : [],
    );
    expect(groups.map((group) => persistedMessageEntryId(group.messages[0]?.message))).toEqual([
      null,
      null,
    ]);
  });

  it("keeps a failed message as a tool row", async () => {
    const root = show([
      call("three", "sessions_send", args),
      result("three", "sessions_send", { status: "forbidden", error: "Not allowed" }, true),
    ]);
    expect(root.querySelector(".chat-group--inter-session")).toBeNull();
    await vi.waitFor(() => expect(root.textContent).toContain("Send message"));
  });

  it.each([true, false])("keeps one avatar across a send (narration: %s)", (narration) => {
    const before = {
      role: "assistant",
      content: "I’ll notify the team.",
      timestamp: 999,
      __openclaw: { id: "before", runId: "run-send" },
    };
    const root = show([
      ...(narration ? [before] : []),
      call("four", "sessions_send", args),
      result("four", "sessions_send", { status: "accepted", sessionKey: sourceKey }),
      {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "All done." }],
        timestamp: 1002,
        __openclaw: { id: "final", runId: "run-send" },
      },
    ]);
    const cards = root.querySelectorAll(".chat-group--inter-session");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.textContent).not.toContain("All done.");
    expect(cards[0]!.classList.contains("chat-group--frame-fragment")).toBe(true);
    expect(root.textContent?.includes(before.content)).toBe(narration);
    expect(root.textContent).toContain("All done.");
    expect(root.querySelectorAll(".chat-group.assistant > .chat-avatar")).toHaveLength(1);
  });
});
