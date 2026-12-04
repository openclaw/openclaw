import {
  resolveClaudeHaiku55ModelIdentity,
  resolveClaudeOpus55ModelIdentity,
  resolveClaudeSonnet55ModelIdentity,
} from "openclaw/plugin-sdk/claude-model-runtime";
import type { ProviderModelProfileClassesContext } from "openclaw/plugin-sdk/plugin-entry";

/** Classify backing identity; profile applicability owns route and runtime scope. */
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
  if (!family) {
    return undefined;
  }
  const classId = `openclaw:anthropic-${family}-5-5`;
  return ctx.classes.includes(classId) ? ctx.classes : [...ctx.classes, classId];
}
