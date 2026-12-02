import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE,
  FailoverError,
} from "../../agents/failover/error.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { registerChatAbortController } from "../chat-abort.js";
import * as partial from "./chat-aborted-partial.js";
import { createAbortTestRunState } from "./chat.abort.test-helpers.js";

async function armStoppedRun(sessionsDir: string, completed: Promise<unknown>) {
  const scope = {
    agentId: "main",
    sessionKey: "agent:main:abort-partial",
    sessionId: "abort-session",
    storePath: path.join(sessionsDir, "sessions.json"),
  };
  await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  const cfg = { agents: { entries: { main: {} } } };
  const text = "Unvalidated partial";
  const runId = "rejected-partial";
  const registration = registerChatAbortController({
    target: captureSessionTarget({
      storeScope: scope.storePath,
      sessionKey: scope.sessionKey,
      agentId: scope.agentId,
      incarnation: scope.sessionId,
    }),
    runId,
    ...scope,
    timeoutMs: 30_000,
  });
  const entry = expectDefined(registration.entry, "registered source");
  const warn = vi.fn();
  const broadcast = vi.fn();
  const before = await loadTranscriptEvents(scope);
  partial.armAbortedPartialFallback({
    context: {
      chatRunState: createAbortTestRunState([[runId, { buffer: text }]]),
      trackExecution: trackAsyncWork,
      logGateway: { ...createSubsystemLogger("test/abort-partial"), warn },
      broadcast,
      nodeSendToSession: vi.fn(),
      agentRunSeq: new Map(),
      getRuntimeConfig: () => cfg,
    },
    runId,
    entry,
    producer: { abortSignal: new AbortController().signal, completed },
  });
  registration.controller.abort(createAgentRunDirectAbortError("rpc"));
  return { scope, text, runId, registration, entry, warn, broadcast, before };
}

it.each([
  ["rejected partial", CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE, false, false],
  ["wrapped rejected partial", CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE, true, false],
  ["unrelated format failure", undefined, false, true],
] as const)("honors the settled producer's %s", (_name, code, wrapped, retained) =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const producer = createDeferred<unknown>();
    const run = await armStoppedRun(state.sessionsDir(), producer.promise);
    try {
      const save = run.entry.adapter.abortedPartialSave;
      expect(save).toBeDefined();
      expect(await loadTranscriptEvents(run.scope)).toEqual(run.before);
      const failure = new FailoverError("Producer validation failed", { reason: "format", code });
      producer.resolve(
        wrapped ? new Error("Wrapped producer failure", { cause: failure }) : failure,
      );
      await save;
      const message = expect.objectContaining({
        role: "assistant",
        openclawDisplayContent: [{ type: "text", text: run.text }],
      });
      expect(await loadTranscriptEvents(run.scope)).toEqual(
        retained ? expect.arrayContaining([expect.objectContaining({ message })]) : run.before,
      );
      expect(run.warn).not.toHaveBeenCalled();
    } finally {
      producer.resolve(undefined);
      await run.entry.adapter.abortedPartialSave;
      run.registration.cleanup();
    }
  }),
);

it("reports the partial as unsaved when the producer's completion rejects", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const producer = createDeferred<unknown>();
    const run = await armStoppedRun(state.sessionsDir(), producer.promise);
    try {
      producer.reject(new Error("Producer settlement failed"));
      await expect(run.entry.adapter.abortedPartialSave).resolves.toBe(
        partial.ABORTED_PARTIAL_PERSISTENCE_WARNING,
      );
      expect(run.broadcast).toHaveBeenCalledWith(
        "chat",
        expect.objectContaining({
          runId: run.runId,
          state: "error",
          stopReason: "aborted-partial-persistence-failed",
        }),
        expect.anything(),
      );
      expect(run.warn).toHaveBeenCalledWith(expect.stringContaining("Producer settlement failed"));
      expect(await loadTranscriptEvents(run.scope)).toEqual(run.before);
    } finally {
      run.registration.cleanup();
    }
  }));
