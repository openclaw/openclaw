import { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import { readMemorySearchManagerStatus } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  defaultRuntime,
  shortenHomePath,
  theme,
} from "openclaw/plugin-sdk/memory-core-host-runtime-cli";
import { terminalText } from "openclaw/plugin-sdk/terminal-safe-text";
import { resolveMemoryPluginConfig, withMemoryCommand } from "./cli-runtime-common.js";
import type { MemoryCoreRuntimeHost } from "./memory/runtime-host.js";
import {
  assertSessionBackfillRollbackOptions,
  type MemorySessionBackfillOptions,
} from "./session-backfill-contract.js";
import { runSessionBackfill } from "./session-backfill.js";
const { heading, muted } = theme;

export async function runMemorySessionBackfill(
  opts: MemorySessionBackfillOptions,
  hostOptions?: MemoryCoreRuntimeHost,
) {
  await withMemoryCommand({
    commandName: "memory session-backfill",
    options: opts,
    purpose: "status",
    ...hostOptions,
    run: async ({ manager, cfg, agentId }) => {
      const workspaceDir = (await readMemorySearchManagerStatus(manager)).workspaceDir?.trim();
      if (!workspaceDir) {
        throw new Error("Memory session-backfill requires a resolvable workspace directory.");
      }
      assertSessionBackfillRollbackOptions(opts);
      const pluginConfig = resolveMemoryPluginConfig(cfg);
      const result = await runSessionBackfill({
        agentId,
        workspaceDir,
        workspaceFileMode: resolveAgentConfig(cfg, agentId)?.workspaceFileMode,
        pluginConfig,
        from: opts.from,
        to: opts.to,
        limitDays: opts.limitDays,
        rem: opts.rem,
        apply: opts.apply,
        rollback: opts.rollback,
        archiveFiles: opts.archiveFiles,
        timezone: cfg.agents?.defaults?.userTimezone,
      });
      printSessionBackfillResult(result, opts);
    },
  });
}

export function printSessionBackfillResult(
  result: import("./session-backfill-contract.js").SessionBackfillResult,
  opts: Pick<MemorySessionBackfillOptions, "json">,
) {
  if (opts.json) {
    defaultRuntime.writeJson(result);
    return;
  }
  if (result.rollback) {
    defaultRuntime.log(
      [
        `${heading("Session Backfill")} ${muted("(rollback)")}`,
        muted(terminalText`workspace=${shortenHomePath(result.workspaceDir)}`),
        muted(`removedDiaryEntries=${result.rollback.removedDiaryEntries}`),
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
  if (!result.applied && !result.rem) {
    lines.push("", muted("Dry run; use --apply to stage candidates."));
  }
  defaultRuntime.log(lines.join("\n"));
}
