import { LruCache } from "../../infra/lru-cache.js";
import type { ResolvedCliBackend } from "../cli-backends.js";
import { isClaudeCliBackendId, normalizeCliModel } from "./helpers.js";
import type { PreparedCliRunContext } from "./types.js";

const sessionPrompts = new LruCache<string>(256);
const replyPrompts = new LruCache<{ systemPrompt: string; contextWindow?: string }>(256);

const sessionKey = (backendId: string, sessionId: string) => `${backendId}\0${sessionId}`;
const replyKey = (backendId: string, sessionId: string, modelId: string, replyId: string) =>
  `${sessionKey(backendId, sessionId)}\0${modelId}\0${replyId}`;

export function resolveCliModelSelection(modelId: string, backend: ResolvedCliBackend) {
  const suffix = "[1m]";
  const supportsSuffix = isClaudeCliBackendId(backend.id) && backend.resolveModelId !== undefined;
  const explicitWindow = supportsSuffix && modelId.endsWith(suffix);
  const normalized = normalizeCliModel(
    explicitWindow ? modelId.slice(0, -suffix.length) : modelId,
    backend.config,
  );
  const aliasWindow = supportsSuffix && normalized.endsWith(suffix);
  return {
    modelId: aliasWindow ? normalized.slice(0, -suffix.length) : normalized,
    contextWindow: explicitWindow || aliasWindow ? "1m" : undefined,
  };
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
  const selection = resolveCliModelSelection(
    context.params.nativeModelId ?? context.modelId,
    context.backendResolved,
  );
  replyPrompts.set(replyKey(context.backendResolved.id, sessionId, selection.modelId, replyId), {
    systemPrompt: context.systemPrompt,
    contextWindow: context.params.contextWindow ?? selection.contextWindow,
  });
}

export function readNativeReplyPrompt(
  backend: ResolvedCliBackend,
  sessionId: string,
  normalizedCatalogModel: string,
  replyId: string,
) {
  const selection = resolveCliModelSelection(normalizedCatalogModel, backend);
  return replyPrompts.peek(replyKey(backend.id, sessionId, selection.modelId, replyId));
}
