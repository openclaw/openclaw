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

const recoveryScenarios = [
  "batch",
  "blocked",
  "restricted",
  "quote",
  "quote-middle",
  "quote-middle-edited",
] as const;

const { loadWhatsAppIngressRecoveryFixture } = await loadBundledPluginFacade<{
  loadWhatsAppIngressRecoveryFixture: () => Promise<{
    runWhatsAppInbox: (
      stateDir: string,
      restart: boolean,
      scenario: (typeof recoveryScenarios)[number],
      dispatch: (params: {
        ctx: MsgContext;
        replyOptions?: GetReplyOptions;
      }) => Promise<DispatchFromConfigResult>,
    ) => Promise<void>;
  }>;
}>({ pluginId: "whatsapp", artifactBasename: "test-api.js" });
const { runWhatsAppInbox } = await loadWhatsAppIngressRecoveryFixture();

it.each(recoveryScenarios)(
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
      const day = scenario === "quote-middle" ? "Thursday" : "Friday";
      expect(answer).not.toContain(scenario === "quote-middle" ? "Friday" : "Thursday");
      expect(answer).not.toContain("Saturday");
      if (!scenario.startsWith("quote-middle")) {
        expect(answer.match(/Friday/g) ?? []).toHaveLength(
          scenario === "restricted" ? 0 : scenario === "quote" ? 2 : 1,
        );
      }
      if (scenario.startsWith("quote")) {
        expect(answer).toContain('"message_id":"note"');
        expect(answer).toContain(`"body":"${day}"`);
        if (scenario.startsWith("quote-middle")) {
          expect(answer).toContain("Left sibling");
          expect(answer).toContain("Right sibling");
        } else {
          expect(answer).toContain("Keep this sibling");
        }
      }
      expect(prompts.at(-1)).not.toMatch(/Dock 7|Friday/);
    });
  },
);
