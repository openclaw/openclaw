import {
  resolveClaudeHaiku55ModelIdentity,
  resolveClaudeOpus55ModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet55ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
} from "openclaw/plugin-sdk/claude-model-runtime";
import type { ProviderModelProfileClassesContext } from "openclaw/plugin-sdk/plugin-entry";

type ClaudeModelRef = Parameters<typeof resolveClaudeOpus5ModelIdentity>[0];

function isClaudeOpusSonnet5Release(ref: ClaudeModelRef): boolean {
  const identity = resolveClaudeOpus5ModelIdentity(ref) ?? resolveClaudeSonnet5ModelIdentity(ref);
  return /^claude-(?:opus|sonnet)-5(?:-\d{8})?(?:-v\d+:\d+)?$/.test(identity ?? "");
}

export function matchesClaudeOpusSonnet5Profile(ref: ClaudeModelRef): boolean {
  return (
    isClaudeOpusSonnet5Release(ref) &&
    (ref.params?.canonicalModelId === undefined || isClaudeOpusSonnet5Release({ id: ref.id }))
  );
}

export function resolveModelProfileClasses(
  ctx: ProviderModelProfileClassesContext,
): readonly string[] | undefined {
  const ref = {
    id: ctx.modelId,
    ...(ctx.catalogCanonicalModelId === undefined
      ? {}
      : { params: { canonicalModelId: ctx.catalogCanonicalModelId } }),
  };
  const family = resolveClaudeOpus55ModelIdentity(ref)
    ? "opus"
    : resolveClaudeSonnet55ModelIdentity(ref)
      ? "sonnet"
      : resolveClaudeHaiku55ModelIdentity(ref)
        ? "haiku"
        : undefined;
  const classId = family
    ? `openclaw:anthropic-${family}-5-5`
    : ctx.provider === "anthropic" &&
        ctx.runtime === "embedded" &&
        ctx.task === "chat" &&
        !ctx.classes.includes("openclaw:gpt-5-prompt") &&
        matchesClaudeOpusSonnet5Profile(ref)
      ? "openclaw:anthropic-opus-sonnet-5"
      : undefined;
  if (!classId) {
    return undefined;
  }
  return ctx.classes.includes(classId) ? ctx.classes : [...ctx.classes, classId];
}
