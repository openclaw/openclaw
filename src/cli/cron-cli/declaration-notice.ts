import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { resolveCronCurrentSessionTarget } from "../../cron/session-target.js";
import type { CronJob } from "../../cron/types.js";
import { defaultRuntime } from "../../runtime.js";
import { formatCliCommand } from "../command-format.js";

export function warnUnappliedDeclarationOptions(
  result: unknown,
  command: Command,
  requested: {
    name: string;
    description: string | undefined;
    wakeMode: CronJob["wakeMode"];
    sessionTarget: string | undefined;
    sessionKey: string | undefined;
    agentId: string | undefined;
    deleteAfterRun: boolean | undefined;
  },
): void {
  // SAFETY: a keyed cron.add reply carries `created` and the saved job; both are checked below.
  const { created, job } = (result ?? {}) as { created?: boolean; job?: CronJob };
  if (created !== false || !job) {
    return;
  }
  const passed = (option: string) => command.getOptionValueSource(option) === "cli";
  const { name, description, wakeMode, sessionTarget, sessionKey, agentId, deleteAfterRun } =
    requested;
  const resolvedSession = resolveCronCurrentSessionTarget({ sessionTarget, sessionKey });
  const unapplied = [
    job.name !== name && "--name",
    passed("description") && (job.description ?? "") !== (description ?? "") && "--description",
    passed("wake") &&
      job.wakeMode !== wakeMode &&
      (normalizeOptionalString(command.getOptionValue("wake")) ? "--wake" : "--wake now"),
    passed("session") &&
      job.sessionTarget !== sessionTarget &&
      job.sessionTarget !== resolvedSession &&
      (resolvedSession === sessionTarget ? "--session" : `--session ${resolvedSession}`),
    passed("sessionKey") &&
      (job.sessionKey ?? "") !== (sessionKey ?? "") &&
      (sessionKey ? "--session-key" : "--clear-session-key"),
    passed("agent") &&
      (job.agentId ?? "") !== (agentId ?? "") &&
      (agentId ? "--agent" : "--clear-agent"),
    deleteAfterRun !== undefined &&
      Boolean(job.deleteAfterRun) !== deleteAfterRun &&
      (deleteAfterRun ? "--delete-after-run" : "--keep-after-run"),
  ].filter(Boolean);
  if (unapplied.length === 0) {
    return;
  }
  const gatewayOptions = ["url", "port", "token", "password"].filter(passed).join(", ");
  const sameGateway = gatewayOptions && ` and the same Gateway ${gatewayOptions} you used here`;
  const editCommand = formatCliCommand("openclaw automations edit");
  const editTarget = /^[A-Za-z0-9][\w.:-]*$/.test(job.id)
    ? `to: ${editCommand} ${job.id}`
    : `to ${editCommand}, with the job id last, as one argument (after -- if it starts with a hyphen). Job id: ${job.id}`;
  defaultRuntime.error(
    theme.warn(
      `Not applied to the existing automation ${job.id}: ${unapplied.join(", ")}. ` +
        `To change them, pass those options${sameGateway} ${editTarget}`,
    ),
  );
}
