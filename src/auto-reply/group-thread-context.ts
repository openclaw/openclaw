import { AsyncLocalStorage } from "node:async_hooks";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { ExecutionIdentityAdmissionToken } from "../audit/execution-identity-admission.js";
import type {
  PluginHookMessageContext,
  PluginHookMessageSendingEvent,
} from "../plugins/hook-message.types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { TurnAdoptionLifecycle } from "./get-reply-options.types.js";
import type { FinalizedMsgContext } from "./templating.js";
import type { ReplyPayload } from "./types.js";

export type GroupThreadParticipant = { agentId: string; name: string };
export type GroupThreadTurn = GroupThreadParticipant & {
  round: number;
  messageId: string;
  digest?: string;
};

type GroupThreadRunState = {
  runId?: string;
  executionIdentityToken?: ExecutionIdentityAdmissionToken;
};

type GroupThreadScope = {
  turn: GroupThreadTurn;
  participant?: GroupThreadParticipant;
  recordReply: (payload: ReplyPayload) => void;
  formatReply?: (text: string, participant: GroupThreadParticipant) => string;
  adopt?: (lifecycle: TurnAdoptionLifecycle) => Promise<void>;
  observeInboundMedia?: (source: string) => void;
  dispatch?: { ctx: FinalizedMsgContext; runState: GroupThreadRunState };
};

const turns = resolveGlobalSingleton(
  Symbol.for("openclaw.groupThreadContext"),
  () => new AsyncLocalStorage<GroupThreadScope & { active: boolean }>(),
);

type ToolReplySource = {
  matches: (event: PluginHookMessageSendingEvent, context: PluginHookMessageContext) => boolean;
  format: (text: string) => string;
};
type ToolReplyCapture = {
  observed: boolean;
  text?: string;
  source?: ToolReplySource;
};
const toolReplies = resolveGlobalSingleton(
  Symbol.for("openclaw.groupThreadToolReplies"),
  () => new AsyncLocalStorage<ToolReplyCapture>(),
);

export async function captureGroupThreadToolReply<T>(
  run: () => Promise<T>,
  source?: ToolReplySource,
): Promise<{ result: T; observed: boolean; text?: string }> {
  if (!currentScope()) {
    return { result: await run(), observed: false };
  }
  const capture: ToolReplyCapture = { observed: false, source };
  const result = await toolReplies.run(capture, run);
  return { result, observed: capture.observed, text: capture.text };
}

export function bindGroupThreadToolReply<T>(run: () => T): () => T {
  const capture = toolReplies.getStore();
  return capture ? () => toolReplies.run(capture, run) : run;
}

export function finalizeGroupThreadToolReply(
  text: string | undefined,
  event: PluginHookMessageSendingEvent,
  context: PluginHookMessageContext,
): string | undefined {
  const capture = toolReplies.getStore();
  let content = text;
  if (capture && currentScope() && (!capture.source || capture.source.matches(event, context))) {
    if (content?.trim()) {
      content = capture.source?.format(content) ?? content;
    }
    capture.observed = true;
    capture.text = content === undefined ? undefined : truncateUtf16Safe(content, 4_000);
  }
  return content;
}

export function withGroupThreadTurn<T>(scope: GroupThreadScope, run: () => Promise<T>): Promise<T> {
  const owned = { ...scope, active: true };
  return turns.run(owned, async () => {
    try {
      return await run();
    } finally {
      owned.active = false;
    }
  });
}

export function bindGroupThreadTurn(): (<T>(run: () => Promise<T>) => Promise<T>) | undefined {
  const scope = turns.getStore();
  return scope?.active ? (run) => turns.run(scope, run) : undefined;
}

function currentScope(): GroupThreadScope | undefined {
  const scope = turns.getStore();
  return scope?.active ? scope : undefined;
}

export function getGroupThreadTurn(): GroupThreadTurn | undefined {
  return currentScope()?.turn;
}

export function getGroupThreadParticipant(): GroupThreadParticipant | undefined {
  return currentScope()?.participant;
}

export async function adoptGroupThreadRoot(
  lifecycle: TurnAdoptionLifecycle | undefined,
): Promise<void> {
  if (lifecycle) {
    await currentScope()?.adopt?.(lifecycle);
  }
}

export function bindGroupThreadDispatchContext(
  ctx: FinalizedMsgContext,
  observeInboundMedia?: (source: string) => void,
): GroupThreadRunState {
  const runState: GroupThreadRunState = {};
  const scope = currentScope();
  if (scope) {
    scope.dispatch = { ctx, runState };
    scope.observeInboundMedia = observeInboundMedia;
  }
  return runState;
}

export function observeGroupThreadMedia(ctx: FinalizedMsgContext, source: string): void {
  const scope = currentScope();
  if (scope?.dispatch?.ctx === ctx) {
    scope.observeInboundMedia?.(source);
  }
}

export function getGroupThreadDispatchContext(): GroupThreadScope["dispatch"] {
  return currentScope()?.dispatch;
}

export function getGroupThreadDeliverySession():
  | { agentId: string; sessionKey: string }
  | undefined {
  const ctx = currentScope()?.dispatch?.ctx;
  return ctx?.AgentId && ctx.SessionKey
    ? { agentId: ctx.AgentId, sessionKey: ctx.SessionKey }
    : undefined;
}

export function recordGroupThreadReply(payload: ReplyPayload): void {
  currentScope()?.recordReply(payload);
}

export function formatGroupThreadReply(text: string): string {
  const scope = currentScope();
  if (!scope?.participant || !scope.formatReply) {
    return text;
  }
  const label = scope.formatReply("", scope.participant);
  return label && text.startsWith(label) ? text : scope.formatReply(text, scope.participant);
}
