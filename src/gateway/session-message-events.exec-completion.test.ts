import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, test, vi } from "vitest";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { withinTest } from "../../test/helpers/promise.js";
import {
  addSession,
  appendOutput,
  deleteSession,
  markExited,
} from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import {
  hasExecYieldWake,
  maybeNotifyOnExit,
  prepareExecExitNotification,
} from "../agents/bash-tools.exec-notify.js";
import { withFullRuntimeReplyConfig } from "../auto-reply/reply/get-reply-fast-path.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import { loadTranscriptEventsSync } from "../config/sessions/session-accessor.js";
import { withSessionActorStorage } from "../config/sessions/session-actor-storage-acquisition.js";
import { peekSystemEventEntries } from "../infra/system-events.js";
import * as logger from "../logger.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { removeSessionTestDirectories } from "./session-test-directories.test-support.js";
import { gatewayReplyMock, testState } from "./test-helpers.runtime-state.js";
import {
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  writeSessionStore,
} from "./test-helpers.server.js";

// Socket delivery and reconnect history are owned by session-message-events.test.ts.
installGatewayTestHooks({ scope: "suite" });

test.for(["durable", "incognito"] as const)(
  "commits the %s exec completion once without a connected WebChat reader",
  async (kind, { signal }) => {
    await using cleanup = new AsyncDisposableStack();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-session-message-"));
    cleanup.defer(() => removeSessionTestDirectories([dir]));
    const storePath = path.join(dir, "sessions.json");
    testState.sessionStorePath = storePath;
    const sessionId = "exec-completion";
    const sessionKey =
      kind === "incognito"
        ? "agent:main:dashboard:incognito-exec-completion"
        : "agent:main:dashboard:exec-completion";
    const marker = "EXEC_NOTIFICATION";
    const providerRequests: string[] = [];
    // Keep embedded execution and transcript ownership; only the HTTP response is synthetic.
    const provider = await startOpenAiResponsesModelServer({
      modelId: "exec-completion",
      bindError: "Expected exec completion fixture provider address",
      onRequest: async (request, response) => {
        providerRequests.push(await text(request));
        writeOpenAiResponsesText(response, {
          text: marker,
          messageId: `msg_exec_${providerRequests.length}`,
          responseId: `resp_exec_${providerRequests.length}`,
        });
      },
    });
    cleanup.defer(() => provider.close());
    const harness = await createGatewaySuiteHarness();
    cleanup.defer(() => harness.close());
    const entry = {
      sessionId,
      lifecycleRevision: "exec-completion-generation",
      updatedAt: Date.now(),
      createdVia: "operator" as const,
      delivery: { kind: "internal" as const },
    };
    if (kind === "durable") {
      await writeSessionStore({ entries: { [sessionKey]: entry }, storePath });
    }
    const cfg = createOpenAiResponsesModelConfig({
      baseUrl: provider.baseUrl,
      providerId: "exec-proof",
      modelId: "exec-completion",
      reasoning: false,
      toolProfile: "full",
    });
    cfg.agents = {
      ...cfg.agents,
      entries: { main: {} },
      defaults: { ...cfg.agents?.defaults, workspace: dir },
    };
    cfg.messages = { visibleReplies: "message_tool" };
    cfg.session = { store: storePath };
    await prepareGatewayReplyRuntimeForTest({ force: true, config: cfg });
    cleanup.defer(() => {
      gatewayReplyMock.mockReset();
    });
    gatewayReplyMock.mockImplementation((ctx, options, config) =>
      getReplyFromConfig(ctx, options, withFullRuntimeReplyConfig(config ?? cfg)),
    );
    const warnings = vi.spyOn(logger, "logWarn");
    cleanup.defer(() => {
      warnings.mockRestore();
    });
    if (kind === "incognito") {
      const producer = new AsyncWorkScope();
      const exited = createDeferredCore();
      const command = createProcessSessionFixture({ id: "incognito-exec", backgrounded: true });
      Object.assign(command, {
        agentId: "main",
        sessionKey,
        notifyOnExit: true,
        startedByRunId: "exec-producing-turn",
      });
      addSession(command);
      cleanup.defer(() => deleteSession(command.id));
      appendOutput(command, "stdout", marker);
      let wake: Promise<void> | undefined;
      const assertCurrent = () => producer.signal.throwIfAborted();
      try {
        await producer.track(() =>
          withSessionActorStorage(
            { agentId: "main", sessionKey },
            {
              create: true,
              lifetime: { assertCurrent, assertReadable: assertCurrent },
              authority: { assertCurrent, authorize() {} },
            },
            async ({ actor, authority }) => {
              expect(
                await actor.storage.mutate(
                  {
                    type: "session.entry.create",
                    input: {
                      entry: { ...entry, incognito: true },
                    },
                  },
                  authority,
                ),
              ).toMatchObject({ kind: "committed" });
              await prepareExecExitNotification(command, false, false);
              expect(command.notifySessionTarget?.sessionId).toBe(sessionId);
              // The command inherits this turn's storage and work context; its exit is later.
              wake = exited.promise.then(() => {
                markExited(command, 0, null, "completed");
                return maybeNotifyOnExit(command, "completed", false);
              });
            },
          ),
        );
        expect(wake).toBeDefined();
        await producer.drain();
      } finally {
        exited.resolve();
        await wake;
      }
      await expect
        .poll(() => hasExecYieldWake({ agentId: "main", sessionKey }), { timeout: 15_000 })
        .toBe(false);
    } else {
      const expectedTarget = await captureSessionEventTargetForHost("main", sessionKey);
      const receipt = enqueueSessionEventForHost(
        `Exec completed (webchat-proof, code 0) :: ${marker}`,
        {
          agentId: "main",
          sessionKey,
          source: "exec",
          expectedTarget,
          abortSignal: signal,
        },
      );
      cleanup.defer(async () => {
        receipt.cancel();
        await Promise.allSettled([receipt.settled]);
      });
      await expect(receipt.accepted).resolves.toEqual({ ok: true });
      expect(await withinTest(receipt.settled, signal)).toMatchObject({
        status: "completed",
        executionStarted: true,
      });
    }
    expect(peekSystemEventEntries(sessionKey)).toEqual([]);
    expect(
      providerRequests.filter((request) => request.includes(marker)),
      JSON.stringify(warnings.mock.calls),
    ).toHaveLength(1);
    const transcriptScope = { agentId: "main", sessionId, sessionKey, storePath };
    const readTranscript = () => loadTranscriptEventsSync(transcriptScope);
    const assertCurrent = () => signal.throwIfAborted();
    const events =
      kind === "incognito"
        ? await withSessionActorStorage(
            transcriptScope,
            {
              lifetime: { assertCurrent, assertReadable: assertCurrent },
              authority: { assertCurrent, authorize() {} },
            },
            ({ actor, authority }) =>
              actor.storage.read(
                { type: "session.history.recent-active-events", input: { maxEvents: 20 } },
                authority,
              ),
          )
        : readTranscript();
    const completions = events?.filter(
      (event) =>
        isRecord(event) &&
        isRecord(event.message) &&
        event.message.role === "assistant" &&
        JSON.stringify(event.message).includes(marker),
    );
    expect(completions).toHaveLength(1);
    expect(completions?.[0]).toMatchObject({
      message: {
        role: "assistant",
        content: [{ type: "text", text: marker }],
      },
    });
  },
);
