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
    ) => Promise<void>;
    runWhatsAppIngressRecoveryScenario: (
      options: {
        stateDir: string;
        initialLimit: number;
        limit: number;
        onlyBob: boolean;
        withEdit: boolean;
      },
      buildPrompt: (context: MsgContext, options: GetReplyOptions) => Promise<string>,
    ) => Promise<Array<{ id?: string; prompt: string }>>;
  }>;
}>({ pluginId: "whatsapp", artifactBasename: "test-api.js" });
const { runWhatsAppIngressRecoveryScenario, requeueWhatsAppQuestion } =
  await loadWhatsAppIngressRecoveryFixture();
let stateDir: string;
beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-whatsapp-recovery-"));
});
afterEach(async () => {
  await cleanupSessionStateForTest({ stateDir });
  await fs.rm(stateDir, { recursive: true, force: true });
});

describe("WhatsApp ingress recovery into model input", () => {
  it("uses only the original sender's correction while a recovered question is queued again", async () => {
    let queued: FollowupRun | undefined;
    let key = "";
    try {
      await requeueWhatsAppQuestion(stateDir, async (ctx, opts, restart) => {
        const context = finalizeInboundContext(ctx);
        const prepared = await prepareReplyRunContext(
          baseParams({ ctx: context, sessionCtx: context, isNewSession: false, opts }),
        );
        if (prepared.kind !== "ready") {
          throw new Error("Expected prepared reply context");
        }
        const envelope = prepared.buildPromptBodies({ prefixedBody: prepared.prefixedBodyBase });
        expect(envelope.currentInboundContext?.text).toContain("The delivery is Thursday.");
        key = ctx.SessionKey!;
        const run = createQueueTestRun(
          {
            prompt: envelope.prefixedCommandBody,
            currentInboundContext: envelope.currentInboundContext,
          },
          { sessionKey: key },
        );
        bindQueuedGroupHistory(run, envelope.pendingGroupHistory);
        if (!restart) {
          capturePendingGroupHistory(run);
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
      });
      const prompts: string[] = [];
      scheduleFollowupDrain(key, async (run) => {
        consumePendingGroupHistory(run);
        prompts.push(
          buildCurrentInboundPrompt({ context: run.currentInboundContext, prompt: run.prompt }),
        );
      });
      await queued!.controllerInput!.settlement.promise;
      expect(prompts).toEqual([expect.stringContaining("The delivery is Friday.")]);
      expect(prompts[0]).toContain("Which day @123?");
      expect(prompts[0]).not.toMatch(/Thursday|Saturday/);
    } finally {
      clearFollowupQueue(key, "reset");
    }
  });

  it.each([
    ["unchanged policy", 20, 20, false, false],
    ["tightened policy", 20, 20, true, false],
    ["zero limit", 20, 0, false, false],
    ["lower limit and folded edit", 20, 1, false, true],
    ["originally zero limit", 0, 20, false, false],
  ] as const)(
    "assembles original recovered turns with %s and crossed timestamps",
    async (_name, initialLimit, limit, onlyBob, withEdit) => {
      const restored = await runWhatsAppIngressRecoveryScenario(
        { stateDir, initialLimit, limit, onlyBob, withEdit },
        async (ctx, opts) => {
          const context = finalizeInboundContext(ctx);
          const prepared = await prepareReplyRunContext(
            baseParams({ ctx: context, sessionCtx: context, isNewSession: false, opts }),
          );
          if (prepared.kind !== "ready") {
            throw new Error("Expected prepared reply context");
          }
          const envelope = prepared.buildPromptBodies({ prefixedBody: prepared.prefixedBodyBase });
          const run = createQueueTestRun({ prompt: envelope.prefixedCommandBody });
          bindQueuedGroupHistory(run, envelope.pendingGroupHistory);
          capturePendingGroupHistory(run);
          return buildCurrentInboundPrompt({
            context: envelope.currentInboundContext,
            prompt: envelope.prefixedCommandBody,
          });
        },
      );
      expect(restored.map(({ id }) => id)).toEqual(["first", "second"]);
      const firstPrompt = restored[0]!.prompt;
      expect(firstPrompt).toContain(withEdit ? "corrected first-part\nfirst" : "first-part\nfirst");
      expect(firstPrompt).toContain("Delivery offer");
      expect(firstPrompt).toContain("Book Thursday");
      expect(firstPrompt.match(/The delivery is Thursday\./g) ?? []).toHaveLength(
        initialLimit > 0 && !onlyBob && limit > 1 ? 1 : 0,
      );
      expect(firstPrompt.match(/Bring the receipt\./g) ?? []).toHaveLength(
        initialLimit > 0 && limit > 0 ? 1 : 0,
      );
      expect(restored[1]!.prompt).toContain("second");
      expect(restored[1]!.prompt).not.toMatch(
        /first-part|Delivery offer|Book Thursday|The delivery is Thursday|Bring the receipt/,
      );
    },
  );
});
