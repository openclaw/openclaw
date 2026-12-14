import fs from "node:fs/promises";
import { constants } from "node:os";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { listMemoryArtifactProvenance } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import {
  type MemoryDreamingPhaseName,
  resolveMemoryLightDreamingConfig,
  resolveMemoryRemDreamingConfig,
} from "openclaw/plugin-sdk/memory-core-host-status";
import { appendFailedDreamingEvent } from "./dreaming-events.js";
import { writeDailyDreamingPhaseBlock, writeSeparateDreamingReport } from "./dreaming-markdown.js";
import type {
  DreamingPhasePreparation,
  DreamingRecallEntry,
  DreamingPhaseRunParams,
  DreamingSweepParams,
  LightDreamingConfig,
  PreparedDreamNarrative,
  RemDreamingConfig,
} from "./dreaming-phase-types.js";
import {
  ingestDreamingPhaseSignals,
  prepareLightDreaming,
  prepareRemDreaming,
} from "./dreaming-phases.js";
import { formatErrorMessage } from "./dreaming-shared.js";
import { getMemoryWorkspaceMaintenance, readWorkspaceText } from "./memory-workspace-files.js";
import { withMemoryWorkspaceLock } from "./memory-workspace-lock.js";
import { resolveAdmissionPolicy } from "./session-ingestion.js";
import {
  resolveShortTermSourcePathCandidates,
  shortTermRecallSourceIsFile,
} from "./short-term-promotion-record.js";
import {
  lineRangeOverlapsDreamingFence,
  relocateCandidateRange,
} from "./short-term-promotion-rehydrate.js";
import type { ShortTermRecallEntry } from "./short-term-promotion-types.js";
import { normalizeSnippet, truncateShortTermSnippet } from "./short-term-promotion-utils.js";
import {
  recordDreamingPhaseSignals,
  recordRemConsideredPhaseSignals,
} from "./short-term-promotion.js";

export function createDreamingSourceFiles({
  workspaceDir,
  logger,
}: Pick<DreamingSweepParams, "workspaceDir" | "logger">) {
  const errors = new Map<string, string>();
  const malformed = new Set<string>();
  let quarantine: Set<string> | undefined;
  function skip(file: string, message: string) {
    if (!errors.has(file)) {
      errors.set(file, message);
      logger.warn(`memory-core: dreaming skipped a memory file: ${message}`);
    }
  }
  async function readText(file: string, fromRecall = false): Promise<string | undefined> {
    if (errors.has(file)) {
      return undefined;
    }
    try {
      if (fromRecall && !(await shortTermRecallSourceIsFile(workspaceDir, file))) {
        return undefined;
      }
      return await readWorkspaceText(workspaceDir, file);
    } catch (err) {
      const code = extractErrorCode(err);
      if (code === "ERR_INVALID_UTF8") {
        malformed.add(file);
        skip(file, formatErrorMessage(err));
      } else if (fromRecall && code && code !== "ENOENT" && Object.hasOwn(constants.errno, code)) {
        skip(
          file,
          `Cannot read cached note ${file} (${code}). Check file access and retry Dreaming.`,
        );
      } else if (code !== "ENOENT") {
        throw err;
      }
      return undefined;
    }
  }
  async function readRecallSource(file: string) {
    if (!quarantine) {
      const records = await listMemoryArtifactProvenance({ workspaceDir });
      quarantine = new Set(
        records
          .filter((r) => r.provenance.originClass === "untrusted")
          .map((r) => path.resolve(workspaceDir, r.relativePath)),
      );
    }
    if (quarantine.has(file)) {
      return null;
    }
    if (quarantine.size && !getMemoryWorkspaceMaintenance(workspaceDir)) {
      const target = await fs.realpath(file).catch(() => file);
      if (quarantine.has(target)) {
        return null;
      }
    }
    return readText(file, true);
  }
  function createSelectionReader() {
    const reads = new Map<string, ReturnType<typeof readRecallSource>>();
    return (file: string) => {
      const existing = reads.get(file);
      if (existing) {
        return existing;
      }
      const read = readRecallSource(file);
      reads.set(file, read);
      return read;
    };
  }
  async function select(entries: ShortTermRecallEntry[]) {
    const readSource = createSelectionReader();
    const selected: DreamingRecallEntry[] = [];
    for (const entry of entries) {
      let recovering = false;
      for (const [index, file] of resolveShortTermSourcePathCandidates(
        workspaceDir,
        entry.path,
      ).entries()) {
        const text = await readSource(file);
        if (text == null) {
          recovering ||= text === null || errors.has(file);
          continue;
        }
        const lines = text.split(/\r?\n/);
        let { startLine, endLine } = entry;
        const fenced = lineRangeOverlapsDreamingFence(lines, startLine, endLine);
        let verified =
          (index === 0 && !fenced) ||
          (startLine >= 1 &&
            endLine >= startLine &&
            endLine <= lines.length &&
            truncateShortTermSnippet(
              normalizeSnippet(lines.slice(startLine - 1, endLine).join(" ")),
            ) === normalizeSnippet(entry.snippet));
        if (!verified && (recovering || fenced)) {
          if (startLine < 1 || endLine < startLine) {
            continue;
          }
          const match = relocateCandidateRange(lines, entry);
          if (
            !match ||
            truncateShortTermSnippet(normalizeSnippet(match.snippet)) !==
              normalizeSnippet(entry.snippet)
          ) {
            continue;
          }
          ({ startLine, endLine } = match);
          verified = true;
        }
        if (lineRangeOverlapsDreamingFence(lines, startLine, endLine)) {
          recovering = true;
          continue;
        }
        const citationPath = path.relative(workspaceDir, file).replaceAll(path.sep, "/");
        selected.push({
          ...entry,
          citation: verified ? `${citationPath}:${startLine}-${endLine}` : null,
        });
        break;
      }
    }
    return selected;
  }
  async function readPromotionSource(file: string) {
    const text = await readRecallSource(file);
    if (text != null || !errors.has(file)) {
      return text ?? undefined;
    }
    return { failure: malformed.has(file) ? "invalid-utf8" : "unavailable" } as const;
  }
  return {
    errors,
    readText,
    select,
    readPromotionSource,
    skipInvalid(file: string, message: string) {
      malformed.add(file);
      skip(file, message);
    },
    async reportFailure(
      phase: MemoryDreamingPhaseName,
      error: string,
      options: Pick<DreamingSweepParams, "workspaceFileMode"> & {
        nowMs: number;
        timezone?: string;
      },
    ) {
      const detail = [error, ...errors.values()].join("\n");
      if (errors.size) {
        await writeSeparateDreamingReport(
          { workspaceDir, phase, ...options, failure: true },
          detail,
        ).catch((failure: unknown) => logger.warn(formatErrorMessage(failure)));
      }
      return detail;
    },
  };
}

export async function runDreamingSweepPhases(
  params: DreamingSweepParams & { sourceFiles?: ReturnType<typeof createDreamingSourceFiles> },
): Promise<{
  narratives: PreparedDreamNarrative[];
  failed: boolean;
  publicationFailures: Parameters<typeof appendFailedDreamingEvent>[0][];
}> {
  const sweepNowMs =
    typeof params.nowMs === "number" && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  const admissionPolicy = resolveAdmissionPolicy(params.pluginConfig);
  const narratives: PreparedDreamNarrative[] = [];
  const sourceFiles = params.sourceFiles ?? createDreamingSourceFiles(params);
  const errors = sourceFiles.errors;
  const failures: Parameters<typeof appendFailedDreamingEvent>[0][] = [];
  const publicationFailures: Parameters<typeof appendFailedDreamingEvent>[0][] = [];
  async function runPhase<TConfig extends LightDreamingConfig | RemDreamingConfig>(
    phase: "light" | "rem",
    config: TConfig,
    prepare?: (params: DreamingPhaseRunParams<TConfig>) => Promise<DreamingPhasePreparation>,
  ): Promise<boolean> {
    if (!config.enabled || config.limit <= 0) {
      return true;
    }
    let published = false;
    let publicationError: string | undefined;
    let operation = prepare ? "acquiring the workspace lock" : "ingesting signals";
    try {
      const phaseParams = { ...params, sourceFiles, config, nowMs: sweepNowMs, admissionPolicy };
      if (!prepare) {
        await ingestDreamingPhaseSignals(phaseParams);
        params.reportProgress?.(`dreaming:${phase}:ingest`);
        return true;
      }
      const data = await withMemoryWorkspaceLock(params.workspaceDir, async () => {
        operation = "preparing phase results";
        const prepared = await prepare(phaseParams);
        const publication = { workspaceDir: params.workspaceDir, phase, nowMs: sweepNowMs };
        operation = "writing the phase report";
        const report = await writeDailyDreamingPhaseBlock({
          ...publication,
          workspaceFileMode: params.workspaceFileMode,
          bodyLines: [
            ...prepared.bodyLines,
            ...(errors.size > 0
              ? [
                  "",
                  "### Skipped memory files",
                  ...[...errors.values()].map((error) => `- ${error}`),
                ]
              : []),
          ],
          hasContent: prepared.data !== undefined || errors.size > 0,
          timezone: config.timezone,
          storage: config.storage,
          onInvalidUtf8: (file, error) => sourceFiles.skipInvalid(file, error),
          warn: (message) => params.logger.warn(message),
        });
        published = Boolean(report.inlinePath || report.reportPath);
        publicationError = report.error;
        operation = "recording phase signals";
        if (prepared.consideredKeys?.length) {
          await recordRemConsideredPhaseSignals({ ...publication, keys: prepared.consideredKeys });
        }
        await recordDreamingPhaseSignals({ ...publication, keys: prepared.keys });
        operation = "finishing the phase";
        if (prepared.data && config.storage.mode !== "separate") {
          params.logger.info(prepared.logMessage);
        }
        return prepared.data;
      });
      if (data) {
        narratives.push({ data, timezone: config.timezone, model: config.execution?.model });
      }
      params.reportProgress?.(`dreaming:${phase}:prepare`);
      if (publicationError) {
        publicationFailures.push({
          workspaceDir: params.workspaceDir,
          phase,
          error: publicationError,
          storageMode: config.storage.mode,
          nowMs: sweepNowMs,
          logger: params.logger,
        });
      }
      return true;
    } catch (err) {
      const error = [publicationError, `${formatErrorMessage(err)} (while ${operation})`]
        .filter(Boolean)
        .join("\n");
      failures.push({
        workspaceDir: params.workspaceDir,
        phase,
        error: published
          ? [error, ...errors.values()].join("\n")
          : await sourceFiles.reportFailure(phase, error, {
              workspaceFileMode: params.workspaceFileMode,
              nowMs: sweepNowMs,
              timezone: config.timezone,
            }),
        storageMode: config.storage.mode,
        nowMs: sweepNowMs,
        logger: params.logger,
      });
      params.logger.error(`memory-core: ${phase} dreaming failed: ${error}`);
      return false;
    }
  }
  const light = resolveMemoryLightDreamingConfig(params);
  const rem = resolveMemoryRemDreamingConfig(params);
  const lightIngested = await runPhase("light", light);
  const remIngested = lightIngested && (await runPhase("rem", rem));
  if (lightIngested && (await runPhase("light", light, prepareLightDreaming)) && remIngested) {
    await runPhase("rem", rem, prepareRemDreaming);
  }
  for (const failure of failures) {
    await appendFailedDreamingEvent(failure);
  }
  return { narratives, failed: failures.length > 0, publicationFailures };
}
