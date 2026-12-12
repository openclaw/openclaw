// Cron doctor repair planning helpers for previewing and merging legacy rows.
import { decodeStoredCronJobConfig } from "../../../cron/store/job-config-codec.js";
import { countLabel as pluralize } from "../../doctor-state-integrity-format.js";
import {
  IMAGE_INSPECTION_TOOL_NAME_MIGRATION,
  TASK_SUGGESTION_TOOL_NAME_MIGRATION,
} from "../shared/legacy-tool-name-migration.js";
import type { NormalizeCronStoreJobsResult } from "./store-migration.js";

type CronLegacyIssueCounts = Partial<Record<string, number>>;

function formatJobNameList(names: string[]): string {
  const preview = names.slice(0, 5).map((name) => `\`${name}\``);
  const remaining = names.length - preview.length;
  return `: ${preview.join(", ")}${remaining > 0 ? ` (+${remaining} more)` : ""}`;
}

/**
 * Neither prompt shape is auto-repairable: command prompts lack proven shell access,
 * while supported shell-tool prompts keep running unchanged. Keep both out of --fix previews.
 */
export function formatUnresolvedPromptAdvisory(
  names: string[],
  kind: "command" | "shell",
): string | null {
  if (names.length === 0) {
    return null;
  }
  const singular = names.length === 1;
  return (
    kind === "command"
      ? [
          `${pluralize(names.length, "isolated automation")} ${singular ? "describes" : "describe"} a shell command in the agent prompt but ${singular ? "lacks" : "lack"} shell/process tool access${formatJobNameList(names)}.`,
          "- This is not the supported shell-tool prompt shape, so doctor cannot prove the job will execute the requested command.",
          '- Recreate it as a command automation (`openclaw automations add ... --command "<shell>"`) or grant explicit shell/process tool access before relying on it.',
        ]
      : [
          `${pluralize(names.length, "isolated automation")} ${singular ? "drives" : "drive"} shell/process tools from the agent prompt and ${singular ? "keeps" : "keep"} running as-is${formatJobNameList(names)}.`,
          "- This is a supported shape, not a legacy store row, so the doctor fix path cannot convert it and the finding is informational only.",
          '- For a run without a model, recreate it as a command automation (`openclaw automations add ... --command "<shell>"`).',
        ]
  ).join("\n");
}

/** Report saved authority debt without treating disabled definitions as live failures. */
export function legacyCronAuthorityAdvisories(normalized: NormalizeCronStoreJobsResult) {
  const reauthorize =
    "Review the complete tool cap and explicitly reauthorize it from a trusted operator shell: `openclaw automations edit <id> --tools <tool,...>`, or recreate the job from a fresh authenticated creator turn.";
  return [
    {
      jobs: normalized.legacyScheduledToolPolicyJobs,
      requirement: "cron-scheduled-authority-reauthorization",
      reason: "Legacy scheduled tool authority",
      remedy: reauthorize,
    },
    {
      jobs: normalized.invalidScheduledToolPolicyJobs,
      requirement: "cron-scheduled-authority-valid",
      reason: "Invalid scheduled tool authority provenance",
      remedy: reauthorize,
    },
    {
      jobs: normalized.legacyGatewayExecJobs,
      requirement: "legacy-gateway-exec-recreation",
      reason: "Retired `gateway_exec` alias",
      remedy:
        "Recreate the job from a fresh authenticated creator turn or explicitly reauthorize its complete tool cap from a trusted operator shell.",
      explanation:
        "Doctor will not convert this alias to `exec` because the stored name does not prove its original producer or approval restrictions.",
    },
  ].flatMap(({ jobs, requirement, reason, remedy, explanation }) => {
    if (jobs.length === 0) {
      return [];
    }
    const enabled = jobs.filter((job) => job.enabled).length;
    const disabled = jobs.length - enabled;
    const jobPreview = jobs
      .slice(0, 5)
      .map(
        ({ id, enabled: jobEnabled }) =>
          `${id === undefined ? "No saved ID" : JSON.stringify(id)} (${jobEnabled ? "enabled" : "disabled"})`,
      );
    const jobList = `${jobPreview.join(", ")}${jobs.length > 5 ? ` (+${jobs.length - 5} more; see Doctor lint JSON)` : ""}`;
    return [
      {
        requirement,
        message: `${reason}: ${enabled} enabled, ${disabled} disabled. Jobs: ${jobList}.`,
        details: { jobs },
        fixHint: [
          "Review the jobs with `openclaw automations list --all`.",
          disabled > 0 && "Leave disabled jobs unchanged unless needed again.",
          explanation ??
            "Doctor does not infer tool authority from delivery or current configuration.",
          enabled > 0 ? remedy : `Before reusing an affected job: ${remedy}`,
        ]
          .filter(Boolean)
          .join(" "),
      },
    ];
  });
}

export function formatLegacyIssuePreview(issues: CronLegacyIssueCounts): string[] {
  const descriptions: Record<string, string> = {
    jobId: "still uses legacy `jobId`",
    missingId: "is missing a string `id`",
    nonStringId: "stores `id` as a non-string value",
    legacyScheduleString: "stores schedule as a bare string",
    legacyScheduleCron: "still uses `schedule.cron`",
    legacyScheduleKind:
      "stores a outdated schedule `kind` or stream `mode` that will be normalized",
    legacyPayloadKind: "needs payload kind normalization",
    legacyPayloadCodexModel: "still uses legacy `openai-codex/*` cron model refs",
    legacyTaskSuggestionToolName: `still grants legacy tool \`${TASK_SUGGESTION_TOOL_NAME_MIGRATION.legacyName}\`; doctor will rename it to \`${TASK_SUGGESTION_TOOL_NAME_MIGRATION.canonicalName}\``,
    legacyImageInspectionToolName: `still relies on legacy \`${IMAGE_INSPECTION_TOOL_NAME_MIGRATION.legacyName}\` coverage; doctor will preserve equivalent \`${IMAGE_INSPECTION_TOOL_NAME_MIGRATION.canonicalName}\` access`,
    legacyAgentTurnCommandPayload: "uses an agent prompt to run a shell command",
    legacyPayloadProvider: "still uses payload `provider` as a delivery alias",
    legacyTopLevelPayloadFields: "still uses top-level payload fields",
    legacyTopLevelDeliveryFields: "still uses top-level delivery fields",
    legacyDeliveryMode: "still uses delivery mode `deliver`",
    migratedScheduledToolPolicy:
      "can recover scheduled account authority from persisted owner identity",
    reconciledOwnerAccount:
      "can reconcile its owner account from persisted creator identity without changing tool permissions",
    backfilledHumanOwner: "can save its recorded creator profile as its automation owner",
    pausedUnprovenHumanOwner: "will be paused because its recorded creator profile has no ID",
    invalidSchedule: "has an invalid persisted schedule and will be removed",
    invalidPayload: "has an invalid persisted payload and will be removed",
  };
  return Object.entries(descriptions).flatMap(([key, description]) => {
    const count = issues[key];
    return count ? [`- ${pluralize(count, "job")} ${description}`] : [];
  });
}

export function mergeRuntimeEntryIntoConfigJob(params: {
  job: Record<string, unknown>;
  runtimeEntry?: { updatedAtMs?: number; state?: Record<string, unknown> };
}): Record<string, unknown> {
  return {
    ...decodeStoredCronJobConfig(params.job),
    ...(params.runtimeEntry?.updatedAtMs !== undefined
      ? { updatedAtMs: params.runtimeEntry.updatedAtMs }
      : {}),
    ...(params.runtimeEntry?.state ? { state: structuredClone(params.runtimeEntry.state) } : {}),
  };
}
