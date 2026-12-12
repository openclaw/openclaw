import path from "node:path";
import { projectAgentToolActivity } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { PluginHookReplyPayloadSendingEvent } from "openclaw/plugin-sdk/core";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import { setReplyPayloadMetadata } from "openclaw/plugin-sdk/reply-payload-testing";
import type { ReplyDispatchRuntimeInfo } from "openclaw/plugin-sdk/reply-runtime";
import { createNonExitingRuntime } from "openclaw/plugin-sdk/runtime-env";
import { openNodeSqliteDatabase } from "openclaw/plugin-sdk/sqlite-runtime";
import * as webMedia from "openclaw/plugin-sdk/web-media";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { getOrCreateAccountThrottler } from "./account-throttler.js";
import type { ReplyResolverOptions } from "./bot-message-dispatch.telegram-http.test-support.js";
import {
  createTelegramDispatchHttpFixture,
  installTelegramDispatchHook,
} from "./bot-message-dispatch.telegram-http.test-support.js";
import { apiThrottler } from "./bot.runtime.js";
import { deliverReplies, deliverStructuredReplies } from "./bot/delivery.replies.js";
import { resolveTelegramTestUpload } from "./send.telegram-http.test-support.js";

const DELIVERY_WARNING = "I couldn't deliver my reply. Please ask again.";
const waitingText = "Waiting for delegated work.";
type ProgressDraft = Parameters<NonNullable<ReplyDispatchRuntimeInfo["adoptProgressDraft"]>>[0];

function continuation(adopt: (draft: ProgressDraft) => boolean, extra: ReplyPayload = {}) {
  return setReplyPayloadMetadata(
    { text: waitingText, ...extra },
    { progressContinuation: { adopt, close: () => undefined } },
  );
}

const heldCall = () => ({
  arrived: Promise.withResolvers<void>(),
  release: Promise.withResolvers<void>(),
});
const childEvent = (title: string, itemId = "late-child") => ({
  itemId,
  kind: "subagent" as const,
  title,
  phase: "update" as const,
  status: "running" as const,
});
const preamble = (
  options: ReplyResolverOptions,
  itemId: string,
  progressText: string,
  phase: "start" | "update" | "end" = "end",
) => options?.onItemEvent?.({ kind: "preamble", itemId, phase, progressText });

function mediaFile(fileName: string, contentType: string, bytes: string, kind?: "audio") {
  return { fileName, contentType, buffer: Buffer.from(bytes), kind };
}

describe("Telegram progress custody and delivery outcomes through HTTP", () => {
  const http = createTelegramDispatchHttpFixture();
  const { calls, visibleMessages, acceptedCalls, dispatchProgressTurn, waitForBotApiCall } = http;
  type Call = (typeof calls)[number];
  type Events = Parameters<typeof dispatchProgressTurn>[0];
  type Scenario = Partial<NonNullable<Parameters<typeof dispatchProgressTurn>[1]>>;
  afterEach(() => vi.restoreAllMocks());

  const dispatch = (events: Events, scenario: Scenario) =>
    dispatchProgressTurn(events, { mode: "progress", toolProgress: true, ...scenario });
  const matchesCall = (method: string, fragment?: string) => (call: Call) =>
    call.method === method &&
    (fragment === undefined || String(call.fields.text).includes(fragment));
  const { callsFor, texts } = http;
  const wireTexts = () => calls.map((call) => call.fields.text);
  const deletedIds = () => callsFor("deleteMessage").map((call) => Number(call.fields.message_id));
  const eventually = <T>(read: () => T) => expect.poll(read, { timeout: 5_000 });
  const isWarning = (text: unknown) => String(text).startsWith(DELIVERY_WARNING);
  const reject = (description: string, error_code = 400) => ({ error_code, description });

  function respondWhen(
    matches: (call: Call) => boolean,
    result: "no-message-id" | ReturnType<typeof reject>,
  ) {
    http.respondToCall = (call) => (matches(call) ? result : undefined);
  }

  const tool = (options: ReplyResolverOptions, toolCallId: string, name = "exec") =>
    http.emitToolStart(options, { name, phase: "start", toolCallId });
  async function startTool(options: ReplyResolverOptions, id: string) {
    await tool(options, id);
    await http.waitForMethod("sendMessage");
    return firstId();
  }
  async function queueWebSearch(options: ReplyResolverOptions) {
    await options?.onQueuedFollowupAdmitted?.();
    await tool(options, "queued", "web_search");
  }

  async function retainProgress(
    { accept = true, toolProgress = true, abortOnAdopt = false } = {},
    prepare: (options: ReplyResolverOptions) => Promise<void> = async () => {},
  ) {
    const abort = abortOnAdopt ? new AbortController() : undefined;
    let draft: ProgressDraft | undefined;
    let parent!: ReplyResolverOptions;
    let id: number | undefined;
    const showCard = async (options: ReplyResolverOptions) => {
      parent = options;
      await prepare(options);
      id = await startTool(options, "delegate");
    };
    await dispatch(showCard, {
      toolProgress,
      turnAdoptionLifecycle: abort && { abortSignal: abort.signal, onAdopted: () => {} },
      finalReply: continuation((candidate) => {
        draft = candidate;
        abort?.abort();
        return accept;
      }),
    });
    assert(draft && id !== undefined);
    return { draft, parent, id };
  }

  it("reports an owner rejection silently without claiming a network failure", async () => {
    await dispatch(async () => {}, {
      mode: "off",
      toolProgress: false,
      cfg: { agents: { ownership: "explicit", entries: { main: {}, other: {} } } },
      telegramCfg: { silentErrorReplies: true },
      finalReply: { text: "The requested answer." },
      allowErrors: true,
    });
    const db = openNodeSqliteDatabase(path.join(http.state.stateDir, "state", "openclaw.sqlite"), {
      readOnly: true,
    });
    try {
      const inDoubt = db.prepare(`SELECT id FROM delivery_queue_entries
        WHERE json_extract(entry_json, '$.recoveryState') IN ('send_attempt_started', 'unknown_after_send')`);
      expect(inDoubt.all()).toEqual([]);
    } finally {
      db.close();
    }
    expect(texts()).toEqual([DELIVERY_WARNING]);
    const fields = calls.find((call) => call.fields.text === DELIVERY_WARNING)?.fields;
    expect(fields?.reply_markup).toBeUndefined();
    expect(fields?.disable_notification).toBe(true);
    expect(JSON.stringify(calls)).not.toContain("network problem");
  });

  async function deliverWithoutAdoption(
    extra: ReplyPayload,
    events: Events = (options) => startTool(options, "delegate"),
  ) {
    const adopt = vi.fn(() => true);
    await dispatch(events, { finalReply: continuation(adopt, extra) });
    expect(adopt).not.toHaveBeenCalled();
  }

  it.each(["rejected", "no-message-id"] as const)(
    "delivers the continuation instead of adopting a %s progress card",
    async (outcome) => {
      const pending = "Pending delegation";
      const attempted = matchesCall("sendMessage", pending);
      respondWhen(
        attempted,
        outcome === "rejected" ? reject("Bad Request: progress rejected") : outcome,
      );
      await deliverWithoutAdoption({}, async (options) => {
        await preamble(options, "pending-parent", pending);
      });
      expect(calls.some(attempted)).toBe(true);
      expect(texts()).toEqual([waitingText]);
    },
  );

  it("delivers the continuation instead of adopting a stopped progress card", async () => {
    respondWhen(matchesCall("editMessageText"), reject("Bad Request: message to edit not found"));
    await deliverWithoutAdoption({}, async (options) => {
      await startTool(options, "delegate");
      await tool(options, "inspect", "read");
      await waitForBotApiCall(matchesCall("editMessageText"));
    });
    expect(texts()).toContain(waitingText);
  });

  it("delivers continuation media instead of adopting a progress card", async () => {
    const bytes = "delegated report bytes";
    vi.spyOn(webMedia, "loadWebMedia").mockResolvedValue(
      mediaFile("report.pdf", "application/pdf", bytes),
    );
    await deliverWithoutAdoption({ mediaUrl: "https://example.test/report.pdf" });
    const doc = acceptedCalls.find(matchesCall("sendDocument"));
    assert(doc);
    expect(await resolveTelegramTestUpload(doc.fields, "document").text()).toBe(bytes);
    expect(doc.fields.caption).toContain(waitingText);
  });

  it("delivers continuation buttons instead of adopting a progress card", async () => {
    await deliverWithoutAdoption({
      interactive: { blocks: [{ type: "buttons", buttons: [{ label: "Continue", value: "go" }] }] },
    });
    expect([...http.visibleMarkup.values()]).toEqual([
      { inline_keyboard: [[{ text: "Continue", callback_data: "go" }]] },
    ]);
  });

  async function settleFinal(text: string) {
    await dispatch(async () => {}, {
      mode: "off",
      textLimit: 80,
      producer: async ({ dispatcher }) => {
        dispatcher.sendFinalReply({ text });
        const counts = dispatcher.getQueuedCounts();
        return { queuedFinal: counts.final > 0, counts };
      },
      allowErrors: true,
    });
    expect(texts()).toEqual([]);
    return callsFor("sendMessage").map((call) => call.fields.text);
  }

  it("settles an empty-hook final without claiming visible delivery", async () => {
    installTelegramDispatchHook({
      hookName: "reply_payload_sending",
      handler: (event: PluginHookReplyPayloadSendingEvent) =>
        event.payload.text === "empty-hook"
          ? { payload: { ...event.payload, text: "" } }
          : undefined,
    });
    expect((await settleFinal("empty-hook")).filter(isWarning)).toHaveLength(0);
    expect(JSON.stringify(acceptedCalls)).not.toContain("cancel");
  });

  it("settles a rejected final without claiming visible delivery", async () => {
    respondWhen(
      ({ method, fields }) =>
        method === "sendMessage" &&
        (fields.text === "fail" || DELIVERY_WARNING.includes(String(fields.text))),
      reject("Bad Request: fixture delivery rejected"),
    );
    const attempted = await settleFinal("fail");
    expect(attempted).toContain("fail");
    expect(attempted.filter(isWarning)).toHaveLength(1);
  });

  it("delivers the final answer through repeated Telegram flood waits", async () => {
    const final = "The command failed.";
    const waits = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    const floodedAt: number[] = [];
    http.respondToCall = ({ method, fields }) => {
      const wait = waits[floodedAt.length];
      if (!wait || method !== "sendMessage" || fields.text !== final) {
        return undefined;
      }
      floodedAt.push(Date.now());
      wait.resolve();
      return { ...reject("Too Many Requests: retry after 5", 429), parameters: { retry_after: 5 } };
    };
    const turn = dispatch((options) => startTool(options, "flood"), { allowErrors: true });
    for (const wait of waits) {
      await wait.promise;
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await turn;
    expect(floodedAt).toHaveLength(3);
    expect(floodedAt[2]! - floodedAt[0]!).toBeGreaterThanOrEqual(10_000);
    expect(texts()).toEqual([final]);
    expect(wireTexts().some(isWarning)).toBe(false);
  });

  it("preserves a post-progress error final when Telegram rejects cleanup", async () => {
    const chunks = ["A".repeat(80), "B".repeat(40)];
    const cleanup = matchesCall("deleteMessage");
    respondWhen(cleanup, reject("Bad Request: progress cleanup rejected"));
    await dispatch((options) => startTool(options, "cleanup"), {
      textLimit: 80,
      finalReply: { text: chunks.join(""), isError: true },
    });
    await vi.advanceTimersByTimeAsync(4_100);
    await waitForBotApiCall(cleanup);
    expect(texts().slice(1)).toEqual(chunks);
    expect(wireTexts()).not.toContain("No response generated. Please try again.");
  });

  it.each([
    { accept: true, toolProgress: true },
    { accept: true, toolProgress: true, abortOnAdopt: true },
    { accept: false, toolProgress: true },
    { accept: true, toolProgress: false },
  ])(
    "keeps the same card after accepted custody ($accept, tool log $toolProgress, abort $abortOnAdopt)",
    async (custody) => {
      const commentary = "Parent commentary remains visible.";
      const { draft, parent, id } = await retainProgress(custody, async (options) => {
        await options?.onPlanUpdate?.({
          phase: "update",
          explanation: "Delegating the remaining work",
          steps: [
            { step: "Inspect the request", status: "completed" },
            { step: "Finish delegated work", status: "in_progress" },
          ],
        });
        await preamble(options, "parent-commentary", commentary);
      });
      if (!custody.accept) {
        await vi.advanceTimersByTimeAsync(4_100);
        await eventually(texts).toEqual([waitingText]);
        expect(deletedIds()).toEqual([id]);
        return;
      }

      await preamble(
        parent,
        "parent-commentary",
        "A retired parent must not replace the retained card.",
      );
      await parent?.onPlanUpdate?.({ phase: "update", steps: [] });
      await parent?.onQueuedFollowupSettled?.();
      await vi.advanceTimersByTimeAsync(4_100);
      expect([...visibleMessages]).toEqual([[id, expect.stringContaining(commentary)]]);
      expect(visibleMessages.get(id)).toContain("Finish delegated work");
      expect(deletedIds()).toEqual([]);
      expect(wireTexts()).not.toContain(waitingText);

      draft.push(childEvent("Delegated verification", "child"));
      await eventually(() => texts()[0]).toContain("Delegated verification");
      draft.retire();
      await eventually(texts).toEqual([]);
      expect(deletedIds()).toEqual([id]);
      expect(callsFor("sendMessage")).toHaveLength(1);
    },
  );

  const produce = (producer: NonNullable<Scenario["producer"]>, opts: Partial<Scenario> = {}) =>
    dispatch(async () => {}, { ...opts, producer });
  const firstId = () => [...visibleMessages.keys()][0];
  const dispatchFailure = () => new Error("fixture dispatch failed");

  it("retires only the old card when superseded during fallback", async () => {
    const abort = new AbortController();
    const notice = "Something went wrong while processing your request. Please try again.";
    let inFallback = false;
    http.respondToCall = async ({ fields }) => {
      if (fields.text !== notice) {
        return undefined;
      }
      inFallback = true;
      await eventually(() => texts().some((text) => text.includes("Web Search"))).toBe(true);
      return reject("Bad Request: refused stale notice");
    };
    const first = produce(
      async ({ replyOptions }) => {
        await startTool(replyOptions, "first");
        throw dispatchFailure();
      },
      {
        turnAdoptionLifecycle: { abortSignal: abort.signal, onAdopted: () => {} },
        allowErrors: true,
      },
    );
    await Promise.all([
      first,
      (async () => {
        await eventually(() => inFallback).toBe(true);
        const old = firstId();
        abort.abort();
        await dispatch(
          async (options) => {
            await tool(options, "next", "web_search");
            await first;
            expect(deletedIds()).toEqual([old]);
            expect(texts()).toEqual([expect.stringContaining("Web Search")]);
          },
          { finalReply: { text: "New answer" } },
        );
      })(),
    ]);
    expect(texts()).toEqual(["New answer"]);
  });

  it.each([false, true])("retires the message-tool-only card (send: %s)", async (send) => {
    let id: number | undefined;
    await dispatch(
      async (o) => {
        id = await startTool(o, "message");
        if (send) {
          await http.bot.api.sendMessage(123, "Answer");
          await o?.onObservedReplyDelivery?.();
        }
      },
      { cfg: { messages: { visibleReplies: "message_tool" } }, finalReply: [] },
    );
    expect(deletedIds()).toEqual([id]);
    expect(texts()).toEqual(send ? ["Answer"] : []);
  });
  it.each(["silent", "answered", "failed", "readmitted"] as const)(
    "settles progress when the parent returns normally (%s)",
    async (end) => {
      let id: number | undefined;
      await produce(async ({ replyOptions: o, dispatcher }) => {
        let queuedFinal = false;
        if (end === "answered") {
          await o?.onCompactionStart?.();
          await http.waitForContaining("Compacting context");
          id = firstId();
          await o?.onQueuedFollowupAdmitted?.();
          queuedFinal = dispatcher.sendFinalReply({ text: "Answer" });
        } else if (end === "silent") {
          id = await startTool(o, "silent");
          queuedFinal = dispatcher.sendFinalReply(
            setReplyPayloadMetadata({ text: "NO_REPLY" }, { silentReply: true }),
          );
        } else {
          await o?.onQueuedFollowupAdmitted?.();
          id = await startTool(o, "early-failure");
          await o?.onQueuedFollowupSettled?.("failed");
          if (end === "readmitted") {
            await o?.onQueuedFollowupAdmitted?.();
            await startTool(o, "newer");
          }
        }
        return {
          queuedFinal,
          counts: dispatcher.getQueuedCounts(),
          ...(end === "silent" && { deliberateSilentTerminalReply: true }),
        };
      });
      expect(texts()).toEqual(
        end === "failed" ? [DELIVERY_WARNING] : end === "answered" ? ["Answer"] : [],
      );
      expect(end === "failed" ? [...visibleMessages.keys()] : deletedIds()).toContain(id);
      expect(wireTexts().includes(DELIVERY_WARNING)).toBe(end === "failed");
    },
  );
  it("does not warn again after the parent delivered the empty-response fallback", async () => {
    await produce(
      async ({ replyOptions, dispatcher }) => {
        await replyOptions?.onQueuedFollowupAdmitted?.();
        await startTool(replyOptions, "failed-followup");
        await replyOptions?.onQueuedFollowupSettled?.("failed");
        return {
          queuedFinal: false,
          counts: dispatcher.getQueuedCounts(),
          noVisibleReplyFallbackEligible: true,
        };
      },
      { suppressFailureFallback: false },
    );
    expect(texts()).toEqual(["No response generated. Please try again."]);
    expect(wireTexts()).not.toContain(DELIVERY_WARNING);
  });

  it("does not send a second notice after Telegram rejects the parent fallback", async () => {
    const fallback = "No response generated. Please try again.";
    respondWhen(matchesCall("sendMessage", fallback), reject("Bad Request: notice refused"));
    await produce(
      async ({ replyOptions, dispatcher }) => {
        await replyOptions?.onQueuedFollowupAdmitted?.();
        await replyOptions?.onQueuedFollowupSettled?.("failed");
        return {
          queuedFinal: false,
          counts: dispatcher.getQueuedCounts(),
          noVisibleReplyFallbackEligible: true,
        };
      },
      { suppressFailureFallback: false, allowErrors: true, outcome: "failed-retryable" },
    );
    expect(callsFor("sendMessage").map(({ fields }) => fields.text)).toEqual([fallback]);
    expect(texts()).toEqual([]);
  });

  it("sends a notice when a retained follow-up fails before showing a card", async () => {
    let followup: ReplyResolverOptions;
    await dispatch(
      async (options) => {
        followup = options;
      },
      { finalReply: { text: "Done" } },
    );
    await followup?.onQueuedFollowupAdmitted?.();
    await followup?.onQueuedFollowupSettled?.("failed");
    expect(texts()).toEqual(["Done", DELIVERY_WARNING]);
    expect(callsFor("sendMessage").map(({ fields }) => fields.text)).toEqual([
      "Done",
      DELIVERY_WARNING,
    ]);
  });

  it.each(["delivered notice", "refused notice", "silent retry"] as const)(
    "settles failed progress with a %s",
    async (outcome) => {
      let id: number | undefined;
      const retry = outcome === "silent retry";
      const refused = outcome === "refused notice";
      await dispatch(
        async (options, channel) => {
          id = await startTool(options, "failed");
          if (!retry) {
            options?.onAgentRunTerminalOutcome?.("failed");
          }
          if (refused) {
            http.respondToCall = ({ method }) =>
              method === "sendMessage" ? reject("Bad Request: notice refused") : undefined;
            await channel?.onQueuedFollowupSettled?.("failed");
          }
          throw dispatchFailure();
        },
        {
          suppressFailureFallback: !refused,
          allowErrors: true,
          outcome: retry ? "failed-retryable" : "completed",
        },
      );
      expect(deletedIds()).toEqual(refused ? [] : [id]);
      if (refused) {
        expect([...visibleMessages]).toEqual([[id, DELIVERY_WARNING]]);
      } else {
        expect(texts()).toEqual(
          retry ? [] : ["No answer was returned. Ask again if you still need one."],
        );
      }
    },
  );

  it.each(["warning", "fallback", "superseded"] as const)(
    "respects the %s disposition after a non-final block failure",
    async (disposition) => {
      const superseded = disposition === "superseded";
      const warning = disposition === "warning";
      const abort = new AbortController();
      let id: number | undefined;
      await produce(
        async ({ replyOptions, dispatcher }) => {
          id = await startTool(replyOptions, "non-final failure");
          http.respondToCall = (call) => {
            if (!matchesCall("sendMessage", "Rejected block")(call)) {
              return undefined;
            }
            if (superseded) {
              abort.abort();
            }
            return reject("Bad Request: refused block");
          };
          dispatcher.sendBlockReply({ text: "Rejected block", isCompactionNotice: true });
          return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
        },
        {
          allowErrors: true,
          suppressFailureFallback: warning,
          turnAdoptionLifecycle: { abortSignal: abort.signal, onAdopted: () => {} },
        },
      );
      expect(texts()).toEqual(
        superseded ? [] : [warning ? DELIVERY_WARNING : "No response generated. Please try again."],
      );
      expect(deletedIds()).toEqual(warning ? [] : [id]);
      expect(wireTexts().includes(DELIVERY_WARNING)).toBe(warning);
    },
  );

  it.each([
    ["partial", "quiet"],
    ["block", "quiet"],
    ["partial", "answer"],
    ["block", "answer"],
    ["partial", "held answer"],
    ["block", "held answer"],
  ] as const)("retires rotated %s progress on failure (partial answer: %s)", async (mode, kind) => {
    const hasAnswer = kind !== "quiet";
    const held = kind === "held answer";
    const parent = "An in-flight answer from the earlier turn.";
    const answer = "An actual streamed answer that must survive a dispatch failure.";
    let id: number | undefined;
    await produce(
      async ({ replyOptions }) => {
        if (held) {
          const gate = heldCall();
          http.holdNextCall = { predicate: matchesCall("sendMessage", parent), ...gate };
          const partial = replyOptions?.onPartialReply?.({ text: parent });
          await gate.arrived.promise;
          const admitted = replyOptions?.onQueuedFollowupAdmitted?.();
          gate.release.resolve();
          await Promise.all([partial, admitted]);
        } else {
          id = await startTool(replyOptions, "first");
          await replyOptions?.onQueuedFollowupAdmitted?.();
        }
        if (hasAnswer) {
          await replyOptions?.onPartialReply?.({ text: answer });
          await http.waitForText(answer);
        }
        await replyOptions?.onQueuedFollowupSettled?.("failed");
        throw dispatchFailure();
      },
      { mode, suppressFailureFallback: true, allowErrors: true, outcome: "failed-retryable" },
    );
    expect(deletedIds()).toEqual(held ? [] : [id]);
    expect(texts()).toEqual([
      ...(held ? [parent] : []),
      ...(hasAnswer ? [answer] : []),
      DELIVERY_WARNING,
    ]);
  });

  it("gives a queued turn its own progress card while the adopted card stays retained", async () => {
    const { draft, parent, id } = await retainProgress();
    const retainedText = visibleMessages.get(id);
    assert(retainedText !== undefined);
    await queueWebSearch(parent);
    await eventually(() => [...visibleMessages].filter(([key]) => key !== id)).toEqual([
      [expect.any(Number), expect.stringContaining("Web Search")],
    ]);
    expect(visibleMessages.get(id)).toBe(retainedText);
    draft.retire();
    await eventually(() => visibleMessages.has(id)).toBe(false);
    expect(deletedIds()).toEqual([id]);
  });

  it.each([false, true])(
    "rejects a retained edit still awaiting Telegram admission once the draft retires (retried: %s)",
    async (retried) => {
      http.bot.api.config.use(
        getOrCreateAccountThrottler(http.token, () =>
          apiThrottler({ global: {}, group: { maxConcurrent: 1 }, out: { maxConcurrent: 1 } }),
        ).transformer,
      );
      const { draft, parent, id } = await retainProgress();
      const firstTitle = "Late child first";
      const secondTitle = "Late child second";
      const secondEdit = matchesCall("editMessageText", secondTitle);
      const entered: string[] = [];
      http.bot.api.config.use((previous, method, payload, signal) => {
        entered.push(`${method}:${JSON.stringify(payload)}`);
        return previous(method, payload, signal);
      });

      // A queued card holds the chat's scheduler lane, before network admission.
      const lane = heldCall();
      http.holdNextCall = { predicate: matchesCall("sendMessage"), ...lane };
      const second = heldCall();
      if (retried) {
        // Queue the second update during the first edit, then fail its first
        // attempt. Its scheduled retry gets no new child event or authority.
        const first = heldCall();
        const edits = [
          { matches: matchesCall("editMessageText", firstTitle), gate: first, response: undefined },
          {
            matches: secondEdit,
            gate: second,
            response: reject("Internal Server Error: fixture", 500),
          },
        ];
        http.respondToCall = async (call) => {
          const edit = edits[0];
          if (!edit?.matches(call)) {
            return undefined;
          }
          edits.shift();
          edit.gate.arrived.resolve();
          await edit.gate.release.promise;
          return edit.response;
        };
        draft.push(childEvent(firstTitle));
        await first.arrived.promise;
        draft.push(childEvent(secondTitle));
        await vi.advanceTimersByTimeAsync(2_000);
        first.release.resolve();
        await second.arrived.promise;
      }
      const queuedTool = queueWebSearch(parent);
      if (retried) {
        await eventually(() => entered.some((entry) => entry.includes("Web Search"))).toBe(true);
        second.release.resolve();
      }
      await lane.arrived.promise;
      if (!retried) {
        draft.push(childEvent(secondTitle));
      }
      await vi.advanceTimersByTimeAsync(2_000);
      const attempts = entered.filter(
        (entry) => entry.startsWith("editMessageText:") && entry.includes(secondTitle),
      );
      expect(attempts).toHaveLength(retried ? 2 : 1);
      draft.retire();
      lane.release.resolve();
      await queuedTool;
      await eventually(() => visibleMessages.has(id)).toBe(false);
      // Only the failed pre-retirement attempt ever reached Telegram.
      expect(calls.filter(secondEdit)).toHaveLength(retried ? 1 : 0);
    },
  );

  it("shows compaction transitions and retires progress only after the final is accepted", async () => {
    const notice = "⚠️ Compaction completed with a degraded summary.";
    const commentary = "Checking the retained context.";
    const step = "Retain the current goal";
    const final = "Compaction finished.";
    let id: number | undefined;
    async function expectTransition(text: string) {
      await waitForBotApiCall((call) => String(call.fields.text).includes(text));
      id ??= visibleMessages.keys().next().value;
      assert(id !== undefined);
      const card = visibleMessages.get(id);
      expect(card).toContain(text);
      return card;
    }
    await dispatch(
      async (options) => {
        await preamble(options, "compaction", "Incomplete preamble", "update");
        await vi.advanceTimersByTimeAsync(1_500);
        expect(texts()).toEqual([]);
        await preamble(options, "compaction", commentary);
        await options?.onPlanUpdate?.({
          phase: "update",
          steps: [{ step, status: "in_progress" }],
        });
        await options?.onCompactionStart?.();
        const active = await expectTransition("Compacting context");
        expect(active).toContain(commentary);
        expect(active).toContain(step);
        await preamble(options, "compaction", "", "start");
        await options?.onCompactionEnd?.({ completed: false });
        const incomplete = await expectTransition("Compaction incomplete");
        expect(incomplete).not.toContain(commentary);
        expect(incomplete).toContain(step);
        await options?.onCompactionStart?.();
        await options?.onCompactionEnd?.({ completed: true });
        await expectTransition("Compaction complete");
        await options?.onBlockReply?.({ text: notice, isCompactionNotice: true });
        await options?.onBlockReply?.({ text: "Interim answer prose." });
      },
      { finalReply: { text: final } },
    );
    expect(texts()).toEqual([notice, final]);
    expect(JSON.stringify(acceptedCalls)).not.toContain("Incomplete preamble");
    const finalAt = acceptedCalls.findIndex(
      ({ method, fields }) => method === "sendMessage" && fields.text === final,
    );
    const retiredAt = acceptedCalls.findIndex(
      ({ method, fields }) => method === "deleteMessage" && Number(fields.message_id) === id,
    );
    expect(finalAt).toBeGreaterThanOrEqual(0);
    expect(retiredAt).toBeGreaterThan(finalAt);
  });

  it.each(["completed", "failed", "aborted", "edit refused"] as const)(
    "keeps the accepted answer across tool and queued transitions (follow-up %s)",
    async (outcome) => {
      const failed = outcome === "failed";
      let followup: ReplyResolverOptions;
      const advance = (ms = 1_500) => vi.advanceTimersByTimeAsync(ms);
      const sends = () => callsFor("sendMessage").length;
      const snapshot = () => [sends(), callsFor("editMessageText").length, [...visibleMessages]];
      const card = async (required: string[], absent: string[] = []) => {
        await advance();
        await eventually(() =>
          texts().find(
            (text) =>
              required.every((s) => text.includes(s)) && absent.every((s) => !text.includes(s)),
          ),
        ).toEqual(expect.any(String));
      };

      await produce(
        async ({ dispatcher, replyOptions: o }) => {
          assert(o);
          followup = o;
          const start = () => o.onAssistantMessageStart?.();
          type Plan = Parameters<NonNullable<typeof o.onPlanUpdate>>[0];
          const plan = async (explanation?: string, steps: Plan["steps"] = []) => {
            await start();
            await o.onPlanUpdate?.({ phase: "update", explanation, steps });
          };
          const exec = async (
            rawId: string,
            preparedId: string,
            title: string,
            command?: string,
          ) => {
            const raw = {
              name: "exec",
              phase: "start" as const,
              toolCallId: rawId,
              args: command ? { command } : undefined,
            };
            await o.onToolStart?.(raw);
            await o.onItemEvent?.({
              ...projectAgentToolActivity({ ...raw, toolCallId: preparedId }),
              title,
            });
          };

          await plan();
          await advance();
          expect(sends()).toBe(0);
          await plan("Working");
          await advance();
          await eventually(texts).toEqual(["<b>Working</b>"]);
          expect(sends()).toBe(1);
          await plan("1/2 complete", [
            { step: "Inspect", status: "completed" },
            { step: "Repair", status: "in_progress" },
          ]);
          await card(["[x] Inspect"], ["Working"]);
          expect(sends()).toBe(1);
          await plan();
          await advance(4_000);
          await eventually(texts).toEqual([]);

          const resume = "Resume work (in progress)";
          await plan("Resumed", [{ step: "Resume work", status: "in_progress" }]);
          await card(["<b>Resumed</b>", resume]);
          expect(sends()).toBe(2);
          await start();
          await o.onItemEvent?.({
            kind: "tool",
            name: "progress_card",
            itemId: "blocked-card",
            status: "blocked",
          });
          await card([resume, "Progress Card", "blocked"]);

          const block = { text: "Checking the result" };
          await o.onBlockReplyQueued?.(block);
          dispatcher.sendBlockReply(block);
          await dispatcher.waitForIdle();
          await start();
          await exec("exec-proof", "exec-proof", "Exec", "printf proof");
          await o.onReasoningEnd?.();
          await card(["Exec", resume, "blocked"]);
          await plan();
          await card(["Exec"], ["Resumed", "Resume work"]);

          await start();
          if (outcome !== "completed") {
            await http.bot.api.sendMessage(123, "Done");
            await o.onObservedReplyDelivery?.();
          } else {
            dispatcher.sendFinalReply({ text: "Done" });
            await dispatcher.waitForIdle();
          }
          await advance(4_100);
          await eventually(texts).toEqual(["Done"]);
          const afterFinal = snapshot();
          await plan("Late card");
          await exec("late-raw", "late-prepared", "Late prepared tool");
          await advance();
          expect(snapshot()).toEqual(afterFinal);
          const counts = dispatcher.getQueuedCounts();
          return { queuedFinal: counts.final > 0, counts };
        },
        { cfg: { agents: { defaults: { reasoningDefault: "stream" } } } },
      );

      await eventually(texts).toEqual(["Done"]);
      const [finalId] = visibleMessages.keys();
      await followup?.onQueuedFollowupAdmitted?.();
      await tool(followup, "followup");
      await advance();
      await eventually(texts).toEqual(["Done", expect.stringContaining("Exec")]);
      const [, followupId] = visibleMessages.keys();
      const refused = outcome === "edit refused";
      if (refused) {
        respondWhen(
          matchesCall("editMessageText", DELIVERY_WARNING),
          reject("Bad Request: refused edit"),
        );
      }
      await followup?.onQueuedFollowupSettled?.(refused ? "failed" : outcome);
      await advance(4_000);
      await eventually(() => [...visibleMessages.keys()]).toEqual(
        failed ? [finalId, followupId] : [finalId],
      );
      expect(texts()).toEqual(failed ? ["Done", DELIVERY_WARNING] : ["Done"]);
      expect(wireTexts().includes(DELIVERY_WARNING)).toBe(failed || refused);
    },
    30_000,
  );

  it("uses the forum agent's reasoning default and retires a snapshot only after replacement", async () => {
    const context = http.groupContext(-100123, "Forum");
    const sessionKey = "agent:ops:telegram:group:-100123:topic:88";
    Object.assign(context, {
      isForum: true,
      replyThreadId: 88,
      threadSpec: { id: 88, scope: "forum" },
    });
    Object.assign(context.msg, { message_thread_id: 88 });
    Object.assign(context.msg.chat, { is_forum: true });
    Object.assign(context.route, { agentId: "ops", sessionKey });
    context.ctxPayload.SessionKey = sessionKey;
    const thought = "Checking the evidence before replying.";
    const second = "Second thought after checking the logs.";
    const final = "Answer in this topic.";
    const gate = heldCall();
    let old: number | undefined;
    await dispatch(
      async (options) => {
        const reason = (text: string, snapshot = true) =>
          options?.onReasoningStream?.({
            text: `<think>${text}</think>`,
            isReasoningSnapshot: snapshot,
          });
        await reason(thought);
        await http.waitForContaining(thought, "sendMessage");
        old = firstId();
        await reason(`Reading the logs.\n\n${thought}`);
        await http.waitForContaining("Reading the logs.", "editMessageText");
        expect([...visibleMessages.keys()]).toEqual([old]);
        const snapshot = texts()[0];
        assert(snapshot !== undefined);
        expect(snapshot.match(/Checking the evidence before replying/g)).toHaveLength(1);
        expect(snapshot.indexOf("Reading the logs.")).toBeLessThan(snapshot.indexOf(thought));
        await options?.onReasoningEnd?.();
        http.holdNextCall = { predicate: matchesCall("sendMessage", second), ...gate };
        const replacing = reason(second, false);
        try {
          await gate.arrived.promise;
          expect(visibleMessages.get(old!)).toContain("Reading the logs.");
        } finally {
          gate.release.resolve();
        }
        await replacing;
        await eventually(texts).toContainEqual(expect.stringContaining(second));
        await vi.advanceTimersByTimeAsync(4_100);
        await eventually(texts).toEqual([expect.stringContaining(second)]);
      },
      {
        mode: "partial",
        context,
        finalReply: { text: final },
        cfg: {
          agents: {
            defaults: { reasoningDefault: "off" },
            entries: { Ops: { reasoningDefault: "stream" } },
          },
          messages: { groupChat: { visibleReplies: "automatic" } },
        },
      },
    );
    expect(texts()).toEqual([final]);
    const sent = http.acceptedFor("sendMessage");
    expect(
      sent.map(({ fields }) => [Number(fields.chat_id), Number(fields.message_thread_id)]),
    ).toEqual(Array.from({ length: 3 }, () => [context.chatId, 88]));
    const replacedAt = acceptedCalls.findIndex(matchesCall("sendMessage", second));
    expect(replacedAt).toBeGreaterThanOrEqual(0);
    expect(
      acceptedCalls.findIndex(
        ({ method, fields }) => method === "deleteMessage" && Number(fields.message_id) === old,
      ),
    ).toBeGreaterThan(replacedAt);
  });

  it("suppresses typed reasoning while preserving literal answer text when reasoning is off", async () => {
    await dispatch(
      async (options) => {
        await options?.onBlockReply?.({ text: "< / internal", isReasoning: true });
        await vi.advanceTimersByTimeAsync(1_500);
        expect(texts()).toEqual([]);
        await options?.onReasoningStream?.({
          text: "<think>Checking independent evidence before answering.</think>",
          isReasoningSnapshot: true,
        });
      },
      {
        mode: "partial",
        cfg: { agents: { defaults: { reasoningDefault: "off" } } },
        finalReply: [
          { text: "A durable conclusion from the evidence.", isReasoning: true },
          { text: "Before <think>literal tag text after" },
        ],
      },
    );
    expect(texts()).toEqual(["Before &lt;think&gt;literal tag text after"]);
    const wire = JSON.stringify(acceptedCalls);
    expect(wire).not.toContain("internal");
    expect(wire).not.toContain("A durable conclusion");
  });

  const directive = "[[reply_to:999]] [[audio_as_voice]] Example";
  it.each([
    {
      source: "raw",
      sender: deliverReplies,
      method: "sendVoice",
      upload: "voice",
      caption: "Example",
      replyTo: "999",
    },
    {
      source: "prepared",
      sender: deliverStructuredReplies,
      method: "sendAudio",
      upload: "audio",
      caption: directive,
      replyTo: undefined,
    },
  ] as const)(
    "preserves the $source directive contract through the physical audio sender",
    async ({ sender, method, upload, caption, replyTo }) => {
      const bytes = "independent audio bytes";
      const result = await sender({
        replies: [{ text: directive, mediaUrl: "https://example.test/note.ogg" }],
        bot: http.bot,
        chatId: "123",
        token: http.token,
        runtime: createNonExitingRuntime(),
        replyToMode: "off",
        textLimit: 4096,
        thread: { id: 777, scope: "dm" },
        mediaLoader: async () => mediaFile("note.ogg", "audio/ogg", bytes, "audio"),
      });
      expect(result.delivered).toBe(true);
      const media = acceptedCalls.filter(
        (call) => call.method === "sendAudio" || call.method === "sendVoice",
      );
      expect(media).toHaveLength(1);
      const [call] = media;
      assert(call);
      expect(call).toMatchObject({ method, fields: { message_thread_id: "777", caption } });
      expect(call.fields.reply_to_message_id).toBe(replyTo);
      expect(call.fields.reply_parameters).toBeUndefined();
      expect(await resolveTelegramTestUpload(call.fields, upload).text()).toBe(bytes);
      expect(texts()).toEqual([caption]);
    },
  );
});
