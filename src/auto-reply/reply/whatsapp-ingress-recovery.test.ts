import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCurrentInboundPrompt } from "../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import type { GetReplyOptions } from "../get-reply-options.types.js";
import type { MsgContext } from "../templating.js";
import { prepareReplyRunContext } from "./get-reply-run-context.js";
import { baseParams } from "./get-reply-run.test-support.js";
import { finalizeInboundContext } from "./inbound-context.js";
import { enqueueFollowupRun, scheduleFollowupDrain, type FollowupRun } from "./queue.js";
import { createQueueTestRun } from "./queue.test-helpers.js";
import { capturePendingGroupHistory, consumePendingGroupHistory } from "./queue/ambient-context.js";
import { clearFollowupQueue } from "./queue/state.js";
import { bindQueuedGroupHistory } from "./queue/types.js";

const { loadWhatsAppIngressRecoveryFixture } = await loadBundledPluginFacade<{
  loadWhatsAppIngressRecoveryFixture: () => Promise<{
    requeueWhatsAppQuestion: (
      stateDir: string,
      enqueue: (ctx: MsgContext, opts: GetReplyOptions, restart: boolean) => Promise<void>,
      policy?: {
        initialLimit: number;
        limit: number;
        onlyBob: boolean;
        mapping?: "unchanged" | "removed" | "changed";
      },
      editScenario?: "remapped" | "retry-checkpoint",
    ) => Promise<void>;
  }>;
}>({ pluginId: "whatsapp", artifactBasename: "test-api.js" });
const { requeueWhatsAppQuestion } = await loadWhatsAppIngressRecoveryFixture();
let stateDir: string;
beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-whatsapp-recovery-"));
});
afterEach(async () => {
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
