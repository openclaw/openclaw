import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { OpenClawPluginApi, PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";

const RUN_PREFIX = "knowledge-reconcile:";
const TOOLS = [
  "knowledge_grep",
  "knowledge_record",
  "knowledge_remember",
  "knowledge_save_page",
  "knowledge_annotate",
  "knowledge_supersede",
] as const;

export function buildReconcilePrompt(claimIds: readonly string[]): string {
  return [
    "Background memory review. The user does not see this turn; do not address them.",
    `In the turn above you saved these Knowledge claims: ${claimIds.join(", ")}. Decide, one by one, whether each replaces an earlier statement of the same fact about the same subject. Take your time and check carefully.`,
    "1. Read each saved claim with knowledge_record.",
    "2. Find what it may replace: search Knowledge with knowledge_grep several times (the subject's name, the attribute, and other wordings of the old and new value), and read the MEMORY.md file already in your context line by line.",
    "3. Supersede only a statement that the new claim makes untrue: the same attribute of the same subject with a different value, or a denial of it. A second value that can also be true (another job, another place, another collaborator) is not a replacement unless the user said the new one is the only one. When unsure, change nothing.",
    "4. To supersede a Knowledge claim: both claims must be linked to the same subject page. Use the page the new claim is linked to; if it has none, find the subject's page with knowledge_grep or create a minimal one with knowledge_save_page, then link each claim that lacks it with knowledge_annotate entities. Then call knowledge_supersede with by = the new claim, superseded = the old claims, their current revisions and hashes, and a reason quoting what the user said.",
    '5. To supersede a MEMORY.md line: first save that whole line verbatim as one claim with knowledge_remember (attribution "MEMORY.md", excerpt and item text the exact line without its list marker, subject the shared page title), then supersede that claim as in step 4. Knowledge then hides the line from MEMORY.md in later chats; undoing the supersession shows it again. MEMORY.md itself is never edited.',
    "6. If you saved the same old statement again in the turn above, supersede that copy too.",
    "End with one line per saved claim: superseded <ids or MEMORY.md> because <reason>, or unchanged because <reason>.",
  ].join("\n");
}

/**
 * After a turn that saved claims, a hidden forked turn of that same conversation decides whether
 * they replace earlier facts. The chat turn only saves; the fork starts once it finished, on the
 * Knowledge service's scheduler, and writes only through Knowledge tools that record each reason
 * and can be undone (knowledge_supersede undo).
 */
export function createFactReconciler(api: OpenClawPluginApi) {
  const savedByRun = new Map<string, Set<string>>();
  let scheduler: PluginServiceSchedulerV1 | undefined;

  const run = async (params: {
    sessionKey: string;
    through: { sessionId: string; entryId: string };
    claimIds: string[];
    signal: AbortSignal;
  }) => {
    const runId = `${RUN_PREFIX}${randomUUID()}`;
    const log = (message: string) =>
      api.logger?.info?.(
        `knowledge reconcile ${message}: run=${runId} session=${params.sessionKey} claims=${params.claimIds.join(",")}`,
      );
    log("started");
    const result = await api.runtime.subagent.runForkedTurn({
      sessionKey: params.sessionKey,
      through: params.through,
      prompt: buildReconcilePrompt(params.claimIds),
      tools: TOOLS,
      runId,
      timeoutMs: api.runtime.agent.resolveAgentTimeoutMs({
        // SAFETY: only read to size the review's timeout.
        cfg: api.runtime.config.current() as OpenClawConfig,
      }),
      signal: params.signal,
      onSettled: (outcome) => outcome,
    });
    if (result.status === "refused") {
      log("refused by tool policy");
      return;
    }
    const outcome = result.value;
    if (outcome.ok) {
      log(`finished: ${(outcome.text ?? "").replace(/\s+/gu, " ").slice(0, 2_000)}`);
    } else {
      log(`failed${outcome.cancelled ? " (cancelled)" : ""}: ${String(outcome.error)}`);
    }
  };

  return {
    setScheduler(next: PluginServiceSchedulerV1 | undefined) {
      scheduler = next;
    },
    /** Called by knowledge_remember; the fork's own saves are not reviewed again. */
    noteSaved(runId: string | undefined, ids: readonly string[]) {
      if (!runId || runId.startsWith(RUN_PREFIX) || !ids.length) {
        return;
      }
      const saved = savedByRun.get(runId) ?? new Set<string>();
      for (const id of ids) {
        saved.add(id);
      }
      savedByRun.set(runId, saved);
    },
    register() {
      api.on("agent_end", (event, ctx) => {
        const runId = ctx.runId ?? event.runId;
        const saved = runId ? savedByRun.get(runId) : undefined;
        if (!runId || !saved) {
          return;
        }
        savedByRun.delete(runId);
        const { sessionKey, completedTurn } = ctx;
        if (!sessionKey || !completedTurn) {
          return;
        }
        if (!scheduler) {
          api.logger?.warn?.("knowledge reconcile skipped: service stopped");
          return;
        }
        const claimIds = [...saved];
        const { signal } = scheduler;
        scheduler.schedule({
          id: `${RUN_PREFIX}${runId}`,
          delayMs: 0,
          run: () =>
            run({ sessionKey, through: completedTurn, claimIds, signal }).catch((error: unknown) =>
              api.logger?.warn?.(`knowledge reconcile failed: ${String(error)}`),
            ),
        });
      });
    },
  };
}
