/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  sourcePreviewFixture,
  sourcePreviewHistory,
} from "../../../e2e/chat-source-previews.test-support.ts";
import { buildChatItems } from "../chat-thread-build.ts";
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
    expect([...index.messageRowKeysById.values()]).toEqual([group.key, group.key, group.key]);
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
    function peerExchange(
      input: {
        repliesToSource?: true;
        replyRunId?: string;
        final?: boolean;
        text?: string;
        steer?: Record<string, unknown>;
      } = {},
    ) {
      return [
        {
          role: "assistant",
          content: "Check the release notes draft.",
          timestamp: 1000,
          senderSession: { sessionKey: requesterKey, agentId: "main", label: "Release review" },
          provenance: {
            kind: "inter_session",
            sourceSessionKey: requesterKey,
            sourceTool: "sessions_send",
            sourceChannel: "webchat",
          },
          idempotencyKey: "peer-run:user",
          __openclaw: {
            id: "request",
            seq: 1,
            idempotencyKey: "peer-run:user",
            ...(input.repliesToSource ? { repliesToSource: true } : {}),
          },
        },
        {
          role: "assistant",
          content: [{ type: "thinking", thinking: "Reading the draft." }],
          timestamp: 1100,
          __openclaw: { id: "thinking", seq: 2, runId: input.replyRunId ?? "peer-run" },
        },
        ...(input.steer
          ? [
              {
                content: "Tell me too.",
                timestamp: 1150,
                ...input.steer,
                __openclaw: {
                  id: "steer",
                  idempotencyKey: "steer:user",
                  steerTargetRunId: "peer-run",
                },
              },
            ]
          : []),
        {
          role: "assistant",
          api: "cli",
          ...(input.final ? { phase: "final_answer" } : {}),
          stopReason: "stop",
          content: [{ type: "text", text: input.text ?? "Release notes look complete. END reply" }],
          timestamp: 1200,
          __openclaw: {
            id: "reply",
            seq: 3,
            runId: input.replyRunId ?? "peer-run",
            idempotencyKey: `cli-assistant:${input.replyRunId ?? "peer-run"}`,
          },
        },
      ];
    }
    const groupWith = (projection: ReturnType<typeof chain>, text: string) => {
      const group = projection.transcriptItems
        .flatMap((item) => (item.kind === "agent-run-frame" ? item.parts : [item]))
        .find(
          (item) =>
            item.kind === "group" &&
            item.messages.some(({ message }) => JSON.stringify(message).includes(text)),
        );
      if (group?.kind !== "group") {
        throw new Error("expected group with " + text);
      }
      return group;
    };

    const steerFrom = (steererKey: string) => ({
      role: "assistant",
      senderSession: { sessionKey: steererKey, agentId: "main" },
      provenance: {
        kind: "inter_session",
        sourceSessionKey: steererKey,
        sourceTool: "sessions_send",
      },
    });

    const drawMessage = (group: ReturnType<typeof groupWith>) => {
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

    it.each([
      ["an unmarked final reply", {}],
      ["an explicit final answer", { final: true }],
      ["a reply after the same session steers", { steer: steerFrom(requesterKey) }],
      ["a long reply", { text: "Release notes look complete. ".repeat(90) + "END reply" }],
    ] satisfies [string, Parameters<typeof peerExchange>[0]][])(
      "shows %s like the message it answers",
      (_case, input) => {
        const projection = chain(peerExchange({ repliesToSource: true, ...input }));
        const received = drawMessage(groupWith(projection, "Check the release notes draft."));
        expect(container.textContent).toContain("From Release review");
        const sent = drawMessage(groupWith(projection, "END reply"));
        expect(sent).toEqual(received);
        expect(sent.avatars).toBe(1);
        expect(sent.disclosure).toBe(true);
        expect(container.querySelector("details")).toBeNull();
        expect(container.textContent).toContain("END reply");
        const attribution = container.querySelector(".chat-reply-attribution");
        expect(attribution?.textContent).toContain("Reply to");
        expect(attribution?.querySelector(`[data-session-key="${requesterKey}"]`)).not.toBeNull();
      },
    );

    it("keeps the sources cited in a reply to another session", async () => {
      const request = {
        ...peerExchange()[0],
        idempotencyKey: `${sourcePreviewFixture.runId}:user`,
        __openclaw: {
          id: "request",
          seq: 1,
          idempotencyKey: `${sourcePreviewFixture.runId}:user`,
          repliesToSource: true,
        },
      };
      const history = sourcePreviewHistory(`${location.origin}/chat/trip-planning`);
      const projection = chain([request, ...history.slice(1)]);
      const root = mountTranscriptItems(container, projection.transcriptItems, {
        showReasoning: false,
        agentId: "main",
      });
      await vi.waitFor(() => {
        const titles = [
          ...container.querySelectorAll(".chat-group--inter-session .chat-source-card__title"),
        ];
        expect(titles.map((title) => title.textContent)).toEqual([
          sourcePreviewFixture.checklistTitle,
          sourcePreviewFixture.forecastTitle,
        ]);
      });
      root.unmount();
    });

    it.each([
      ["with hidden tools", false, false],
      ["with hidden tools after a model change", false, true],
      ["with visible tools", true, false],
    ])("keeps one sign-in with the reply %s", (_case, showToolCalls, modelChanged) => {
      const [request, , reply] = peerExchange({ repliesToSource: true });
      const history = [
        request,
        ...(modelChanged
          ? [
              {
                role: "assistant",
                content: "Model changed.",
                timestamp: 1050,
                openclawDeliveryMirror: {
                  kind: "model-fallback",
                  runId: "peer-run",
                  fromModel: "Primary",
                  toModel: "Backup",
                  reason: "capacity",
                },
                __openclaw: { id: "fallback" },
              },
            ]
          : []),
        {
          role: "toolResult",
          toolName: "fieldnotes__list_items",
          toolCallId: "checklist",
          isError: true,
          content: "Sign-in required.",
          details: {
            mcpConnect: {
              serverName: "Fieldnotes",
              authorizationUrl: "https://accounts.fieldnotes.example/sign-in",
            },
          },
          timestamp: 1100,
          __openclaw: { id: "tool", seq: 2, runId: "peer-run" },
        },
        reply,
      ];
      const projection = chain(history, false, showToolCalls);
      expect(projection.transcriptItems.some((item) => item.kind === "divider")).toBe(modelChanged);
      const root = mountTranscriptItems(container, projection.transcriptItems, {
        showReasoning: false,
        showToolCalls,
        agentId: "main",
      });
      const signIns = [
        ...container.querySelectorAll('a[href="https://accounts.fieldnotes.example/sign-in"]'),
      ];
      expect(signIns).toHaveLength(1);
      expect(signIns[0]!.closest(".chat-group--inter-session")?.textContent).toContain("END reply");
      expect(container.querySelectorAll(".chat-group")).toHaveLength(showToolCalls ? 3 : 2);
      root.unmount();
    });

    it.each([
      ["without a recorded reply route", {}],
      ["after a person steers the same run", { repliesToSource: true, steer: { role: "user" } }],
      [
        "after a different session steers the same run",
        { repliesToSource: true, steer: steerFrom("agent:main:dashboard:other") },
      ],
      ["for another run", { repliesToSource: true, replyRunId: "active-run" }],
    ] satisfies [string, Parameters<typeof peerExchange>[0]][])(
      "keeps an ordinary reply %s",
      (_case, input) => {
        drawMessage(groupWith(chain(peerExchange(input)), "END reply"));
        expect(container.querySelector(".chat-group--inter-session")).toBeNull();
        expect(container.textContent).not.toContain("Reply to");
        expect(container.textContent).toContain("END reply");
      },
    );
  });
});
