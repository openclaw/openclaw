import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import {
  runWithSessionSourceScope,
  type SessionSourceAssertion,
} from "../../../config/sessions/session-source-authority.js";
import { buildTimestampPrefix } from "../../../gateway/server-methods/agent-timestamp.js";
import {
  hasLegacyRuntimeContextEnvelope,
  RUNTIME_CONTEXT_BEGIN_MARKER,
  RUNTIME_CONTEXT_END_MARKER,
} from "../../../llm/types.js";
import { INTER_SESSION_PROMPT_PREFIX_BASE } from "../../../sessions/input-provenance.js";
import { hasPersistedMedia, MEDIA_ONLY_USER_TEXT } from "../../../sessions/user-turn-media.js";
import { buildLateMediaAttachedProjection } from "../../../sessions/user-turn-transcript.js";
import {
  readModelPromptProjection,
  projectRecordedModelPrompt,
} from "../../../sessions/user-turn-transcript.message.js";
import type { UserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.types.js";
import { memoizeFrozenPlainDataProjection } from "../../../shared/immutable-data.js";
import { isTextContentBlock } from "../../content-blocks.js";
import { readSenderArrival } from "../../date-time.js";
import {
  escapeInternalRuntimeContextDelimiters,
  OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
  projectRuntimeContextFragments,
  TURN_INSTRUCTIONS_START,
  TURN_INSTRUCTIONS_END,
} from "../../internal-runtime-context.js";
import { annotateCrossSessionMessage } from "../../replay-provenance.js";
import type { AgentMessage } from "../../runtime/index.js";
import { stripToolResultDetails } from "../../session-transcript-repair.js";
import { bindModelPromptProjectionAppend } from "../../sessions/model-prompt-projection-append.js";
import { normalizeAssistantReplayContent } from "../replay-history.js";
import {
  contentMatchesTimestampOverride,
  findActiveUserMessageIndex,
  hasNonBlankUserText,
  projectPersistedSenderMessage,
  resolveUserTranscriptMessages,
} from "./attempt-history.js";
import type { LlmBoundaryOptions, UserTranscriptContext } from "./attempt-llm-boundary.types.js";
import {
  materializeSteeringRuntimeContext,
  projectSystemUpdateMessage,
  type RuntimeContextCustomMessage,
} from "./runtime-context-prompt.js";

const runtimeContextDetailsSchema = z.object({
  source: z.literal("openclaw-runtime-context"),
  runtimeContextCarrier: z.literal(true),
  beforeUserIdempotencyKey: z.string().min(1).optional(),
  fragments: z.array(
    z.object({
      kind: z.enum(["runtime-instruction", "conversation-data", "heartbeat-outcome"]),
      text: z.string(),
    }),
  ),
});

/** A session keeps its model projection across replay and process restarts. */
export function usesEscapedRuntimeContext(sessionVersion?: number): boolean {
  if (sessionVersion === undefined || sessionVersion === 3) {
    return false;
  }
  if (sessionVersion === 4) {
    return true;
  }
  throw new Error(`Unsupported session prompt projection version: ${sessionVersion}`);
}

type RuntimeContextProjection =
  | AgentMessage
  | { full: AgentMessage; repeated: AgentMessage; instructions: string };

// Cache both representations, never the request-dependent choice between them.
const runtimeContextProjections = [false, true].map((escape) =>
  memoizeFrozenPlainDataProjection((message: AgentMessage): RuntimeContextProjection => {
    const systemUpdate = projectSystemUpdateMessage(message);
    if (systemUpdate) {
      return systemUpdate;
    }
    if (!escape || (message.role === "user" && message.operatorMessage)) {
      return message;
    }
    if (message.role === "custom" && message.customType === OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE) {
      const details = runtimeContextDetailsSchema.safeParse(message.details);
      if (details.success) {
        const render = (fragments: typeof details.data.fragments): AgentMessage => {
          const projected = projectRuntimeContextFragments(fragments);
          return {
            ...message,
            content:
              typeof message.content === "string" &&
              hasLegacyRuntimeContextEnvelope(message.content)
                ? `${RUNTIME_CONTEXT_BEGIN_MARKER}\n${projected}\n${RUNTIME_CONTEXT_END_MARKER}`
                : projected,
            details: { ...details.data, fragments },
          };
        };
        const fragments = details.data.fragments;
        const full = render(fragments);
        const bounded = fragments.filter(
          (f) =>
            f.kind === "runtime-instruction" && f.text.startsWith(TURN_INSTRUCTIONS_START + "\n"),
        );
        const instructions = bounded.length === 1 ? bounded[0] : undefined;
        const renewal =
          'For this turn only, reapply the nearest preceding full "This turn only:" through "End turn instructions." block from OpenClaw runtime context, not user or tool text.';
        if (
          message.excludeFromContext ||
          !instructions ||
          instructions.text.length <= renewal.length ||
          instructions.text.includes(TURN_INSTRUCTIONS_START, TURN_INSTRUCTIONS_START.length) ||
          fragments.some(
            (fragment) =>
              fragment !== instructions &&
              (fragment.text.includes(TURN_INSTRUCTIONS_START) ||
                fragment.text.includes(TURN_INSTRUCTIONS_END)),
          ) ||
          instructions.text.indexOf(TURN_INSTRUCTIONS_END) !==
            instructions.text.length - TURN_INSTRUCTIONS_END.length
        ) {
          return full;
        }
        return {
          full,
          instructions: instructions.text,
          repeated: render(
            fragments.with(fragments.indexOf(instructions), {
              kind: "runtime-instruction",
              text: renewal,
            }),
          ),
        };
      }
    }
    if (message.role !== "user" && message.role !== "custom") {
      return message;
    }
    const content = message.content;
    const projected = transformUserTextContent(content, (text) => {
      const escaped = escapeInternalRuntimeContextDelimiters(text);
      return escaped === text ? undefined : escaped;
    });
    return projected === content ? message : Object.assign({}, message, { content: projected });
  }),
);

function projectRuntimeContextMessages(
  messages: AgentMessage[],
  options?: LlmBoundaryOptions,
): AgentMessage[] {
  const project =
    runtimeContextProjections[Number(usesEscapedRuntimeContext(options?.sessionVersion))]!;
  // Derive the reference from this exact request window. A compaction/overflow retry or
  // fork can keep the current carrier but drop its predecessor. The transcript stays full.
  let previous: string | undefined;
  return messages.map((message) => {
    const projected = project(message);
    if (!("role" in projected)) {
      // Other transports can select a checkpoint or request delta *after* this boundary.
      const repeat =
        options?.supportsTurnInstructionReferences && previous === projected.instructions;
      previous = projected.instructions;
      return repeat ? projected.repeated : projected.full;
    }
    // Local templates may flatten runtime context and ordinary input to the same role.
    // Do not point across a quoted delimiter, operator update, or opaque content (e.g.
    // media or a tool call). A full carrier establishes a new, unambiguous anchor.
    if (previous !== undefined) {
      const content =
        (projected.role === "user" && !projected.operatorMessage) ||
        projected.role === "assistant" ||
        projected.role === "toolResult"
          ? projected.content
          : undefined;
      const text =
        typeof content === "string"
          ? content
          : content?.length === 1 && content[0]?.type === "text"
            ? content[0].text
            : undefined;
      if (
        text === undefined ||
        text.includes(TURN_INSTRUCTIONS_START) ||
        text.includes(TURN_INSTRUCTIONS_END)
      ) {
        previous = undefined;
      }
    }
    return projected;
  });
}

type PromptContextTransform = (
  messages: AgentMessage[],
  signal?: AbortSignal,
) => Promise<AgentMessage[]>;

// Match channel envelopes and previous boundary stamps to avoid double-stamping.
const BOUNDARY_TIMESTAMP_ENVELOPE_RE = /^\[.*\d{4}-\d{2}-\d{2} \d{2}:\d{2}/;
const BOUNDARY_CRON_TIME_MARKER = "Current time: ";

const projectStoredReplayMessage = memoizeFrozenPlainDataProjection((message: AgentMessage) =>
  annotateCrossSessionMessage(projectRecordedModelPrompt(message)),
);

type UserMessage = Extract<AgentMessage, { role: "user" }>;
type UserProjectionPolicy = Pick<
  LlmBoundaryOptions,
  "timezone" | "includeTimestamp" | "projectPersistedSenderContext"
>;
type ProjectUserMessage = (
  message: UserMessage,
  timestampOverride?: number,
  transcriptMessage?: AgentMessage,
) => AgentMessage;

/** The attempt publishes one model-facing projection of each immutable history message. */
export function createLlmBoundaryMessageNormalizer(policy: UserProjectionPolicy) {
  const project = (message: UserMessage, timestamp: unknown, transcriptMessage?: AgentMessage) => {
    const recorded = transcriptMessage?.role === "user" ? transcriptMessage : message;
    const arrival = policy.timezone && readSenderArrival(recorded);
    const projected = projectUserContent(
      message,
      arrival ? arrival.timestamp : timestamp,
      arrival ? { ...policy, timezone: arrival.timezone } : policy,
    );
    return policy.projectPersistedSenderContext === false
      ? projected
      : projectPersistedSenderMessage(projected, transcriptMessage);
  };
  const projectStoredUser = memoizeFrozenPlainDataProjection((message: UserMessage) =>
    project(message, message.timestamp),
  );
  const projectUser: ProjectUserMessage = (message, timestamp, transcript) =>
    timestamp === undefined && transcript === undefined
      ? projectStoredUser(message)
      : project(message, timestamp ?? message.timestamp, transcript);
  return (
    messages: AgentMessage[],
    options?: Omit<LlmBoundaryOptions, keyof UserProjectionPolicy>,
  ) => normalizeBoundaryMessages(messages, options, projectUser);
}

export function normalizeMessagesForLlmBoundary(
  messages: AgentMessage[],
  options?: LlmBoundaryOptions,
): AgentMessage[] {
  return createLlmBoundaryMessageNormalizer(options ?? {})(messages, options);
}

function normalizeBoundaryMessages(
  messages: AgentMessage[],
  options: LlmBoundaryOptions | undefined,
  projectUser: ProjectUserMessage,
): AgentMessage[] {
  const normalized = stripUnsafeBlockedRunMetadata(
    stripToolResultDetails(
      normalizeAssistantReplayContent(materializeSteeringRuntimeContext(messages)),
    ),
  );
  const userTranscriptMessages = resolveUserTranscriptMessages(
    normalized,
    options?.userTranscriptContexts,
    options?.currentUserTimestampOverride,
  );
  const replay = normalized.map((message, index) => {
    const transcript = userTranscriptMessages?.get(index);
    return transcript
      ? annotateCrossSessionMessage(projectRecordedModelPrompt(message, transcript))
      : projectStoredReplayMessage(message);
  });
  const override = options?.currentUserTimestampOverride;
  const activeUserMessageIndex = override ? findActiveUserMessageIndex(replay) : -1;
  const boundContexts: Array<{ message: AgentMessage; index: number; userKey: string }> = [];
  let rendered = replay.map((message, index) => {
    if (message.role === "custom" && message.customType === OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE) {
      const details = asOptionalObjectRecord(message.details);
      const userKey = details?.beforeUserIdempotencyKey;
      if (
        details?.source === "openclaw-runtime-context" &&
        details.runtimeContextCarrier === true &&
        typeof userKey === "string" &&
        userKey
      ) {
        boundContexts.push({ message, index, userKey });
      }
    }
    if (message.role !== "user" || message.operatorMessage) {
      return message;
    }
    const isActive = index === activeUserMessageIndex;
    const runtimeTimestamp = message.timestamp;
    const useCurrentUserTimestampOverride =
      override !== undefined &&
      (isActive ||
        (typeof override.runtimeTimestamp === "number" &&
          override.runtimeTimestamp === runtimeTimestamp)) &&
      contentMatchesTimestampOverride(message.content, override) &&
      messageRuntimeTimestampMatchesCurrentUserOverride(runtimeTimestamp, override);
    return projectUser(
      message,
      useCurrentUserTimestampOverride ? override.timestamp : undefined,
      userTranscriptMessages?.get(index),
    );
  });
  if (boundContexts.length) {
    const users = new Map<string, number>();
    rendered.forEach((message, index) => {
      if (message.role !== "user" || message.operatorMessage) {
        return;
      }
      const key = asOptionalObjectRecord(
        userTranscriptMessages?.get(index) ?? message,
      )?.idempotencyKey;
      if (typeof key === "string" && key) {
        users.set(key, index);
      }
    });
    const beforeUsers = new Map<number, AgentMessage[]>();
    const moved = new Set<number>();
    for (const context of boundContexts) {
      const userIndex = users.get(context.userKey);
      if (userIndex !== undefined && userIndex < context.index) {
        const before = beforeUsers.get(userIndex) ?? [];
        before.push(context.message);
        beforeUsers.set(userIndex, before);
        moved.add(context.index);
      }
    }
    if (moved.size) {
      rendered = rendered.flatMap((message, index) =>
        moved.has(index) ? [] : [...(beforeUsers.get(index) ?? []), message],
      );
    }
  }
  return projectRuntimeContextMessages(rendered, options);
}

type CurrentPromptBoundaryInput = {
  supportsTurnInstructionReferences?: boolean;
  sessionVersion?: number;
  prompt: string;
  timezone?: string;
  includeTimestamp?: boolean;
  currentUserTimestamp?: number;
  currentUserTranscriptMessage?: AgentMessage;
};

/** Normalizes existing transcript messages as if the current prompt were appended last. */
export function normalizeMessagesForCurrentPromptBoundary(
  params: CurrentPromptBoundaryInput & { messages: AgentMessage[] },
): AgentMessage[] {
  const { message, options } = buildCurrentPromptBoundaryInput(params);
  const normalized = normalizeMessagesForLlmBoundary([...params.messages, message], options);
  // Boundary projection owns this array; discard the synthetic tail without copying history.
  normalized.pop();
  return normalized;
}

export function normalizeCurrentPromptTextForLlmBoundary(
  params: CurrentPromptBoundaryInput,
): string {
  const { message, options } = buildCurrentPromptBoundaryInput(params);
  const [normalized] = normalizeMessagesForLlmBoundary([message], options);
  const content = (normalized as { content?: unknown } | undefined)?.content;
  return typeof content === "string" ? content : params.prompt;
}

function buildCurrentPromptBoundaryInput(params: CurrentPromptBoundaryInput): {
  message: AgentMessage;
  options: LlmBoundaryOptions;
} {
  const message = {
    role: "user",
    content: [{ type: "text", text: params.prompt }],
    timestamp: params.currentUserTimestamp ?? Date.now(),
  } as AgentMessage;
  const options: LlmBoundaryOptions = {
    supportsTurnInstructionReferences: params.supportsTurnInstructionReferences,
    sessionVersion: params.sessionVersion,
    ...(params.timezone ? { timezone: params.timezone } : {}),
    ...(params.includeTimestamp === false ? { includeTimestamp: false } : {}),
    ...(params.currentUserTranscriptMessage
      ? {
          userTranscriptContexts: [
            {
              runtimeMessage: message,
              transcriptMessage: params.currentUserTranscriptMessage,
            },
          ],
        }
      : {}),
  };
  return { message, options };
}

function transformUserTextContent(
  content: unknown,
  transform: (text: string) => string | undefined,
): unknown {
  if (typeof content === "string") {
    const replacement = transform(content);
    return replacement ?? content;
  }
  let changed = false;
  const projected = Array.isArray(content)
    ? content.map((block) => {
        const text = isTextContentBlock(block) ? transform(block.text) : undefined;
        if (text === undefined) {
          return block;
        }
        changed = true;
        return Object.assign({}, block, { text });
      })
    : content;
  return changed ? projected : content;
}

/** The model-facing text of a prompt before any recorded projection. */
export function resolveModelPromptText(params: {
  text: string;
  transcriptPrompt: string;
  modelPrompt?: string;
  prependContext?: string;
  appendContext?: string;
}): string {
  if (params.modelPrompt?.trim() && params.text === params.transcriptPrompt) {
    return params.modelPrompt;
  }
  return [params.prependContext, params.text, params.appendContext]
    .filter((value): value is string => Boolean(value?.trim()))
    .join("\n\n");
}

/** Capture the admitted prompt once; every later request reads the same transcript field. */
export function installModelPromptProjection(params: {
  session: {
    agent: { transformContext?: PromptContextTransform; state?: { messages: AgentMessage[] } };
  };
  transcriptPrompt: string;
  modelPrompt?: string;
  prependContext?: string;
  appendContext?: string;
  shouldCapturePrompt: () => boolean;
  carrier?: RuntimeContextCustomMessage;
  recorder?: UserTurnTranscriptRecorder;
  getUserTranscriptContexts?: () => readonly UserTranscriptContext[] | undefined;
  withTranscriptWrite?: <T>(write: () => Promise<T>) => Promise<T>;
  assertCurrent?: SessionSourceAssertion;
}): () => void {
  if (
    !params.recorder?.captureModelPromptProjection &&
    !params.getUserTranscriptContexts &&
    (!params.modelPrompt?.trim() || params.modelPrompt === params.transcriptPrompt) &&
    !params.prependContext?.trim() &&
    !params.appendContext?.trim()
  ) {
    return () => {};
  }
  const agent = params.session.agent;
  const originalTransformContext = agent.transformContext;
  let targetPrompt: AgentMessage | undefined;
  const resolveProjection = async (
    messages: AgentMessage[],
    assertCurrent: () => void,
    context?: UserTranscriptContext,
  ) => {
    if (!params.shouldCapturePrompt()) {
      return undefined;
    }
    const recorder = context ? context.recorder : params.recorder;
    await recorder?.waitForRuntimePersistence();
    assertCurrent();
    const recorded = recorder?.getPersistedMessage?.() ?? context?.transcriptMessage;
    if (!context && !targetPrompt) {
      const carrierIndex = params.carrier ? messages.indexOf(params.carrier) : -1;
      const promptUserIndex =
        carrierIndex < 0
          ? findActiveUserMessageIndex(messages)
          : messages.findLastIndex(
              (message, index) =>
                index < carrierIndex && message.role === "user" && !message.operatorMessage,
            );
      const key = asOptionalObjectRecord(recorded)?.idempotencyKey;
      const paired = params
        .getUserTranscriptContexts?.()
        ?.find(
          ({ transcriptMessage }) =>
            transcriptMessage === recorded ||
            (key && Reflect.get(transcriptMessage, "idempotencyKey") === key),
        )?.runtimeMessage;
      targetPrompt = params.recorder
        ? messages.find(
            (message) =>
              message === paired ||
              message === recorded ||
              (key && message.role === "user" && Reflect.get(message, "idempotencyKey") === key),
          )
        : messages[promptUserIndex];
    }
    const canonicalPrompt =
      recorded ??
      params
        .getUserTranscriptContexts?.()
        ?.find((userContext) => userContext.runtimeMessage === targetPrompt)?.transcriptMessage ??
      targetPrompt;
    const key = asOptionalObjectRecord(canonicalPrompt)?.idempotencyKey;
    const target = messages.find(
      (message) =>
        message === (context?.runtimeMessage ?? targetPrompt) ||
        message === canonicalPrompt ||
        (key && message.role === "user" && Reflect.get(message, "idempotencyKey") === key),
    );
    if (target?.role !== "user") {
      return undefined;
    }
    const firstText =
      typeof target.content === "string"
        ? target.content
        : target.content.find(isTextContentBlock)?.text;
    const targetProjection = readModelPromptProjection(target);
    const frozen = readModelPromptProjection(canonicalPrompt) ?? targetProjection;
    let text =
      frozen ??
      (firstText === undefined
        ? undefined
        : context
          ? firstText
          : resolveModelPromptText({ ...params, text: firstText }));
    // Inter-session input keeps its stored source-provenance envelope in current and replayed text.
    if (
      frozen === undefined &&
      text !== undefined &&
      firstText?.startsWith(INTER_SESSION_PROMPT_PREFIX_BASE) === true &&
      !text.includes(firstText)
    ) {
      text = firstText;
    }
    if (
      text === undefined ||
      !(
        frozen !== undefined ||
        text !== firstText ||
        // A capturing harness freezes every dispatched turn, inter-session text included.
        recorder?.captureModelPromptProjection
      )
    ) {
      return undefined;
    }
    return { target, targetProjection, frozen, text, recorder };
  };
  const carrier = params.carrier;
  const releaseCarrier =
    carrier && params.recorder?.prepareModelPromptProjection
      ? bindModelPromptProjectionAppend(carrier, () =>
          runWithSessionSourceScope(
            params.assertCurrent,
            async () => {
              const assertCurrent = () => params.assertCurrent?.();
              const projection = await resolveProjection(
                agent.state?.messages ?? [],
                assertCurrent,
              );
              const prepared =
                projection && projection.frozen === undefined
                  ? await params.recorder?.prepareModelPromptProjection?.(
                      projection.text,
                      assertCurrent,
                    )
                  : undefined;
              if (prepared?.intent.anchor.idempotencyKey && "source" in carrier.details) {
                carrier.details = {
                  ...carrier.details,
                  beforeUserIdempotencyKey: prepared.intent.anchor.idempotencyKey,
                };
              }
              return prepared;
            },
            { checkAfter: false },
          ),
        )
      : undefined;
  agent.transformContext = async (messages, signal) =>
    runWithSessionSourceScope(
      params.assertCurrent,
      async () => {
        let promptMessages = messages;
        const assertCurrent = () => {
          signal?.throwIfAborted();
          params.assertCurrent?.();
        };
        const contexts = params.getUserTranscriptContexts?.();
        // Queued users have their own recorder, not the recorder that started this attempt.
        for (let index = -1; index < (contexts?.length ?? 0); index++) {
          const context = index >= 0 ? contexts?.[index] : undefined;
          if (
            context &&
            (!context.recorder?.captureModelPromptProjection ||
              context.recorder === params.recorder)
          ) {
            continue;
          }
          const projection = await resolveProjection(promptMessages, assertCurrent, context);
          if (!projection) {
            continue;
          }
          const { target, targetProjection, frozen, recorder } = projection;
          let { text } = projection;
          const captureProjection = recorder?.captureModelPromptProjection;
          if (frozen === undefined && captureProjection) {
            const capture = () => captureProjection(text, assertCurrent);
            const captured = await (params.withTranscriptWrite
              ? params.withTranscriptWrite(capture)
              : capture());
            assertCurrent();
            const capturedText = readModelPromptProjection(captured);
            // Only an `external` harness's earlier dispatch leaves the turn at its transcript text.
            if (capturedText === undefined) {
              continue;
            }
            text = capturedText;
          }
          // Replay snapshots are immutable; only replace the runtime view.
          if (targetProjection !== text) {
            const projectedTarget = {
              ...target,
              __openclaw: {
                ...asOptionalObjectRecord(Reflect.get(target, "__openclaw")),
                modelPromptProjection: { version: 1, text },
              },
            };
            promptMessages = promptMessages.map((message) =>
              message === target ? projectedTarget : message,
            );
            if (agent.state) {
              agent.state.messages = agent.state.messages.map((message) =>
                message === target ? projectedTarget : message,
              );
            }
          }
        }
        return originalTransformContext
          ? await originalTransformContext.call(agent, promptMessages, signal)
          : promptMessages;
      },
      { checkAfter: false },
    );
  return () => {
    releaseCarrier?.();
    agent.transformContext = originalTransformContext;
  };
}

// Current text-only turns arrive as arrays; stored turns are strings. Keep their
// provider bytes identical without collapsing attachment or multi-block turns.
function canonicalizeTextOnlyUserContent(content: unknown): unknown {
  if (!Array.isArray(content) || content.length !== 1) {
    return content;
  }
  const block = content[0];
  return isTextContentBlock(block) ? block.text : content;
}

// Stamp from the message's fixed timestamp so current and historical turns share
// cache bytes. Existing channel/cron envelopes and inter-session prompts stay intact.
function stampUserTextWithMessageTimestamp(
  text: string,
  timestamp: unknown,
  timezone: string | undefined,
  includeTimestamp: boolean | undefined,
): string {
  // A resolved timezone opts the caller into stamping.
  if (
    includeTimestamp === false ||
    !timezone ||
    !text.trim() ||
    BOUNDARY_TIMESTAMP_ENVELOPE_RE.test(text) ||
    text.includes(BOUNDARY_CRON_TIME_MARKER) ||
    text.startsWith(INTER_SESSION_PROMPT_PREFIX_BASE) ||
    typeof timestamp !== "number" ||
    !Number.isFinite(timestamp)
  ) {
    return text;
  }
  const prefix = buildTimestampPrefix(new Date(timestamp), { timezone });
  return prefix ? `${prefix}${text}` : text;
}

function messageRuntimeTimestampMatchesCurrentUserOverride(
  runtimeTimestamp: unknown,
  override: NonNullable<LlmBoundaryOptions["currentUserTimestampOverride"]>,
): boolean {
  if (typeof override.runtimeTimestamp === "number") {
    return runtimeTimestamp === override.runtimeTimestamp;
  }
  if (typeof runtimeTimestamp === "number" && Number.isFinite(runtimeTimestamp)) {
    override.runtimeTimestamp = runtimeTimestamp;
  }
  return true;
}

function projectUserContent(
  message: UserMessage,
  messageTimestamp: unknown,
  policy: UserProjectionPolicy,
): AgentMessage {
  const { content } = message;
  const injectMediaText = !hasNonBlankUserText(content) && hasPersistedMedia(message);
  // Preserve the first submission's metadata when this turn becomes history.
  const transformText = (raw: string): string => {
    // Restore late-media paths only for blank media turns, never into transcript storage.
    const sourceText =
      injectMediaText && !raw.trim()
        ? (buildLateMediaAttachedProjection(message).text ?? MEDIA_ONLY_USER_TEXT)
        : raw;
    return stampUserTextWithMessageTimestamp(
      sourceText,
      messageTimestamp,
      policy.timezone,
      policy.includeTimestamp,
    );
  };

  // Stamp only the first text block; preserve all later blocks verbatim.
  let processedFirstText = false;
  let nextContent = transformUserTextContent(canonicalizeTextOnlyUserContent(content), (text) => {
    const nextText = processedFirstText ? text : transformText(text);
    processedFirstText = true;
    return nextText === text ? undefined : nextText;
  });
  if (Array.isArray(nextContent) && !processedFirstText && injectMediaText) {
    const withPlaceholder = nextContent.slice();
    withPlaceholder.unshift({ type: "text", text: transformText("") });
    nextContent = withPlaceholder;
  }
  return nextContent === content ? message : ({ ...message, content: nextContent } as AgentMessage);
}

function stripUnsafeBlockedRunMetadata(messages: AgentMessage[]): AgentMessage[] {
  let changed = false;
  const nextMessages = messages.map((message) => {
    const openclaw = asOptionalObjectRecord(Reflect.get(message, "__openclaw"));
    const blocked = asOptionalObjectRecord(openclaw?.beforeAgentRunBlocked);
    if (!blocked) {
      return message;
    }
    const safeBlocked: Record<string, unknown> = {};
    if (typeof blocked.blockedBy === "string") {
      safeBlocked.blockedBy = blocked.blockedBy;
    }
    if (typeof blocked.blockedAt === "number") {
      safeBlocked.blockedAt = blocked.blockedAt;
    }
    const nextOpenClaw = {
      ...openclaw,
      beforeAgentRunBlocked: safeBlocked,
    };
    changed = true;
    return Object.assign({}, message, {
      __openclaw: nextOpenClaw,
    });
  });
  return changed ? nextMessages : messages;
}
