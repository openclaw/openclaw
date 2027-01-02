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
import { ANTHROPIC_OPUS_PROFILE_ROUTES } from "./model-profile-routes.js";

type ClaudeModelRef = Parameters<typeof resolveClaudeOpus5ModelIdentity>[0];
type ClaudeReleaseBinding = {
  name: string;
  autoClass: string;
  legacyName?: string;
};

function opusSonnetBinding(isOpus: boolean, release: "5" | "5-6"): ClaudeReleaseBinding {
  const { profileName, parentName: legacyName } = ANTHROPIC_OPUS_PROFILE_ROUTES[release];
  const name = isOpus ? profileName : legacyName;
  return { name, autoClass: isOpus ? name : `${legacyName}-default`, legacyName };
}

function releaseBinding(ref: ClaudeModelRef): ClaudeReleaseBinding | undefined {
  const release56 = resolveClaudeOpusSonnet56ModelIdentity(ref);
  if (release56) {
    return opusSonnetBinding(release56 === "claude-opus-5-6", "5-6");
  }
  const identity =
    resolveClaudeOpus5ModelIdentity(ref) ??
    resolveClaudeSonnet5ModelIdentity(ref) ??
    resolveClaudeFable5ModelIdentity(ref) ??
    resolveClaudeMythos5ModelIdentity(ref);
  // The SDK families also recognize previews and later minors. Only the
  // releases with an authored default (including dated cloud ids) are bound.
  const release =
    /^claude-(opus-5|sonnet-5|fable-5(?:-1)?|mythos-5)(?:-\d{8})?(?:-v\d+:\d+)?$/.exec(
      identity ?? "",
    )?.[1];
  if (!release) {
    return undefined;
  }
  if (release === "opus-5" || release === "sonnet-5") {
    return opusSonnetBinding(release === "opus-5", "5");
  }
  const name = release === "mythos-5" ? "anthropic-mythos-5" : "anthropic-fable-5";
  return { name, autoClass: name };
}

export function resolveClaudeReleaseBinding(ref: ClaudeModelRef) {
  const binding = releaseBinding(ref);
  if (!binding || ref.params?.canonicalModelId === undefined) {
    return binding;
  }
  // An opaque deployment may have a different standalone default. Require
  // the selected wire id and declared identity to opt into the same policy.
  const wire = releaseBinding({ id: ref.id });
  if (!wire || (binding.legacyName ?? binding.name) !== (wire.legacyName ?? wire.name)) {
    return undefined;
  }
  return wire.name === binding.legacyName ? wire : binding;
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
  const autoClass = family ? `anthropic-${family}-5-5` : undefined;
  const binding: ClaudeReleaseBinding | undefined = autoClass
    ? { name: autoClass, autoClass }
    : ctx.classes.includes("openclaw:gpt-5-prompt")
      ? undefined
      : resolveClaudeReleaseBinding(ref);
  if (!binding) {
    return undefined;
  }
  const classIds = binding.legacyName
    ? [`openclaw:${binding.legacyName}`, `openclaw:${binding.autoClass}`]
    : [`openclaw:${binding.autoClass}`];
  const added = classIds.filter((classId) => !ctx.classes.includes(classId));
  return added.length ? [...ctx.classes, ...added] : ctx.classes;
}
