import { afterEach, assert, expect, it, onTestFinished } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { formatUserFacingAssistantErrorText } from "../agents/embedded-agent-helpers/error-text.js";
import { buildEmbeddedRunnerAssistant } from "../agents/test-helpers/embedded-agent-runner-e2e-fixtures.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { projectChatDisplayMessages } from "./chat-display-projection.core.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";
import {
  event,
  reports,
  runId,
  seed,
  target,
} from "./session-lifecycle-run-failure.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { readSessionMessagesAsync } from "./session-transcript-readers.js";

afterEach(() => clearRuntimeConfigSnapshot());

it("keeps suppressed diagnostics private through live projection and persistence", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    await seed();
    const raw = "PRIVATE_SUPPRESSED_DIAGNOSTIC";
    const data = {
      ...event.data,
      error: raw,
      executionSettled: true,
      suppressErrorNotice: true,
      errorObservation: {
        provider: "fixture",
        failoverReason: "server_error",
        httpStatus: 500,
        providerErrorMessagePreview: raw,
      },
    };
    let persistence: Promise<void> | undefined;
    const h = createAgentEventTestHarness({
      lifecycleErrorRetryGraceMs: 0,
      loadGatewaySessionLifecycleSnapshotForEvent: () => {
        const stored = loadSessionEntry(target);
        return stored
          ? {
              lifecycleRunId: stored.lifecycleRunId,
              row: {
                key: target.sessionKey,
                kind: "direct",
                sessionId: stored.sessionId,
                updatedAt: stored.updatedAt,
                startedAt: stored.startedAt,
                status: stored.status,
                lastRunError: stored.lastRunError,
              },
            }
          : { row: null };
      },
      persistGatewaySessionLifecycleEventForEvent: (params) =>
        persistGatewaySessionLifecycleEvent({ ...params, ...target }),
      trackTrackedRunTerminalPersistence: (params) => {
        persistence = params.persistence;
      },
    });
    onTestFinished(() => h.handler.dispose());
    h.register(runId, target.sessionKey, runId, { agentId: target.agentId });
    h.sessionEventSubscribers.subscribe("session-observer");
    await h.emit(runId, "lifecycle", data, { ...target, seq: 2, ts: event.ts });
    assert.isDefined(persistence);
    await persistence;
    expect(loadSessionEntry(target)).toMatchObject({ status: "failed" });
    expect.soft(loadSessionEntry(target)?.lastRunError).toBeUndefined();
    expect(h.chat().at(-1)?.[1]).toMatchObject({ state: "error", suppressErrorNotice: true });
    expect.soft(h.chat().at(-1)?.[1].errorMessage).toBeUndefined();
    expect(h.agent().at(-1)?.[1]).toMatchObject({ data: { suppressErrorNotice: true } });
    expect.soft(h.agent().at(-1)?.[1].data.error).toBeUndefined();
    expect
      .soft(JSON.stringify([h.chat(), h.agent(), h.nodeChat(), h.nodeAgent(), h.changes()]))
      .not.toContain(raw);
    expect(await reports()).toEqual([
      expect.objectContaining({ display: false, details: expect.objectContaining({ error: raw }) }),
    ]);
    expect(data.error).toBe(raw);
  });
});

it.each([
  { source: "assistant error", persist: true },
  { source: "lifecycle observation", persist: true },
  { source: "lifecycle observation", persist: false },
] as const)(
  "projects a code-only Responses policy refusal from $source (persist=$persist)",
  async ({ source, persist }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      await seed("commentary");
      const raw = "synthetic-provider-diag-Q72F6";
      const summary =
        "The provider stopped this reply under its cybersecurity policy. Check any tool results first.";
      const errorData =
        source === "assistant error"
          ? {
              error: formatUserFacingAssistantErrorText(
                buildEmbeddedRunnerAssistant({
                  provider: "openai",
                  api: "openai-responses",
                  stopReason: "error",
                  errorCode: "cyber_policy",
                  errorType: "invalid_request",
                  errorMessage: raw,
                }),
              ),
            }
          : {
              error: raw,
              errorObservation: {
                provider: "openai",
                providerErrorCode: "cyber_policy",
                httpStatus: 400,
                rawErrorPreview: raw,
                providerErrorMessagePreview: raw,
              },
            };
      const storedWrite = createDeferred();
      onTestFinished(() => storedWrite.resolve());
      let persistence: Promise<void> | undefined;
      const h = createAgentEventTestHarness({
        lifecycleErrorRetryGraceMs: 0,
        loadGatewaySessionLifecycleSnapshotForEvent: () => {
          const stored = loadSessionEntry(target);
          if (!stored) {
            return { row: null };
          }
          return {
            lifecycleRunId: stored.lifecycleRunId,
            row: {
              key: target.sessionKey,
              kind: "direct",
              sessionId: stored.sessionId,
              updatedAt: stored.updatedAt,
              startedAt: stored.startedAt,
              status: stored.status,
              lastRunError: stored.lastRunError,
            },
          };
        },
        persistGatewaySessionLifecycleEventForEvent: async (params) => {
          await storedWrite.promise;
          expect(params.event.data).toMatchObject(errorData);
          if (!persist) {
            throw new Error("Synthetic session write failure");
          }
          await persistGatewaySessionLifecycleEvent({ ...params, ...target });
        },
        trackTrackedRunTerminalPersistence: (params) => {
          persistence = params.persistence;
        },
      });
      onTestFinished(() => h.handler.dispose());
      h.register(runId, target.sessionKey, runId, { agentId: target.agentId });
      h.sessionEventSubscribers.subscribe("session-observer");
      await h.emit(
        runId,
        "lifecycle",
        { ...event.data, ...errorData },
        {
          ...target,
          seq: 2,
          ts: event.ts,
        },
      );
      expect(h.chat()).toEqual([]);
      const agent = h.agent().map(([, payload]) => payload);
      const expectedAgent = [
        { runId, stream: "lifecycle", data: { phase: "error", startedAt: 1_000, error: summary } },
      ];
      expect.soft(agent).toMatchObject(expectedAgent);
      expect.soft(JSON.stringify(agent)).not.toContain(raw);
      if (source === "lifecycle observation") {
        expect.soft(agent[0]?.data.errorObservation).toEqual({
          provider: "openai",
          providerErrorCode: "cyber_policy",
          httpStatus: 400,
        });
      }
      storedWrite.resolve();
      if (persist) {
        await persistence;
        expect.soft(loadSessionEntry(target)?.lastRunError).toBe(summary);
      } else {
        await expect(persistence).rejects.toThrow("Synthetic session write failure");
      }
      const changed = h.changes().map(([, payload]) => payload);
      const expectedChanged = [
        { runId, phase: "error", lastRunError: summary, session: { lastRunError: summary } },
      ];
      expect.soft(changed).toMatchObject(expectedChanged);
      expect.soft(JSON.stringify(changed)).not.toContain(raw);
      const live = h.chat().map(([, payload]) => payload);
      expect(live).toEqual([
        expect.objectContaining({ runId, state: "error", errorMessage: summary }),
      ]);
      if (!persist) {
        expect(await reports()).toEqual([]);
        return;
      }
      const history = projectChatDisplayMessages(
        await readSessionMessagesAsync(target, { mode: "full", reason: "policy refusal" }),
      );
      expect(history.at(-1)).toMatchObject({
        openclawRunError: { runId, summary, summaryAsTitle: true },
      });
      expect(JSON.stringify([live, history])).not.toContain(raw);
      if (source === "lifecycle observation") {
        expect(await reports()).toEqual([
          expect.objectContaining({
            content: summary,
            details: expect.objectContaining({ error: raw }),
          }),
        ]);
        const legacy = {
          role: "custom",
          customType: "run-failed-before-reply",
          content: summary,
          details: {
            runId,
            error: raw,
            summaryAsTitle: true,
            cause: { provider: "openai" },
            presentation: { title: summary },
          },
        };
        const original = structuredClone(legacy);
        expect(projectChatDisplayMessages([legacy])).toEqual([]);
        const recordedAction = {
          ...legacy,
          details: {
            ...legacy.details,
            presentation: { title: summary, requiresUserAction: true },
          },
        };
        const recordedOriginal = structuredClone(recordedAction);
        expect(projectChatDisplayMessages([recordedAction])[0]).toMatchObject({
          openclawRunError: {
            summary,
            presentation: { requiresUserAction: true },
          },
        });
        expect(legacy).toEqual(original);
        expect(recordedAction).toEqual(recordedOriginal);
      }
    });
  },
);
