import { z } from "zod";
import {
  setRuntimeContextDataRanges,
  type RuntimeContextDataRange,
  type UserMessage,
} from "../../../llm/types.js";
import {
  buildCurrentTurnInstructions,
  isOpenClawSystemUpdateMessage,
  OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
  STEERING_RUNTIME_CONTEXT,
  SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE,
  RUNTIME_EVENT_USER_PROMPT,
  projectRuntimeContextFragments,
  type CurrentInboundPromptContext,
  type RuntimeContextFragment,
} from "../../internal-runtime-context.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { AgentSession } from "../../sessions/agent-session.js";
import { resolveUserTranscriptMessages } from "./attempt-history.js";
import type { UserTranscriptContext } from "./attempt-llm-boundary.types.js";

/** Hidden custom transcript message that carries runtime context into model conversion. */
export type RuntimeContextCustomMessage = {
  role: "custom";
  customType: string;
  content: string;
  display: false;
  details:
    | {
        source: "openclaw-runtime-context";
        runtimeContextCarrier: true;
        fragments?: RuntimeContextFragment[];
      }
    | {
        kind: "prompt-update" | "runtime-context";
        turnScoped: boolean;
        replay?: "append";
        fragments?: never;
        dataRanges?: RuntimeContextDataRange[];
      };
  timestamp: number;
};

/** Adds turn context without separating an inline prompt header from its user text. */
export function appendCurrentInboundContext(
  context: CurrentInboundPromptContext | undefined,
  fragments: RuntimeContextFragment[],
  legacyText = fragments.map((fragment) => fragment.text).join("\n\n"),
): CurrentInboundPromptContext {
  // A space joiner binds the existing context's trailing header to the user body.
  // Later additions must precede that context in both full and resumed prompts.
  const inline = context?.promptJoiner === " ";
  const append = (text?: string) =>
    (inline ? [legacyText, text] : [text, legacyText]).filter(Boolean).join("\n\n");
  return {
    ...context,
    text: append(context?.text),
    ...(context?.resumableText !== undefined
      ? { resumableText: append(context.resumableText) }
      : {}),
    fragments: [
      ...(context?.fragments ??
        (context?.text ? [{ kind: "conversation-data" as const, text: context.text }] : [])),
      ...fragments,
    ],
  };
}

export function buildCurrentInboundPrompt(params: {
  context: CurrentInboundPromptContext | undefined;
  prompt: string;
  preferResumableText?: boolean;
}): string {
  const contextText =
    params.preferResumableText === true
      ? (params.context?.resumableText ?? params.context?.text)
      : params.context?.text;
  const prefix = contextText?.trim() ?? "";
  return [prefix, params.prompt].filter(Boolean).join(params.context?.promptJoiner ?? "\n\n");
}

/** Bind context to its queued user turn without changing user-authored bytes. */
export function attachSteeringRuntimeContext(
  message: AgentMessage,
  context: CurrentInboundPromptContext | undefined,
): void {
  if (!context) {
    return;
  }
  const fragments = (
    context.fragments ?? [{ kind: "conversation-data" as const, text: context.text }]
  ).filter((fragment) => fragment.text.trim());
  const runtimeContext = buildRuntimeContextCustomMessage(
    projectRuntimeContextFragments(fragments),
    fragments,
  );
  if (!runtimeContext) {
    return;
  }
  // The enumerable symbol survives in-memory message copies but never enters
  // transcript JSON or provider payloads. Queue cancellation stays atomic.
  for (const target of [runtimeContext, message]) {
    Object.defineProperty(target, STEERING_RUNTIME_CONTEXT, {
      configurable: true,
      enumerable: true,
      value: runtimeContext,
    });
  }
}

/** Materialize an attached carrier immediately before its owning user turn. */
export function materializeSteeringRuntimeContext(messages: AgentMessage[]): AgentMessage[] {
  if (!messages.some((message) => Reflect.get(message, STEERING_RUNTIME_CONTEXT))) {
    return messages;
  }
  const projected: AgentMessage[] = [];
  for (const message of messages) {
    const runtimeContext = Reflect.get(message, STEERING_RUNTIME_CONTEXT);
    if (runtimeContext && projected.at(-1) !== runtimeContext) {
      projected.push(runtimeContext);
    }
    projected.push(message);
  }
  return projected;
}

/** Returns the carrier bound to this queued user turn. */
export function getSteeringRuntimeContext(
  message: AgentMessage,
): RuntimeContextCustomMessage | undefined {
  return Reflect.get(message, STEERING_RUNTIME_CONTEXT);
}

/** Selects explicit producer context without interpreting any prompt text as provenance. */
export function resolveRuntimeContextPromptParts(params: {
  effectivePrompt: string;
  transcriptPrompt?: string;
  fragments?: RuntimeContextFragment[];
  allowRuntimeOnly?: boolean;
}) {
  const fragments = params.fragments?.filter((fragment) => fragment.text.trim());
  const runtimeContext = fragments?.map((fragment) => fragment.text).join("\n\n") ?? "";
  const transcriptPrompt = params.transcriptPrompt ?? params.effectivePrompt;
  const runtimeOnly =
    !transcriptPrompt.trim() && Boolean(runtimeContext) && params.allowRuntimeOnly !== false;
  const prompt = runtimeOnly
    ? RUNTIME_EVENT_USER_PROMPT
    : transcriptPrompt || params.effectivePrompt;
  return {
    prompt,
    modelPrompt:
      params.effectivePrompt && params.effectivePrompt !== prompt
        ? params.effectivePrompt
        : undefined,
    runtimeContext: runtimeContext || undefined,
    ...(runtimeOnly ? { runtimeOnly: true } : {}),
  };
}

export function buildRuntimeContextCustomMessage(
  runtimeContext: string | undefined,
  fragments?: RuntimeContextFragment[],
): RuntimeContextCustomMessage | undefined {
  const trimmedRuntimeContext = runtimeContext?.trim();
  if (!trimmedRuntimeContext) {
    return undefined;
  }
  return buildContextCustomMessage(trimmedRuntimeContext, OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE, {
    source: "openclaw-runtime-context",
    runtimeContextCarrier: true,
    ...(fragments?.length ? { fragments } : {}),
  });
}

export function buildSystemUpdateMessage(
  content: string,
  kind: "prompt-update" | "runtime-context",
  turnScoped: boolean,
  replay?: "append",
  fragments?: RuntimeContextFragment[],
): RuntimeContextCustomMessage {
  const dataRanges: RuntimeContextDataRange[] = [];
  const rendered =
    kind === "runtime-context" && fragments?.length
      ? projectRuntimeContextFragments(fragments, dataRanges)
      : content;
  return buildContextCustomMessage(rendered, SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE, {
    kind,
    turnScoped,
    ...(replay ? { replay } : {}),
    ...(dataRanges.length ? { dataRanges } : {}),
  });
}

export function queueSharedReplyInstructions(
  session: Pick<AgentSession, "agent" | "subscribe">,
  getContexts: () => readonly UserTranscriptContext[] | undefined,
  visibleMessages: (messages: AgentMessage[]) => AgentMessage[],
): void {
  session.subscribe((event) => {
    if (event.type !== "message_end" || event.message.role !== "user") {
      return;
    }
    const contexts = getContexts();
    if (!contexts || contexts.length < 2) {
      return;
    }
    const messages = visibleMessages(session.agent.state.messages);
    const current = resolveUserTranscriptMessages(messages, contexts, undefined);
    const lastAssistant = messages.findLastIndex((message) => message.role === "assistant");
    // Queue once when the second current input commits; later steers share the same note.
    if (
      !current?.has(messages.indexOf(event.message)) ||
      [...current.keys()].filter((index) => index > lastAssistant).length !== 2
    ) {
      return;
    }
    const instruction = buildCurrentTurnInstructions(
      "Multiple new user messages are awaiting this reply. In your next reply, give a separate " +
        "answer to every independent request above, in the order received. Do not answer only " +
        "the last message. If a later message clearly corrects or replaces an earlier request, " +
        "answer the corrected request instead.",
      true,
    );
    // The context lane drains after user input and commits the note before dispatch.
    session.agent.steer(
      buildSystemUpdateMessage(instruction.text, "runtime-context", false, "append", [instruction]),
    );
  });
}

const systemUpdateDetailsSchema = z.object({
  kind: z.enum(["prompt-update", "runtime-context"]),
  turnScoped: z.boolean(),
  dataRanges: z
    .array(z.object({ start: z.int().nonnegative(), end: z.int().positive() }))
    .optional(),
});

/** Preserve shipped system-update rows as operator messages on every replay. */
export function projectSystemUpdateMessage(message: AgentMessage): AgentMessage | undefined {
  if (message.role !== "custom" || !isOpenClawSystemUpdateMessage(message)) {
    return undefined;
  }
  const details = systemUpdateDetailsSchema.safeParse(message.details);
  if (!details.success) {
    return undefined;
  }
  const { kind, turnScoped, dataRanges } = details.data;
  const projected: UserMessage = {
    role: "user",
    content: message.content,
    timestamp: message.timestamp,
  };
  projected.operatorMessage = { turnScoped };
  if (kind === "runtime-context") {
    projected.runtimeContext = {};
  }
  if (kind === "runtime-context" && dataRanges?.length) {
    setRuntimeContextDataRanges(projected, dataRanges);
  }
  return projected;
}

function buildContextCustomMessage(
  content: string,
  customType: string,
  details: RuntimeContextCustomMessage["details"],
): RuntimeContextCustomMessage {
  return { role: "custom", customType, content, display: false, details, timestamp: Date.now() };
}
