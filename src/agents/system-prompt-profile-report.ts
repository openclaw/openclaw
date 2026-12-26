import { hasNonEmptyString } from "@openclaw/normalization-core/string-coerce";
import type { AgentProfileV2Origin } from "agentprofiles";
import type { SessionSystemPromptReport } from "../config/sessions/session-system-prompt-report.js";
import type { PreparedModelProfile } from "./model-profile.types.js";
import {
  BASE_CODE_MODE_DEFAULTS,
  BASE_TOOL_SEARCH_DEFAULTS,
} from "./model-profiles/base.generated.js";
import { BUILT_IN_MODEL_PROFILE_IDS } from "./model-profiles/public-ids.generated.js";

type ProfileReport = NonNullable<SessionSystemPromptReport["modelProfile"]>;
type Selection = Extract<ProfileReport, { status: "resolved" }>;
const MAX_ENTRIES = 32;
const REDACTED = "[redacted]";

const publicIds = new Set<string>(BUILT_IN_MODEL_PROFILE_IDS);
const sources = new Set([
  "agent-explicit",
  "defaults-explicit",
  "artifact",
  "model",
  "class",
  "size",
  "baseline",
]);
const ownerDefaults = [
  ["toolSearch", BASE_TOOL_SEARCH_DEFAULTS],
  ["codeMode", BASE_CODE_MODE_DEFAULTS],
] as const;
const toolFields = ownerDefaults.flatMap(([tool, defaults]) =>
  Object.keys(defaults).map((key) => ({
    tool,
    key,
    field: `/openclaw.ai/embedded/chat/defaults/tools/${tool}/${key}`,
  })),
);
const catalogPath = "/openclaw.ai/embedded/chat/defaults/tools/catalog";
const workspacePath = "/openclaw.ai/embedded/chat/defaults/workspaceContext";
const fields = new Set([
  catalogPath,
  workspacePath,
  "/behavior/chat/defaults/cache/retention",
  "/behavior/chat/defaults/reasoning/level",
  "/behavior/chat/defaults/generation/verbosity",
  "/behavior/chat/defaults/tools/parallelCalls",
  "/behavior/chat/prompt/instructions",
  "/behavior/chat/prompt/runtimeInstructions",
  "/behavior/chat/prompt/sectionReplacements/interaction_style",
  "/behavior/chat/prompt/sectionReplacements/tool_call_style",
  "/behavior/chat/prompt/sectionReplacements/execution_bias",
  ...toolFields.map(({ field }) => field),
]);

function publicId(id: string): string {
  return publicIds.has(id) ? id : REDACTED;
}

const diagnosticReason =
  /^(?:([^:]+):)?(?:missing|mismatch):(?:providerId|canonicalModelId|artifactDigest|familyId|classes|modelSizeClass|runtime|task|wireModelId)$/u;

function safeReason(reason: string): string {
  if (typeof reason !== "string" || reason.length > 120) {
    return REDACTED;
  }
  const match = diagnosticReason.exec(reason);
  return match && (!match[1] || publicIds.has(match[1])) ? reason : REDACTED;
}

// Persisted truncation flags may be malformed. A truthy string must not be
// accepted as evidence that the original report was truncated.
function projectSelection(input: Omit<Selection, "truncated"> & { truncated: unknown }): Selection {
  const origins: Selection["origins"] = [];
  for (const origin of input.origins.slice(0, MAX_ENTRIES)) {
    if (
      (origin?.kind === "profile" || origin?.kind === "base") &&
      typeof origin.inherited === "boolean"
    ) {
      origins.push({
        field: fields.has(origin.field) ? origin.field : REDACTED,
        profileId: publicId(origin.profileId),
        kind: origin.kind,
        inherited: origin.inherited,
      });
    }
  }
  return {
    status: "resolved",
    profileId: publicId(input.profileId),
    selectionSource: sources.has(input.selectionSource) ? input.selectionSource : REDACTED,
    ancestry: input.ancestry.slice(0, MAX_ENTRIES).map((entry) => ({
      profileId: publicId(entry?.profileId),
    })),
    origins,
    diagnostics: input.diagnostics.slice(0, MAX_ENTRIES).map((entry) => ({
      profileId: publicId(entry?.profileId),
      reason: safeReason(entry?.reason),
    })),
    truncated:
      input.truncated === true ||
      input.ancestry.length > MAX_ENTRIES ||
      input.origins.length > MAX_ENTRIES ||
      input.diagnostics.length > MAX_ENTRIES,
  };
}

export function buildModelProfileReport(profile: PreparedModelProfile): Selection {
  const { resolved } = profile;
  const origins: Selection["origins"] = [];
  for (const { tool, key, field } of toolFields) {
    const ownerOrigins: Readonly<Record<string, AgentProfileV2Origin | undefined>> | undefined =
      profile[tool]?.origins;
    const origin = ownerOrigins?.[key];
    if (origin) {
      origins.push({ ...origin, field });
    }
  }
  if (profile.toolCatalog) {
    origins.push({ ...profile.toolCatalog.origin, field: catalogPath });
  }
  if (profile.workspaceContext) {
    origins.push({ ...profile.workspaceContext.origin, field: workspacePath });
  }
  for (const field in resolved.origins) {
    const origin = resolved.origins[field];
    if (origin && Object.hasOwn(resolved.origins, field)) {
      origins.push({ ...origin, field });
      if (origins.length > MAX_ENTRIES) {
        break;
      }
    }
  }
  return projectSelection({
    status: "resolved",
    profileId: resolved.profileId,
    selectionSource: resolved.selection.source,
    ancestry: resolved.ancestry,
    origins,
    diagnostics: resolved.diagnostics,
    truncated: false,
  });
}

export function readModelProfileReport(
  report: SessionSystemPromptReport,
): ProfileReport | undefined {
  const profile = report.modelProfile;
  if (report.source !== "run" || !profile) {
    return undefined;
  }
  if (profile.status === "native-deferred") {
    return { status: "native-deferred" };
  }
  if (
    profile.status === "resolved" &&
    hasNonEmptyString(profile.profileId) &&
    hasNonEmptyString(profile.selectionSource) &&
    Array.isArray(profile.ancestry) &&
    Array.isArray(profile.origins) &&
    Array.isArray(profile.diagnostics)
  ) {
    return projectSelection(profile);
  }
  return undefined;
}
