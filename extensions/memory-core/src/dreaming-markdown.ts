import path from "node:path";
import { extractErrorCode, formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  formatMemoryDreamingDay,
  type MemoryDreamingPhaseName,
  type MemoryDreamingStorageConfig,
} from "openclaw/plugin-sdk/memory-core-host-status";
import { appendMemoryHostEvent } from "openclaw/plugin-sdk/memory-host-events";
import {
  replaceManagedMarkdownBlock,
  withTrailingNewline,
} from "openclaw/plugin-sdk/memory-host-markdown";
import { replaceFileAtomic } from "openclaw/plugin-sdk/security-runtime";
import { updateDeepDreamsFile } from "./dreaming-dreams-file.js";
import { getMemoryWorkspaceMaintenance, readWorkspaceText } from "./memory-workspace-files.js";
import { resolveMemoryCoreNowMs, resolveMemoryCoreTimestamp } from "./time.js";
import { resolveWorkspaceCreationMode, type WorkspaceFileMode } from "./workspace-file-mode.js";

const PHASE_TITLES: Record<MemoryDreamingPhaseName, string> = {
  light: "Light Sleep",
  rem: "REM Sleep",
  deep: "Deep Sleep",
};

function resolveDailyMemoryPath(workspaceDir: string, epochMs: number, timezone?: string): string {
  const isoDay = formatMemoryDreamingDay(epochMs, timezone);
  return path.join(workspaceDir, "memory", `${isoDay}.md`);
}

function resolveSeparateReportPath(
  workspaceDir: string,
  phase: MemoryDreamingPhaseName,
  epochMs: number,
  timezone?: string,
  failure?: boolean,
): string {
  const isoDay = formatMemoryDreamingDay(epochMs, timezone);
  return path.join(
    workspaceDir,
    "memory",
    "dreaming",
    phase,
    `${isoDay}${failure ? "-repair" : ""}.md`,
  );
}

function shouldWriteInline(storage: MemoryDreamingStorageConfig): boolean {
  return storage.mode === "inline" || storage.mode === "both";
}

function shouldWriteSeparate(storage: MemoryDreamingStorageConfig): boolean {
  return storage.mode === "separate" || storage.mode === "both" || storage.separateReports;
}

export async function replaceDreamingMarkdownFile(
  filePath: string,
  content: string,
  workspaceDir?: string,
  workspaceFileMode?: WorkspaceFileMode,
): Promise<void> {
  const files = workspaceDir ? getMemoryWorkspaceMaintenance(workspaceDir) : undefined;
  if (files) {
    return await files.replaceReport(filePath, content, workspaceFileMode);
  }
  const mode = resolveWorkspaceCreationMode(workspaceFileMode);
  await replaceFileAtomic({
    filePath,
    content,
    dirMode: "preserve",
    mode,
    preserveExistingMode: true,
    tempPrefix: `${path.basename(filePath)}.dreaming`,
    syncTempFile: true,
    syncParentDir: true,
    throwOnCleanupError: true,
  });
}

type DreamingReportParams = {
  workspaceDir: string;
  workspaceFileMode?: WorkspaceFileMode;
  bodyLines: string[];
  hasContent: boolean;
  nowMs?: number;
  timezone?: string;
  storage: MemoryDreamingStorageConfig;
  onInvalidUtf8?: (sourcePath: string, error: string) => void;
  skippedSourceError?: string;
  warn?: (message: string) => void;
};

export async function writeSeparateDreamingReport(
  params: Pick<DreamingReportParams, "workspaceDir" | "workspaceFileMode" | "timezone"> & {
    phase: MemoryDreamingPhaseName;
    nowMs: number;
    failure?: boolean;
  },
  body: string,
) {
  const file = resolveSeparateReportPath(
    params.workspaceDir,
    params.phase,
    params.nowMs,
    params.timezone,
    params.failure,
  );
  await replaceDreamingMarkdownFile(
    file,
    `# ${PHASE_TITLES[params.phase]}\n\n${body}\n`,
    params.workspaceDir,
    params.workspaceFileMode,
  );
  return file;
}

async function writeDreamingReport(
  params: DreamingReportParams & { phase: MemoryDreamingPhaseName },
): Promise<{ inlinePath?: string; reportPath?: string }> {
  const nowMs = resolveMemoryCoreNowMs(params.nowMs);
  let body =
    params.bodyLines.length > 0
      ? params.bodyLines.join("\n")
      : params.phase === "deep"
        ? "- No durable changes."
        : "- No notable updates.";
  let inlinePath: string | undefined;
  let reportPath: string | undefined;
  let inlineError: string | undefined;

  if (params.phase === "deep") {
    if (params.hasContent) {
      inlinePath = await updateDeepDreamsFile(params);
    }
  } else if (shouldWriteInline(params.storage)) {
    const candidatePath = resolveDailyMemoryPath(params.workspaceDir, nowMs, params.timezone);
    const original = await readWorkspaceText(params.workspaceDir, candidatePath).catch(
      (err: unknown) => {
        if (extractErrorCode(err) === "ENOENT") {
          return undefined;
        }
        if (extractErrorCode(err) === "ERR_INVALID_UTF8" && params.onInvalidUtf8) {
          inlineError = formatErrorMessage(err);
          params.onInvalidUtf8(candidatePath, inlineError);
          return undefined;
        }
        throw err;
      },
    );
    if (!inlineError && (params.hasContent || original !== undefined)) {
      inlinePath = candidatePath;
      const updated = replaceManagedMarkdownBlock({
        original: original ?? "",
        heading: `## ${PHASE_TITLES[params.phase]}`,
        startMarker: `<!-- openclaw:dreaming:${params.phase}:start -->`,
        endMarker: `<!-- openclaw:dreaming:${params.phase}:end -->`,
        body,
      });
      await replaceDreamingMarkdownFile(
        inlinePath,
        withTrailingNewline(updated),
        params.workspaceDir,
      );
    }
  }

  if (inlineError && !body.includes(inlineError)) {
    body += `\n\n- ${inlineError}`;
  }
  if (inlineError || (params.hasContent && shouldWriteSeparate(params.storage))) {
    try {
      reportPath = await writeSeparateDreamingReport({ ...params, nowMs }, body);
    } catch (error) {
      if (!inlineError || !params.warn) {
        throw error;
      }
      params.warn(
        `memory-core: could not write the ${params.phase} repair report: ${formatErrorMessage(error)}`,
      );
    }
  }

  await appendMemoryHostEvent(params.workspaceDir, {
    type: "memory.dream.completed",
    timestamp: resolveMemoryCoreTimestamp(nowMs),
    phase: params.phase,
    outcome: params.skippedSourceError ? "failed" : "completed",
    ...(params.skippedSourceError ? { error: params.skippedSourceError } : {}),
    ...(params.phase === "deep" || inlinePath ? { inlinePath } : {}),
    ...(reportPath ? { reportPath } : {}),
    lineCount: params.bodyLines.length,
    storageMode: params.storage.mode,
  });

  return {
    ...(inlinePath ? { inlinePath } : {}),
    ...(reportPath ? { reportPath } : {}),
  };
}

export async function writeDailyDreamingPhaseBlock(
  params: DreamingReportParams & { phase: Exclude<MemoryDreamingPhaseName, "deep"> },
): Promise<{ inlinePath?: string; reportPath?: string }> {
  return await writeDreamingReport(params);
}

export async function writeDeepDreamingReport(
  params: DreamingReportParams,
): Promise<string | undefined> {
  return (await writeDreamingReport({ ...params, phase: "deep" })).reportPath;
}
