import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readPersistedMediaFacts } from "../../media/media-facts.js";
import { resolveAttemptFsWorkspaceOnly } from "../embedded-agent-runner/run/attempt-prompt-helpers.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "../tool-fs-policy.js";
import type { AgentHarnessHostCapabilities } from "./host-capability-types.js";
import { bindHarnessReplyMedia } from "./reply-media.js";

export function bindHarnessMedia(params: {
  attempt: Partial<EmbeddedRunAttemptParams>;
  inputAudio?: boolean;
  config?: OpenClawConfig;
  assertActive: () => void;
  signal: AbortSignal;
}) {
  const { attempt, config, assertActive } = params;
  const attemptSignal = attempt.abortSignal;
  const inputWorkspaceDir = attempt.workspaceDir;
  const inputTimeoutMs = attempt.timeoutMs;
  const initialInput = {
    media: structuredClone(attempt.inputAttachmentMedia ?? attempt.media),
    userTurnTranscriptRecorder: attempt.userTurnTranscriptRecorder,
  };
  const resolveInputAttachmentMedia = async () => {
    assertActive();
    attemptSignal?.throwIfAborted();
    const recorder = initialInput.userTurnTranscriptRecorder;
    const message = (await recorder?.resolveMessage()) ?? recorder?.message;
    assertActive();
    attemptSignal?.throwIfAborted();
    const media = structuredClone(
      (message ? readPersistedMediaFacts(message) : undefined) ?? initialInput.media ?? [],
    );
    return Object.freeze(media.map((fact) => Object.freeze(fact)));
  };
  const inputPolicyEligible =
    !attempt.sandbox?.enabled &&
    !attempt.requireWorkspaceOnly &&
    !attempt.modelRun &&
    attempt.promptMode !== "none" &&
    (!attempt.permissionMode || attempt.permissionMode === "full") &&
    !resolveEffectiveToolFsWorkspaceOnly({ cfg: config, agentId: attempt.agentId });
  let inputReadAllowed = false;
  const prepareInputAttachments: AgentHarnessHostCapabilities["prepareInputAttachments"] =
    inputWorkspaceDir && inputTimeoutMs !== undefined
      ? async (request) => {
          const assertCurrent = () => {
            assertActive();
            attemptSignal?.throwIfAborted();
            request.signal?.throwIfAborted();
            request.assertCurrent();
          };
          assertCurrent();
          if (!inputReadAllowed || !inputPolicyEligible) {
            return undefined;
          }
          const { prepareAgentWorkspaceAttachments } = await import("../workspace-access.js");
          assertCurrent();
          const result = await prepareAgentWorkspaceAttachments({
            workspaceDir: inputWorkspaceDir,
            localExecution: { config, readAllowed: inputReadAllowed, maxChars: request.maxChars },
            turn: {
              ...(request.turn ?? initialInput),
              config,
              timeoutMs: inputTimeoutMs,
              abortSignal: request.signal ?? attemptSignal,
            },
            assertCurrent,
          });
          assertCurrent();
          return result;
        }
      : undefined;
  let prepareInputAudio: AgentHarnessHostCapabilities["prepareInputAudio"];
  let prepareContextMedia: AgentHarnessHostCapabilities["prepareContextMedia"];
  if (attempt.workspaceDir && attempt.model) {
    const contextMedia = {
      config,
      workspaceDir: attempt.sandbox?.enabled ? attempt.sandbox.workspaceDir : attempt.workspaceDir,
      agentWorkspaceDir: attempt.workspaceDir,
      modelInput: attempt.model.input,
      agentId: attempt.agentId,
      sessionKey: attempt.sessionKey,
      sessionId: attempt.sessionId,
      channelId: attempt.messageChannel ?? attempt.messageProvider,
      accountId: attempt.agentAccountId,
      workspaceOnly: resolveAttemptFsWorkspaceOnly({
        config,
        sessionAgentId: attempt.agentId,
        requireWorkspaceOnly: attempt.requireWorkspaceOnly,
        admittedRunContext: attempt.admittedRunContext,
      }),
      permissionMode: attempt.permissionMode,
      ...(attempt.sandbox?.enabled && attempt.sandbox.fsBridge
        ? {
            sandbox: {
              root: attempt.sandbox.workspaceDir,
              bridge: attempt.sandbox.fsBridge,
            },
          }
        : {}),
    };
    const assertCurrent = () => {
      assertActive();
      attempt.abortSignal?.throwIfAborted();
    };
    if (params.inputAudio && !attempt.skipPreparedUserTurnMessage) {
      prepareInputAudio = async () => {
        assertCurrent();
        const { prepareHarnessInputAudio } = await import("./context-media-runtime.js");
        const recorded = await resolveInputAttachmentMedia();
        assertCurrent();
        // Reply preparation can attach more recordings than the saved message lists.
        const recordings = (facts: typeof recorded | undefined) =>
          facts?.filter((fact) => fact.nativeAudio).length ?? 0;
        const media = [attempt.inputAttachmentMedia, attempt.media].reduce<typeof recorded>(
          (best, facts) => (facts && recordings(facts) > recordings(best) ? facts : best),
          recorded,
        );
        const clips = await prepareHarnessInputAudio({
          ...contextMedia,
          media,
          signal: params.signal,
        });
        assertCurrent();
        return clips;
      };
    }
    prepareContextMedia = async (request) => {
      assertCurrent();
      const { prepareHarnessContextMedia } = await import("./context-media-runtime.js");
      assertCurrent();
      const result = await prepareHarnessContextMedia({
        ...request,
        ...contextMedia,
        assertCurrent,
        signal: attemptSignal,
      });
      assertCurrent();
      return result;
    };
  }
  const prepareReplyMedia = bindHarnessReplyMedia(params);
  const fitCurrentInput: AgentHarnessHostCapabilities["fitCurrentInput"] = async (request) => {
    assertActive();
    const { fitOversizedCurrentInput } = await import("./current-input-budget.js");
    return await fitOversizedCurrentInput(request);
  };
  return {
    capabilities: {
      resolveInputAttachmentMedia,
      fitCurrentInput,
      ...(prepareContextMedia ? { prepareContextMedia } : {}),
      ...(prepareInputAudio ? { prepareInputAudio } : {}),
      ...(prepareInputAttachments ? { prepareInputAttachments } : {}),
      ...(prepareReplyMedia ? { prepareReplyMedia } : {}),
    },
    setInputAttachmentReadAllowed: (allowed: boolean) => {
      assertActive();
      inputReadAllowed = allowed;
    },
  };
}
