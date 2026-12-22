import { expect, it } from "vitest";
import { buildCurrentInboundPrompt } from "../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import type { GetReplyOptions } from "../get-reply-options.types.js";
import type { MsgContext } from "../templating.js";
import type { DispatchFromConfigResult } from "./dispatch-from-config.js";
import { buildInboundUserContext } from "./inbound-meta.js";
import { enqueueFollowupRun } from "./queue.js";
import { createQueueTestRun } from "./queue.test-helpers.js";
import { clearFollowupQueue } from "./queue/state.js";
import { bindQueuedGroupHistory } from "./queue/types.js";

const { loadWhatsAppIngressRecoveryFixture } = await loadBundledPluginFacade<{
  loadWhatsAppIngressRecoveryFixture: () => Promise<{
    runWhatsAppInbox: (
      stateDir: string,
      restart: boolean,
      scenario: "batch" | "blocked" | "restricted",
      dispatch: (params: {
        ctx: MsgContext;
        replyOptions?: GetReplyOptions;
      }) => Promise<DispatchFromConfigResult>,
    ) => Promise<void>;
  }>;
}>({ pluginId: "whatsapp", artifactBasename: "test-api.js" });
const { runWhatsAppInbox } = await loadWhatsAppIngressRecoveryFixture();

it.each(["batch", "blocked", "restricted"] as const)(
  "restores queued WhatsApp context across shutdown (%s)",
  async (scenario) => {
    await withOpenClawTestState({ label: "whatsapp-recovery" }, async ({ stateDir }) => {
      const turns: string[] = [];
      const prompts: string[] = [];
      for (const restart of [false, true]) {
        let key = "";
        try {
          await runWhatsAppInbox(stateDir, restart, scenario, async ({ ctx, replyOptions }) => {
            key = ctx.SessionKey!;
            const { text, pendingGroupHistory } = buildInboundUserContext(
              ctx,
              undefined,
              undefined,
              replyOptions?.pendingGroupHistory,
            );
            const prompt = ctx.RawBody!;
            if (!restart) {
              const run = createQueueTestRun(
                { prompt, currentInboundContext: { text } },
                { sessionKey: key },
              );
              bindQueuedGroupHistory(run, pendingGroupHistory);
              const settings = { mode: "followup", cap: 2, debounceMs: 0 } as const;
              expect(enqueueFollowupRun(key, run, settings, "none", undefined, false)).toBe(true);
              replyOptions!.turnAdoptionLifecycle!.onDeferred!();
            } else {
              turns.push(prompt);
              prompts.push(buildCurrentInboundPrompt({ context: { text }, prompt }));
              await replyOptions?.turnAdoptionLifecycle?.onAdopted();
            }
            return {
              beforeAgentRunBlocked: restart && scenario === "blocked" && ctx.MessageSid === "ask",
              queuedFinal: false,
              counts: { final: 0, block: 0, tool: 0 },
            };
          });
        } finally {
          clearFollowupQueue(key, "restart");
        }
      }
      const blocked = scenario === "blocked";
      expect(turns).toEqual([
        scenario === "batch" ? "Which\nday\nPickup @123?" : "Pickup @123?",
        ...(blocked ? ["Remind me @123?"] : []),
        "Anything else @123?",
      ]);
      const answer = prompts[blocked ? 1 : 0]!;
      expect(answer).toContain("Dock 7");
      expect(answer.match(/Friday/g) ?? []).toHaveLength(scenario === "restricted" ? 0 : 1);
      expect(answer).not.toMatch(/Thursday|Saturday/);
      expect(prompts.at(-1)).not.toMatch(/Dock 7|Friday/);
    });
  },
);
