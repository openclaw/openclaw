import { ok } from "@openclaw/normalization-core/result";
import { isMediaUnderstandingSkipError } from "../../packages/media-understanding-common/src/errors.js";
import { formatModelDecisionLabel } from "../../packages/media-understanding-common/src/format.js";
import type {
  MediaAttachment,
  MediaAttachmentDisposition,
  MediaAttachmentProcessing,
  MediaUnderstandingModelDecision,
  MediaUnderstandingOutput,
} from "../../packages/media-understanding-common/src/types.js";
import { isProviderAuthError } from "../agents/model-auth-runtime-shared.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { MediaUnderstandingModelConfig } from "../config/types.tools.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import { logWarn } from "../logger.js";
import {
  failedAttachmentDisposition,
  readAudioApiKeyFailure,
} from "./media-attachment-outcomes.js";
import { assertMediaExecutionCurrent, resolvePinnedAudioAuthDir } from "./provider-execution.js";
import type { ResolvedMediaModelEntry } from "./resolve.js";
import { buildModelDecision, runCliEntry, runProviderEntry } from "./runner.entries.js";

function describeModelDecision(decision: MediaUnderstandingModelDecision): string {
  return formatModelDecisionLabel(decision) ?? decision.type;
}

function describeFailureCategory(error: unknown): string {
  if (
    isProviderAuthError(error) ||
    (error instanceof Error && error.message.startsWith("No credentials found for profile"))
  ) {
    return "missing auth";
  }
  const disposition = failedAttachmentDisposition(error);
  if (disposition.kind === "failed" && disposition.status !== undefined) {
    return `HTTP ${disposition.status}`;
  }
  const exitCode =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof exitCode === "number" ? `exit ${exitCode}` : "failed";
}

function warnEarlierFailures(
  capability: string,
  chosen: MediaUnderstandingModelDecision,
  failedEntries: string[],
): void {
  if (failedEntries.length === 0) {
    return;
  }
  logWarn(
    `media-understanding: ${capability} used ${describeModelDecision(chosen)} after earlier entries failed: ${failedEntries.join("; ")}`,
  );
}

export async function runAttachmentEntries(
  params: Omit<
    Parameters<typeof runProviderEntry>[0],
    "entry" | "attachmentIndex" | "configuredModelIndex" | "secretOwnerId"
  > & {
    ctx: MsgContext;
    attachment: MediaAttachment;
    entries: Iterable<ResolvedMediaModelEntry> | AsyncIterable<ResolvedMediaModelEntry>;
    automaticAudio: boolean;
  },
): Promise<{
  output: MediaUnderstandingOutput | null;
  attempts: MediaUnderstandingModelDecision[];
  processing: MediaAttachmentProcessing;
  failed?: MediaAttachmentDisposition;
}> {
  const { entries, capability } = params;
  const attachmentIndex = params.attachment.index;
  const attempts: MediaUnderstandingModelDecision[] = [];
  const failedEntries: string[] = [];
  let processing: MediaAttachmentProcessing = "omitted";
  let failed: MediaAttachmentDisposition | undefined;
  const recordFailure = async (
    entry: MediaUnderstandingModelConfig,
    entryType: "provider" | "cli",
    error: unknown,
    skipMissingAuth = false,
  ) => {
    const missingAuth = skipMissingAuth && isProviderAuthError(error, "missing-provider-auth");
    const provider =
      !failed && capability === "audio"
        ? await readAudioApiKeyFailure(error, params.agentDir)
        : undefined;
    if (missingAuth && !provider) {
      return;
    }
    failed ??= provider
      ? { kind: "failed", apiKeyRequired: provider }
      : failedAttachmentDisposition(error);
    const decision = buildModelDecision({
      entry,
      entryType,
      outcome: "failed",
      reason: String(error),
    });
    attempts.push(decision);
    if (!params.automaticAudio) {
      failedEntries.push(`${describeModelDecision(decision)} (${describeFailureCategory(error)})`);
    }
  };
  for await (const candidate of entries) {
    const { entry } = candidate;
    const entryType = entry.type ?? (entry.command ? "cli" : "provider");
    try {
      const attempt =
        entryType === "cli"
          ? ok(await runCliEntry({ ...params, entry }))
          : await runProviderEntry({
              ...params,
              agentDir:
                params.agentDir ??
                (params.capability === "audio"
                  ? await resolvePinnedAudioAuthDir(params.cfg, entry, params.ctx.SessionKey)
                  : undefined),
              entry,
              attachmentIndex,
              configuredModelIndex: candidate.configuredModelIndex,
              secretOwnerId: candidate.secretOwnerId,
            });
      assertMediaExecutionCurrent(params.execution);
      if (!attempt.ok) {
        await recordFailure(entry, entryType, attempt.error, params.automaticAudio);
        continue;
      }
      const result = attempt.value;
      processing = "completed";
      if (result?.text) {
        const decision = buildModelDecision({ entry, entryType, outcome: "success" });
        if (result.provider) {
          decision.provider = result.provider;
        }
        decision.model = result.model;
        if (result.requestedBackend) {
          decision.requestedBackend = result.requestedBackend;
        }
        if (result.observedBackend) {
          decision.observedBackend = result.observedBackend;
        }
        warnEarlierFailures(capability, decision, failedEntries);
        attempts.push(decision);
        return { output: result, attempts, processing };
      }
      attempts.push(
        buildModelDecision({ entry, entryType, outcome: "skipped", reason: "empty output" }),
      );
    } catch (err) {
      assertMediaExecutionCurrent(params.execution);
      if (isMediaUnderstandingSkipError(err)) {
        attempts.push(
          buildModelDecision({
            entry,
            entryType,
            outcome: "skipped",
            reason: `${err.reason}: ${err.message}`,
          }),
        );
        if (shouldLogVerbose()) {
          logVerbose(`Skipping ${capability} model due to ${err.reason}: ${err.message}`);
        }
      } else {
        await recordFailure(entry, entryType, err);
        if (shouldLogVerbose()) {
          logVerbose(`${capability} understanding failed: ${String(err)}`);
        }
      }
    }
    if (params.automaticAudio && entryType === "provider") {
      break;
    }
  }

  return { output: null, attempts, processing, failed };
}
