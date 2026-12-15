import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCurrentInboundPrompt } from "../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import {
  setRuntimeConfigSnapshot,
  clearRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { diagnosticLogger } from "../../logging/diagnostic-runtime.js";
import { createReplyOperation, type ReplyOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import * as stateWorker from "../../state/openclaw-state-worker-store.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import type { GetReplyOptions } from "../get-reply-options.types.js";
import type { MsgContext } from "../templating.js";
import {
  dispatchLowLevelChannelReplyFromConfig,
  type DispatchFromConfigResult,
} from "./dispatch-from-config.js";
import { prepareReplyRunContext } from "./get-reply-run-context.js";
import { baseParams } from "./get-reply-run.test-support.js";
import { finalizeInboundContext } from "./inbound-context.js";
import { claimInboundDedupe, resetInboundDedupe } from "./inbound-dedupe.js";
import { enqueueFollowupRun, scheduleFollowupDrain, type FollowupRun } from "./queue.js";
import { createQueueTestRun } from "./queue.test-helpers.js";
import { capturePendingGroupHistory, consumePendingGroupHistory } from "./queue/ambient-context.js";
import { admitFollowupRunLifecycle } from "./queue/lifecycle.js";
import { clearFollowupQueue } from "./queue/state.js";
import { bindQueuedGroupHistory } from "./queue/types.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import {
  recordReplyFollowupAdmission,
  resolveReplyOperationRunState,
} from "./reply-operation-run-state.js";
import { bindReplySourceToFollowup } from "./reply-source-binding.js";

const { loadWhatsAppIngressRecoveryFixture } = await loadBundledPluginFacade<{
  loadWhatsAppIngressRecoveryFixture: () => Promise<{
    requeueWhatsAppQuestion: (
      stateDir: string,
      enqueue: (
        ctx: MsgContext,
        opts: GetReplyOptions,
        restart: boolean,
        cfg: OpenClawConfig,
      ) => Promise<void | DispatchFromConfigResult>,
      policy?: {
        initialLimit: number;
        limit: number;
        onlyBob: boolean;
        blockRecovered?: boolean;
        mapping?: "unchanged" | "removed" | "changed";
      },
      editScenario?: "remapped" | "retry-checkpoint",
      checkpoint?: {
        batched: boolean;
        failed: Promise<void>;
        recapture: () => void;
        stopQueued: () => Promise<void>;
        waitRecovered: () => Promise<void>;
      },
    ) => Promise<void>;
  }>;
}>({ pluginId: "whatsapp", artifactBasename: "test-api.js" });
const { requeueWhatsAppQuestion } = await loadWhatsAppIngressRecoveryFixture();
let stateDir: string;
beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-whatsapp-recovery-"));
});
afterEach(async () => {
  vi.useRealTimers();
  await cleanupSessionStateForTest({ stateDir });
  await fs.rm(stateDir, { recursive: true, force: true });
});

async function prepareRun(ctx: MsgContext, opts: GetReplyOptions) {
  const context = finalizeInboundContext(ctx);
  const prepared = await prepareReplyRunContext(
    baseParams({ ctx: context, sessionCtx: context, isNewSession: false, opts }),
  );
  if (prepared.kind !== "ready") {
    throw new Error("Expected prepared reply context");
  }
  const envelope = prepared.buildPromptBodies({ prefixedBody: prepared.prefixedBodyBase });
  const run = createQueueTestRun(
    {
      prompt: envelope.prefixedCommandBody,
      currentInboundContext: envelope.currentInboundContext,
    },
    { sessionKey: ctx.SessionKey },
  );
  bindQueuedGroupHistory(run, envelope.pendingGroupHistory);
  return run;
}

function promptFor(run: FollowupRun) {
  return buildCurrentInboundPrompt({ context: run.currentInboundContext, prompt: run.prompt });
}

describe("WhatsApp ingress recovery into model input", () => {
  it.each(["member recapture", "single capture"] as const)(
    "persists a queued checkpoint across shutdown after %s fails once",
    async (mode) => {
      await withOpenClawTestState({ label: "whatsapp-checkpoint-write" }, async (state) => {
        const failed = Promise.withResolvers<void>();
        const failure = new Error("transient native checkpoint failure");
        let injected = false;
        const ownerCoherence: unknown[] = [];
        const committedLinks = new Map<string, unknown>();
        using _ = sqliteWorkerOwnerProbe.command(stateWorker, async (command, options, scope) => {
          const encoded =
            command.type === "channelIngress.refresh" &&
            command.input &&
            typeof command.input === "object" &&
            "metadataJson" in command.input &&
            typeof command.input.metadataJson === "string"
              ? command.input.metadataJson
              : undefined;
          const metadata: unknown = encoded ? JSON.parse(encoded) : undefined;
          const checkpoint =
            metadata !== null && typeof metadata === "object" ? metadata : undefined;
          if (!injected && checkpoint) {
            const member = !("groupHistory" in checkpoint);
            if (mode === "single capture" || member) {
              injected = true;
              failed.resolve();
              throw failure;
            }
          }
          const result = await scope.execute(command, options);
          if (
            mode === "member recapture" &&
            result === true &&
            checkpoint &&
            "groupHistoryIngressIds" in checkpoint &&
            Array.isArray(checkpoint.groupHistoryIngressIds)
          ) {
            const ids = checkpoint.groupHistoryIngressIds;
            if ("groupHistory" in checkpoint) {
              ownerCoherence.push(
                ids.slice(0, -1).every((id) => committedLinks.get(id) === ids.at(-1)),
              );
            } else if (
              command.input &&
              typeof command.input === "object" &&
              "id" in command.input
            ) {
              committedLinks.set(command.input.id, ids.at(-1));
            }
          }
          return result;
        });
        const warnings = vi.spyOn(diagnosticLogger, "warn");
        const runs: FollowupRun[] = [];
        const recovered: Array<{
          id: string | undefined;
          body: string | undefined;
          prompt: string;
        }> = [];
        let recaptured: Promise<unknown> | undefined;
        let key = "";
        let busy: ReplyOperation | undefined;
        const sessionId = "checkpoint-session";
        const dispatcher = createReplyDispatcher({ deliver: async () => {} });
        resetInboundDedupe();
        try {
          await requeueWhatsAppQuestion(
            state.stateDir,
            async (ctx, opts, restart, channelConfig) => {
              key = ctx.SessionKey!;
              const cfg: OpenClawConfig = {
                ...channelConfig,
                agents: {
                  ownership: "explicit",
                  entries: { main: {} },
                  defaults: { workspace: state.workspaceDir },
                },
                plugins: { enabled: false },
                messages: { queue: { mode: "followup" } },
              };
              setRuntimeConfigSnapshot(cfg);
              if (!restart) {
                await replaceSessionEntry(
                  { agentId: "main", sessionKey: key },
                  { sessionId, updatedAt: Date.now() },
                );
              }
              busy = createReplyOperation({
                sessionKey: key,
                sessionId,
                target: captureSessionTarget({
                  sessionKey: key,
                  storeScope: resolveSessionStorePathCore(cfg.session?.store, { agentId: "main" }),
                  agentId: "main",
                  incarnation: sessionId,
                }),
                resetTriggered: false,
              });
              busy.setPhase("running");
              const result = await dispatchLowLevelChannelReplyFromConfig({
                ctx: finalizeInboundContext(ctx),
                cfg,
                dispatcher,
                replyOptions: opts,
                replyResolver: async (input, options) => {
                  const run = await prepareRun(input, options ?? {});
                  Object.assign(run, {
                    messageId: input.MessageSid,
                    turnAdoptionLifecycle: options?.turnAdoptionLifecycle,
                    originatingChannel: "whatsapp",
                    originatingTo: input.To,
                    originatingChatId: input.From,
                    originatingChatType: "group",
                  });
                  Object.assign(run.run, {
                    agentId: "main",
                    sessionId,
                    sessionKey: key,
                    config: cfg,
                    workspaceDir: state.workspaceDir,
                  });
                  bindReplySourceToFollowup(options, run);
                  runs.push(run);
                  expect(
                    enqueueFollowupRun(
                      key,
                      run,
                      { mode: "followup", cap: 5, debounceMs: 0 },
                      "none",
                      undefined,
                      false,
                    ),
                  ).toBe(true);
                  recordReplyFollowupAdmission(resolveReplyOperationRunState(options), {
                    explicitFollowup: true,
                    requesterMismatch: false,
                    unavailableSteer: false,
                    followupRun: run,
                  });
                  if (restart) {
                    scheduleFollowupDrain(key, async (queued) => {
                      await admitFollowupRunLifecycle(queued);
                      queued.currentInboundContext = consumePendingGroupHistory(queued);
                      recovered.push({
                        id: input.MessageSid,
                        body: input.RawBody,
                        prompt: promptFor(queued),
                      });
                      expect(claimInboundDedupe(input).status).toBe("duplicate");
                    });
                  }
                  return undefined;
                },
              });
              if (restart) {
                busy.complete();
              }
              return result;
            },
            undefined,
            undefined,
            {
              batched: mode === "member recapture",
              failed: failed.promise,
              recapture: () => {
                recaptured = Promise.resolve(capturePendingGroupHistory(runs[0]!));
                void recaptured.catch(() => {});
              },
              stopQueued: async () => {
                for (const run of runs) {
                  expect(run.controllerInput).toBeDefined();
                  expect(run.controllerInput!.custody.adopted).not.toBe(true);
                  clearFollowupQueue(key, "restart", run.controllerInput?.mailbox);
                }
                await Promise.allSettled([
                  ...runs.flatMap((run) =>
                    run.controllerInput ? [run.controllerInput.settlement.promise] : [],
                  ),
                  ...(recaptured ? [recaptured] : []),
                ]);
                busy?.complete();
                resetInboundDedupe();
              },
              waitRecovered: async () => {
                await vi.advanceTimersByTimeAsync(0);
                await runs.at(-1)!.controllerInput!.settlement.promise;
              },
            },
          );
          expect(injected).toBe(true);
          expect(recovered).toEqual([
            {
              id: "ask",
              body: mode === "member recapture" ? "Which day\n@123?" : "Which day @123?",
              prompt: expect.stringContaining("The delivery is Thursday."),
            },
          ]);
          expect(
            warnings.mock.calls.some(
              ([line]) => line.includes("checkpoint") || line.includes("group history"),
            ),
          ).toBe(true);
          if (mode === "member recapture") {
            expect(ownerCoherence.length).toBeGreaterThan(0);
            expect(ownerCoherence.every((value) => value === true)).toBe(true);
          }
        } finally {
          busy?.complete();
          for (const run of runs) {
            clearFollowupQueue(key, "reset", run.controllerInput?.mailbox);
          }
          if (vi.isFakeTimers()) {
            await vi.advanceTimersByTimeAsync(1_000);
          }
          await Promise.allSettled(
            runs.flatMap((run) =>
              run.controllerInput ? [run.controllerInput.settlement.promise] : [],
            ),
          );
          dispatcher.markComplete();
          await dispatcher.waitForIdle();
          warnings.mockRestore();
          resetInboundDedupe();
          clearRuntimeConfigSnapshot();
          vi.useRealTimers();
        }
      });
    },
  );

  it.each([undefined, "remapped", "retry-checkpoint"] as const)(
    "uses the current original sender's correction after recovery (%s)",
    async (editScenario) => {
      let queued: FollowupRun | undefined;
      let key = "";
      try {
        await requeueWhatsAppQuestion(
          stateDir,
          async (ctx, opts, restart) => {
            const run = await prepareRun(ctx, opts);
            expect(run.currentInboundContext?.text).toContain("The delivery is Thursday.");
            key = ctx.SessionKey!;
            if (!restart) {
              await capturePendingGroupHistory(run);
              return;
            }
            expect(
              enqueueFollowupRun(
                key,
                run,
                { mode: "followup", cap: 2, debounceMs: 0 },
                "none",
                undefined,
                false,
              ),
            ).toBe(true);
            queued = run;
          },
          undefined,
          editScenario,
        );
        const prompts: string[] = [];
        scheduleFollowupDrain(key, async (run) => {
          run.currentInboundContext = consumePendingGroupHistory(run);
          prompts.push(promptFor(run));
        });
        await queued!.controllerInput!.settlement.promise;
        expect(prompts).toEqual([expect.stringContaining("The delivery is Friday.")]);
        expect(prompts[0]).toContain("Which day @123?");
        expect(prompts[0]).toContain("Dock 7");
        expect(prompts[0]).toContain("Manifest updated.");
        expect(prompts[0]).toContain("…[omitted]…");
        expect(prompts[0]).toContain("Use gate B.");
        expect(prompts[0]).toContain("Bring the receipt.");
        expect(prompts[0]).not.toMatch(/Thursday|Saturday|Dock 6|omitted-middle|omitted-route/);
      } finally {
        clearFollowupQueue(key, "reset");
      }
    },
  );

  it("keeps unread history once after before_agent_run blocks a recovered question", async () => {
    const prompts: string[] = [];
    await requeueWhatsAppQuestion(
      stateDir,
      async (ctx, opts, restart) => {
        const run = await prepareRun(ctx, opts);
        if (!restart) {
          return capturePendingGroupHistory(run);
        }
        prompts.push(promptFor(run));
        return {
          beforeAgentRunBlocked: ctx.MessageSid === "ask",
          queuedFinal: true,
          counts: { tool: 0, block: 0, final: 1 },
        };
      },
      { initialLimit: 20, limit: 20, onlyBob: false, blockRecovered: true },
    );
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain("The delivery is Thursday.");
    expect(prompts[1]).toContain("Remind me @123?");
    expect(prompts[1]?.match(/The delivery is Thursday\./g) ?? []).toHaveLength(1);
    expect(prompts[1]).not.toContain("Which day");
    expect(prompts[2]).not.toContain("Thursday");
  });

  it.each([
    ["tightened sender policy", 20, 20, true, undefined],
    ["zero recovery limit", 20, 0, false, undefined],
    ["lower recovery limit", 20, 1, false, undefined],
    ["zero admission limit", 0, 20, false, undefined],
    ["unchanged LID mapping", 20, 20, false, "unchanged"],
    ["removed LID mapping", 20, 20, false, "removed"],
    ["changed LID mapping", 20, 20, false, "changed"],
  ] as const)(
    "applies the %s to the recovered prompt",
    async (_, initialLimit, limit, onlyBob, mapping) => {
      let recovered = "";
      await requeueWhatsAppQuestion(
        stateDir,
        async (ctx, opts, restart) => {
          const run = await prepareRun(ctx, opts);
          if (restart) {
            recovered = promptFor(run);
          } else {
            if (mapping) {
              expect(promptFor(run)).toContain("The delivery is Thursday.");
            }
            await capturePendingGroupHistory(run);
          }
        },
        { initialLimit, limit, onlyBob, mapping },
      );
      expect(recovered).toContain("Which day @123?");
      expect(recovered.includes("The delivery is Thursday.")).toBe(mapping === "unchanged");
      expect(recovered.match(/Bring the receipt\./g) ?? []).toHaveLength(
        !mapping && initialLimit && limit ? 1 : 0,
      );
    },
  );
});
