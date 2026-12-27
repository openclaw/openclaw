import {
  resolveClaudeFable5ModelIdentity,
  resolveClaudeHaiku55ModelIdentity,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeOpus55ModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeOpusSonnet56ModelIdentity,
  resolveClaudeSonnet55ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
} from "openclaw/plugin-sdk/claude-model-runtime";
import type { ProviderModelProfileClassesContext } from "openclaw/plugin-sdk/plugin-entry";

type ClaudeModelRef = Parameters<typeof resolveClaudeOpus5ModelIdentity>[0];

function releaseName(ref: ClaudeModelRef) {
  if (resolveClaudeOpusSonnet56ModelIdentity(ref)) {
    return "anthropic-opus-sonnet-5-6";
  }
  const identity =
    resolveClaudeOpus5ModelIdentity(ref) ??
    resolveClaudeSonnet5ModelIdentity(ref) ??
    resolveClaudeFable5ModelIdentity(ref) ??
    resolveClaudeMythos5ModelIdentity(ref);
  // The SDK families also recognize previews and later minors. Only the
  // releases with an authored default (including dated cloud ids) are bound.
  const match = /^claude-(opus-5|sonnet-5|fable-5(?:-1)?|mythos-5)(?:-\d{8})?(?:-v\d+:\d+)?$/.exec(
    identity ?? "",
  );
  if (!match) {
    return undefined;
  }
  if (match[1] === "mythos-5") {
    return "anthropic-mythos-5";
  }
  return match[1]?.startsWith("fable-") ? "anthropic-fable-5" : "anthropic-opus-sonnet-5";
}

export function resolveClaudeReleaseProfileName(ref: ClaudeModelRef) {
  const name = releaseName(ref);
  // An opaque deployment may have a different standalone default. Require
  // the selected wire id and declared identity to opt into the same policy.
  return name &&
    (ref.params?.canonicalModelId === undefined || name === releaseName({ id: ref.id }))
    ? name
    : undefined;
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
  const name = family
    ? `anthropic-${family}-5-5`
    : ctx.classes.includes("openclaw:gpt-5-prompt")
      ? undefined
      : resolveClaudeReleaseProfileName(ref);
  if (!name) {
    return undefined;
  }
  const classId = `openclaw:${name}`;
  return ctx.classes.includes(classId) ? ctx.classes : [...ctx.classes, classId];
}
