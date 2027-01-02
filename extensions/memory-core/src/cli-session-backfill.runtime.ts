import { resolveAgentWorkspaceDir } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  defaultRuntime,
  shortenHomePath,
  theme,
} from "openclaw/plugin-sdk/memory-core-host-runtime-cli";
import { resolvePluginConfigObject } from "openclaw/plugin-sdk/plugin-config-runtime";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { terminalText } from "openclaw/plugin-sdk/terminal-safe-text";
import { resolveMemoryAgent } from "./cli-runtime-common.js";
import {
  assertSessionBackfillRollbackOptions,
  sessionBackfillCliJson,
  type MemorySessionBackfillOptions,
} from "./session-backfill-contract.js";
import { runSessionBackfill } from "./session-backfill.js";
const { heading, muted } = theme;

export async function runMemorySessionBackfill(opts: MemorySessionBackfillOptions) {
  assertSessionBackfillRollbackOptions(opts);
  const cfg = await captureRuntimeConfigAsyncReader({ skipPluginValidation: true })();
  const agentId = resolveMemoryAgent(cfg, opts.agent);
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  const pluginConfig = resolvePluginConfigObject(cfg, "memory-core");
  const result = await runSessionBackfill({
    agentId,
    workspaceDir,
    pluginConfig,
    from: opts.from,
    to: opts.to,
    limitDays: opts.limitDays,
    apply: opts.apply,
    rollback: opts.rollback,
    archiveFiles: opts.archiveFiles,
    timezone: cfg.agents?.defaults?.userTimezone,
  });
  printSessionBackfillResult(result, opts);
}

export function printSessionBackfillResult(
  result: import("./session-backfill-contract.js").SessionBackfillResult,
  opts: Pick<MemorySessionBackfillOptions, "json">,
) {
  if (opts.json) {
    defaultRuntime.writeJson(sessionBackfillCliJson(result));
    return;
  }
  if (result.rollback) {
    defaultRuntime.log(
      [
        `${heading("Session Backfill")} ${muted("(rollback)")}`,
        muted(terminalText`workspace=${shortenHomePath(result.workspaceDir)}`),
        muted(`removedStagedEntries=${result.rollback.removedStagedEntries}`),
      ].join("\n"),
    );
    return;
  }
  const lines = [
    `${heading("Session Backfill")} ${muted(terminalText`(${result.agentId})`)}`,
    muted(terminalText`workspace=${shortenHomePath(result.workspaceDir)}`),
    muted(
      `batches=${result.batchCount ?? 1} days=${result.days.length} candidates=${result.candidateCount} staged=${result.stagedEntries}`,
    ),
  ];
  for (const batch of result.batches ?? []) {
    lines.push(
      muted(
        `batch=${batch.batch} days=${batch.days} candidates=${batch.candidates} staged=${batch.stagedEntries}`,
      ),
    );
  }
  if (result.legacyProgress?.length) {
    lines.push(
      "Some earlier messages couldn’t be matched to a past import, so they were left out to avoid duplicates.",
    );
  }
  for (const day of result.days) {
    lines.push("", heading(terminalText`${day.day}`), muted(`candidates=${day.candidateCount}`));
    lines.push(...day.topCandidates.map((candidate) => terminalText`- ${candidate}`));
  }
  if (result.days.length === 0) {
    lines.push("", "No new hash-untracked trusted session candidates.");
  }
  if (!result.applied) {
    lines.push("", muted("Dry run; use --apply to import excerpts."));
  }
  defaultRuntime.log(lines.join("\n"));
}
