import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, vi } from "vitest";
import * as labels from "../../auto-reply/reply/conversation-label-generator.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import * as entryReader from "../../config/sessions/session-entry-read-runtime.js";
import { captureGatewayRootWorkReleaseObserver } from "../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../shared/deferred.js";
import * as titles from "../dashboard-session-title.js";
import { sessionTitleRequests } from "../session-title-state.js";
import { installGatewayTestHooks } from "../test-helpers.js";
import * as background from "./chat-send-background.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";

installGatewayTestHooks();
const createFixture = useBrowserFollowupFixture();

it.each([
  ["created", "prior", "reset", false],
  ["created", undefined, "reset", false],
  ["created", "prior", "prior", true],
  ["committed input", "prior", "reset", false],
  ["admitted input", "prior", "reset", false],
  ["new goal", undefined, "reset", false],
  ["ID only", undefined, "reset", true],
] as const)(
  "reconciles a late scheduled title read (%s, %s -> %s)",
  async (source, prior, next, publishes) => {
    await using fixture = await createFixture({
      active: false,
      emptyTranscript: true,
      sessionKey: "agent:main:dashboard:scheduled-title",
    });
    const { scope, context } = fixture;
    const cfg = { ...context.getRuntimeConfig(), timeouts: { "session-title": 1_000 } };
    setRuntimeConfigSnapshot(cfg);
    context.getRuntimeConfig = () => cfg;
    await patchSessionEntryCore(scope, () => ({
      lifecycleRevision: prior,
      ...(source === "admitted input" ? { abortedLastRun: true } : {}),
    }));
    const original = loadSessionEntry(scope);
    assert(original);
    expect(original.lifecycleRevision).toBe(prior);

    const readStarted = createDeferredCore();
    const allowRead = createDeferredCore();
    const released = createDeferredCore();
    const titleScope = new AsyncLocalStorage<boolean>();
    const name = titles.maybeGenerateDashboardSessionTitle;
    using owner = vi
      .spyOn(titles, "maybeGenerateDashboardSessionTitle")
      .mockImplementation((params) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
        return titleScope.run(true, () => name(params));
      });
    const read = entryReader.readSessionEntryReadOnlyInWorker;
    using worker = vi
      .spyOn(entryReader, "readSessionEntryReadOnlyInWorker")
      .mockImplementation(async (...args) => {
        if (titleScope.getStore()) {
          const observe = captureGatewayRootWorkReleaseObserver();
          assert(observe);
          observe(() => released.resolve());
          readStarted.resolve();
          await allowRead.promise;
        }
        return read(...args);
      });
    using generate = vi
      .spyOn(labels, "generateConversationLabelWithFallback")
      .mockResolvedValue("Unexpected label");
    using schedule = vi.spyOn(background, "scheduleChatDashboardSessionTitle");
    try {
      const message = "Plan the next release";
      if (source === "created") {
        background.scheduleCreatedDashboardSessionTitle(
          { ...scope, key: scope.sessionKey, isNew: true, entry: original },
          cfg,
          context,
          message,
        );
      } else {
        fixture.params.message = message;
        if (source === "new goal" || source === "ID only") {
          scope.sessionKey = fixture.params.sessionKey = "agent:main:dashboard:fresh-chat";
          delete fixture.params.sessionId;
          if (source === "new goal") {
            fixture.params.intent = {
              kind: "session-goal-start",
              version: 1,
              issuedAtMs: Date.now(),
            };
          }
          expect(loadSessionEntry(scope)).toBeUndefined();
        }
        const response = await fixture.send();
        expect(response.mock.calls[0]?.[0], JSON.stringify(response.mock.calls[0]?.[2])).toBe(true);
        const recorder = await fixture.dispatchedRecorder;
        if (source === "ID only") {
          expect(recorder.getAdmissionReceipt()).toBeUndefined();
          expect(schedule).not.toHaveBeenCalled();
          await upsertSessionEntryCore(scope, {
            sessionId: fixture.params.idempotencyKey,
            lifecycleRevision: "first-runtime-row",
            updatedAt: Date.now(),
          });
          await recorder.persistApproved();
        }
        if (source !== "admitted input") {
          const receipt = recorder.getAdmissionReceipt();
          assert(receipt);
          if (source === "new goal" || source === "ID only") {
            scope.sessionId = receipt.sessionId;
            expect(loadSessionEntry(scope)?.lifecycleRevision).toEqual(expect.any(String));
          }
          expect(schedule.mock.calls[0]?.[2]).toMatchObject({
            sessionId: receipt.sessionId,
            entryId: receipt.entryId,
          });
        } else {
          expect(schedule).toHaveBeenCalledOnce();
          expect(recorder.getAdmissionReceipt()).toBeUndefined();
          expect(schedule.mock.calls[0]?.[2]).toBeUndefined();
        }
      }
      await readStarted.promise;
      expect(owner).toHaveBeenCalledOnce();
      const target = owner.mock.calls[0]![0];
      expect(target.sessionId).toBe(scope.sessionId);
      expect(target.entry).toBeUndefined();
      expect(worker).toHaveBeenCalledWith(
        expect.objectContaining({ sessionKey: target.sessionKey, storePath: target.storePath }),
        expect.any(Function),
      );
      const pending = sessionTitleRequests.get(target);
      expect(pending).toBeDefined();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).resolves.toBe(false);
      expect(sessionTitleRequests.get(target)).toBeUndefined();
      vi.useRealTimers();
      await patchSessionEntryCore(scope, () => ({ lifecycleRevision: next }));
      allowRead.resolve();
      await released.promise;
      const row = loadSessionEntry(scope);
      expect(row).toMatchObject({ sessionId: scope.sessionId, lifecycleRevision: next });
      expect(row?.titleFallbackReady).toBe(publishes ? true : undefined);
      expect(generate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      allowRead.resolve();
    }
  },
);
