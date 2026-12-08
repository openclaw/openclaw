import { LruCache } from "../../infra/lru-cache.js";
import { normalizeCliModel } from "./helpers.js";
import type { PreparedCliRunContext } from "./types.js";

const sessionPrompts = new LruCache<string>(256);
const replyPrompts = new LruCache<{ systemPrompt: string; contextWindow?: string }>(256);

const sessionKey = (backendId: string, sessionId: string) => `${backendId}\0${sessionId}`;
const replyKey = (backendId: string, sessionId: string, modelId: string, replyId: string) =>
  `${sessionKey(backendId, sessionId)}\0${modelId}\0${replyId}`;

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
    normalizeCliModel(context.modelId, context.backendResolved.config);
  replyPrompts.set(replyKey(context.backendResolved.id, sessionId, model, replyId), {
    systemPrompt: context.systemPrompt,
    contextWindow: context.params.contextWindow,
  });
}

export function readNativeReplyPrompt(
  backendId: string,
  sessionId: string,
  normalizedCatalogModel: string,
  replyId: string,
) {
  return replyPrompts.peek(replyKey(backendId, sessionId, normalizedCatalogModel, replyId));
}
