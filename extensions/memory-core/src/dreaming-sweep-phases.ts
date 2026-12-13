import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import {
  resolveMemoryLightDreamingConfig,
  resolveMemoryRemDreamingConfig,
} from "openclaw/plugin-sdk/memory-core-host-status";
import { appendFailedDreamingEvent } from "./dreaming-events.js";
import { writeDailyDreamingPhaseBlock } from "./dreaming-markdown.js";
import type {
  DreamingPhasePreparation,
  DreamingPhaseRunParams,
  DreamingSourceFiles,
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
import { withMemoryWorkspaceLock } from "./memory-workspace-lock.js";
import { resolveAdmissionPolicy } from "./session-ingestion.js";
import {
  createPromotionSourceReader,
  promotionSourceCandidateMatches,
  rehydratePromotionCandidate,
  type PreparedPromotionCandidate,
} from "./short-term-promotion-rehydrate.js";
import {
  recordDreamingPhaseSignals,
  recordRemConsideredPhaseSignals,
} from "./short-term-promotion.js";

export function createDreamingSourceFiles(
  params: Pick<DreamingSweepParams, "workspaceDir" | "logger">,
): DreamingSourceFiles {
  const errors = new Map<string, string>();
  const sourceReader = createPromotionSourceReader(params.workspaceDir);
  const preparedCandidates = new Map<string, PreparedPromotionCandidate>();
  const relative = (sourcePath: string) =>
    path.relative(params.workspaceDir, sourcePath).replaceAll("\\", "/");
  const recordInvalidUtf8 = (sourcePath: string, error: string) => {
    const key = relative(sourcePath);
    if (!errors.has(key)) {
      errors.set(key, error);
      params.logger.warn(`memory-core: dreaming skipped a memory file: ${error}`);
    }
  };
  const readText = async (sourcePath: string): Promise<string | undefined> => {
    const key = relative(sourcePath);
    if (errors.has(key)) {
      return undefined;
    }
    try {
      const file = await sourceReader.resolve(sourcePath);
      return (await file?.read())?.text;
    } catch (error) {
      if (extractErrorCode(error) === "ENOENT") {
        return undefined;
      }
      if (extractErrorCode(error) !== "ERR_INVALID_UTF8") {
        throw error;
      }
      recordInvalidUtf8(sourcePath, formatErrorMessage(error));
      return undefined;
    }
  };
  return {
    errors,
    readText,
    recordInvalidUtf8,
    preparedCandidates,
    clearPreparedSources() {
      sourceReader.clear();
      preparedCandidates.clear();
    },
    async isSourceExcluded(candidate, phase) {
      if (await sourceReader.isQuarantined(candidate.path)) {
        return phase !== "deep";
      }
      const prepared = preparedCandidates.get(candidate.key);
      if (prepared && promotionSourceCandidateMatches(prepared.candidate, candidate)) {
        return prepared.invalidUtf8 || (phase !== "deep" && prepared.source === "quarantined");
      }
      let invalidUtf8 = false;
      try {
        const source = await rehydratePromotionCandidate(
          params.workspaceDir,
          candidate,
          (sourcePath, error) => {
            invalidUtf8 = true;
            recordInvalidUtf8(sourcePath, error);
          },
          sourceReader,
        );
        invalidUtf8 &&= source === null;
        preparedCandidates.set(candidate.key, { candidate, source, invalidUtf8 });
        return invalidUtf8 || (phase !== "deep" && source === "quarantined");
      } catch (error) {
        const code = extractErrorCode(error);
        if (
          code !== "EACCES" &&
          code !== "EPERM" &&
          code !== "EISDIR" &&
          code !== "ENOTDIR" &&
          !(invalidUtf8 && (code === "EIO" || code === "ELOOP"))
        ) {
          throw error;
        }
        if (phase === "deep" && invalidUtf8) {
          preparedCandidates.set(candidate.key, { candidate, source: null, invalidUtf8: false });
          return false;
        }
        return invalidUtf8;
      }
    },
  };
}

export async function runDreamingSweepPhases(
  params: DreamingSweepParams,
): Promise<{ narratives: PreparedDreamNarrative[]; failed: boolean }> {
  const sweepNowMs =
    typeof params.nowMs === "number" && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  const admissionPolicy = resolveAdmissionPolicy(params.pluginConfig);
  const narratives: PreparedDreamNarrative[] = [];
  const sourceFiles = params.sourceFiles ?? createDreamingSourceFiles(params);
  const errors = sourceFiles.errors;
  let failed = false;
  async function runPhase<TConfig extends LightDreamingConfig | RemDreamingConfig>(
    phase: "light" | "rem",
    config: TConfig,
    prepare?: (params: DreamingPhaseRunParams<TConfig>) => Promise<DreamingPhasePreparation>,
  ): Promise<boolean> {
    if (!config.enabled || config.limit <= 0) {
      return true;
    }
    let operation = prepare ? "acquiring the workspace lock" : "ingesting signals";
    try {
      const phaseParams = { ...params, sourceFiles, config, nowMs: sweepNowMs, admissionPolicy };
      if (!prepare) {
        await ingestDreamingPhaseSignals(phaseParams);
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
          onInvalidUtf8: sourceFiles.recordInvalidUtf8,
        });
        if (report.inlinePath) {
          sourceFiles.clearPreparedSources();
        }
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
      return true;
    } catch (err) {
      const error = `${formatErrorMessage(err)} (while ${operation})`;
      await appendFailedDreamingEvent({
        workspaceDir: params.workspaceDir,
        phase,
        error,
        storageMode: config.storage.mode,
        nowMs: sweepNowMs,
        logger: params.logger,
      });
      params.logger.error(`memory-core: ${phase} dreaming failed: ${error}`);
      failed = true;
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
  return { narratives, failed };
}
