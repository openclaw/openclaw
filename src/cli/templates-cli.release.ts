import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { readAgentConfigEntry } from "../agents/agent-scope-config.js";
import { getRuntimeConfig } from "../config/config.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSqliteWorkerWriteAdmission } from "../infra/sqlite-worker-store.js";
import { normalizeAgentId, normalizeAgentIdStrict } from "../routing/session-key.js";
import { defaultRuntime as runtime } from "../runtime.js";
import { listPendingAgentDeletionJournalsAsync } from "../state/agent-deletion-journal.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "../state/openclaw-state-worker-store.js";
import { collectTemplateToolPolicyCandidates } from "../templates/tool-policy-candidates.js";
import { matchTemplateConsent } from "../templates/tool-policy-runtime.js";
import { runWithLocalStateOwner } from "./local-state-owner.js";
import { promptYesNo } from "./prompt.js";
import type { TemplatesReleaseOptions } from "./templates-cli.js";

function fail(message: string): void {
  runtime.error(message);
  runtime.exit(1);
}

export async function runTemplatesReleaseCommand(
  input: string,
  opts: TemplatesReleaseOptions,
): Promise<void> {
  const normalized = normalizeAgentIdStrict(input);
  if (!normalized.ok) {
    fail(`Agent id ${JSON.stringify(input)} is not valid.`);
    return;
  }
  const agentId = normalized.value;
  await runWithLocalStateOwner({
    method: "templates.release",
    params: {},
    target: `Template ownership of agent ${JSON.stringify(agentId)}`,
    onForeignOwner: "refuse",
    runLocal: async ({ env, assertCurrent }) => {
      const config = getRuntimeConfig();
      const agent = readAgentConfigEntry(config, agentId);
      const context = captureOpenClawStateWorkerContext({ env });
      const rows = await runOpenClawStateWorkerOperation(
        context,
        (scope) =>
          scope.execute({
            type: "templates.install-schema-versions",
            input: { artifactPreservingReadOnly: false },
          }),
        { existingOnly: true },
      );
      const record = rows?.find((row) => row.agentId === agentId);
      if (!record) {
        if (!agent) {
          fail(`Agent ${JSON.stringify(agentId)} is not configured. Run \`openclaw agents list\`.`);
          return;
        }
        runtime.log(`Agent ${agentId} is not Template-managed. Nothing to release.`);
        return;
      }

      // A deletion can be journaled before the agent is removed from the roster.
      const pending = await listPendingAgentDeletionJournalsAsync({ env });
      if (pending.manualTemplateAgentIds.includes(agentId)) {
        fail(
          `Resolve the unfinished deletion of ${agentId} first. Releasing Template ownership ` +
            "would let the Gateway resume deletion on startup and remove its data.",
        );
        return;
      }
      if (pending.entries.some((entry) => entry.agentId === agentId)) {
        fail(`The Gateway will resume the unfinished deletion of ${agentId} on startup.`);
        return;
      }

      const candidate = collectTemplateToolPolicyCandidates(config).find(
        (entry) => normalizeAgentId(entry.agentId) === agentId,
      );
      runtime.log(`Agent: ${agentId}`);
      if (candidate) {
        try {
          const consent = matchTemplateConsent(candidate, record, env);
          runtime.log(
            consent === "current"
              ? "Its settings match the Template consent."
              : consent === "changed"
                ? "Its settings changed after the Template consent was recorded."
                : "It uses a legacy Template consent that cannot be compared.",
          );
        } catch (error) {
          runtime.log(
            `Its settings cannot be compared with the Template consent: ${sanitizeTerminalText(formatErrorMessage(error))}`,
          );
        }
      }
      if (agent) {
        runtime.log(
          `Tool settings it keeps: ${sanitizeTerminalText(JSON.stringify(agent.tools ?? {}))}`,
        );
        runtime.log(
          "Release removes the Template consent record. The agent, workspace, sessions, plugins, " +
            "MCP servers, and automations stay, and its settings are no longer checked against the Template.",
        );
      } else {
        runtime.log(
          "This agent is no longer configured. Release removes only its legacy Template ownership records. " +
            "Any remaining workspace, sessions, plugins, MCP servers, and automations stay.",
        );
      }

      const approved =
        opts.yes ||
        (process.stdin.isTTY &&
          process.stdout.isTTY &&
          (await promptYesNo(`Release agent ${agentId} from Template ownership?`)));
      if (!approved) {
        fail("Release not confirmed. Re-run with --yes to confirm, or interactively.");
        return;
      }

      const released = await runOpenClawStateWorkerOperation(
        context,
        (scope) =>
          scope.execute({
            type: "templateRelease.apply",
            input: {
              agentId,
              schemaVersion: record.schemaVersion,
              agentConfigDigest: record.agentConfigDigest,
            },
          }),
        {
          createAdmission: createSqliteWorkerWriteAdmission(() => {
            context.admission.assertCurrent();
            assertCurrent();
          }, [context.admission.databasePath]),
        },
      );
      if (!released) {
        fail(
          `Template ownership of ${agentId} changed during review. Nothing was released; re-run the command.`,
        );
        return;
      }
      runtime.log(
        agent
          ? `Released ${agentId}. It is now an ordinary agent; start the Gateway to use it.`
          : `Released legacy Template ownership for ${agentId}.`,
      );
    },
  });
}
