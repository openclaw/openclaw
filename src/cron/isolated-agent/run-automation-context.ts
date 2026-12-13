import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { applyLegacyHeartbeatPromptContribution } from "../../infra/heartbeat-compat.js";
import { appendCronJobScratchPrompt, buildCronCommandBody } from "../run-prompt.js";
import { readCronScratchSnapshot } from "../scratch-read.js";
import { resolveCronJobsStorePathFromConfigAsync } from "../store/paths.js";
import type { CronStoredJob } from "../types.js";
import { buildCurrentConversationContextBlock } from "./run-current-context.js";

async function resolveCronAutomationMessage(params: {
  cfg: OpenClawConfig;
  job: CronStoredJob;
  agentId: string;
  runSessionKey: string;
  message: string;
  sourceSessionKey?: string;
  sourceEntry?: SessionEntry;
  storePath: string;
  assertCurrent: () => void;
}): Promise<string> {
  const { job, sourceSessionKey, sourceEntry } = params;
  const conversation =
    job.sessionTarget === "current" &&
    job.payload.kind === "agentTurn" &&
    sourceSessionKey &&
    sourceEntry
      ? await buildCurrentConversationContextBlock({
          agentId: params.agentId,
          sourceSessionEntry: sourceEntry,
          sourceSessionKey,
          storePath: params.storePath,
        })
      : undefined;
  const message = await applyLegacyHeartbeatPromptContribution({
    cfg: params.cfg,
    jobId: job.id,
    name: job.name,
    agentId: params.agentId,
    sessionKey: params.runSessionKey,
    prompt: job.payload.kind === "agentTurn" ? job.payload.message : params.message,
    assertCurrent: params.assertCurrent,
  });
  return conversation ? `${conversation}\n\n${message}` : message;
}

export async function prepareCronAutomationPrompt(
  params: Parameters<typeof resolveCronAutomationMessage>[0] &
    Pick<
      Parameters<typeof buildCronCommandBody>[0],
      "baseSessionKey" | "hookExternalContentSource" | "formattedTime" | "timeLine"
    > & { cronStorePath?: string; signal?: AbortSignal },
) {
  const message = await resolveCronAutomationMessage(params);
  const prompt = buildCronCommandBody({ ...params, message });
  const scratchSnapshot = await readCronScratchSnapshot(
    params.cronStorePath ?? (await resolveCronJobsStorePathFromConfigAsync(params.cfg)),
    { kind: "job", jobId: params.job.id, createdAtMsFallback: params.job.createdAtMs },
    {},
    { assertCurrent: params.assertCurrent, signal: params.signal },
  );
  return {
    ...prompt,
    commandBody: appendCronJobScratchPrompt(prompt.commandBody, scratchSnapshot?.state.scratch),
  };
}
