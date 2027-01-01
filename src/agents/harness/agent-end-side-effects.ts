import { readActiveTranscriptEntryAnchor } from "../../config/sessions/session-accessor.sqlite-transcript-admitted-read.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import { captureOwnedTranscriptWriteAssertion } from "../../config/sessions/transcript-write-context.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { warnPluginSdkDeprecation } from "../../plugins/sdk-deprecation.js";
import { consumeRunSkillUsage } from "../../skills/runtime/run-usage.js";
import type { EmbeddedForegroundPromptContext } from "../embedded-agent-runner/run/params.js";
import {
  completedTurnMessageAnchor,
  type CompletedTurnMessageAnchor,
} from "../sessions/session-manager-message-anchor.js";
import {
  awaitAgentHarnessAgentEndHook,
  runAgentHarnessAgentEndHook,
} from "./lifecycle-hook-helpers.js";
import { bindAgentHarnessHookMessages, takeHookMessageLoader } from "./lifecycle-hook-messages.js";

const log = createSubsystemLogger("agents/harness");

type CompletedTurnSource = Pick<
  TranscriptEntryAnchor,
  "agentId" | "sessionId" | "sessionKey" | "storePath" | "entryId"
>;

type BaseAgentEndSideEffectsParams = Parameters<typeof runAgentHarnessAgentEndHook>[0];
type AgentEndSideEffectsParams = Omit<BaseAgentEndSideEffectsParams, "ctx"> & {
  [completedTurnMessageAnchor]?: CompletedTurnMessageAnchor;
  completedTurnSource?: CompletedTurnSource;
  /** @deprecated Set `completedTurnSource`. Removal is pending until published plugins have migrated. */
  skillExperienceReviewSource?: CompletedTurnSource;
  ctx: BaseAgentEndSideEffectsParams["ctx"] & {
    authProfileId?: string;
    /** @deprecated Set `event.modelIterations`. Removal is pending until published plugins have migrated. */
    modelIterations?: number;
    modelContextWindowTokens?: number;
    /** @deprecated Set `toolNames`. Removal is pending until published plugins have migrated. */
    skillWorkshopAvailable?: boolean;
    compacted?: boolean;
    foregroundPromptContext?: EmbeddedForegroundPromptContext;
  };
};

function prepareAgentEnd(params: AgentEndSideEffectsParams): AgentEndSideEffectsParams {
  const { skillExperienceReviewSource, ...rest } = params;
  const { modelIterations, skillWorkshopAvailable, ...ctx } = params.ctx;
  for (const [method, replacement, used] of [
    ["ctx.modelIterations", "event.modelIterations", modelIterations !== undefined],
    ["ctx.skillWorkshopAvailable", "ctx.toolNames", skillWorkshopAvailable !== undefined],
    [
      "skillExperienceReviewSource",
      "completedTurnSource",
      skillExperienceReviewSource !== undefined,
    ],
  ] as const) {
    if (used) {
      warnPluginSdkDeprecation({ family: "agent-end-side-effects", method, replacement });
    }
  }
  const { modelIterations: reportedIterations, ...reported } = params.event;
  const iterations = reportedIterations ?? modelIterations;
  const skillsUsed = consumeRunSkillUsage(ctx.runId).map(({ name, source, activation }) => ({
    name,
    source,
    activation,
  }));
  const loadMessages = takeHookMessageLoader(params.event);
  const event = {
    ...reported,
    ...(iterations !== undefined ? { modelIterations: iterations } : {}),
    ...(skillsUsed.length > 0 ? { skillsUsed } : {}),
  };
  const completedTurnSource = params.completedTurnSource ?? skillExperienceReviewSource;
  return {
    ...rest,
    ...(completedTurnSource ? { completedTurnSource } : {}),
    event: loadMessages ? bindAgentHarnessHookMessages(event, loadMessages) : event,
    ctx:
      ctx.toolNames === undefined && skillWorkshopAvailable === true
        ? { ...ctx, toolNames: ["skill_workshop"] }
        : ctx,
  };
}

function warnSideEffectFailure(error: unknown): void {
  log.warn(`agent end side effect failed: ${String(error)}`);
}

function readCompletedTurnNative(
  params: AgentEndSideEffectsParams,
): TranscriptEntryAnchor | undefined {
  if (!params.completedTurnSource) {
    return undefined;
  }
  try {
    return readActiveTranscriptEntryAnchor(params.completedTurnSource);
  } catch (error) {
    warnSideEffectFailure(error);
    return undefined;
  }
}

async function readCompletedTurn(
  params: AgentEndSideEffectsParams,
): Promise<TranscriptEntryAnchor | undefined> {
  const source = params.completedTurnSource;
  if (!source) {
    return undefined;
  }
  try {
    const committed = params[completedTurnMessageAnchor];
    const assertCurrent = committed?.assertCurrent ?? captureOwnedTranscriptWriteAssertion(source);
    assertCurrent();
    if (committed) {
      return committed.anchor;
    }
    const anchor = await readActiveTranscriptEntryAnchorAsync(source);
    assertCurrent();
    return anchor;
  } catch (error) {
    warnSideEffectFailure(error);
    return undefined;
  }
}

function withCompletedTurn(
  params: AgentEndSideEffectsParams,
  anchor: TranscriptEntryAnchor | undefined,
): AgentEndSideEffectsParams {
  return anchor
    ? {
        ...params,
        ctx: {
          ...params.ctx,
          completedTurn: { sessionId: anchor.sessionId, entryId: anchor.entryId },
        },
      }
    : params;
}

async function prepareWithCompletedTurn(
  params: AgentEndSideEffectsParams,
): Promise<AgentEndSideEffectsParams> {
  const prepared = prepareAgentEnd(params);
  return withCompletedTurn(prepared, await readCompletedTurn(prepared));
}

/** @deprecated Await runAgentEndSideEffectsAsync. Removal is pending until published plugins have migrated. */
export function runAgentEndSideEffects(params: AgentEndSideEffectsParams): void {
  warnPluginSdkDeprecation({
    family: "agent-end-side-effects",
    method: "runAgentEndSideEffects",
    replacement: "await runAgentEndSideEffectsAsync",
  });
  const prepared = prepareAgentEnd(params);
  runAgentHarnessAgentEndHook(withCompletedTurn(prepared, readCompletedTurnNative(prepared)));
}

export async function runAgentEndSideEffectsAsync(
  params: AgentEndSideEffectsParams,
): Promise<void> {
  runAgentHarnessAgentEndHook(await prepareWithCompletedTurn(params));
}

export async function awaitAgentEndSideEffects(params: AgentEndSideEffectsParams): Promise<void> {
  await awaitAgentHarnessAgentEndHook(await prepareWithCompletedTurn(params));
}
