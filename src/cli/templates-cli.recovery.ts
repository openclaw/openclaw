import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  initializationScopeForAgent,
  resetTemplateInitialization,
} from "../config/sessions/template-initialization-recovery.js";
import { isRecoverableOrphanedTemplateInitialization } from "../config/sessions/template-initialization-state.js";
import { formatErrorMessage } from "../infra/errors.js";
import { normalizeAgentIdStrict } from "../routing/session-key.js";
import { defaultRuntime as runtime, writeRuntimeJson } from "../runtime.js";
import { runWithLocalStateOwner } from "./local-state-owner.js";
import { promptYesNo } from "./prompt.js";
import type { TemplatesResetOptions } from "./templates-cli.js";

function fail(message: string): void {
  runtime.error(message);
  runtime.exit(1);
}

type ResetOutcome =
  | { status: "not-pending"; agentId: string }
  | { status: "resumable"; agentId: string; message: string }
  | { status: "cleared"; agentId: string; sessionKey: string };

function emit(opts: TemplatesResetOptions, outcome: ResetOutcome): void {
  if (opts.json) {
    writeRuntimeJson(runtime, outcome);
    return;
  }
  if (outcome.status === "cleared") {
    runtime.log(
      `Cleared the stuck Template initialization on ${outcome.agentId} (${outcome.sessionKey}).`,
    );
    runtime.log("Start a new message in that conversation; no Template setup is resumed.");
    return;
  }
  if (outcome.status === "resumable") {
    runtime.log(outcome.message);
    return;
  }
  runtime.log(`Agent ${outcome.agentId} has no pending Template initialization. Nothing to reset.`);
}

export async function runTemplatesResetCommand(
  input: string,
  opts: TemplatesResetOptions,
): Promise<void> {
  const normalized = normalizeAgentIdStrict(input);
  if (!normalized.ok) {
    fail(`Agent id ${JSON.stringify(input)} is not valid.`);
    return;
  }
  const agentId = normalized.value;
  await runWithLocalStateOwner({
    method: "templates.initialization.reset",
    params: { agentId },
    target: `Template initialization of agent ${JSON.stringify(agentId)}`,
    onForeignOwner: "refuse",
    onlineAlternative:
      "Send a message to the agent after a minute so the running Gateway can recover it automatically.",
    runLocal: async ({ config, assertCurrent }) => {
      const scope = initializationScopeForAgent(config, agentId);
      let entry: Awaited<ReturnType<typeof readSessionEntryReadOnlyInWorker>>;
      try {
        entry = await readSessionEntryReadOnlyInWorker(scope, assertCurrent);
      } catch (error) {
        fail(
          `Could not read the session for ${agentId}: ${sanitizeTerminalText(formatErrorMessage(error))}`,
        );
        return;
      }
      if (!entry?.initializationPending) {
        emit(opts, { status: "not-pending", agentId });
        return;
      }
      if (
        !isRecoverableOrphanedTemplateInitialization(entry, agentId, Date.now(), {
          ignoreGrace: true,
        })
      ) {
        emit(opts, {
          status: "resumable",
          agentId,
          message: entry.templateSetup
            ? "This agent has a resumable Template setup, not a stuck initialization. Retry the Add in the Control UI or CLI instead of resetting it."
            : "This agent has a Template initialization checkpoint that Retry can still resume, so reset refuses to discard it. Retry the Add in the Control UI or CLI instead.",
        });
        return;
      }
      if (!opts.yes) {
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
          fail("Reset not confirmed. Re-run with --yes to confirm.");
          return;
        }
        const approved = await promptYesNo(
          `Clear the pending Template initialization on agent ${agentId}?`,
        );
        if (!approved) {
          fail("Reset not confirmed. Nothing changed.");
          return;
        }
      }
      try {
        const cleared = await resetTemplateInitialization(scope, entry, { assertCurrent });
        if (!cleared) {
          fail(
            `The pending initialization on ${agentId} changed during reset. Nothing was cleared; re-run the command.`,
          );
          return;
        }
        emit(opts, { status: "cleared", agentId, sessionKey: scope.sessionKey });
      } catch (error) {
        fail(`Could not reset ${agentId}: ${sanitizeTerminalText(formatErrorMessage(error))}`);
      }
    },
  });
}
