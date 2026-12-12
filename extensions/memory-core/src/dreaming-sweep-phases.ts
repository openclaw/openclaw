import {
  resolveMemoryLightDreamingConfig,
  resolveMemoryRemDreamingConfig,
} from "openclaw/plugin-sdk/memory-core-host-status";
import { appendFailedDreamingEvent } from "./dreaming-events.js";
import { writeDailyDreamingPhaseBlock } from "./dreaming-markdown.js";
import type {
  DreamingPhasePreparation,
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
import { withMemoryWorkspaceLock } from "./memory-workspace-lock.js";
import { resolveAdmissionPolicy } from "./session-ingestion.js";
import {
  recordDreamingPhaseSignals,
  recordRemConsideredPhaseSignals,
} from "./short-term-promotion.js";

export async function runDreamingSweepPhases(
  params: DreamingSweepParams,
): Promise<{ narratives: PreparedDreamNarrative[]; failed: boolean; errors?: string[] }> {
  // All phases in one sweep share the same observation and report timestamp.
  const sweepNowMs =
    typeof params.nowMs === "number" && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  const admissionPolicy = resolveAdmissionPolicy(params.pluginConfig);
  const narratives: PreparedDreamNarrative[] = [];
  const errors = new Set<string>();
  let failed = false;
  const recordError = (error: string) => {
    if (!errors.has(error)) {
      errors.add(error);
      params.logger.warn(`memory-core: dreaming skipped a memory file: ${error}`);
    }
  };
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
      const phaseParams = { ...params, config, nowMs: sweepNowMs, admissionPolicy };
      if (!prepare) {
        for (const error of await ingestDreamingPhaseSignals(phaseParams)) {
          recordError(error);
        }
        return true;
      }
      // Keep source selection and report publication inside the forget boundary;
      // model work runs outside it and revalidates its inputs before publication.
      const data = await withMemoryWorkspaceLock(params.workspaceDir, async () => {
        operation = "preparing phase results";
        const prepared = await prepare(phaseParams);
        const publication = { workspaceDir: params.workspaceDir, phase, nowMs: sweepNowMs };
        operation = "writing the phase report";
        await writeDailyDreamingPhaseBlock({
          ...publication,
          workspaceFileMode: params.workspaceFileMode,
          bodyLines: [
            ...prepared.bodyLines,
            ...(errors.size > 0
              ? ["", "### Skipped memory files", ...[...errors].map((error) => `- ${error}`)]
              : []),
          ],
          hasContent: prepared.data !== undefined || errors.size > 0,
          timezone: config.timezone,
          storage: config.storage,
          onInvalidUtf8: recordError,
        });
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
  // Both phases ingest before either selects inputs, so a later ingestion cannot
  // evict recall entries an earlier phase already staged for the diary.
  const lightIngested = await runPhase("light", light);
  const remIngested = lightIngested && (await runPhase("rem", rem));
  if (lightIngested && (await runPhase("light", light, prepareLightDreaming)) && remIngested) {
    await runPhase("rem", rem, prepareRemDreaming);
  }
  return { narratives, failed, ...(errors.size > 0 ? { errors: [...errors] } : {}) };
}
