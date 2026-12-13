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
  const recordSkippedSource = (sourcePath: string, error: string) => {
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
      recordSkippedSource(sourcePath, formatErrorMessage(error));
      return undefined;
    }
  };
  return {
    errors,
    readText,
    recordSkippedSource,
    preparedCandidates,
    clearPreparedSources() {
      sourceReader.clear();
      preparedCandidates.clear();
    },
    async isSourceExcluded(candidate, phase) {
      if (await sourceReader.isQuarantined(candidate.path)) {
        return phase !== "deep";
      }
      let prepared = preparedCandidates.get(candidate.key);
      if (!prepared || !promotionSourceCandidateMatches(prepared.candidate, candidate)) {
        const source = await rehydratePromotionCandidate(
          params.workspaceDir,
          candidate,
          recordSkippedSource,
          sourceReader,
        );
        prepared = { candidate, source };
        preparedCandidates.set(candidate.key, prepared);
      }
      return (
        prepared.source === "invalid-utf8" ||
        (phase !== "deep" && typeof prepared.source === "string")
      );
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
  const failures: Parameters<typeof appendFailedDreamingEvent>[0][] = [];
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
          onInvalidUtf8: sourceFiles.recordSkippedSource,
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
      failures.push({
        workspaceDir: params.workspaceDir,
        phase,
        error: [error, ...errors.values()].join("\n"),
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
  return { narratives, failed: failures.length > 0 };
}
