import { expect, it } from "vitest";
import { splitExtraSystemPrompt } from "../../agents/internal-runtime-context.js";
import type { runReplyAgent } from "./agent-runner-run.js";
import type { runPreparedReply } from "./get-reply-run.js";
import {
  createPreparedReplyTurn as turn,
  createProviderSurface,
} from "./get-reply-run.test-support.js";

export function registerExecContextCase({
  runPrepared,
  requireRunReplyAgentCall,
}: {
  runPrepared: (
    overrides?: Partial<Parameters<typeof runPreparedReply>[0]>,
  ) => ReturnType<typeof runPreparedReply>;
  requireRunReplyAgentCall: (index?: number) => Parameters<typeof runReplyAgent>[0];
}): void {
  it("carries exec state with the current turn and keeps the persistent prompt stable", async () => {
    const directTurn = turn("hello", {
      ...createProviderSurface("discord"),
      ChatType: "direct",
      GroupSystemPrompt: "Persistent policy.",
    });
    await runPrepared({
      ...directTurn,
      execOverrides: { host: "gateway", security: "full", ask: "always", node: "worker-1" },
      resolvedElevatedLevel: "on",
      elevatedEnabled: true,
      elevatedAllowed: true,
    });
    await runPrepared({ ...directTurn, resolvedElevatedLevel: "off" });

    const execRun = requireRunReplyAgentCall(0).followupRun.run;
    const plainRun = requireRunReplyAgentCall(1).followupRun.run;
    const execPrompt = splitExtraSystemPrompt(execRun);
    const hint = [
      "## Current Exec Session State",
      "Current session exec defaults: host=gateway security=full ask=always node=worker-1.",
      "Current elevated level: on.",
      "If the user asks to run a command, use the current exec state above. Do not assume a prior denial still applies after `/exec` or `/elevated` changed.",
    ].join("\n");
    expect(execPrompt.turn).toBe(hint);
    expect(execPrompt.persistent).toBe("Persistent policy.");
    expect(splitExtraSystemPrompt(plainRun)).toEqual({
      persistent: "Persistent policy.",
      turn: undefined,
    });
    expect(execRun.cliSessionBindingFacts?.extraSystemPromptStatic).toBe(
      `Persistent policy.\n\n${hint}`,
    );
  });
}
