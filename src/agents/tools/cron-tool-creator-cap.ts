import {
  cronCreateRequiresStreamExecAuthority,
  cronUpdateNeedsCurrentJobForStreamAuthority,
  cronUpdateRequiresStreamExecAuthority,
} from "../../cron/stream-exec-authority.js";
import { resolveCronToolDefaults } from "../../cron/tool-defaults.js";
import { isRecord } from "../../utils.js";
import { readCronScheduledToolProjection } from "../exec-tool-target-pinning.js";
import { toolPolicyNames } from "../tool-operation-identity.js";
import { createToolPolicyMatcher } from "../tool-policy-match.js";
import {
  buildPluginToolGroups,
  expandPolicyWithPluginGroups,
  expandToolGroups,
  normalizeToolList,
  normalizeToolPolicyName,
} from "../tool-policy.js";
import {
  codexPresentedCronToolName,
  resolveCodexPresentedCronToolName,
} from "./cron-runtime-tool-names.js";
import type { CronCreatorToolAllowlistEntry, CronToolsAllowCaptureRef } from "./cron-tool.types.js";

type NormalizedCronCreatorTool = Exclude<CronCreatorToolAllowlistEntry, string>;

type CronCreatorCapCaptureOptions = {
  /** Backend-projected native capabilities; must be exact vocabulary names. */
  canonicalToolNames?: readonly string[];
  /**
   * Restrict-only pin for a native `exec` entry. Set only by a caller that knows
   * the native shell ran on the Gateway host (the loopback grant path excludes
   * node placement); a harness that may run its shell remotely leaves it unset.
   */
  nativeExecTarget?: { host: "gateway" };
};

type CronJobUpdatePatchPlan =
  | { kind: "ready"; patch: Record<string, unknown> }
  | { kind: "needs-current-job" }
  | { kind: "needs-creator-authority" };

/**
 * Closed core-owned vocabulary a CLI backend may project its native tools into.
 * Anything else is a backend contract bug and fails closed at capture time so a
 * raw harness tool name can never become a persisted cron capability.
 */
const NATIVE_CRON_CREATOR_CAPABILITIES: ReadonlySet<string> = new Set([
  "read",
  "write",
  "edit",
  "apply_patch",
  "exec",
  "process",
  "web_search",
  "web_fetch",
  "ask_user",
]);

/** Fails closed on any backend-projected name outside the exact canonical vocabulary. */
export function assertNativeCronCreatorCapabilities(names: readonly string[]): void {
  for (const name of names) {
    // Exact match, no trimming, case folding, or alias folding: a raw harness
    // name such as "Bash" must be projected by its backend, never accepted here.
    if (!NATIVE_CRON_CREATOR_CAPABILITIES.has(name)) {
      throw new Error(
        `cron creator authority rejected non-canonical native capability ${JSON.stringify(name)}`,
      );
    }
  }
}

export const CRON_CREATOR_AUTHORITY_RECOVERY_MESSAGE =
  "Retry from a fresh authenticated direct-local operator turn, or create/edit via the CLI or Gateway with an explicit finite toolsAllow list containing only currently visible tools; no automation changes were saved.";
export const INCOMPLETE_CRON_CREATOR_AUTHORITY_MESSAGE = `Configured MCP authority is unavailable because this turn did not capture the complete model-callable tool surface. ${CRON_CREATOR_AUTHORITY_RECOVERY_MESSAGE}`;

/** No capture marker means this runtime has no deferred configured-MCP surface. */
export function isCronCreatorToolCaptureComplete(
  captureRef: CronToolsAllowCaptureRef | undefined,
): boolean {
  return captureRef === undefined || captureRef.value?.source === "final-executable-surface";
}

export function assertInheritedCronToolCaptureReady(
  value: unknown,
  captureRef: CronToolsAllowCaptureRef | undefined,
): void {
  const payload = isRecord(value) && isRecord(value.payload) ? value.payload : undefined;
  if (payload?.toolsAllowIsDefault !== true || isCronCreatorToolCaptureComplete(captureRef)) {
    return;
  }
  throw new Error(INCOMPLETE_CRON_CREATOR_AUTHORITY_MESSAGE);
}

export function replaceWithEffectiveCronCreatorToolAllowlist<T extends { name: string }>(
  target: CronCreatorToolAllowlistEntry[],
  tools: readonly T[],
  toolMeta?: (tool: T) => { pluginId?: string; ownerUnverified?: boolean } | undefined,
  options: CronCreatorCapCaptureOptions = {},
): void {
  target.length = 0;
  // Host-created alias projections (for example a Codex gateway shell alias) are
  // recorded under their canonical core tool name so scheduled runtimes rebuild
  // the same capability. The alias name is kept for explicit-cap matching only.
  const captured = new Map<string, NormalizedCronCreatorTool>();
  for (const tool of tools) {
    const projection = readCronScheduledToolProjection(tool);
    for (const policyName of projection ? [projection.targetTool] : toolPolicyNames(tool)) {
      const name = normalizeToolPolicyName(policyName);
      if (!name) {
        continue;
      }
      const aliasName = projection ? normalizeToolPolicyName(tool.name) : undefined;
      const existing = captured.get(name);
      if (existing !== undefined) {
        // Merge duplicate grants of one canonical tool: alias names stay matchable,
        // and the restrict-only target survives only when every grantor pins it.
        if (aliasName && !existing.aliasName) {
          existing.aliasName = aliasName;
        }
        if (existing.execTarget && !projection?.execTarget) {
          delete existing.execTarget;
        } else if (
          existing.execTarget?.ask === "always" &&
          projection?.execTarget?.ask !== "always"
        ) {
          delete existing.execTarget.ask;
        }
        continue;
      }
      const meta = toolMeta?.(tool);
      const pluginId =
        typeof meta?.pluginId === "string" ? normalizeToolPolicyName(meta.pluginId) : undefined;
      captured.set(name, {
        name,
        ...(pluginId ? { pluginId } : {}),
        ...(meta?.ownerUnverified ? { ownerUnverified: true } : {}),
        ...(aliasName && aliasName !== name ? { aliasName } : {}),
        ...(name === "exec" ? { execOrigin: "openclaw" as const } : {}),
        ...(projection?.execTarget ? { execTarget: { ...projection.execTarget } } : {}),
      });
    }
  }
  // Native harness tools do not have OpenClaw tool objects, so their trusted
  // runtime owner contributes canonical capability names at this same final seam.
  // The native shell is a different surface from a Gateway exec alias, so an
  // existing alias entry (and any target pin it carries) stays authoritative.
  assertNativeCronCreatorCapabilities(options.canonicalToolNames ?? []);
  for (const name of options.canonicalToolNames ?? []) {
    if (captured.has(name)) {
      continue;
    }
    captured.set(
      name,
      name === "exec"
        ? {
            name,
            execOrigin: "native" as const,
            ...(options.nativeExecTarget ? { execTarget: { ...options.nativeExecTarget } } : {}),
          }
        : { name },
    );
  }
  target.push(...captured.values());
}

/** Records the creator cap only after every runtime policy and schema quarantine has run. */
export function captureFinalEffectiveCronCreatorToolAllowlist<T extends { name: string }>(
  target: CronCreatorToolAllowlistEntry[],
  captureRef: CronToolsAllowCaptureRef,
  tools: readonly T[],
  toolMeta?: (tool: T) => { pluginId?: string; ownerUnverified?: boolean } | undefined,
  options: CronCreatorCapCaptureOptions = {},
): void {
  replaceWithEffectiveCronCreatorToolAllowlist(target, tools, toolMeta, options);
  captureRef.value = { version: 1, source: "final-executable-surface" };
}

function normalizeCronCreatorToolsAllow(
  values: readonly CronCreatorToolAllowlistEntry[],
): NormalizedCronCreatorTool[] {
  const normalized: NormalizedCronCreatorTool[] = [];
  const seen = new Set<string>();
  for (const entry of values) {
    const tool = typeof entry === "string" ? { name: entry } : entry;
    const name = normalizeToolPolicyName(tool.name);
    if (!name || seen.has(name)) {
      continue;
    }
    seen.add(name);
    const pluginId =
      typeof tool.pluginId === "string" ? normalizeToolPolicyName(tool.pluginId) : undefined;
    const aliasName =
      typeof tool.aliasName === "string" ? normalizeToolPolicyName(tool.aliasName) : undefined;
    const execOrigin: NormalizedCronCreatorTool["execOrigin"] =
      tool.execOrigin === "openclaw" || tool.execOrigin === "native" ? tool.execOrigin : undefined;
    const execTarget: NormalizedCronCreatorTool["execTarget"] =
      tool.execTarget?.host === "gateway"
        ? {
            host: "gateway",
            ...(tool.execTarget.ask === "always" ? { ask: "always" } : {}),
          }
        : undefined;
    normalized.push({
      name,
      ...(pluginId ? { pluginId } : {}),
      ...(tool.ownerUnverified ? { ownerUnverified: true } : {}),
      ...(aliasName && aliasName !== name ? { aliasName } : {}),
      ...(execOrigin ? { execOrigin } : {}),
      ...(execTarget ? { execTarget } : {}),
    });
  }
  return normalized;
}

/** Restrict-only exec target present only when the creator's exec grant is host-pinned. */
export function resolveCronCreatorExecToolTarget(
  entries: readonly CronCreatorToolAllowlistEntry[] | undefined,
): { host: "gateway"; ask?: "always" } | undefined {
  const execEntry = normalizeCronCreatorToolsAllow(entries ?? []).find(
    (tool) => tool.name === "exec",
  );
  return execEntry?.execTarget ? { ...execEntry.execTarget } : undefined;
}

/** Requires exec authority whose captured runtime can actually target the Gateway. */
export function hasCronCreatorGatewayExecTool(
  entries: readonly CronCreatorToolAllowlistEntry[] | undefined,
): boolean {
  return normalizeCronCreatorToolsAllow(entries ?? []).some(
    (tool) =>
      tool.name === "exec" &&
      (tool.execOrigin === "openclaw" ||
        (tool.execOrigin === "native" && tool.execTarget?.host === "gateway")),
  );
}

/** A native or Gateway-pinned shell cannot grant execution inside an OpenClaw sandbox. */
export function hasCronCreatorSandboxExecTool(
  entries: readonly CronCreatorToolAllowlistEntry[] | undefined,
): boolean {
  return normalizeCronCreatorToolsAllow(entries ?? []).some(
    (tool) => tool.name === "exec" && tool.execOrigin === "openclaw" && !tool.execTarget,
  );
}

function hasCronTriggerScript(value: unknown): boolean {
  return isRecord(value) && typeof value.script === "string" && value.script.trim().length > 0;
}

function classifyExplicitToolsAllow(
  payload: Record<string, unknown> | undefined,
): "absent" | "empty" | "finite" | "resolved" {
  if (!payload || !Object.hasOwn(payload, "toolsAllow")) {
    return "absent";
  }
  if (!Array.isArray(payload.toolsAllow)) {
    return "resolved";
  }
  const values = payload.toolsAllow.filter((entry): entry is string => typeof entry === "string");
  if (values.length === 0) {
    return "empty";
  }
  return values.some((entry) => {
    const normalized = normalizeToolPolicyName(entry);
    return normalized === "*" || normalized.startsWith("group:");
  })
    ? "resolved"
    : "finite";
}

function explicitFiniteToolsNeedResolution(
  payload: Record<string, unknown> | undefined,
  creatorToolAllowlist: readonly CronCreatorToolAllowlistEntry[] | undefined,
): boolean {
  if (classifyExplicitToolsAllow(payload) !== "finite") {
    return false;
  }
  const toolsAllow = payload?.toolsAllow;
  if (!Array.isArray(toolsAllow)) {
    return false;
  }
  const creatorTools = normalizeCronCreatorToolsAllow(creatorToolAllowlist ?? []);
  const covered = (name: string): boolean => {
    // Literal spelling first: a captured canonical MCP name may itself start
    // with "mcp__" (server literally named "mcp__farmio"), so folding it away
    // would report missing authority for a grant that already exists.
    if (creatorTools.some((tool) => tool.name === name || tool.aliasName === name)) {
      return true;
    }
    const folded = resolveCodexPresentedCronToolName(name);
    if (creatorTools.some((tool) => tool.name === folded || tool.aliasName === folded)) {
      return true;
    }
    // A digit-leading configured MCP tool is captured under a provider-safe
    // canonical name (mcp-<server>__tool-<tool>). Codex presents it with its
    // own sanitizer, so derive that spelling from each captured identity.
    return creatorTools.some(
      (tool) =>
        codexPresentedCronToolName(tool.name) === name ||
        (tool.aliasName !== undefined && codexPresentedCronToolName(tool.aliasName) === name),
    );
  };
  return expandToolGroups(
    toolsAllow.filter((entry): entry is string => typeof entry === "string"),
  ).some((name) => !covered(name));
}

/** Resolve the requested selection before deciding which creator authority is needed. */
export function applyCronToolDefaults(
  value: unknown,
  defaultTools: readonly string[] | undefined,
  mode: unknown,
): void {
  if (mode !== undefined && mode !== "exact") {
    throw new Error('toolsAllowMode must be "exact" or omitted');
  }
  const payload = isRecord(value) && isRecord(value.payload) ? value.payload : undefined;
  const toolsAllow = payload?.toolsAllow;
  if (
    payload &&
    Array.isArray(toolsAllow) &&
    toolsAllow.every((entry) => typeof entry === "string")
  ) {
    payload.toolsAllow = resolveCronToolDefaults({ toolsAllow, defaultTools, mode });
  }
}

/** Whether an add needs the creator's complete authority rather than an explicit empty cap. */
export function cronCreateRequiresCreatorAuthority(
  value: unknown,
  creatorToolAllowlist?: readonly CronCreatorToolAllowlistEntry[],
): boolean {
  if (!isRecord(value)) {
    return false;
  }
  if (cronCreateRequiresStreamExecAuthority(value)) {
    return true;
  }
  const payload = isRecord(value.payload) ? value.payload : undefined;
  const explicitToolsAllow = classifyExplicitToolsAllow(payload);
  if (explicitToolsAllow === "empty") {
    return false;
  }
  if (explicitToolsAllow === "finite") {
    return explicitFiniteToolsNeedResolution(payload, creatorToolAllowlist);
  }
  return (
    hasCronTriggerScript(value.trigger) ||
    payload?.kind === "agentTurn" ||
    payload?.kind === "script" ||
    explicitToolsAllow === "resolved"
  );
}

function capCronJobToolsAllow(params: {
  payload: Record<string, unknown>;
  trigger?: unknown;
  creatorToolAllowlist: readonly CronCreatorToolAllowlistEntry[];
  defaultToolsAllow?: unknown;
  /** Codex app authority is captured against the concrete list, so its jobs keep that list. */
  creatorHoldsRuntimeAuthority?: boolean;
}): void {
  const writesToolsAllow = Object.hasOwn(params.payload, "toolsAllow");
  if (
    params.payload.kind !== "agentTurn" &&
    params.payload.kind !== "script" &&
    !hasCronTriggerScript(params.trigger) &&
    !writesToolsAllow
  ) {
    return;
  }

  const creatorToolsAllow = normalizeCronCreatorToolsAllow(params.creatorToolAllowlist);
  const requestedRaw = writesToolsAllow ? params.payload.toolsAllow : params.defaultToolsAllow;
  const requestedToolsAllow = Array.isArray(requestedRaw)
    ? normalizeToolList(requestedRaw.filter((entry): entry is string => typeof entry === "string"))
    : ["*"];
  if (requestedToolsAllow.includes("*")) {
    // A default agent turn gets what its owner conversation gets, like operator jobs.
    // Scripts reach MCP only through servers their list names, and Codex app
    // authority is bound to the captured list, so those keep the creator's tools.
    if (
      params.payload.kind === "agentTurn" &&
      !hasCronTriggerScript(params.trigger) &&
      !params.creatorHoldsRuntimeAuthority
    ) {
      params.payload.toolsAllow = ["*"];
      delete params.payload.toolsAllowIsDefault;
    } else {
      params.payload.toolsAllow = creatorToolsAllow.map((tool) => tool.name);
      params.payload.toolsAllowIsDefault = true;
    }
    return;
  }
  const pluginGroups = buildPluginToolGroups({
    tools: creatorToolsAllow,
    toolMeta: (tool) =>
      tool.pluginId
        ? { pluginId: tool.pluginId, ownerUnverified: tool.ownerUnverified }
        : undefined,
  });
  const matchRequestedName = (name: string) => {
    const matches = createToolPolicyMatcher(
      expandPolicyWithPluginGroups({ allow: [name] }, pluginGroups),
    );
    return creatorToolsAllow.filter(
      (tool) => matches(tool.name) || (tool.aliasName !== undefined && matches(tool.aliasName)),
    );
  };
  const selected = new Set(
    requestedToolsAllow.flatMap((entry) => {
      // Codex shows its native shell and configured MCP tools under runtime
      // spellings. Try the canonical spelling only when the literal one matched
      // nothing, so an existing grant keeps its current meaning and nothing is
      // granted unless the creator turn actually captured that canonical tool.
      const literal = matchRequestedName(entry);
      let tools = literal.length > 0 ? literal : matchRequestedName(resolveCodexPresentedCronToolName(entry));
      if (tools.length === 0) {
        // Derive each captured tool's Codex-presented spelling from its own
        // canonical identity, so a sanitized MCP name resolves to exactly the
        // captured tool and cannot fold into an unrelated grant.
        tools = creatorToolsAllow.filter(
          (tool) =>
            codexPresentedCronToolName(tool.name) === entry ||
            (tool.aliasName !== undefined && codexPresentedCronToolName(tool.aliasName) === entry),
        );
      }
      if (tools.length === 0) {
        throw new Error(
          `Requested automation tool ${JSON.stringify(entry)} cannot be carried from this creator turn. No automation changes were saved. Use a supported tool name and creator runtime, or explicitly remove it from toolsAllow.`,
        );
      }
      return tools;
    }),
  );
  // A creator tool matches under its canonical name or the runtime alias the
  // creating surface presented; the persisted cap always holds canonical names.
  params.payload.toolsAllow = creatorToolsAllow
    .filter((tool) => selected.has(tool))
    .map((tool) => tool.name);
  delete params.payload.toolsAllowIsDefault;
}

export function capCronJobToolsAllowOnCreate(
  value: unknown,
  creatorToolAllowlist: readonly CronCreatorToolAllowlistEntry[] | undefined,
  creatorHoldsRuntimeAuthority?: boolean,
): void {
  if (!isRecord(value) || !isRecord(value.payload) || !creatorToolAllowlist) {
    return;
  }
  capCronJobToolsAllow({
    payload: value.payload,
    trigger: value.trigger,
    creatorToolAllowlist,
    creatorHoldsRuntimeAuthority,
  });
}

function readCronPayloadKind(value: unknown): string | undefined {
  return isRecord(value) && typeof value.kind === "string" ? value.kind : undefined;
}

/** Purely derives the agent-tool patch; current job state is requested only when required. */
export function planCronJobUpdatePatch(params: {
  patch: Record<string, unknown>;
  creatorToolAllowlist: readonly CronCreatorToolAllowlistEntry[] | undefined;
  currentJob?: Record<string, unknown>;
  creatorAuthorityComplete?: boolean;
  creatorHoldsRuntimeAuthority?: boolean;
}): CronJobUpdatePatchPlan {
  const patch = { ...params.patch };
  const payload = isRecord(patch.payload) ? { ...patch.payload } : undefined;
  if (payload) {
    patch.payload = payload;
  }
  if (cronUpdateNeedsCurrentJobForStreamAuthority(patch) && !params.currentJob) {
    return { kind: "needs-current-job" };
  }
  if (
    params.creatorAuthorityComplete === false &&
    params.currentJob &&
    cronUpdateRequiresStreamExecAuthority(patch, params.currentJob)
  ) {
    return { kind: "needs-creator-authority" };
  }
  const explicitPayloadKind = readCronPayloadKind(payload);
  const explicitToolsAllow = classifyExplicitToolsAllow(payload);
  if (payload === undefined && !Object.hasOwn(patch, "trigger")) {
    // Schedule, delivery, naming, and enabled-state edits do not reauthorize
    // legacy jobs. Only tool-runtime changes may synthesize durable authority.
    return { kind: "ready", patch };
  }
  if (
    explicitPayloadKind !== undefined &&
    explicitToolsAllow === "absent" &&
    params.creatorAuthorityComplete !== false &&
    !params.creatorToolAllowlist &&
    !Object.hasOwn(patch, "trigger")
  ) {
    return { kind: "ready", patch };
  }
  if (
    params.creatorAuthorityComplete === false &&
    explicitFiniteToolsNeedResolution(payload, params.creatorToolAllowlist)
  ) {
    return { kind: "needs-creator-authority" };
  }
  if (
    params.creatorToolAllowlist &&
    (explicitToolsAllow === "empty" || explicitToolsAllow === "finite") &&
    explicitPayloadKind !== undefined
  ) {
    capCronJobToolsAllow({
      payload: payload!,
      trigger: patch.trigger,
      creatorToolAllowlist: params.creatorToolAllowlist,
    });
    return { kind: "ready", patch };
  }
  if (!params.currentJob) {
    return { kind: "needs-current-job" };
  }

  const existingPayload = params.currentJob.payload;
  const existingPayloadRecord = isRecord(existingPayload) ? existingPayload : undefined;
  const existingPayloadKind = readCronPayloadKind(existingPayload);
  const payloadKind = explicitPayloadKind ?? existingPayloadKind;
  if (payload && payloadKind !== undefined) {
    payload.kind = payloadKind;
    patch.payload = payload;
  }

  const trigger = Object.hasOwn(patch, "trigger") ? patch.trigger : params.currentJob.trigger;
  const startsToolPayload =
    explicitPayloadKind !== undefined &&
    explicitPayloadKind !== existingPayloadKind &&
    (payloadKind === "agentTurn" || payloadKind === "script");
  const startsToolTrigger =
    Object.hasOwn(patch, "trigger") &&
    hasCronTriggerScript(trigger) &&
    !hasCronTriggerScript(params.currentJob.trigger);
  const reusesDefaultAuthority =
    explicitToolsAllow === "absent" &&
    (startsToolPayload || startsToolTrigger) &&
    (existingPayloadRecord?.toolsAllowIsDefault === true ||
      !Array.isArray(existingPayloadRecord?.toolsAllow) ||
      // Scripts reach MCP only through named servers, so a `*` job gaining one
      // captures the creator's concrete tools.
      (existingPayloadRecord.toolsAllow.includes("*") &&
        (payloadKind === "script" || startsToolTrigger)));
  const needsResolvedAuthority =
    explicitToolsAllow === "resolved" ||
    reusesDefaultAuthority ||
    explicitFiniteToolsNeedResolution(payload, params.creatorToolAllowlist);
  if (needsResolvedAuthority && params.creatorAuthorityComplete === false) {
    return { kind: "needs-creator-authority" };
  }
  if (
    !needsResolvedAuthority &&
    (explicitToolsAllow === "empty" || explicitToolsAllow === "finite") &&
    params.creatorToolAllowlist
  ) {
    capCronJobToolsAllow({
      payload: payload!,
      trigger,
      creatorToolAllowlist: params.creatorToolAllowlist,
    });
    return { kind: "ready", patch };
  }
  if (!needsResolvedAuthority || !params.creatorToolAllowlist) {
    return { kind: "ready", patch };
  }

  const nextPayload: Record<string, unknown> = payload ?? {};
  if (payloadKind !== undefined) {
    nextPayload.kind = payloadKind;
  }
  patch.payload = nextPayload;
  capCronJobToolsAllow({
    payload: nextPayload,
    trigger,
    creatorToolAllowlist: params.creatorToolAllowlist,
    defaultToolsAllow:
      existingPayloadRecord && existingPayloadRecord.toolsAllowIsDefault !== true
        ? existingPayloadRecord.toolsAllow
        : undefined,
    creatorHoldsRuntimeAuthority: params.creatorHoldsRuntimeAuthority,
  });
  return { kind: "ready", patch };
}
