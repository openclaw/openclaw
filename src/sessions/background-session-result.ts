import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { makeZeroUsageSnapshot } from "../agents/usage.js";
import { resolveSessionWorkStartError } from "../config/sessions/lifecycle.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  persistSessionTranscriptTurn,
  type SessionTranscriptTurnPersistOptions,
} from "../config/sessions/session-accessor.js";
import {
  readTranscriptEventId,
  readTranscriptEventMessage,
} from "../config/sessions/session-accessor.sqlite-read.js";
import { withSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { findTranscriptEvent } from "../config/sessions/session-transcript-match.js";
import type { SessionTranscriptAssistantMessage } from "../config/sessions/transcript.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../shared/assistant-display-content.js";
import {
  AUTOMATION_RESULT_MODEL,
  AUTOMATION_RESULT_OUTPUT_FIELD,
  OPENCLAW_TRANSCRIPT_ARTIFACT_API,
  OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
  type SUBAGENT_COMPLETION_RESULT_KIND,
} from "../shared/transcript-only-openclaw-assistant.js";
import { isSessionControllerWorkActive } from "./session-controller.lifecycle-observation.js";
import { captureSessionTarget, runSessionMutation } from "./session-controller.lifecycle.js";

type BackgroundSessionResultCommit = { ok: true } | { ok: false; reason: string };

export type BackgroundSessionTurn = { startedAtMs: number; endedAtMs: number };

/** What printed a cron result that is not an agent's reply: a command or a script. */
export type CronResultOutput = "command" | "script";

export type BackgroundSessionResultProvenance =
  | {
      kind: "cron";
      jobId: string;
      runId: string;
      turn?: BackgroundSessionTurn;
      /** Set when the text is a command's or script's output rather than an agent's reply. */
      output?: CronResultOutput;
    }
  | { kind: typeof SUBAGENT_COMPLETION_RESULT_KIND }
  | { kind: "session"; sessionKey: string };

// The producer marker keeps the shape released rows already have; program output is named
// beside it, the one fact replay needs to show that text to the model as untrusted data.
function provenanceFields(provenance: BackgroundSessionResultProvenance | undefined) {
  if (!provenance) {
    return {};
  }
  if (provenance.kind !== "cron" || !provenance.output) {
    return { openclawAutomation: provenance };
  }
  const { output, ...producer } = provenance;
  return { openclawAutomation: producer, [AUTOMATION_RESULT_OUTPUT_FIELD]: output };
}

export async function commitBackgroundResultToSession(params: {
  agentId: string;
  sessionKey: string;
  text: string;
  prepareDisplayContent?: () => Promise<readonly Record<string, unknown>[] | undefined>;
  onMessageCommitted?: SessionTranscriptTurnPersistOptions["onMessageCommitted"];
  idempotencyKey: string;
  provenance?: BackgroundSessionResultProvenance;
  displayOnly?: true;
  config: OpenClawConfig;
  signal?: AbortSignal;
  onCommitAttempt?: () => void;
  assertCurrent?: () => void;
}): Promise<BackgroundSessionResultCommit> {
  const sessionKey = normalizeOptionalString(params.sessionKey);
  const text = normalizeOptionalString(params.text);
  const idempotencyKey = normalizeOptionalString(params.idempotencyKey);
  if (!sessionKey || !text || !idempotencyKey) {
    return { ok: false, reason: "background session result is missing required data" };
  }

  const storePath = resolveSessionStorePathCore(params.config.session?.store, {
    agentId: params.agentId,
  });

  params.assertCurrent?.();
  return await runSessionMutation({
    diagnosticLabel: "background-result",
    kind: "background-result",
    target: captureSessionTarget({
      storeScope: storePath,
      sessionKey,
      agentId: params.agentId,
    }),
    signal: params.signal,
    policy: "allow-live",
    run: async () => {
      params.assertCurrent?.();
      return withSessionEntryReadOnlyInWorker<BackgroundSessionResultCommit>(
        {
          agentId: params.agentId,
          sessionKey,
          storePath,
          readConsistency: "latest",
        },
        () => {
          params.assertCurrent?.();
          params.signal?.throwIfAborted();
        },
        async (read, owner) => {
          if (!read.ok) {
            throw read.error;
          }
          const current = read.value;
          if (!current?.sessionId) {
            return { ok: false, reason: `session deleted for sessionKey: ${sessionKey}` };
          }
          const sessionId = current.sessionId;
          const unavailable = resolveSessionWorkStartError(sessionKey, current, {
            expectedSessionId: sessionId,
            purpose: "accepted-result-settlement",
          });
          if (unavailable) {
            return { ok: false, reason: unavailable };
          }
          const scope = {
            agentId: params.agentId,
            sessionKey,
            sessionId,
            storePath,
          };
          const prior = await findTranscriptEvent(
            scope,
            { kind: "idempotency", key: idempotencyKey },
            undefined,
            "background-result",
          );
          const priorMessage = prior && readTranscriptEventMessage(prior.event);
          const priorId = prior && readTranscriptEventId(prior.event);
          if (prior && (!priorMessage || !priorId)) {
            return { ok: false, reason: "background result transcript identity is unavailable" };
          }
          const displayContent = priorMessage
            ? undefined
            : (await params.prepareDisplayContent?.())?.map((block) => Object.assign({}, block));
          const message = {
            role: "assistant",
            content: [{ type: "text", text }],
            ...(displayContent ? { [ASSISTANT_DISPLAY_CONTENT_FIELD]: displayContent } : {}),
            api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
            provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
            model: AUTOMATION_RESULT_MODEL,
            usage: makeZeroUsageSnapshot(),
            stopReason: "stop",
            timestamp: Date.now(),
            idempotencyKey,
            ...(params.displayOnly
              ? { excludeFromContext: true }
              : isSessionControllerWorkActive(storePath, [sessionKey, sessionId], params.agentId)
                ? { excludeFromContext: true, openclawModelPlacement: "pending" as const }
                : {}),
            ...provenanceFields(params.provenance),
          } satisfies SessionTranscriptAssistantMessage & {
            idempotencyKey: string;
            openclawAutomation?: BackgroundSessionResultProvenance;
            openclawAutomationOutput?: CronResultOutput;
            openclawModelPlacement?: "pending";
          };
          owner.assertCurrent();
          params.assertCurrent?.();
          params.onCommitAttempt?.();
          const committed = await persistSessionTranscriptTurn(scope, {
            cwd: current.spawnedCwd,
            expectedSessionId: sessionId,
            expectedLifecycleRevision: current.lifecycleRevision ?? null,
            assertCurrent: () => {
              owner.assertCurrent();
              params.assertCurrent?.();
              params.signal?.throwIfAborted();
            },
            messages: [
              {
                message: priorMessage
                  ? {
                      ...priorMessage,
                      content: message.content,
                      ...provenanceFields(params.provenance),
                    }
                  : message,
                idempotencyLookup: "scan",
                ...(priorId
                  ? {
                      eventId: priorId,
                      predicate: {
                        kind: "active-entry" as const,
                        entryId: priorId,
                        errorMessage: "background result no longer owns the active transcript",
                      },
                    }
                  : {}),
              },
            ],
            touchSessionEntry: true,
            sessionLifecyclePatch: {
              lastInteractionAt: message.timestamp,
              lastActivityAt: message.timestamp,
            },
            updateMode: "inline",
            publishWhen: params.prepareDisplayContent ? "always" : undefined,
            config: params.config,
            onMessageCommitted: params.onMessageCommitted,
          });
          const appended = committed.messages[0];
          return appended
            ? { ok: true }
            : {
                ok: false,
                reason: committed.rejectedReason ?? "background result was not committed",
              };
        },
      );
    },
  });
}
