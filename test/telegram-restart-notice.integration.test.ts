import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { loadTelegramDispatchHttpFixture } from "../extensions/telegram/test-api.js";
import { createAgentRunRestartAbortError } from "../src/agents/run-termination.js";
import { replaceSessionEntrySync } from "../src/config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../src/config/sessions/session-entry-read-runtime.js";
import { readSessionTranscriptStartAsync } from "../src/config/sessions/session-transcript-watermark.js";
import { decideChannelOwnerPrincipal } from "../src/gateway/operator-admission.js";
import { captureChannelOperatorRunAuthority } from "../src/gateway/operator-run-authority.js";
import { captureQueuedOperatorRecoverySource } from "../src/gateway/operator-run-recovery-source.js";
import { prepareGatewayRunShutdown } from "../src/gateway/server-run-shutdown.js";
import { persistRunningSessionsForRestart } from "../src/gateway/session-restart-resume.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../src/infra/agent-run-registry.js";
import { readLatestAssistantTextByIdentity } from "../src/plugin-sdk/session-transcript-runtime.js";
import { withSessionTurn } from "../src/sessions/session-controller.admission.js";

const { createTelegramDispatchHttpFixture } = await loadTelegramDispatchHttpFixture();
const http = createTelegramDispatchHttpFixture();
const restartNotice = "Restarting. I'll finish this reply when I'm back.";
const failureNotice = "I couldn't deliver my reply. Please ask again.";

it.each([
  { saved: "this run", restart: true, mode: "off", notice: restartNotice },
  { saved: "this run", restart: true, mode: "progress", notice: restartNotice },
  { saved: "before final", restart: true, mode: "off", notice: restartNotice },
  { saved: "silent before final", restart: true, mode: "off", notice: undefined },
  { saved: "nothing", restart: true, mode: "off", notice: failureNotice },
  { saved: "nothing", restart: false, mode: "off", notice: failureNotice },
  { saved: "missing source", restart: true, mode: "off", notice: failureNotice },
  { saved: "another run", restart: true, mode: "off", notice: failureNotice },
  { saved: "this run", restart: false, mode: "off", notice: failureNotice },
] as const)(
  "settles Telegram once with $saved saved (restart: $restart, $mode)",
  async ({ saved, restart, mode, notice }) => {
    const context = http.createContext();
    const target = {
      agentId: context.route.agentId,
      sessionKey: context.route.sessionKey,
      sessionId: "telegram-interrupted",
      storePath: context.turn.storePath,
    };
    const runId = "telegram-interrupted-run";
    const savedRun = saved === "another run" ? "unrelated-run" : runId;
    replaceSessionEntrySync(target, {
      sessionId: target.sessionId,
      updatedAt: Date.now(),
      lifecycleRunId: savedRun,
    });
    const transcriptStart = await readSessionTranscriptStartAsync(target);
    const answer = "Answer that Telegram did not accept";
    http.respondToCall = (call) =>
      call.fields.text === answer
        ? { error_code: 400, description: "Bad Request: test delivery rejected" }
        : undefined;
    await http.dispatchProgressTurn(async () => {}, {
      context,
      cfg:
        saved === "missing source" || saved === "nothing"
          ? undefined
          : { commands: { ownerAllowFrom: ["telegram:123"] } },
      mode,
      toolProgress: true,
      allowErrors: true,
      suppressFailureFallback: true,
      telegramCfg: saved === "silent before final" ? { errorPolicy: "silent" } : undefined,
      producer: async ({ cfg, replyOptions, dispatcher }) => {
        const beforeFinal = saved === "before final" || saved === "silent before final";
        await replyOptions?.onPreparedAgentRunStart?.({ runId, transcriptStart });
        if (mode === "progress") {
          await http.emitToolStart(replyOptions, {
            name: "read",
            toolCallId: "reading",
            phase: "start",
          });
          await http.waitForBotApiCall((call) => call.method === "sendMessage");
        }
        if (saved !== "nothing") {
          const save = async () => {
            const claim = claimAgentRunContext(
              savedRun,
              {
                ...target,
                onRestartResumeSaved: beforeFinal ? replyOptions?.onRestartResumeSaved : undefined,
              },
              { trackOwner: true, ownsContext: true },
            );
            try {
              if (beforeFinal) {
                const shutdown = await prepareGatewayRunShutdown({
                  resolveGatewayContext: () => undefined,
                  warnings: [],
                  persistRunningSessionsForRestart: (signal, collectNotice) =>
                    persistRunningSessionsForRestart({ cfg, signal, collectNotice }),
                  // Once the old channel is retired even a perfectly worded late send cannot land.
                  cancelReceivedWork: () => {
                    http.respondToCall = () => ({
                      error_code: 400,
                      description: "test transport closed",
                    });
                  },
                });
                await shutdown.released;
              } else {
                await persistRunningSessionsForRestart({ cfg });
              }
            } finally {
              releaseAgentRunContext(savedRun, claim);
            }
          };
          if (saved === "missing source") {
            await save();
          } else {
            const principal = expectDefined(
              decideChannelOwnerPrincipal(cfg, {
                channelId: "telegram",
                accountId: "default",
                senderId: "123",
              }),
              "configured Telegram owner",
            );
            const authority = captureChannelOperatorRunAuthority({
              ...principal,
              getRuntimeConfig: () => cfg,
            });
            const source = captureQueuedOperatorRecoverySource(authority);
            expect(source).toEqual({
              kind: "channel-owner",
              sender: { channelId: "telegram", accountId: "default", senderId: "123" },
            });
            await withSessionTurn(target, async (operation) => {
              const active = expectDefined(operation, "interrupted Telegram operation");
              await active.bindToolAuthoritySnapshotAsync({
                personalToolOwner: { operatorAuthority: authority },
                fingerprint: () => "telegram-restart-policy",
                fingerprintAsync: async () => "telegram-restart-policy",
                project: () => "telegram-restart-policy",
                projectAsync: async () => "telegram-restart-policy",
              });
              const backend = { kind: "embedded" as const, runId: savedRun, cancel() {} };
              active.attachBackend(backend);
              try {
                await save();
                expect(
                  (await readSessionEntryReadOnlyInWorker(target))?.resumeAfterRestart,
                ).toMatchObject({ sourceRunId: savedRun, operatorSource: source });
              } finally {
                active.detachBackend(backend);
              }
            });
          }
        }
        if (beforeFinal) {
          throw createAgentRunRestartAbortError();
        }
        // A shutdown can interrupt the producer while a rejected final settles.
        const queuedFinal = dispatcher.sendFinalReply({ text: answer });
        await dispatcher.waitForIdle();
        if (restart) {
          throw createAgentRunRestartAbortError();
        }
        return { queuedFinal, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(http.texts()).toEqual(notice ? [notice] : []);
    expect(http.acceptedFor("sendMessage")).toHaveLength(notice ? 1 : 0);
    if (notice === restartNotice) {
      expect((await readLatestAssistantTextByIdentity(target))?.text).not.toBe(restartNotice);
    }
  },
);
