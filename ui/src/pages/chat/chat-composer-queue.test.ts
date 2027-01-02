/* @vitest-environment jsdom */

import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  ChatInputReceipts,
  ChatPendingInputsPage,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import * as chunkImports from "../../app/stale-chunk-reload.ts";
import "../../lib/toast-host.tsx";
import { i18n, t } from "../../i18n/index.ts";
import type { HumanMention } from "../../lib/chat/chat-types.ts";
import { replaceSlashCommands, SLASH_COMMANDS } from "../../lib/chat/commands.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import * as toasts from "../../lib/toast.ts";
import { createFrameQueue } from "../../test-helpers/animation-frame-queue.ts";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  buildPendingInputQueueItems,
  buildPendingInputItems,
} from "./chat-pending-input-presentation.ts";
import {
  makeChatPageHost,
  input,
  sessionKey,
  sessionId,
} from "./chat-pending-inputs.test-support.ts";
import {
  applyChatPendingInputs,
  getChatPendingInputs,
  loadOwnCancelledInputs,
  mutateChatPendingInput,
  replaceQueuedInput,
  requestPendingInputPage,
} from "./chat-pending-inputs.ts";
import type { ChatPendingInputView } from "./chat-pending-inputs.types.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import { untimedMessage } from "./chat-thread-fixtures.test-support.ts";
import { collectUnreadSteers } from "./chat-unread-steers.ts";
import { renderChatQueueSolid } from "./components/chat-composer-queue.tsx";
import { selectChatInputDisplay } from "./history-merge.ts";

type QueueProps = Parameters<typeof renderChatQueueSolid>[0];
const keydown = (key: string, extra: KeyboardEventInit = {}) =>
  new KeyboardEvent("keydown", { key, bubbles: true, ...extra });
const find = (root: ParentNode | null | undefined, part: string) =>
  root?.querySelector<HTMLElement>(`.chat-queue__${part}`);
const text = (root: ParentNode | null | undefined, part: string) =>
  find(root, part)?.textContent?.trim();
const all = <T extends Element = HTMLElement>(root: ParentNode, part: string) =>
  Array.from(root.querySelectorAll<T>(`.chat-queue__${part}`));
function drag(target: Element, type: string, properties: object) {
  target.dispatchEvent(
    Object.assign(new Event(type, { bubbles: true, cancelable: type === "drop" }), properties),
  );
}

afterEach(async () => {
  document.body.replaceChildren();
  await i18n.setLocale("en");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function pendingSteerFixture(requestHandlers: Record<string, unknown> = {}, sent = true) {
  const queued = { ...input, state: "queued" as const, queued: true as const };
  const page = { items: [queued], total: 1, queuedCount: 1 };
  const host = makeChatPageHost({
    sessionKey,
    currentSessionId: sessionId,
    chatMessage: "Unsent draft",
    requestHandlers: { "chat.history": { sessionId, pendingInputs: page }, ...requestHandlers },
  });
  const answer = host.request.getMockImplementation()!;
  host.request.mockImplementation((method, params, options) => {
    if (sent) {
      options?.onSent?.("request");
    }
    return answer(method, params, options);
  });
  applyChatPendingInputs(host, page);
  return { queued, host, view: getChatPendingInputs(host)! };
}

const steerNote = (view: ReturnType<typeof getChatPendingInputs>, runId = input.runId!) =>
  view?.steerFeedback?.get(runId)?.text;
const pausedNote = (reason: string) =>
  `${t(`chat.pendingInputs.${reason}`)}\n${t("chat.pendingInputs.steerPaused")}`;

const rowNotes = (view: ChatPendingInputView) =>
  buildPendingInputQueueItems(
    collectUnreadSteers(new Map(), [...view.queuedInputs, ...view.page.items], "active-run"),
    view.cancelling,
    undefined,
    view.steerFeedback,
  ).map(({ steerNote: note }) => note?.text);

const queuedNotes = (view: ChatPendingInputView) =>
  buildPendingInputQueueItems(
    view.queuedInputs,
    view.cancelling,
    undefined,
    view.steerFeedback,
  ).map(({ steerNote: note }) => note?.text);

describe("chat composer steering queue", () => {
  it("opens the reason a message waits only on request", async () => {
    const [a, b] = ["The reply ended first.", "No reply to guide."];
    const queue = [
      { ...waiting("a", 1), serverQueued: true as const, steerNote: { label: "Ended", text: a } },
      { ...waiting("b", 2), serverQueued: true as const, steerNote: { label: "None", text: b } },
      { ...waiting("c", 3), serverQueued: true as const },
    ];
    const mounted = renderQueue({ queue });
    const { container } = mounted;
    const reasons = all<HTMLButtonElement>(container, "reason");
    expect(reasons.map((button) => [text(button, "reason-label"), button.title])).toEqual([
      ["Ended", a],
      ["None", b],
    ]);
    for (const button of reasons) {
      expect(text(button, "reason-why")).toBe(t("chat.pendingInputs.steerWhy"));
      expect(button.hasAttribute("aria-label")).toBe(false);
    }
    expect(find(container, "reason-text")).toBeNull();
    reasons[0]!.click();
    await waitForSolid(() => expect(find(container, "reason-text")?.textContent).toBe(a));
    expect(reasons.map((button) => button.getAttribute("aria-expanded"))).toEqual([
      "true",
      "false",
    ]);
    reasons[0]!.click();
    await waitForSolid(() => expect(find(container, "reason-text")).toBeNull());

    find(container, "reason")!.click();
    await waitForSolid(() => expect(find(container, "reason-text")).not.toBeNull());
    const again = { ...queue[0]!, steerNote: undefined, steering: true as const };
    mounted.update({ onQueueRemove: vi.fn(), queue: [again, ...queue.slice(1)] });
    expect(find(container, "reason-text")).toBeNull();
    mounted.update({ onQueueRemove: vi.fn(), queue });
    expect(text(container, "reason-label")).toBe("Ended");
    expect(find(container, "reason-text")).toBeNull();
  });

  it.each([
    [undefined, []],
    ["background", [t("chat.queue.states.waitingForBackground")]],
    ["automation", [t("chat.queue.states.waitingForAutomation")]],
  ] as const)("keeps what a message waits for next to its reason (%s)", (waitingFor, shown) => {
    const note = { label: "Couldn’t steer", text: "The connection dropped." };
    const { container } = renderQueue({
      queue: [{ ...waiting("a", 1), serverQueued: true as const, waitingFor, steerNote: note }],
    });
    const states = all(container, "state").filter((node) => !node.matches("button"));
    expect(states.map((node) => node.textContent)).toEqual(shown);
    expect(text(container, "reason-label")).toBe(note.label);
  });

  it("shows a fresh refusal on a paused row", () => {
    const note = { label: "Couldn’t steer", text: "The connection dropped." };
    const { container } = renderQueue({
      queue: [{ ...waiting("a", 1), serverQueued: true as const, paused: true, steerNote: note }],
    });
    const states = all(container, "state").filter((node) => !node.matches("button"));
    expect(states.map((node) => node.textContent)).toEqual([t("chat.queue.states.paused")]);
    expect(text(container, "reason-label")).toBe(note.label);
  });

  it("highlights selected people and known skills without promoting plain tokens", async () => {
    const originalCommands = [...SLASH_COMMANDS];
    onTestFinished(() => replaceSlashCommands(originalCommands));
    const source = "  @Alex check $review-pr, not `$review-pr`, $unknown, or @Alex  ";
    const mentions = [{ profileId: "alex", start: 2, end: 7 }];
    const { container } = renderQueue({ queue: [waiting("a", 1, { text: source, mentions })] });
    const preview = find(container, "text")!;
    expect(preview.title).toBe(source.trim());
    expect(all(preview, "mention").map((node) => node.textContent)).toEqual(["@Alex"]);
    expect(container.textContent).not.toContain("Notify or invite");
    expect(preview.textContent).toBe(source.trim());

    replaceSlashCommands([
      ...originalCommands,
      {
        key: "review-pr",
        name: "review-pr",
        description: "Review a pull request",
        source: "skill",
        skillDisplayName: "PR Review",
        skillReferenceable: true,
      },
    ]);
    await waitForSolid(() =>
      expect(preview.querySelectorAll(".chat-composer-skill")).toHaveLength(1),
    );
    expect(preview.textContent).toBe("@Alex check PR Review, not `$review-pr`, $unknown, or @Alex");
  });

  it("keeps inline mentions on the server-backed queue without editing controls", () => {
    const displayQueue = buildPendingInputQueueItems([
      {
        id: "server",
        acceptedAt: 1,
        state: "queued",
        queued: true,
        runId: "server-run",
        message: untimedMessage("user", "  Ask @Alex about the plan", {
          humanMentions: [{ profileId: "alex", start: 6, end: 11 }],
        }),
      },
    ]);
    const { container } = renderQueue({
      queue: [],
      displayQueue,
      queuedEdit: { editingId: null, onEdit: vi.fn(), onCancel: vi.fn() },
    });
    expect(text(container, "mention")).toBe("@Alex");
    expect(text(container, "text")).toBe("Ask @Alex about the plan");
    expect(find(container, "more")).toBeNull();
  });

  it("offers Remove on a queued message only once its send has settled", () => {
    const row = (sendState?: "submitting" | "sending") => {
      const message = waiting("later", 1, {
        queueMode: "followup",
        waitingForInjection: true,
        ...(sendState ? { sendState } : {}),
      });
      const { container } = renderQueue({ queue: [message], onQueueRemove: vi.fn() });
      return [text(container, "text"), Boolean(find(container, "remove"))];
    };
    expect(row("submitting")).toEqual(["later", false]);
    expect(row("sending")).toEqual(["later", false]);
    expect(row()).toEqual(["later", true]);
  });

  it("keeps held messages inline while failed local commands retain retry and discard", () => {
    const onQueueRetry = vi.fn();
    const onQueueRemove = vi.fn();
    const { container } = renderQueue({
      queue: [
        waiting("message", 1, { sendState: "held", sendAttempts: 1 }),
        waiting("reset", 2, {
          text: "/reset",
          localCommandName: "reset",
          sendState: "failed",
          sendError: "The command was rejected.",
          sendAttempts: 1,
        }),
      ],
      onQueueRetry,
      onQueueRemove,
    });

    const rows = all(container, "item");
    expect(rows).toHaveLength(1);
    expect(text(container, "global-state")).toBe(
      "Queue paused. Review or discard the earlier held message in the conversation.",
    );
    expect(rows[0]?.getAttribute("data-chat-queue-item")).toBe("reset");
    expect(text(rows[0], "badge")).toBe(t("common.failed"));
    find(rows[0], "retry")?.click();
    find(rows[0], "remove")?.click();
    expect(onQueueRetry).toHaveBeenCalledWith("reset");
    expect(onQueueRemove).toHaveBeenCalledWith("reset");
  });

  it("renders one actionable steer control without a duplicate state badge", () => {
    const onQueueSteer = vi.fn();
    const { container } = renderQueue({
      queue: [waiting("steer-1", 1, { queueMode: "steer", sendState: "waiting-idle" })],
      onQueueSteer,
    });

    expect(find(container, "badge")).toBeNull();
    const steerButton = find(container, "steer");
    expect(steerButton?.textContent?.trim()).toBe(t("chat.queue.steer"));
    steerButton?.click();
    expect(onQueueSteer).toHaveBeenCalledWith("steer-1");
    expect(find(container, "state")).toBeNull();
    expect(find(container, "global-state")).toBeNull();
  });

  it("keeps the queue identifier on failed and held rows", () => {
    const { container } = renderQueue({
      queue: [
        waiting("failed", 1, { queueMode: "steer", sendState: "failed", sendError: "rejected" }),
        waiting("held", 2, { sendState: "held" }),
      ],
    });

    const rows = all(container, "item");
    expect(rows.map((row) => row.getAttribute("data-chat-queue-item"))).toEqual(["failed", "held"]);
    expect(rows[0]?.classList.contains("chat-queue__item--failed")).toBe(true);
    expect(text(rows[0], "error .chat-queue__badge")).toBe(t("common.failed"));
  });

  it("reports a busy input remains queued without loading an action chunk", async () => {
    const { host, view, queued } = pendingSteerFixture({
      "chat.steerNow": { status: "queued", reason: "busy" },
    });
    const imports = vi.spyOn(chunkImports, "retryControlUiImport");
    await host.steerQueuedChatMessage(`pending-input:${input.id}`);
    expect(imports).not.toHaveBeenCalled();
    expect(view.queuedInputs).toEqual([queued]);
    const { container } = renderQueue({
      queue: [],
      displayQueue: buildPendingInputQueueItems(
        view.queuedInputs,
        view.cancelling,
        undefined,
        view.steerFeedback,
      ),
    });
    expect(find(container, "reason")?.title).toBe(t("chat.pendingInputs.steerBusy"));
    expect(host.chatError).toBeNull();
    expect(host.request.mock.calls.map(([method]) => method)).toEqual([
      "chat.steerNow",
      "chat.history",
    ]);
  });

  it("moves a queued message to steering on the first click and ignores repeats", async () => {
    const reply = createDeferred<unknown>();
    const steer = vi.fn(() => reply.promise);
    const { host, view } = pendingSteerFixture({ "chat.steerNow": steer });
    const publish = vi.spyOn(chatRunPresentation(host), "publish");
    const id = `pending-input:${input.id}`;
    const first = host.steerQueuedChatMessage(id);
    expect(publish).toHaveBeenCalled();
    const display = selectChatInputDisplay([], [], view.queuedInputs);
    expect(display.queuedInputs).toEqual([]);
    expect(display.pendingInputs).toMatchObject([
      { id: input.id, steerNow: { status: "blocked", tools: [] } },
    ]);
    await host.steerQueuedChatMessage(id);
    expect(steer).toHaveBeenCalledOnce();
    reply.resolve({ status: "queued", reason: "busy" });
    await first;
    expect(selectChatInputDisplay([], [], view.queuedInputs).queuedInputs).toHaveLength(1);
  });

  it("keeps an unconfirmed message visible without a stale Steer action when history fails", async () => {
    const { host, view, queued } = pendingSteerFixture({
      "chat.steerNow": () => Promise.reject(new Error("Reply lost")),
      "chat.history": () => Promise.reject(new Error("History unavailable")),
    });
    const id = `pending-input:${queued.id}`;
    await host.steerQueuedChatMessage(id);
    const display = selectChatInputDisplay([], [], view.queuedInputs);
    expect(display.queuedInputs).toEqual([]);
    expect(display.pendingInputs).toMatchObject([{ id: queued.id, runId: queued.runId }]);
    expect(view.error).toBe("History unavailable");
    await host.steerQueuedChatMessage(id);
    expect(host.request.mock.calls.map(([method]) => method)).toEqual([
      "chat.steerNow",
      "chat.history",
    ]);
  });

  it.each(["history receipt", "pending-page receipt", "complete queue snapshot"] as const)(
    "retires queued steering feedback when its input settles via %s",
    async (source) => {
      const history: {
        pendingInputs?: ChatPendingInputsPage;
        inputReceipts?: ChatInputReceipts;
      } = {};
      const { host, queued, view } = pendingSteerFixture({
        "chat.steerNow": { status: "queued", reason: "busy" },
        "chat.history": () => ({ sessionId, ...history }),
      });
      history.pendingInputs = { items: [queued], total: 1, queuedCount: 1 };
      await host.steerQueuedChatMessage(`pending-input:${queued.id}`);
      const message = t("chat.pendingInputs.steerBusy");
      expect(steerNote(view)).toBe(message);

      applyChatPendingInputs(
        host,
        { items: [], total: 21, queuedCount: 1, nextBefore: 21 },
        {
          receipts: [{ state: "consumed", runId: "other-run", consumedByEventId: "other-event" }],
        },
      );
      expect(steerNote(view)).toBe(message);

      history.pendingInputs = { items: [], total: 0, queuedCount: 0 };
      if (source !== "complete queue snapshot") {
        history.inputReceipts = [
          { state: "consumed", runId: queued.runId!, consumedByEventId: "delivered-event" },
        ];
      }
      if (source === "pending-page receipt") {
        await requestPendingInputPage(host, undefined, "refresh");
        expect(host.request).toHaveBeenLastCalledWith(
          "chat.history",
          expect.objectContaining({ inputRunIds: [queued.runId] }),
        );
      } else {
        applyChatPendingInputs(host, history.pendingInputs, {
          receipts: history.inputReceipts,
          queriedRunIds: [queued.runId!],
        });
      }
      expect(view.queuedInputs).toEqual([]);
      expect(steerNote(view)).toBeUndefined();
    },
  );

  it.each(["no_active_run", "target_ended"] as const)(
    "reports the ended reply while preserving the queued input (%s)",
    async (reason) => {
      const pending = { ...input, state: "queued" as const };
      const { host, view } = pendingSteerFixture({
        "chat.steerNow": { status: "queued", reason },
        "chat.history": {
          sessionId,
          pendingInputs: { items: [pending], total: 1, queuedCount: 0 },
          inputReceipts: [{ state: "pending", runId: input.runId }],
        },
      });
      await host.steerQueuedChatMessage(`pending-input:${input.id}`);
      expect(steerNote(view)).toBe(
        t(
          reason === "no_active_run"
            ? "chat.pendingInputs.steerNoActiveRun"
            : "chat.pendingInputs.steerTargetEnded",
        ),
      );
      expect(view.queuedInputs).toEqual([]);
      expect(view.page.items).toEqual([pending]);
      applyChatPendingInputs(
        host,
        { items: [], total: 0, queuedCount: 0 },
        { receipts: [{ state: "consumed", runId: input.runId!, consumedByEventId: "delivered" }] },
      );
      expect(steerNote(view)).toBeUndefined();
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        "chat.steerNow",
        "chat.history",
      ]);
    },
  );

  it.each([
    ["target_ended", "chat.pendingInputs.steerTargetEnded"],
    ["incompatible", "chat.pendingInputs.steerIncompatible"],
  ] as const)(
    "tracks a %s steer outside the composer until its receipt settles",
    async (reason, notice) => {
      const partial = { items: [], total: 21, queuedCount: 0, nextBefore: 21 };
      const { host, view, queued } = pendingSteerFixture({
        "chat.steerNow": { status: "queued", reason },
        "chat.history": {
          sessionId,
          pendingInputs: partial,
          inputReceipts: [{ state: "pending", runId: input.runId }],
        },
      });
      await host.steerQueuedChatMessage(`pending-input:${queued.id}`);
      expect(view.queuedInputs).toEqual([]);
      await requestPendingInputPage(host, undefined, "refresh");
      expect(host.request).toHaveBeenLastCalledWith(
        "chat.history",
        expect.objectContaining({ inputRunIds: [queued.runId] }),
      );
      expect(steerNote(view)).toBe(t(notice));
      applyChatPendingInputs(host, { items: [], total: 0, queuedCount: 0 });
      expect(steerNote(view)).toBe(t(notice));
      applyChatPendingInputs(host, partial, {
        receipts: [{ state: "consumed", runId: queued.runId!, consumedByEventId: "delivered" }],
      });
      expect(steerNote(view)).toBeUndefined();
    },
  );

  it.each([
    [{ code: "FORBIDDEN", message: "Permission denied" }, "loads"],
    [{ code: "INVALID_REQUEST", message: "Unknown session" }, "fails"],
    ...["gateway-restarting", "gateway-suspending"].map(
      (reason) =>
        [
          { code: "UNAVAILABLE", message: reason, retryable: true, details: { reason } },
          "fails",
        ] as const,
    ),
  ] as const)("returns a refused message to the queue (%o, history %s)", async (error, history) => {
    const { host, view, queued } = pendingSteerFixture({
      "chat.steerNow": () => Promise.reject(new GatewayRequestError(error)),
      ...(history === "fails" && {
        "chat.history": () => Promise.reject(new Error("History unavailable")),
      }),
    });
    await host.steerQueuedChatMessage(`pending-input:${queued.id}`);
    expect(steerNote(view)).toBe(
      error.code === "UNAVAILABLE"
        ? t("chat.pendingInputs.steerUnavailable")
        : `${t("chat.pendingInputs.steerRefused")}\n${error.message}`,
    );
    expect(view.queuedInputs).toEqual([queued]);
    expect(host.request.mock.calls.map(([method]) => method)).toEqual([
      "chat.steerNow",
      "chat.history",
    ]);
  });

  it.each(["refused", "unconfirmed"] as const)(
    "keeps a %s request apart from the outcome history already had",
    async (kind) => {
      const outcome = (reason: "incompatible" | "target_ended") => ({
        steerOutcome: { status: "queued" as const, reason },
      });
      const error =
        kind === "refused"
          ? new GatewayRequestError({ code: "FORBIDDEN", message: "Permission denied" })
          : new Error("Connection lost");
      const { host, view, queued } = pendingSteerFixture({
        "chat.steerNow": () => Promise.reject(error),
        "chat.history": () => Promise.reject(new Error("History unavailable")),
      });
      const read = (item: ReturnType<typeof outcome>) =>
        applyChatPendingInputs(host, { items: [{ ...queued, ...item }], total: 1, queuedCount: 1 });
      read(outcome("incompatible"));
      await host.steerQueuedChatMessage(`pending-input:${queued.id}`);
      const recorded = t("chat.pendingInputs.steerRecorded", {
        outcome: t("chat.pendingInputs.steerIncompatible"),
      });
      expect((kind === "refused" ? queuedNotes : rowNotes)(view)).toEqual([
        `${steerNote(view)}\n${recorded}`,
      ]);
      read(outcome("incompatible"));
      expect(queuedNotes(view)).toEqual([`${steerNote(view)}\n${recorded}`]);
      if (kind === "refused") {
        expect(steerNote(view)).toContain(error.message);
      } else {
        expect(steerNote(view)).toBe(t("chat.pendingInputs.steerConnectionLost"));
      }
      read(outcome("target_ended"));
      expect(queuedNotes(view)).toEqual([t("chat.pendingInputs.steerTargetEnded")]);
    },
  );

  it("shows a new refusal on a paused message but not why the stopped reply missed it", async () => {
    const { host, view, queued } = pendingSteerFixture({
      "chat.steerNow": () =>
        Promise.reject(new GatewayRequestError({ code: "FORBIDDEN", message: "Denied" })),
      "chat.history": () => Promise.reject(new Error("History unavailable")),
    });
    const paused = {
      ...queued,
      paused: true as const,
      steerOutcome: { status: "queued" as const, reason: "target_ended" as const },
    };
    applyChatPendingInputs(host, { items: [paused], total: 1, queuedCount: 1 });
    expect(queuedNotes(view)).toEqual([pausedNote("steerTargetEnded")]);
    await host.steerQueuedChatMessage(`pending-input:${queued.id}`);
    expect(queuedNotes(view)).toEqual([expect.stringContaining("Denied")]);
  });

  it("keeps the reason for a steer on a paused message after history confirms it", async () => {
    const outcome = (reason: "incompatible" | "target_ended") => ({
      steerOutcome: { status: "queued" as const, reason },
    });
    const { host, view, queued } = pendingSteerFixture({
      "chat.steerNow": () => Promise.resolve({ status: "queued", reason: "incompatible" }),
      "chat.history": () => Promise.reject(new Error("History unavailable")),
    });
    const page = (reason: "incompatible" | "target_ended", paused?: true) => ({
      items: [{ ...queued, paused, ...outcome(reason) }],
      total: 1,
      queuedCount: 1,
    });
    applyChatPendingInputs(host, page("target_ended", true));
    expect(queuedNotes(view)).toEqual([pausedNote("steerTargetEnded")]);
    await host.steerQueuedChatMessage(`pending-input:${queued.id}`);
    for (let refresh = 0; refresh < 2; refresh += 1) {
      applyChatPendingInputs(host, page("incompatible", true));
      expect(queuedNotes(view)).toEqual([pausedNote("steerIncompatiblePaused")]);
    }
    applyChatPendingInputs(host, page("incompatible"));
    expect(queuedNotes(view)).toEqual([t("chat.pendingInputs.steerIncompatible")]);
    const reopened = pendingSteerFixture({});
    applyChatPendingInputs(reopened.host, page("incompatible", true));
    expect(queuedNotes(reopened.view)).toEqual([pausedNote("steerIncompatiblePaused")]);
  });

  it("keeps the reason on a paused message when the reply ends during the steer", async () => {
    const { host, queued } = pendingSteerFixture({
      "chat.steerNow": () => Promise.resolve({ status: "accepted" }),
      "chat.history": () => Promise.reject(new Error("History unavailable")),
    });
    const page = (fields: object) => ({
      items: [{ ...queued, paused: true as const, ...fields }],
      total: 1,
      queuedCount: 1,
    });
    applyChatPendingInputs(host, page({}));
    await host.steerQueuedChatMessage(`pending-input:${queued.id}`);
    const ended = page({ steerOutcome: { status: "queued", reason: "target_ended" } });
    const reopened = pendingSteerFixture({});
    for (const pane of [host, reopened.host]) {
      applyChatPendingInputs(pane, ended);
      expect(queuedNotes(getChatPendingInputs(pane)!)).toEqual([pausedNote("steerTargetEnded")]);
    }
  });

  it("drops the old steer reason from a message that is being replaced", () => {
    const { queued } = pendingSteerFixture({});
    const original = {
      ...queued,
      steerOutcome: { status: "queued" as const, reason: "incompatible" as const },
    };
    const edited = replaceQueuedInput(original, { ...waiting("edited", 1), sendRunId: "edited" });
    const notes = [original, edited].map(
      (item) => buildPendingInputQueueItems([item])[0]?.steerNote?.text,
    );
    expect(notes).toEqual([t("chat.pendingInputs.steerIncompatible"), undefined]);
  });

  it("keeps a fresh result while history still has the older one", async () => {
    const outcome = (reason: "busy" | "incompatible" | "target_ended") => ({
      steerOutcome: { status: "queued" as const, reason },
    });
    const { host, view, queued } = pendingSteerFixture({
      "chat.steerNow": { status: "queued", reason: "busy" },
      "chat.history": () => Promise.reject(new Error("History unavailable")),
    });
    const read = (item: ReturnType<typeof outcome>) =>
      applyChatPendingInputs(host, { items: [{ ...queued, ...item }], total: 1, queuedCount: 1 });
    const steer = async () => {
      read(outcome("target_ended"));
      await host.steerQueuedChatMessage(`pending-input:${queued.id}`);
      expect(rowNotes(view)).toEqual([t("chat.pendingInputs.steerBusy")]);
      read(outcome("target_ended"));
      expect(queuedNotes(view)).toEqual([t("chat.pendingInputs.steerBusy")]);
    };
    await steer();
    read(outcome("incompatible"));
    expect(queuedNotes(view)).toEqual([t("chat.pendingInputs.steerIncompatible")]);
    await steer();
    read(outcome("busy"));
    expect(steerNote(view)).toBeUndefined();
    read(outcome("target_ended"));
    expect(queuedNotes(view)).toEqual([t("chat.pendingInputs.steerTargetEnded")]);
  });

  it("replaces a refusal with the first outcome history records", async () => {
    const { host, view, queued } = pendingSteerFixture({
      "chat.steerNow": () =>
        Promise.reject(new GatewayRequestError({ code: "FORBIDDEN", message: "Denied" })),
      "chat.history": () => Promise.reject(new Error("History unavailable")),
    });
    await host.steerQueuedChatMessage(`pending-input:${queued.id}`);
    applyChatPendingInputs(host, { items: [queued], total: 1, queuedCount: 1 });
    expect(steerNote(view)).toBeDefined();
    const steerOutcome = { status: "queued" as const, reason: "incompatible" as const };
    applyChatPendingInputs(host, {
      items: [{ ...queued, steerOutcome }],
      total: 1,
      queuedCount: 1,
    });
    expect(steerNote(view)).toBeUndefined();
    expect(queuedNotes(view)).toEqual([t("chat.pendingInputs.steerIncompatible")]);
  });

  it("retires a refusal while another steer of the same message is in progress", async () => {
    const { host, view, queued } = pendingSteerFixture({
      "chat.steerNow": () =>
        Promise.reject(new GatewayRequestError({ code: "FORBIDDEN", message: "Denied" })),
      "chat.history": () => Promise.reject(new Error("History unavailable")),
    });
    await host.steerQueuedChatMessage(`pending-input:${queued.id}`);
    expect(steerNote(view)).toBeDefined();
    applyChatPendingInputs(host, {
      items: [{ ...queued, queued: undefined, steerNow: { status: "blocked", tools: [] } }],
      total: 1,
      queuedCount: 0,
    });
    expect(steerNote(view)).toBeUndefined();
  });

  it("puts a message back when the request never left the browser", async () => {
    const { host, view, queued } = pendingSteerFixture(
      {
        "chat.steerNow": () => Promise.reject(new Error("gateway not connected")),
        "chat.history": () => Promise.reject(new Error("gateway not connected")),
      },
      false,
    );
    await host.steerQueuedChatMessage(`pending-input:${queued.id}`);
    expect(view.queuedInputs).toEqual([queued]);
    expect(queuedNotes(view)).toEqual([t("chat.pendingInputs.steerNotSent")]);
  });

  it("leaves another unavailable error unconfirmed", async () => {
    const { host, view } = pendingSteerFixture({
      "chat.steerNow": () =>
        Promise.reject(new GatewayRequestError({ code: "UNAVAILABLE", message: "Lost" })),
      "chat.history": () => Promise.reject(new Error("History unavailable")),
    });
    await host.steerQueuedChatMessage(`pending-input:${input.id}`);
    expect(steerNote(view)).toBe(`${t("chat.pendingInputs.steerUnconfirmed")}\nLost`);
    expect(selectChatInputDisplay([], [], view.queuedInputs).queuedInputs).toEqual([]);
  });

  it("offers Steer again only when history confirms that the message can be steered", async () => {
    let readable = false;
    const { host, view, queued } = pendingSteerFixture({
      "chat.steerNow": { status: "queued", reason: "no_active_run" },
      "chat.history": () =>
        readable
          ? { sessionId, pendingInputs: { items: [queued], total: 1, queuedCount: 1 } }
          : Promise.reject(new Error("History unavailable")),
    });
    const id = `pending-input:${queued.id}`;
    await host.steerQueuedChatMessage(id);
    expect(rowNotes(view)).toEqual([t("chat.pendingInputs.steerNoActiveRun")]);
    expect(selectChatInputDisplay([], [], view.queuedInputs).queuedInputs).toEqual([]);
    await host.steerQueuedChatMessage(id);
    expect(host.request.mock.calls.filter(([method]) => method === "chat.steerNow")).toHaveLength(
      1,
    );

    readable = true;
    await requestPendingInputPage(host, undefined, "refresh");
    expect(selectChatInputDisplay([], [], view.queuedInputs).queuedInputs).toEqual([queued]);
  });

  it.each([
    ["no_active_run", "steerNoActiveRun"],
    ["target_ended", "steerTargetEnded"],
    ["incompatible", "steerIncompatible"],
    ["busy", "steerBusy"],
    ["unavailable", "steerQueued"],
    ["delivery_unavailable", "steerQueued"],
  ] as const)(
    "shows an outcome the Gateway records after it accepted the steer (%s)",
    async (reason, note) => {
      const waiting = {
        ...input,
        state: "queued" as const,
        steerNow: { status: "blocked" as const, tools: [] },
      };
      const { host, view } = pendingSteerFixture({
        "chat.steerNow": { status: "accepted" },
        "chat.history": {
          sessionId,
          pendingInputs: { items: [waiting], total: 1, queuedCount: 0 },
        },
      });
      await host.steerQueuedChatMessage(`pending-input:${input.id}`);
      expect(rowNotes(view)).toEqual([undefined]);

      const refused = { ...waiting, steerOutcome: { status: "queued" as const, reason } };
      const page = { items: [refused], total: 1, queuedCount: 0 };
      const reopened = pendingSteerFixture();
      for (const pane of [host, reopened.host]) {
        applyChatPendingInputs(pane, page);
        expect(rowNotes(getChatPendingInputs(pane)!)).toEqual([t(`chat.pendingInputs.${note}`)]);
      }
    },
  );

  it.each([
    ["lost reply", "joined"],
    ["lost reply", "still queued"],
    ["lost reply", "in flight"],
    ["lost reply", "refused"],
    ["missing result", "joined"],
  ] as const)(
    "reconciles a %s through history without repeating the mutation (%s)",
    async (outcome, actual) => {
      const queued = actual === "still queued" || undefined;
      const pending = {
        ...input,
        state: "queued" as const,
        queued,
        steerNow: queued
          ? undefined
          : { status: "blocked" as const, tools: actual === "joined" ? ["exec"] : [] },
        steerOutcome:
          actual === "refused"
            ? { status: "queued" as const, reason: "target_ended" as const }
            : undefined,
      };
      const { host, view } = pendingSteerFixture({
        "chat.steerNow": () =>
          outcome === "lost reply"
            ? Promise.reject(
                new GatewayProtocolRequestTimeoutError({
                  method: "chat.steerNow",
                  timeoutMs: 30_000,
                  requestSent: true,
                }),
              )
            : undefined,
        "chat.history": {
          sessionId,
          pendingInputs: { items: [pending], total: 1, queuedCount: queued ? 1 : 0 },
          inputReceipts: [{ state: "pending", runId: input.runId, queued }],
        },
      });
      await host.steerQueuedChatMessage(`pending-input:${input.id}`);
      if (actual === "joined") {
        expect(steerNote(view)).toBeUndefined();
      } else if (actual === "refused") {
        expect(steerNote(view)).toBeUndefined();
        expect(rowNotes(view)).toEqual([t("chat.pendingInputs.steerTargetEnded")]);
      } else {
        expect(steerNote(view)).toContain(t("chat.pendingInputs.steerUnconfirmed"));
      }
      expect(view.queuedInputs).toEqual(queued ? [pending] : []);
      expect(view.page.items).toEqual([pending]);
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        "chat.steerNow",
        "chat.history",
      ]);
      expect(host.request).toHaveBeenLastCalledWith(
        "chat.history",
        expect.objectContaining({ inputRunIds: [input.runId] }),
      );
    },
  );

  it.each(["reconnects", "moves to another Gateway"] as const)(
    "explains a lost Steer when the page %s",
    async (change) => {
      let rejectRequest!: (reason: Error) => void;
      const { host, view } = pendingSteerFixture({
        "chat.steerNow": () =>
          new Promise((_resolve, reject) => {
            rejectRequest = reject;
          }),
      });
      const steering = host.steerQueuedChatMessage(`pending-input:${input.id}`);
      await vi.waitFor(() => expect(rejectRequest).toBeTypeOf("function"));
      host.connected = false;
      host.connectionEpoch += 1;
      if (change === "moves to another Gateway") {
        host.client = { request: vi.fn() } as unknown as typeof host.client;
      }
      rejectRequest(new Error("Connection closed"));
      await steering;
      if (change === "reconnects") {
        expect(steerNote(view)).toBe(t("chat.pendingInputs.steerConnectionLost"));
      } else {
        expect(steerNote(view)).toBeUndefined();
      }
      expect(host.request.mock.calls.map(([method]) => method)).toEqual(["chat.steerNow"]);
    },
  );

  it("preserves an independent error when an accepted steer refreshes the queue", async () => {
    const { host, view } = pendingSteerFixture({
      "chat.steerNow": { status: "accepted" },
      "chat.history": { sessionId, pendingInputs: { items: [], total: 0, queuedCount: 0 } },
    });
    host.setRecoverableChatError("Independent error");
    await host.steerQueuedChatMessage(`pending-input:${input.id}`);
    expect(host).toMatchObject({ chatError: "Independent error", lastError: "Independent error" });
    expect(view.queuedInputs).toEqual([]);
    expect(host.request.mock.calls.map(([method]) => method)).toEqual([
      "chat.steerNow",
      "chat.history",
    ]);
  });

  it.each(["consumed", "cancelled"] as const)(
    "keeps each correction's note until that correction is %s",
    async (settled) => {
      const correction = (id: string) => ({
        ...input,
        id,
        runId: id,
        state: "queued" as const,
        queued: true as const,
      });
      const steering = (id: string) => ({
        ...correction(id),
        queued: undefined,
        steerNow: { status: "blocked" as const, tools: [] },
      });
      const pages: ChatPendingInputsPage[] = [
        { items: [steering("a"), correction("b")], total: 2, queuedCount: 1 },
        { items: [steering("a"), steering("b")], total: 2, queuedCount: 0 },
      ];
      const { host } = pendingSteerFixture({
        "chat.steerNow": ({ runId }: { runId: string }) =>
          runId === "a" ? { status: "queued", reason: "target_ended" } : { status: "accepted" },
        "chat.history": () => ({ sessionId, pendingInputs: pages.shift() }),
      });
      applyChatPendingInputs(host, {
        items: [correction("a"), correction("b")],
        total: 2,
        queuedCount: 2,
      });
      const view = getChatPendingInputs(host);
      host.setRecoverableChatError("Unrelated error");
      const note = t("chat.pendingInputs.steerTargetEnded");
      await host.steerQueuedChatMessage("pending-input:a");
      expect(steerNote(view, "a")).toBe(note);
      await host.steerQueuedChatMessage("pending-input:b");
      expect(steerNote(view, "a")).toBe(note);
      expect(steerNote(view, "b")).toBeUndefined();
      applyChatPendingInputs(
        host,
        { items: [steering("b")], total: 1, queuedCount: 0 },
        {
          receipts: [
            settled === "consumed"
              ? { state: "consumed", runId: "a", consumedByEventId: "delivered" }
              : { state: "pending", runId: "a", cancelled: true },
          ],
        },
      );
      expect(steerNote(view, "a")).toBeUndefined();
      expect(host.chatError).toBe("Unrelated error");
    },
  );

  it("moves the original input out of the queue when Steer needs its own turn", async () => {
    const steer = vi.fn(async () => ({ status: "queued", reason: "incompatible" }));
    const promoted = {
      ...input,
      state: "queued" as const,
      steerNow: { status: "blocked" as const, tools: [] },
    };
    const { host, view } = pendingSteerFixture({
      "chat.steerNow": steer,
      "chat.history": { sessionId, pendingInputs: { items: [promoted], total: 1, queuedCount: 0 } },
    });
    const props = () => ({
      queue: [],
      onQueueRemove: vi.fn(),
      connected: true,
      displayQueue: buildPendingInputQueueItems(view.queuedInputs, view.cancelling),
      onQueueSteer: host.steerQueuedChatMessage,
    });
    const mounted = renderQueue(props());
    const { container } = mounted;
    const button = find(container, "steer");
    expect(button, "original queued input offers Steer").not.toBeNull();
    button?.click();
    await waitForSolid(() => expect(view.queuedInputs).toEqual([]));
    expect(steerNote(view)).toBe(t("chat.pendingInputs.steerIncompatible"));
    expect(steer).toHaveBeenCalledWith({
      sessionKey,
      agentId: "main",
      sessionId,
      runId: input.runId,
      retryQueued: true,
    });
    mounted.update(props());
    expect(view.queuedInputs).toEqual([]);
    expect(find(container, "error")).toBeNull();
    expect(find(container, "steer")).toBeNull();
    expect(host.chatMessage).toBe("Unsent draft");
    expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
  });
});

function renderQueue(
  options: Omit<QueueProps, "onQueueRemove"> & Partial<Pick<QueueProps, "onQueueRemove">>,
) {
  return mountSolid(
    renderChatQueueSolid,
    { onQueueRemove: vi.fn(), ...options },
    document.body.appendChild(document.createElement("div")),
  );
}

function editFixture(initialText?: string, initialMentions?: readonly HumanMention[]) {
  const change = vi.fn();
  const submit = vi.fn();
  const cancel = vi.fn();
  const props = {
    queue: [waiting("a", 1)],
    onQueueRemove: vi.fn(),
    queuedEdit: {
      editingId: "a",
      editingText: initialText,
      editingMentions: initialMentions,
      onEditChange: change,
      onEditSubmit: submit,
      onCancel: cancel,
    },
  };
  const mounted = renderQueue(props);
  const { container } = mounted;
  const editor = container.querySelector<HTMLTextAreaElement>(".chat-queue__edit-input")!;
  const publishDraft = (editingText: string, editingMentions?: readonly HumanMention[]) =>
    mounted.update({ ...props, queuedEdit: { ...props.queuedEdit, editingText, editingMentions } });
  return { container, editor, publishDraft, change, submit, cancel };
}

const waiting = (
  id: string,
  createdAt: number,
  overrides: Partial<QueueProps["queue"][number]> = {},
) => ({ id, text: id, createdAt, sendState: "waiting-reconnect" as const, ...overrides });
const items = (
  ids: string,
  sendState: QueueProps["queue"][number]["sendState"] = "waiting-reconnect",
) => ids.split("").map((id, index) => waiting(id, index + 1, { sendState }));

describe("chat composer queue reordering", () => {
  it("caps long queues and records both scroll boundaries", () => {
    const { container } = renderQueue({ queue: items("abcd") });
    const scroll = find(container, "scroll")!;
    Object.defineProperties(scroll, {
      clientHeight: { configurable: true, value: 149 },
      scrollHeight: { configurable: true, value: 220 },
    });

    expect(scroll.dataset).toMatchObject({ scrollable: "true", atStart: "true", atEnd: "false" });
    scroll.scrollTop = 24;
    scroll.dispatchEvent(new Event("scroll"));
    expect(scroll.dataset).toMatchObject({ atStart: "false", atEnd: "false" });
    scroll.scrollTop = 71;
    scroll.dispatchEvent(new Event("scroll"));
    expect(scroll.dataset.atEnd).toBe("true");
  });

  it("auto-scrolls a long queue while a drag stays near its edge", () => {
    const { frames, request } = createFrameQueue();
    const requestFrame = vi.fn(request);
    const cancelFrame = vi.fn();
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    vi.stubGlobal("cancelAnimationFrame", cancelFrame);
    const { container } = renderQueue({ queue: items("abcd"), onQueueMove: vi.fn() });
    frames.splice(0).forEach((frame) => frame(0));
    requestFrame.mockClear();
    const scroll = find(container, "scroll")!;
    vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
    scroll.scrollTop = 10;
    drag(scroll, "dragover", {
      clientY: 99,
      dataTransfer: { types: ["application/x-openclaw-queued-message"] },
    });
    expect(requestFrame).toHaveBeenCalledOnce();
    frames.shift()?.(0);
    expect(scroll.scrollTop).toBeGreaterThan(10);

    drag(scroll, "dragleave", { relatedTarget: null });
    expect(cancelFrame).toHaveBeenCalled();
  });

  it("ignores Enter on a reorder grip", () => {
    const onQueueMove = vi.fn();
    const { container } = renderQueue({ queue: items("ab"), onQueueMove });
    const event = keydown("Enter", { cancelable: true });
    find(container, "grip")!.dispatchEvent(event);
    expect(onQueueMove).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("renders the inline editor while keeping other rows actionable", () => {
    const onQueueRemove = vi.fn();
    const onQueueMove = vi.fn();
    const { container } = renderQueue({
      queue: items("abc", "waiting-idle"),
      queuedEdit: { editingId: "b", onEdit: vi.fn(), onCancel: vi.fn() },
      onQueueSteer: vi.fn(),
      onQueueMove,
      onQueueRemove,
    });

    const rows = all(container, "item");
    const grips = rows.map((row) => find(row, "grip")!);
    expect(grips.map((grip) => grip.hasAttribute("disabled"))).toEqual([true, true, true]);
    expect(rows[1]?.classList.contains("chat-queue__item--editing")).toBe(true);
    const event = keydown("ArrowUp", { cancelable: true });
    grips[1]!.dispatchEvent(event);
    expect(onQueueMove).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);

    const has = (part: string) => rows.map((row) => find(row, part) !== null);
    expect(has("overflow")).toEqual([true, false, true]);
    expect(has("action")).toEqual([true, false, true]);
    const disabled = (part: string) =>
      rows.map((row) => find(row, part)?.hasAttribute("disabled") ?? false);
    expect(disabled("more")).toEqual([true, false, true]);
    expect(disabled("remove")).toEqual([false, false, false]);
    for (const part of ["edit-input", "edit-submit", "edit-cancel"]) {
      expect(find(rows[1], part)).not.toBeNull();
    }

    find(rows[2], "remove")?.click();
    expect(onQueueRemove).toHaveBeenCalledWith("c");
  });

  it.each([false, true])("routes queue editing on mobile=%s", (mobile) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(mobile ? "Android" : "Windows");
    const { publishDraft, container, editor, change, submit, cancel } = editFixture("a draft");
    expect(editor.value).toBe("a draft");
    editor.dispatchEvent(new FocusEvent("focus"));
    expect(editor.selectionStart).toBe(editor.value.length);
    editor.value = "updated draft";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    expect(change).toHaveBeenCalledWith("updated draft", []);
    const valueWrites = vi.spyOn(editor, "value", "set");
    publishDraft("updated draft");
    expect(find(container, "edit-input")).toBe(editor);
    expect(valueWrites).not.toHaveBeenCalled();
    publishDraft("recovered draft");
    expect(editor.value).toBe("recovered draft");
    expect(valueWrites).toHaveBeenCalledExactlyOnceWith("recovered draft");
    editor.dispatchEvent(keydown("Escape"));
    expect(cancel).toHaveBeenCalledOnce();
    editor.dispatchEvent(keydown("Enter", { shiftKey: true }));
    expect(submit).not.toHaveBeenCalled();
    const enter = keydown("Enter", { cancelable: true });
    editor.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(!mobile);
    expect(submit).toHaveBeenCalledTimes(mobile ? 0 : 1);
    if (mobile) {
      container.querySelector<HTMLButtonElement>(".chat-queue__edit-submit")!.click();
      expect(submit).toHaveBeenCalledOnce();
    }
  });

  it("keeps a blocked correction visible, cancellable and editable again after recovery", () => {
    const source = waiting("failed", 1, { sendState: "failed", sendSubmittedAtMs: 1 });
    const cancel = vi.fn();
    const submit = vi.fn();
    const draft = "Send the notes on Friday";
    const props = {
      queue: [source],
      onQueueRemove: vi.fn(),
      queuedEdit: { source, editingId: source.id, editingText: draft, onCancel: cancel },
    };
    const enabled = {
      ...props,
      queuedEdit: { ...props.queuedEdit, onEditChange: vi.fn(), onEditSubmit: submit },
    };
    const mounted = renderQueue(enabled);
    const { container } = mounted;
    const editor = container.querySelector<HTMLTextAreaElement>(".chat-queue__edit-input")!;
    const send = find(container, "edit-submit")!;
    const blocked = (providerPaused: boolean) => {
      const disabledReason = providerPaused
        ? null
        : "You need permission to send messages in this session.";
      mounted.update({
        ...props,
        availability: { canSend: false, connected: true, providerPaused, disabledReason },
      });
      const reason = disabledReason ?? "Review the provider’s findings to resume";
      expect(editor.disabled).toBe(true);
      expect(send.hasAttribute("disabled")).toBe(true);
      expect(text(container, "error")).toBe(reason);
      expect(editor.title).toBe(reason);
      expect(send.title).toBe(reason);
      expect(editor.value).toBe(draft);
      expect(find(container, "edit-cancel")?.hasAttribute("disabled")).toBe(false);
      send.click();
      expect(submit).not.toHaveBeenCalled();
    };
    blocked(true);
    blocked(false);
    find(container, "edit-cancel")!.click();
    expect(cancel).toHaveBeenCalledOnce();
    mounted.update(enabled);
    expect(find(container, "edit-input")).toBe(editor);
    expect(editor.disabled).toBe(false);
    expect(editor.value).toBe(draft);
    expect(find(container, "error")).toBeNull();
    send.click();
    expect(submit).toHaveBeenCalledOnce();
  });

  it("leaves queue editor shortcuts to IME confirmation until keyup", () => {
    const { editor, submit, cancel } = editFixture();
    const composingEnter = keydown("Enter", { cancelable: true, isComposing: true });
    const legacyImeEscape = keydown("Escape", { cancelable: true, keyCode: 229 });

    editor.dispatchEvent(composingEnter);
    editor.dispatchEvent(legacyImeEscape);
    const compositionEnd = new CompositionEvent("compositionend", { bubbles: true });
    editor.dispatchEvent(compositionEnd);
    const confirmingEnter = keydown("Enter", { keyCode: 13, cancelable: true });
    Object.defineProperty(confirmingEnter, "timeStamp", { value: compositionEnd.timeStamp - 1 });
    editor.dispatchEvent(confirmingEnter);

    expect(
      [composingEnter, legacyImeEscape, confirmingEnter].map((event) => event.defaultPrevented),
    ).toEqual([false, false, false]);
    expect(submit).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    editor.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    editor.dispatchEvent(keydown("Enter"));
    expect(submit).toHaveBeenCalledOnce();
  });

  it("edits and explicitly removes queued recipients without reassigning identical labels", () => {
    const { container, editor, change, publishDraft } = editFixture("@Alex @Alex", [
      { profileId: "first-alex", start: 0, end: 5 },
      { profileId: "second-alex", start: 6, end: 11 },
    ]);
    change.mockImplementation(publishDraft);
    editor.setSelectionRange(0, 6);
    editor.dispatchEvent(
      new InputEvent("beforeinput", { bubbles: true, inputType: "deleteContentBackward" }),
    );
    editor.value = "@Alex";
    editor.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }),
    );
    expect(change).toHaveBeenLastCalledWith("@Alex", [
      { profileId: "second-alex", start: 0, end: 5 },
    ]);
    expect(container.textContent).not.toContain("Notify or invite:");
    container.querySelector<HTMLButtonElement>('button[aria-label="Remove mention"]')!.click();
    expect(change).toHaveBeenLastCalledWith("@Alex", []);
    expect(editor.value).toBe("@Alex");
    expect(container.textContent).not.toContain("Notify or invite:");
  });

  it("lists a send waiting on settings only until the conversation shows it", () => {
    const { container } = renderQueue({
      queue: [
        waiting("a", 1, { queueMode: "steer", sendState: "waiting-model" }),
        waiting("b", 2, { sendState: "waiting-model", sendSubmittedAtMs: 2 }),
      ],
      onQueueSteer: vi.fn(),
    });

    expect(all(container, "global-state")).toHaveLength(0);
    expect(all(container, "item").map((row) => row.dataset.chatQueueItem)).toEqual(["a"]);
    expect(all<HTMLButtonElement>(container, "steer").map((button) => button.disabled)).toEqual([
      true,
    ]);
    expect(all(container, "badge--steered")).toHaveLength(1);
  });

  it("reports the drop position of the row the message was dropped on", () => {
    const onQueueMove = vi.fn();
    const { container } = renderQueue({ queue: items("abc"), onQueueMove });
    const rows = all(container, "item");
    drag(rows[0]!, "drop", {
      dataTransfer: {
        types: ["application/x-openclaw-queued-message"],
        getData: () => "c",
        dropEffect: "none",
      },
    });

    expect(onQueueMove.mock.calls).toEqual([["c", "a"]]);
  });
});

it.each(["Original input", null])(
  "retires a queue read when another copy starts (%s)",
  async (original) => {
    const showToast = vi.spyOn(toasts, "showToast");
    const reply = createDeferred<{ text: string | null }>();
    const own = vi.fn(() => reply.promise);
    const host = makeChatPageHost({
      sessionKey,
      currentSessionId: sessionId,
      agentsSelectedId: "main",
      requestHandlers: { "chat.pendingInputs.own": own },
    });
    applyChatPendingInputs(host, { items: [input], total: 1 });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const copying = mutateChatPendingInput(host, { kind: "copy", inputId: input.id });
    await waitForSolid(() => expect(own).toHaveBeenCalledOnce());
    expect(await copyToClipboard("Second")).toBe(true);
    reply.resolve({ text: original });
    await copying;
    expect(writeText.mock.calls).toEqual([["Second"]]);
    expect(showToast).not.toHaveBeenCalled();
  },
);

it("preserves the other queue failure when looking up an original fails", async () => {
  const showToast = vi.spyOn(toasts, "showToast").mockReturnValue(true);
  const reason = "The queued message is too large to copy.";
  const host = makeChatPageHost({
    sessionKey,
    currentSessionId: sessionId,
    agentsSelectedId: "main",
    requestHandlers: {
      "chat.pendingInputs.own": () => {
        throw new Error(reason);
      },
      "chat.pendingInputs.dismiss": () => {
        throw new Error("Dismissal failed");
      },
    },
  });
  applyChatPendingInputs(host, { items: [input, { ...input, id: "other" }], total: 2 });
  await mutateChatPendingInput(host, { kind: "dismiss", inputId: "other" });
  await mutateChatPendingInput(host, { kind: "copy", inputId: input.id });
  expect(getChatPendingInputs(host)?.error).toContain("Dismissal failed");
  expect(showToast).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining(reason) }),
  );
});

it("does not report a late queue copy failure after another copy succeeds", async () => {
  const showToast = vi.spyOn(toasts, "showToast");
  const host = makeChatPageHost({
    sessionKey,
    currentSessionId: sessionId,
    agentsSelectedId: "main",
    requestHandlers: { "chat.pendingInputs.own": async () => ({ text: "Original input" }) },
  });
  applyChatPendingInputs(host, { items: [input], total: 1 });
  const first = createDeferred();
  const writeText = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const copying = mutateChatPendingInput(host, { kind: "copy", inputId: input.id });
  await waitForSolid(() => expect(writeText).toHaveBeenCalledWith("Original input"));
  expect(await copyToClipboard("Second")).toBe(true);
  first.reject(new Error("Blocked"));
  await copying;
  expect(showToast).not.toHaveBeenCalled();
});

it.each(["Original input", null, ""])(
  "reports one failed copy without losing a dismissal error and allows retry (%s)",
  async (original) => {
    const notices = document.body.appendChild(document.createElement("openclaw-toast-host"));
    onTestFinished(() => notices.remove());
    const reply = createDeferred<{ text: string | null }>();
    const own = vi
      .fn()
      .mockReturnValueOnce(reply.promise)
      .mockResolvedValue({ text: "Original input" });
    const host = makeChatPageHost({
      sessionKey,
      currentSessionId: sessionId,
      agentsSelectedId: "main",
      requestHandlers: {
        "chat.pendingInputs.own": own,
        "chat.pendingInputs.dismiss": () => {
          throw new Error("Dismissal failed");
        },
      },
    });
    applyChatPendingInputs(host, { items: [input, { ...input, id: "other" }], total: 2 });
    const writeText = vi.fn().mockRejectedValue(new Error("Unavailable"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const copy = () => mutateChatPendingInput(host, { kind: "copy", inputId: input.id });
    const copying = copy();
    await waitForSolid(() => expect(own).toHaveBeenCalledOnce());
    await mutateChatPendingInput(host, { kind: "dismiss", inputId: "other" });
    reply.resolve({ text: original });
    await copying;
    expect(getChatPendingInputs(host)?.error).toContain("Dismissal failed");
    await waitForSolid(() =>
      expect(notices.textContent).toContain(
        original === null
          ? t("chat.messages.replyOriginalUnavailable")
          : original === ""
            ? t("chat.pendingInputs.untitledInput")
            : t("common.copyFailed"),
      ),
    );
    if (original === "") {
      expect(notices.textContent).not.toContain(t("chat.messages.replyOriginalUnavailable"));
      expect(writeText).not.toHaveBeenCalled();
    }
    writeText.mockResolvedValue(undefined);
    await copy();
    expect(writeText).toHaveBeenLastCalledWith("Original input");
    expect(getChatPendingInputs(host)?.error).toContain("Dismissal failed");
    expect(notices.querySelectorAll(".app-toast")).toHaveLength(1);
  },
);

it("keeps a revoked author’s queued text Not sent with copy and remove, without send permission", async () => {
  const revoked = { ...input, endCause: "revoked" as const };
  const dismissed = {
    ...revoked,
    id: "hidden-input",
    runId: "hidden-run",
    message: { role: "user", content: [], display: false },
  };
  const originalText = "Original input, not its preview. ".repeat(500);
  const own = vi
    .fn()
    .mockResolvedValueOnce({ sessionId, pendingInputs: { items: [dismissed, revoked], total: 2 } })
    .mockResolvedValueOnce({ text: originalText })
    .mockResolvedValueOnce({ pendingInputs: { items: [dismissed], total: 1 } });
  const host = makeChatPageHost({
    sessionKey,
    currentSessionId: null,
    agentsSelectedId: "main",
    requestHandlers: { "chat.pendingInputs.own": own },
  });
  await loadOwnCancelledInputs(host);
  const pending = () => getChatPendingInputs(host)!.page.items;
  const props = () => ({
    queue: [],
    displayQueue: buildPendingInputQueueItems(pending()),
    connected: true,
    canRemoveServerQueued: false,
    onQueueRemove: host.removeQueuedMessage,
    onQueueCopy: (id: string) =>
      void mutateChatPendingInput(host, {
        kind: "copy",
        inputId: id.slice("pending-input:".length),
      }),
  });
  const mounted = renderQueue(props());
  const { container } = mounted;
  expect(all(container, "item").map((row) => row.getAttribute("data-chat-queue-item"))).toEqual([
    `pending-input:${input.id}`,
  ]);
  expect(container.textContent).toContain("Keep my accepted input");
  expect(container.textContent).toContain("Not sent");
  expect(buildPendingInputItems(pending())).toEqual([]);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  container.querySelector<HTMLButtonElement>('[aria-label="Copy"]')!.click();
  await waitForSolid(() => expect(writeText).toHaveBeenCalledWith(originalText));
  const remove = container.querySelector<HTMLButtonElement>(".chat-queue__remove")!;
  expect(remove.disabled).toBe(false);
  remove.click();
  await waitForSolid(() => expect(pending()).toEqual([dismissed]));
  expect(own).toHaveBeenLastCalledWith(expect.objectContaining({ inputIds: [input.id] }));
  mounted.update(props());
  expect(all(container, "item")).toHaveLength(0);
  expect(container.textContent).not.toContain("Keep my accepted input");
});

it("replaces paginated live custody after revocation and resumes normal reads after restored access", async () => {
  const queued = Array.from({ length: 21 }, (_, index) => ({
    ...input,
    id: `input-${index}`,
    state: "queued" as const,
    queued: true as const,
  }));
  const ownItems = queued.slice(1).map((item) =>
    Object.assign({}, item, {
      queued: undefined,
      state: "cancelled" as const,
      endCause: "revoked" as const,
    }),
  );
  const history = vi
    .fn()
    .mockResolvedValue({ sessionId, pendingInputs: { items: [input], total: 1 } });
  const host = makeChatPageHost({
    sessionKey,
    currentSessionId: sessionId,
    agentsSelectedId: "main",
    requestHandlers: {
      "chat.pendingInputs.own": {
        sessionId,
        pendingInputs: { items: ownItems, total: 21, nextBefore: 2 },
      },
      "chat.history": history,
    },
  });
  applyChatPendingInputs(host, { items: queued, total: 21, queuedCount: 21 });
  await loadOwnCancelledInputs(host);
  expect(getChatPendingInputs(host)?.queuedInputs).toEqual([]);
  expect(buildPendingInputQueueItems(getChatPendingInputs(host)!.page.items)).toHaveLength(20);
  expect(getChatPendingInputs(host)?.ownOnly).toBe(true);
  applyChatPendingInputs(host, { items: [input], total: 2, nextBefore: 1 });
  expect(getChatPendingInputs(host)?.ownOnly).toBeUndefined();
  await requestPendingInputPage(host, 1, "navigation");
  expect(history).toHaveBeenCalledOnce();
});
