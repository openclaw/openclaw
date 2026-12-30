/* @vitest-environment jsdom */

import { flush } from "solid-js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createPendingSteerLookup, type PendingSteer } from "../chat-pending-input-display.ts";
import { untimedMessage } from "../chat-thread-fixtures.test-support.ts";
import { loadNoticeContent } from "../system-notice-kinds.ts";
import { agentEvent, createHost } from "../tool-stream.test-helpers.ts";
import { handleAgentEvent } from "../tool-stream.ts";
import { createChatMessageHarness, buildItems } from "./chat-message-render.test-support.tsx";
import {
  createAssistantMessage,
  createUserMessage,
  prepareMessageGroup,
  createMediaBlock,
  createMessageGroup,
  createMessageEntry,
} from "./chat-message.test-support.ts";

const harness = createChatMessageHarness();
it("labels unnamed agent replies with the localized product noun", () => {
  harness.renderAssistantMessage(createAssistantMessage("Ready"), { assistantName: undefined });
  expect(harness.elementText(".chat-sender-name")).toBe("Agent");
});
const {
  render,
  renderStreamGroup,
  renderChatNotice,
  requireElement,
  element,
  elements,
  elementText,
  expectCount,
  expectAbsent,
  expectPresent,
  renderTestMessageGroup,
  renderAssistantMessage,
  renderGroupedMessage,
  renderMarkdownHtml,
  markdownRenderMock,
} = harness;

it.each([
  [
    "bounded structured status",
    ["one", "two", "three", "four", "five", "six"].map((name) => `src/${name}.ts`),
    "claim-456",
    7,
  ],
  ["escaped terminal-control filenames", ["src/line\nbreak.ts"], "claim-control", undefined],
] as const)("renders %s in durable history", async (_label, paths, ref, totalCount) => {
  const stagedResultRef = `refs/openclaw/worker-results/${ref}`;
  renderGroupedMessage(
    {
      role: "custom",
      customType: "cloud-workspace-conflict",
      content: "fallback summary that should not render as plain text",
      details: { paths, stagedResultRef, ...(totalCount === undefined ? {} : { totalCount }) },
      timestamp: 1,
    },
    "custom",
  );
  await waitForSolid(() => expect(harness.view.textContent).toContain(stagedResultRef));
  if (totalCount === undefined) {
    expect(elementText(".chat-workspace-conflict-paths code")).toBe("src/line\\u{000a}break.ts");
  } else {
    expectPresent(".chat-group.workspace-conflict");
    const card = requireElement(".chat-workspace-conflict-event", HTMLDivElement);
    expect(card.textContent).toContain("7 cloud workspace conflicts");
    expect(card.querySelectorAll(".chat-workspace-conflict-paths li")).toHaveLength(6);
    expect(card.textContent).toContain("+2 more paths");
    expect(card.textContent).toContain(stagedResultRef);
    expect(card.querySelector(".chat-text")).toBeNull();
    expect(elementText(".chat-sender-name")).toBe("Cloud workspace");
  }
});

describe("grouped chat rendering", () => {
  const steerInput = (steerNow: { status: "available" | "blocked"; tools: string[] }) => ({
    id: "steer",
    runId: "send",
    acceptedAt: 1,
    state: "queued" as const,
    message: {},
    steerNow,
  });
  const renderSteer = (steer: PendingSteer, canSteer = true) =>
    renderGroupedMessage(createUserMessage("Use the shorter approach."), "user", {
      pendingSteer: () => steer,
      onSteerNow: canSteer ? vi.fn() : undefined,
      onRewind: vi.fn(),
    });
  it.each([
    { tools: ["upload"], canSteer: true, label: "Steering…" },
    { tools: [], canSteer: false, available: true, label: "Steering…" },
    { tools: [], canSteer: true, label: "Steering…" },
    { tools: [], canSteer: true, queued: true },
    { tools: [], canSteer: true, refused: true },
  ])(
    "labels a waiting steer until it enters or returns to the queue (%j)",
    ({ tools, canSteer, queued, available, refused, label }) => {
      renderSteer(
        {
          ...steerInput({ status: available ? "available" : "blocked", tools }),
          queued: queued || undefined,
          sendNow: available || undefined,
          steerOutcome: refused ? { status: "queued", reason: "unavailable" } : undefined,
        },
        canSteer,
      );
      expectPresent('.chat-bubble[aria-busy="true"]');
      expect(elementText(".chat-pending-description.sr-only")).toBe("Waiting to send");
      if (label) {
        expect(elementText(".chat-group-footer--send-status .chat-steer-now")).toBe(label);
      } else {
        expectAbsent(".chat-steer-now");
      }
      expectAbsent(".chat-group-footer [role=status], .chat-steer-now button");
      const bubble = element(".chat-bubble");
      renderGroupedMessage(
        createUserMessage("Use the shorter approach.", {
          __openclaw: { idempotencyKey: "send:user", seq: 3, steerTargetRunId: "active-run" },
        }),
        "user",
      );
      expect(element(".chat-bubble")).toBe(bubble);
      expectAbsent('.chat-bubble[aria-busy="true"], .chat-pending-description.sr-only');
      expectAbsent(".chat-steer-now");
    },
  );
  it("offers Send now only on the newest sendable steer", () => {
    renderSteer({ ...steerInput({ status: "available", tools: [] }), sendNow: true });
    expectPresent('.chat-bubble[aria-busy="true"]');
    expect(elementText(".chat-group-footer .chat-steer-now button")).toBe("Send now");
    expect(elementText(".chat-steer-now__label")).toBe("Steering…");
  });
  it("shows why one correction did not join the reply next to that message", () => {
    const refused = {
      ...steerInput({ status: "blocked", tools: [] }),
      steerOutcome: { status: "queued" as const, reason: "target_ended" as const },
    };
    const other = {
      ...steerInput({ status: "available", tools: [] }),
      id: "other",
      runId: "other",
    };
    const message = (id: string) =>
      createUserMessage("Use the shorter approach.", {
        __openclaw: { id: `${CHAT_PENDING_INPUT_MESSAGE_PREFIX}${id}` },
      });
    const lookup = createPendingSteerLookup(
      [refused, other],
      [],
      new Map([["send", { text: "The reply ended." }]]),
    );
    const options = { pendingSteer: lookup, onSteerNow: vi.fn() };
    renderGroupedMessage(message("steer"), "user", options);
    expect(elementText(".chat-group-footer--send-status .chat-steer-now")).toBe("The reply ended.");
    renderGroupedMessage(message("other"), "user", options);
    expectAbsent(".chat-steer-now__feedback");
    expect(elementText(".chat-steer-now button")).toBe("Send now");
  });
  it("distinguishes a recovered correction from a queued turn opener", () => {
    const input = (id: string) => ({
      id,
      runId: id,
      state: "queued" as const,
      acceptedAt: 1,
      message: createUserMessage(id, {
        __openclaw: { id: `${CHAT_PENDING_INPUT_MESSAGE_PREFIX}${id}` },
      }),
    });
    const first = input("current");
    const correction = {
      ...input("correction"),
      steerNow: { status: "blocked" as const, tools: ["exec"] },
    };
    const next = input("next");
    const lookup = createPendingSteerLookup([first, correction, next]);
    expect(lookup?.(first.message)).toBeUndefined();
    expect(lookup?.(correction.message)).toBe(correction);
    expect(lookup?.(next.message)).toBeUndefined();
  });
  it("keeps the delivered user footer", () => {
    const delivered = createUserMessage("Use the shorter approach.", {
      __openclaw: { idempotencyKey: "send:user", seq: 3, steerTargetRunId: "active-run" },
    });
    renderGroupedMessage(delivered, "user", {
      pendingSteer: createPendingSteerLookup([steerInput({ status: "blocked", tools: [] })]),
      onRewind: vi.fn(),
    });
    expectPresent(".chat-group-footer .chat-group-footer-actions");
    expectAbsent(".chat-steer-now");
  });
  it("offers Send now only for the newest eligible message even when a later one is blocked", () => {
    const input = (id: string, acceptedAt: number, status: "available" | "blocked") => ({
      ...steerInput({ status, tools: status === "blocked" ? ["exec"] : [] }),
      id,
      runId: `run-${id}`,
      acceptedAt,
    });
    const inputs = [
      input("a", 1, "available"),
      input("b", 2, "available"),
      input("c", 3, "blocked"),
    ];
    let lookup = createPendingSteerLookup(inputs);
    const row = (id: string) => {
      const steer = lookup?.({
        role: "user",
        content: "x",
        id: `${CHAT_PENDING_INPUT_MESSAGE_PREFIX}${id}`,
      });
      expect(steer?.id).toBe(id);
      return steer?.sendNow;
    };
    expect(row("a")).toBeUndefined();
    expect(row("b")).toBe(true);
    expect(row("c")).toBeUndefined();
    lookup = createPendingSteerLookup(inputs, [
      createUserMessage("Delivered", {
        __openclaw: { idempotencyKey: "run-b:user", seq: 3, steerTargetRunId: "active-run" },
      }),
    ]);
    expect(row("a")).toBe(true);
  });
  function applyNotice(
    host: ReturnType<typeof createHost>,
    seq: number,
    data: Parameters<typeof agentEvent>[3],
    runId = "run-guardian",
    stream: Parameters<typeof agentEvent>[2] = "codex_app_server.guardian",
  ) {
    handleAgentEvent(host, agentEvent(runId, seq, stream, data));
  }

  function renderNotices(host: ReturnType<typeof createHost>, runId: string, paneId: string) {
    const items = buildItems({
      paneId,
      runId,
      guardianNotices: host.guardianNotices,
    });
    if (!items.length || !items.every((item) => item.kind === "notice")) {
      throw new Error("Expected notice projections");
    }
    render(items.map((item) => renderChatNotice(item)));
  }

  it.each([
    { customType: "run-failed-before-reply", label: "Error" },
    { customType: "system-notice", label: "System" },
  ])("labels $customType notices as $label", ({ customType, label }) => {
    renderGroupedMessage(
      {
        role: "custom",
        customType,
        content: "Notice details",
        display: true,
        timestamp: Date.now(),
      },
      "custom",
    );
    expect(elementText(".chat-sender-name")).toBe(label);
    expect(harness.view.textContent).toContain("Notice details");
  });

  it.each(["sending", "waiting-model"] as const)(
    "keeps a turn-opening message optimistic while %s is delayed",
    (state) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      renderGroupedMessage(
        createUserMessage("Slow", {
          timestamp: 1_000,
          __openclaw: { id: "slow", kind: "pending-send", state },
        }),
        "user",
      );
      expectPresent(".chat-bubble");
      expectAbsent('.chat-bubble[aria-busy="true"]', ".chat-pending-description");
      vi.advanceTimersByTime(5_000);
      flush();
      expectAbsent(
        ".chat-send-status",
        '.chat-bubble[aria-busy="true"]',
        ".chat-pending-description",
      );
      expect(requireElement(".chat-group-timestamp", HTMLTimeElement).dateTime).toBe(
        new Date(1_000).toISOString(),
      );
    },
  );

  it("keeps a promptly acknowledged send quiet after the delay expires", () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    renderGroupedMessage(
      createUserMessage("Fast", {
        timestamp: 1_000,
        __openclaw: { id: "fast", kind: "pending-send", state: "sending" },
      }),
      "user",
    );
    expectAbsent(".chat-send-status");
    expectPresent(".chat-group-timestamp");
    const bubble = element(".chat-bubble");
    renderGroupedMessage(createUserMessage("Fast", { timestamp: 1_000 }), "user");
    vi.advanceTimersByTime(500);
    flush();
    expectAbsent(".chat-send-status", '.chat-bubble[aria-busy="true"]');
    expectPresent(".chat-group-timestamp");
    expect(element(".chat-bubble")).toBe(bubble);
  });

  it.each([
    {
      state: "failed",
      label: "Not sent",
      actionLabel: "Check failure",
      retry: true,
      discard: false,
    },
    { state: "held", label: "Needs review", actionLabel: undefined, retry: true, discard: true },
    {
      state: "waiting-reconnect",
      label: "Waiting for reconnect",
      actionLabel: undefined,
      retry: false,
      discard: true,
    },
    {
      state: "submitting",
      label: "Waiting to send",
      actionLabel: undefined,
      retry: false,
      discard: true,
    },
    {
      state: "waiting-reconnect",
      label: "Waiting to send",
      actionLabel: undefined,
      retry: false,
      discard: false,
    },
    {
      state: "waiting-idle",
      label: "Waiting to send",
      actionLabel: undefined,
      retry: false,
      discard: false,
    },
  ] as const)(
    "shows $label and the available actions for $state",
    ({ state, label, actionLabel, retry: canRetry, discard: canDiscard }) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const onRetryQueuedMessage = vi.fn();
      const onDiscardQueuedMessage = vi.fn();
      renderGroupedMessage(
        createUserMessage("Attempted message", {
          timestamp: 1_000,
          __openclaw: {
            id: "attempted-send",
            kind: "pending-send",
            state,
            error: "Delivery diagnostic",
          },
        }),
        "user",
        {
          connected: label !== "Waiting for reconnect",
          onRetryQueuedMessage,
          onDiscardQueuedMessage,
          queuedMessageAction: actionLabel
            ? { id: "attempted-send", label: actionLabel }
            : undefined,
        },
      );

      if (label === "Waiting to send") {
        expectAbsent(".chat-send-status, .chat-group-timestamp");
        vi.advanceTimersByTime(350);
        flush();
      }
      if (state === "failed" || state === "held") {
        expectAbsent('.chat-bubble[aria-busy="true"]');
      }
      const status = element(".chat-send-status");
      expect(status?.textContent).not.toMatch(/^·/);
      expect(status).not.toBeNull();
      expect(status?.title).toBe("Delivery diagnostic");
      const announcement = requireElement('.chat-send-status [role="status"]', HTMLSpanElement);
      expect(announcement.textContent).toBe(label);
      expect(announcement.querySelector("button")).toBeNull();
      expect(status?.textContent).not.toContain("unconfirmed");
      expectAbsent(".chat-group-timestamp");
      const retry = status?.querySelector<HTMLButtonElement>(".chat-send-status__retry");
      expect(Boolean(retry)).toBe(canRetry);
      retry?.click();
      expect(onRetryQueuedMessage.mock.calls).toEqual(canRetry ? [["attempted-send"]] : []);
      const discard = status?.querySelector<HTMLButtonElement>(".chat-send-status__discard");
      if (canDiscard) {
        discard?.click();
        expect(onDiscardQueuedMessage).toHaveBeenCalledWith("attempted-send");
        discard?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
        expect(onDiscardQueuedMessage).toHaveBeenCalledTimes(1);
        expect(onRetryQueuedMessage).toHaveBeenCalledTimes(canRetry ? 1 : 0);
      } else {
        expect(discard).toBeNull();
      }
      const bubble = element(".chat-bubble");
      renderGroupedMessage(createUserMessage("Attempted message", { timestamp: 1_000 }), "user");
      expectAbsent(".chat-send-status");
      expect(element(".chat-bubble")).toBe(bubble);
      expect(requireElement(".chat-group-timestamp", HTMLTimeElement).dateTime).toBe(
        new Date(1_000).toISOString(),
      );
    },
  );

  it("collapses long image-bearing user messages and toggles their disclosure state", async () => {
    const collapsedLines = ["Inspect AGENTS.md:188 first.", "a".repeat(1_201)];
    const expandedTail = "Full prompt tail after the disclosure boundary.";
    const markdownContent = [...collapsedLines, expandedTail].join("\n");
    const message = createUserMessage(
      [
        { type: "text", text: markdownContent },
        createMediaBlock({
          url: "data:image/png;base64,cG5n",
          alt: "Sent image",
          width: 640,
          height: 640,
        }),
      ],
      { timestamp: 1001 },
    );
    const onToggleUserMessageExpanded = vi.fn();
    markdownRenderMock
      .mockImplementationOnce(renderMarkdownHtml)
      .mockImplementationOnce(renderMarkdownHtml);

    for (const expanded of [false, true]) {
      renderGroupedMessage(message, "user", {
        isUserMessageExpanded: () => expanded,
        onToggleUserMessageExpanded,
      });
      await vi.dynamicImportSettled();
      const disclosure = requireElement(".chat-message-disclosure", HTMLDivElement);
      const toggle = requireElement(
        ".chat-message-disclosure__toggle",
        HTMLButtonElement,
        disclosure,
      );
      const text = requireElement(".chat-text", HTMLDivElement, disclosure);
      const fileLink = requireElement("a.markdown-file-link", HTMLAnchorElement, text);
      expect(
        requireElement(".chat-bubble", HTMLDivElement).classList.contains(
          "chat-bubble--with-images",
        ),
      ).toBe(true);
      expectPresent(".chat-message-image");
      expect(disclosure.classList.contains("is-expanded")).toBe(expanded);
      expect(text.textContent).toContain(expandedTail);
      expect(fileLink.dataset).toMatchObject({ filePath: "AGENTS.md", fileLine: "188" });
      expect(toggle.textContent?.trim()).toBe(expanded ? "Show less" : "Show more");
      expect(toggle.getAttribute("aria-expanded")).toBe(String(expanded));
      if (!expanded) {
        toggle.click();
        expect(onToggleUserMessageExpanded).toHaveBeenCalledWith("user-message:user-message");
      }
    }
  });

  it("keeps streaming participant attribution on the shared reply renderer", () => {
    const container = document.createElement("div");
    renderStreamGroup(
      [
        {
          kind: "stream",
          key: "stream:participant",
          text: "Reviewing the checklist.",
          startedAt: 1,
          isStreaming: true,
          replyToSender: { name: "Alice Chen", identity: { type: "profile", id: "alice" } },
          replyToMessage: {
            key: "prompt",
            message: untimedMessage("user", "Review the release checklist.", { id: "prompt" }),
          },
        },
      ],
      {},
      container,
    );
    expect(container.querySelectorAll(".chat-reply-attribution--reply")).toHaveLength(1);
    expect(elementText(".chat-reply-attribution__name", container)).toBe("Alice Chen");
    expect(container.querySelectorAll(".chat-reply-connector")).toHaveLength(1);
    expect(container.querySelector(".chat-group--reply")).not.toBeNull();
  });

  it("settles one assistant turn without a token recap", () => {
    const message = createAssistantMessage("First result is ready.", { timestamp: 1_000 });

    renderAssistantMessage(message, {
      activeContinuation: {
        parts: [{ kind: "reading-indicator", key: "reading", startedAt: 1_000 }],
        options: {},
      },
    });

    expectCount(".chat-group.assistant", 1);
    expectAbsent(".chat-reading-indicator");
    expectPresent(".chat-working-indicator--continuation");
    expect(elementText(".chat-working-indicator__status")).toContain("Working");
    expect(element(".chat-group-footer")?.childElementCount).toBe(0);

    renderAssistantMessage(message);

    expectCount(".chat-group.assistant", 1);
    expectAbsent(".chat-working-indicator");
    expectAbsent(".chat-turn-recap");
    expectPresent(".chat-group-footer");
  });

  it("relabels the working indicator while the run waits for approval", () => {
    renderStreamGroup([{ kind: "reading-indicator", key: "reading", startedAt: 1_000 }], {
      startupLabel: "Waiting for a response",
      waitingApproval: true,
      runOutputTokens: 5_500,
    });

    expect(elementText(".chat-working-indicator__status")).toContain("Waiting for approval");
    expectAbsent(".chat-working-indicator__elapsed");
    expect(elementText(".chat-working-indicator__tokens")).toBe("5.5k output tokens");
  });

  it.each([
    [
      "qualified local profile using the Mac app",
      {
        senderId: "profile-buns",
        senderIdentity: { type: "profile", id: "profile-buns" },
        transport: { clients: [{ id: "openclaw-macos", mode: "ui" }] },
      },
      { userId: "profile-buns", userName: "Buns" },
      "Buns",
      undefined,
      "DIV",
    ],
    [
      "authenticated human with CLI provenance",
      {
        senderId: "profile-1",
        senderName: "Recorded Name",
        senderIdentity: { type: "profile", id: "profile-1" },
        transport: { clients: [{ id: "cli", mode: "cli", displayName: "Task helper" }] },
      },
      { userId: "profile-1", userName: "Current Name" },
      "Current Name",
      "via CLI (Task helper)",
      undefined,
    ],
    [
      "source-only Web and external clients",
      {
        transport: {
          clients: [
            { id: "openclaw-control-ui", mode: "webchat" },
            { id: "cli", mode: "cli", displayName: "Release helper" },
            { id: "gateway-client", mode: "backend", displayName: "Build helper" },
          ],
        },
      },
      {
        avatarPlacement: "gutter",
        userName: "Unrelated Viewer",
        userAvatar: "https://example.test/viewer.png",
      },
      undefined,
      "via CLI (Release helper), RPC (Build helper)",
      null,
    ],
  ] as const)(
    "keeps sender attribution distinct for %s",
    (_label, metadata, options, sender, source, avatar) => {
      const message = createUserMessage("Follow up on the current task.", {
        timestamp: 1000,
        __openclaw: metadata,
      });
      const group = prepareMessageGroup(createMessageEntry("source-message", message));
      render(renderTestMessageGroup(group, options));
      if (sender === undefined) {
        expectAbsent(".chat-sender-name");
        expect(harness.view.textContent).not.toContain("Unrelated Viewer");
      } else {
        expect(elementText(".chat-group.user .chat-sender-name")).toBe(sender);
      }
      if (avatar === null) {
        expectAbsent(".chat-avatar, .chat-author-avatar");
      } else if (avatar !== undefined) {
        expect(element(".chat-avatar.user")?.tagName).toBe(avatar);
      }
      expect(elementText(".chat-message-source")).toBe(source);
    },
  );

  it("shows an approved suggestion as the approver's turn credited to its author", () => {
    const message = createUserMessage("why you no answer", {
      timestamp: 1000,
      __openclaw: {
        senderId: "profile-josh",
        senderName: "Josh",
        senderIdentity: { type: "profile", id: "profile-josh" },
        suggestedBy: { id: "profile-jason", name: "Jason" },
      },
    });
    const group = prepareMessageGroup(createMessageEntry("suggested-message", message));
    render(renderTestMessageGroup(group, { userId: "profile-josh", userName: "Josh" }));

    expectAbsent(".chat-group--peer");
    expect(elementText(".chat-group.user .chat-sender-name")).toBe("Josh");
    expect(elementText(".chat-message-source")).toBe("Suggested by Jason");
    expectPresent(".chat-group-footer--persistent-identity");
  });

  it("sender provenance links only profiles and does not identify colliding legacy senders as you", () => {
    const navigate = vi.fn();
    const renderSender = (senderId: string, profile = true) => {
      const message = createUserMessage("hello", { timestamp: 1000 });
      render(
        renderTestMessageGroup(
          createMessageGroup(message, "user", {
            key: `sender-link-${senderId}`,
            senderLabel: "Alice Example",
            sender: {
              id: senderId,
              name: "Alice Example",
              ...(profile ? { identity: { type: "profile" as const, id: senderId } } : {}),
            },
          }),
          {
            userId: "me",
            userName: "Local User",
            personActivity: { basePath: "", navigate },
          },
        ),
      );
      return harness.view;
    };

    const peer = renderSender("profile-alice");
    const link = peer.querySelector<HTMLAnchorElement>("a.chat-sender-name");
    expect(link?.textContent).toBe("Alice Example");
    expect(link?.getAttribute("href")).toBe("/activity/profile-alice");
    link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(navigate).toHaveBeenCalledWith("profile-alice", "Alice Example");

    const own = renderSender("me");
    expect(own.querySelector("a.chat-sender-name")).toBeNull();
    expect(own.querySelector(".chat-sender-name")?.textContent).toBe("Local User");
    const legacy = renderSender("me", false);
    expect(legacy.querySelector("a.chat-sender-name")).toBeNull();
    expect(legacy.querySelector(".chat-sender-name")?.textContent).toBe("Alice Example");
    expect(renderSender("profile-alice", false).querySelector("a.chat-sender-name")).toBeNull();
  });

  it("renders multiline system notices as sanitized markdown", async () => {
    markdownRenderMock.mockImplementationOnce(renderMarkdownHtml);
    render(
      renderChatNotice({
        kind: "notice",
        key: "notice:command",
        icon: "cpu",
        label: "System",
        text: "**first line**\nsecond line\n<img src=x onerror=alert(1)><script>alert(1)</script>",
        timestamp: 1000,
      }),
    );

    await waitForSolid(() => expect(element(".chat-notice")).not.toBeNull());
    const notice = element(".chat-notice");
    expect(notice?.querySelector(".chat-divider__title")?.textContent).toBe("System");
    expect(notice?.querySelector("strong")?.textContent).toBe("first line");
    expect(notice?.querySelector("br")).not.toBeNull();
    expect(notice?.textContent).toContain("second line");
    expect(notice?.querySelector("script")).toBeNull();
    expect(notice?.querySelector("img[onerror]")).toBeNull();
  });

  it("keeps omitted history in a single collapsed disclosure on a local turn", async () => {
    const host = createHost({ chatRunId: "run-bounded" });
    applyNotice(
      host,
      1,
      {
        phase: "context_bounded",
        message: "⚠️ Continuing with bounded recent context.",
      },
      "run-bounded",
      "compaction",
    );
    await loadNoticeContent.preload();
    renderNotices(host, "run-bounded", "bounded-render-test");
    await waitForSolid(() => expect(elements("details")).toHaveLength(1));
    const disclosure = element("details");
    expect(disclosure?.hasAttribute("open")).toBe(false);
    expect(disclosure?.querySelector("summary")?.textContent).toContain(
      "Only recent messages were available",
    );
    expect(disclosure?.textContent).toContain("Your full history is saved");
  });

  it("renders Codex guardian decisions and warnings in the transcript", async () => {
    const host = createHost();
    applyNotice(host, 1, {
      phase: "completed",
      reviewId: "review-approved",
      status: "approved",
      command: "git status --short",
    });
    applyNotice(host, 2, {
      phase: "completed",
      reviewId: "review-denied",
      status: "denied",
      command: "curl https://example.invalid",
      riskLevel: "high",
      rationale: "Command reaches the network.",
    });
    applyNotice(host, 3, {
      phase: "warning",
      message: "Guardian stopped after too many rejected actions.",
    });
    applyNotice(host, 4, {
      phase: "strict_review_required",
    });
    renderNotices(host, "run-guardian", "guardian-render-test");
    await waitForSolid(() => expect(elements(".chat-notice")).toHaveLength(4));

    const notices = elements(".chat-notice");
    expect(notices).toHaveLength(4);
    expect(notices[0]?.textContent).toContain("Guardian approved git status --short.");
    expect(notices[0]?.classList.contains("danger")).toBe(false);
    expect(notices[1]?.classList.contains("callout")).toBe(true);
    expect(notices[1]?.classList.contains("danger")).toBe(true);
    expect(notices[1]?.getAttribute("role")).toBe("alert");
    expect(notices[1]?.textContent).toContain("Guardian review ended without approval");
    expect(notices[1]?.textContent).toContain("curl https://example.invalid · risk: high");
    expect(notices[1]?.textContent).toContain("Command reaches the network.");
    expect(notices[2]?.textContent).toContain("Guardian warning");
    expect(notices[2]?.textContent).toContain("Guardian stopped after too many rejected actions.");
    expect(notices[3]?.classList.contains("callout")).toBe(true);
    expect(notices[3]?.classList.contains("danger")).toBe(true);
    expect(notices[3]?.getAttribute("role")).toBe("alert");
    expect(notices[3]?.textContent).toContain("Guardian review required");
    expect(notices[3]?.textContent).toContain(
      "Guardian is reviewing this action before it can continue.",
    );
  });

  it("correlates strict review replay and terminal decisions by thread and turn", () => {
    const host = createHost();
    const correlation = { threadId: "thread-guardian", reviewId: "review-shared" };
    const strictReview = (seq: number, turnId: string) =>
      applyNotice(host, seq, {
        ...correlation,
        phase: "strict_review_required",
        turnId,
        startedAtMs: 1_787_273_600_000,
      });

    strictReview(1, "turn-1");
    strictReview(2, "turn-1");
    strictReview(3, "turn-2");
    expect(host.guardianNotices).toHaveLength(2);

    applyNotice(host, 4, {
      ...correlation,
      phase: "completed",
      turnId: "turn-1",
      status: "approved",
    });
    expect(host.guardianNotices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "approved" }),
        expect.objectContaining({ kind: "strict-review-required" }),
      ]),
    );

    applyNotice(host, 5, {
      ...correlation,
      phase: "completed",
      turnId: "turn-2",
      status: "aborted",
    });
    expect(host.guardianNotices).toEqual([
      expect.objectContaining({ kind: "approved" }),
      expect.objectContaining({ kind: "denied" }),
    ]);
  });

  it("renders configuration warnings as system notices rather than Guardian failures", async () => {
    const host = createHost();
    applyNotice(
      host,
      1,
      {
        phase: "warning",
        message: "Custom execution rules were not applied.",
      },
      "run-warning",
      "notice",
    );
    await loadNoticeContent.preload();
    renderNotices(host, "run-warning", "configuration-warning-render-test");
    await waitForSolid(() =>
      expect(harness.view.textContent).toContain("couldn’t apply your custom rules"),
    );
    expect(harness.view.querySelector(".chat-divider__title")).toBeNull();
    expect(harness.view.textContent).not.toContain("Guardian warning");
  });

  it("keeps a persisted reply preview busy until its target resolves, then opens it", () => {
    document.body.append(harness.view);
    const onOpenReply = vi.fn();
    const preview = { senderLabel: "Marie", text: "The original answer" };
    const message = createUserMessage("Follow up", {
      __openclaw: { replyToId: "transcript-123", replyToPreview: preview },
    });
    const show = (loading: boolean) =>
      renderGroupedMessage(message, "user", {
        onOpenReply,
        replyNavigationId: loading ? "transcript-123" : null,
        resolveReplyPreview: () =>
          loading
            ? undefined
            : {
                ...preview,
                messageId: "source-message",
                sourceMessageId: "transcript-123",
              },
      });
    show(true);
    const button = requireElement(".chat-reply-attribution__target", HTMLButtonElement);
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    button.click();
    expect(onOpenReply).not.toHaveBeenCalled();
    show(false);
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-label")).toBe("Replying to Marie");
    expect(button.textContent).not.toContain("The original answer");
    button.click();
    expect(onOpenReply).toHaveBeenCalledWith("transcript-123");
    expect(elementText(".chat-text")?.trim()).toBe("Follow up");
  });
});
