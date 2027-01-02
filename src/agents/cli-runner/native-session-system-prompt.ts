import { LruCache } from "../../infra/lru-cache.js";
import type { ResolvedCliBackend } from "../cli-backends.js";
import { findCliModelAlias, isClaudeCliBackendId, normalizeCliModel } from "./helpers.js";
import type { PreparedCliRunContext } from "./types.js";

const sessionPrompts = new LruCache<string>(256);
const replyPrompts = new LruCache<
  Pick<PreparedCliRunContext, "systemPrompt" | "silenceGuidance"> & { contextWindow?: string }
>(256);

const sessionKey = (backendId: string, sessionId: string) => `${backendId}\0${sessionId}`;
function withoutWindowSuffix(model: string, backend: ResolvedCliBackend): string {
  const suffix = "[1m]";
  return isClaudeCliBackendId(backend.id) && backend.resolveModelId && model.endsWith(suffix)
    ? model.slice(0, -suffix.length)
    : model;
}

function replyKey(
  backend: ResolvedCliBackend,
  sessionId: string,
  resolvedModel: string,
  replyId: string,
) {
  return `${sessionKey(backend.id, sessionId)}\0${withoutWindowSuffix(resolvedModel, backend)}\0${replyId}`;
}

export function resolveCliModelSelection(modelId: string, backend: ResolvedCliBackend) {
  const requested = modelId.trim();
  const exact = findCliModelAlias(requested, backend.config);
  const selected = exact || requested;
  const bare = withoutWindowSuffix(selected, backend);
  if (bare === selected) {
    return { modelId: selected, contextWindow: undefined };
  }
  const model = exact ? bare : normalizeCliModel(bare, backend.config);
  return { modelId: withoutWindowSuffix(model, backend), contextWindow: "1m" };
}

export function rememberNativeSessionSystemPrompt(
  backendId: string,
  sessionId: string,
  systemPrompt: string,
): void {
  sessionPrompts.set(sessionKey(backendId, sessionId), systemPrompt);
}

export function recallNativeSessionSystemPrompt(
  backendId: string,
  sessionId: string,
): string | undefined {
  return sessionPrompts.peek(sessionKey(backendId, sessionId));
}

export function rememberNativeReplyPrompt(
  context: PreparedCliRunContext,
  sessionId: string,
  replyId: string,
): void {
  const model =
    context.params.nativeModelId ??
    resolveCliModelSelection(context.modelId, context.backendResolved).modelId;
  replyPrompts.set(replyKey(context.backendResolved, sessionId, model, replyId), {
    systemPrompt: context.systemPrompt,
    silenceGuidance: context.silenceGuidance,
    contextWindow: context.params.contextWindow,
  });
}

export function readNativeReplyPrompt(
  backend: ResolvedCliBackend,
  sessionId: string,
  normalizedCatalogModel: string,
  replyId: string,
) {
  return replyPrompts.peek(replyKey(backend, sessionId, normalizedCatalogModel, replyId));
}
