import { expect, it, vi } from "vitest";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import type { OpenClawConfig } from "../../config/config.js";
import { recordAgentDatabaseAdmissions } from "../../state/agent-database-admission.js";
import {
  createDispatcher,
  runtimePluginMocks,
} from "./dispatch-from-config.shared.test-harness.js";
import { dispatchReplyFromConfig } from "./dispatch-from-config.test-support.js";
import { buildTestCtx } from "./test-ctx.js";

export function registerAgentRefusalCases() {
  it.each([false, true, "restart"] as const)(
    "reports agent refusal before runtime loading (aborted: %s)",
    async (aborted) => {
      const refusal = {
        agentId: "cleaner",
        paths: ["/synthetic/agents/cleaner/openclaw-agent.cleaner.sqlite"],
        embeddedOwnerId: "main",
        code: "agent-database-ownership-mismatch" as const,
        reason: "Refused agent cleaner: its database belongs to main.",
        repairHint: "Keep the main copy and quarantine the divergent cleaner copy, then restart.",
      };
      const cfg: OpenClawConfig = { agents: { entries: { main: {}, cleaner: {} } } };
      const dispatcher = createDispatcher();
      const replyResolver = vi.fn(async () => ({ text: "must not run" }));
      const abort = new AbortController();
      if (aborted) {
        abort.abort(aborted === "restart" ? createAgentRunRestartAbortError() : undefined);
      }
      recordAgentDatabaseAdmissions([refusal]);
      try {
        const dispatch = dispatchReplyFromConfig({
          ctx: buildTestCtx({ AgentId: "cleaner", SessionKey: "agent:cleaner:main" }),
          cfg,
          dispatcher,
          replyResolver,
          replyOptions: { abortSignal: abort.signal },
        });
        if (aborted === "restart") {
          await expect(dispatch).rejects.toBe(abort.signal.reason);
        } else {
          expect((await dispatch).queuedFinal).toBe(!aborted);
        }
        if (aborted) {
          expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
        } else {
          expect(dispatcher.sendFinalReply).toHaveBeenCalledWith({
            text: `${refusal.reason}\n${refusal.repairHint}`,
            isError: true,
          });
        }
        expect(replyResolver).not.toHaveBeenCalled();
        expect(runtimePluginMocks.loadAgentRuntimePluginRegistryHandle).not.toHaveBeenCalled();
      } finally {
        recordAgentDatabaseAdmissions([]);
      }
    },
  );
}
