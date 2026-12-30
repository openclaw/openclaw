import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { symlinkSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import * as labels from "../../auto-reply/reply/conversation-label-generator.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import * as entryReader from "../../config/sessions/session-entry-read-runtime.js";
import { retainSqliteDatabaseAdmissionForPath } from "../../infra/sqlite-database-admission.js";
import { captureGatewayRootWorkReleaseObserver } from "../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../shared/deferred.js";
import * as titles from "../dashboard-session-title.js";
import { sessionTitleRequests } from "../session-title-state.js";
import { installGatewayTestHooks } from "../test-helpers.js";
import * as dispatch from "./chat-send-agent-dispatch.js";
import * as background from "./chat-send-background.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";

installGatewayTestHooks();
const createFixture = useBrowserFollowupFixture();

it.each([
  ["late", "created", "prior", "reset", false],
  ["late", "created", undefined, "reset", false],
  ["late", "created", "prior", "prior", true],
  ["late", "committed input", "prior", "reset", false],
  ["late", "admitted input", "prior", "reset", false],
  ["late", "new goal", undefined, "reset", false],
  ["late", "ID only", undefined, "reset", true],
  ["late", "store alias", "prior", "reset", false],
  ["fast", "created", "prior", "reset", false],
  ["fast", "created", undefined, "reset", false],
  ["fast", "created", "prior", "prior", true],
  ["fast", "store alias", "prior", "reset", false],
  ["fast", "store alias", "prior", "prior", true],
  ["fast", "ID only", undefined, "reset", true],
] as const)(
  "reconciles a %s scheduled title read (%s, %s -> %s)",
  async (timing, source, prior, next, publishes) => {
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

    using aliases = new DisposableStack();
    if (source === "store alias") {
      const start = dispatch.startChatDispatch;
      aliases.use(
        vi.spyOn(dispatch, "startChatDispatch").mockImplementation((params) => {
          const input = params.userTurn.titleInput;
          assert(input);
          const aliasDir = path.join(path.dirname(scope.storePath), "title-store-alias");
          const qualified = params.session.sessionTarget.storePath;
          symlinkSync(
            path.dirname(qualified),
            aliasDir,
            process.platform === "win32" ? "junction" : "dir",
          );
          const storePath = path.join(aliasDir, path.basename(qualified));
          const alias = retainSqliteDatabaseAdmissionForPath(storePath);
          assert(alias);
          aliases.defer(alias.release);
          return start({
            ...params,
            userTurn: {
              ...params.userTurn,
              titleInput: input.then(({ anchor, message }) => {
                expect(storePath).not.toBe(qualified);
                expect(storePath).not.toBe(params.session.storePath);
                return { anchor: { ...anchor, storePath }, message };
              }),
            },
          });
        }),
      );
    }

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
      .mockResolvedValue("Release planning");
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
          await readStarted.promise;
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
      const late = timing === "late";
      if (late) {
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(pending).resolves.toBe(false);
        expect(sessionTitleRequests.get(target)).toBeUndefined();
        vi.useRealTimers();
      }
      await patchSessionEntryCore(scope, () => ({
        lifecycleRevision: next,
        providerOverride: "openai",
        modelOverride: "gpt-4.1-mini",
      }));
      allowRead.resolve();
      await released.promise;
      const row = loadSessionEntry(scope);
      expect(row).toMatchObject({ sessionId: scope.sessionId, lifecycleRevision: next });
      const titlesRow = !late && publishes;
      expect({
        modelCalls: generate.mock.calls.length,
        title: row?.displayName,
        fallbackReady: row?.titleFallbackReady,
      }).toEqual({
        modelCalls: titlesRow ? 1 : 0,
        title: titlesRow ? "Release planning" : undefined,
        fallbackReady: late && publishes ? true : undefined,
      });
      if (titlesRow) {
        expect(generate).toHaveBeenCalledWith(
          expect.objectContaining({
            regularModelRef: "openai/gpt-4.1-mini",
          }),
        );
      }
      await expect(pending).resolves.toBe(titlesRow);
    } finally {
      vi.useRealTimers();
      allowRead.resolve();
    }
  },
);

it.each(["sessionId", "agentId", "storePath", "admittedSessionId"] as const)(
  "schedules a recorded input with a different %s without borrowing the admitted lifecycle",
  async (field) => {
    await using fixture = await createFixture({
      active: false,
      emptyTranscript: true,
      sessionKey: "agent:main:dashboard:recorded-title",
    });
    const target =
      createDeferredCore<Parameters<typeof titles.maybeGenerateDashboardSessionTitle>[0]>();
    using name = vi
      .spyOn(titles, "maybeGenerateDashboardSessionTitle")
      .mockImplementation(async (params) => {
        target.resolve(params);
        return false;
      });
    const start = dispatch.startChatDispatch;
    using handoff = vi.spyOn(dispatch, "startChatDispatch").mockImplementation((params) => {
      const input = params.userTurn.titleInput;
      assert(input);
      return start({
        ...params,
        ...(field === "admittedSessionId"
          ? { admission: { ...params.admission, admittedSessionId: "another-admission" } }
          : {
              userTurn: {
                ...params.userTurn,
                titleInput: input.then(({ anchor, message }) => ({
                  anchor: { ...anchor, [field]: "another-target" },
                  message,
                })),
              },
            }),
      });
    });
    const response = await fixture.send();
    expect(response.mock.calls[0]?.[0]).toBe(true);
    const scheduled = await target.promise;
    expect(scheduled.sessionId).toBe(
      field === "sessionId" ? "another-target" : fixture.scope.sessionId,
    );
    expect(scheduled.agentId).toBe(fixture.scope.agentId);
    if (field === "storePath") {
      expect(scheduled.storePath).toBe("another-target");
    }
    expect(scheduled.expectedOccurrence).toBeUndefined();
    expect(scheduled.entry).toBeUndefined();
    expect(handoff).toHaveBeenCalledOnce();
    expect(name).toHaveBeenCalledOnce();
  },
);
