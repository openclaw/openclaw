import {
  cronCreateRequiresStreamExecAuthority,
  cronUpdateNeedsCurrentJobForStreamAuthority,
  cronUpdateRequiresStreamExecAuthority,
} from "../../cron/stream-exec-authority.js";
import { resolveCronToolDefaults } from "../../cron/tool-defaults.js";
import { isFiniteCronToolSelection } from "../../cron/tools-allow.js";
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
import type { CronCreatorToolAllowlistEntry, CronToolsAllowCaptureRef } from "./cron-tool.types.js";

type NormalizedCronCreatorTool = Exclude<CronCreatorToolAllowlistEntry, string>;

type CronCreatorCapCaptureOptions = {
  canonicalToolNames?: readonly string[];
  nativeExecTarget?: { host: "gateway" };
};

type CronJobUpdatePatchPlan =
  | { kind: "ready"; patch: Record<string, unknown> }
  | { kind: "needs-current-job" }
  | {
      kind: "needs-creator-authority";
      toolScope?: "visible";
      toolsAllow?: string[];
    };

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

export function assertNativeCronCreatorCapabilities(names: readonly string[]): void {
  for (const name of names) {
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

export function resolveCronCreatorExecToolTarget(
  entries: readonly CronCreatorToolAllowlistEntry[] | undefined,
): { host: "gateway"; ask?: "always" } | undefined {
  const execEntry = normalizeCronCreatorToolsAllow(entries ?? []).find(
    (tool) => tool.name === "exec",
  );
  return execEntry?.execTarget ? { ...execEntry.execTarget } : undefined;
}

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

function cronCreatorPluginGroupIds(
  entries: readonly CronCreatorToolAllowlistEntry[] | undefined,
): ReadonlySet<string> | undefined {
  if (!entries || entries.length === 0) {
    return undefined;
  }
  const pluginGroups = buildPluginToolGroups({
    tools: normalizeCronCreatorToolsAllow(entries),
    toolMeta: (tool) =>
      tool.pluginId
        ? { pluginId: tool.pluginId, ownerUnverified: tool.ownerUnverified }
        : undefined,
  });
  return pluginGroups.byPlugin.size > 0 ? new Set(pluginGroups.byPlugin.keys()) : undefined;
}

export function isFiniteCronCreatorSelection(
  selection: unknown,
  entries?: readonly CronCreatorToolAllowlistEntry[],
): selection is readonly string[] {
  return isFiniteCronToolSelection(selection, cronCreatorPluginGroupIds(entries));
}

function classifyExplicitToolsAllow(
  payload: Record<string, unknown> | undefined,
  pluginGroupIds?: ReadonlySet<string>,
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
  return isFiniteCronToolSelection(values, pluginGroupIds) ? "finite" : "resolved";
}

function unavailableCronToolError(entry: string, addedDefaults?: readonly string[]): Error {
  const hint = addedDefaults?.includes(entry)
    ? ' This tool was added by cron.defaultTools. To request only your explicit list, set toolsAllowMode to "exact".'
    : "";
  return new Error(
    `Requested automation tool ${JSON.stringify(entry)} cannot be carried from this creator turn. No automation changes were saved. Use a supported tool name and creator runtime, or explicitly remove it from toolsAllow.${hint}`,
  );
}

export { isFiniteCronToolSelection };

export function hasVerifiedCronCreatorSelection(
  selection: readonly string[],
  entries: readonly CronCreatorToolAllowlistEntry[],
): boolean {
  if (!isFiniteCronCreatorSelection(selection, entries)) {
    return false;
  }
  const select = createCronCreatorToolSelector(normalizeCronCreatorToolsAllow(entries));
  const requested = expandToolGroups([...selection]);
  return (
    requested.length > 0 &&
    requested.every((name) => {
      const matches = select(name);
      return matches.length > 0 && matches.every((tool) => !tool.ownerUnverified);
    })
  );
}

function createCronCreatorToolSelector(tools: NormalizedCronCreatorTool[]) {
  const pluginGroups = buildPluginToolGroups({
    tools,
    toolMeta: (tool) =>
      tool.pluginId
        ? { pluginId: tool.pluginId, ownerUnverified: tool.ownerUnverified }
        : undefined,
  });
  return (entry: string) => {
    const matches = createToolPolicyMatcher(
      expandPolicyWithPluginGroups({ allow: [entry] }, pluginGroups),
    );
    return tools.filter(
      (tool) => matches(tool.name) || (tool.aliasName !== undefined && matches(tool.aliasName)),
    );
  };
}

function assertNoMissingNativeStreamTool(
  payload: Record<string, unknown> | undefined,
  creatorToolAllowlist: readonly CronCreatorToolAllowlistEntry[] | undefined,
): void {
  if (
    classifyExplicitToolsAllow(payload, cronCreatorPluginGroupIds(creatorToolAllowlist)) ===
    "finite"
  ) {
    explicitFiniteToolsNeedResolution(payload, creatorToolAllowlist);
  }
}

function explicitFiniteToolsNeedResolution(
  payload: Record<string, unknown> | undefined,
  creatorToolAllowlist: readonly CronCreatorToolAllowlistEntry[] | undefined,
  addedDefaults?: readonly string[],
): boolean {
  const toolsAllow = payload?.toolsAllow;
  if (!Array.isArray(toolsAllow)) {
    return false;
  }
  if (creatorToolAllowlist === undefined) {
    return true;
  }
  const creatorTools = normalizeCronCreatorToolsAllow(creatorToolAllowlist);
  const creatorNames = new Set(
    creatorTools.flatMap((tool) => (tool.aliasName ? [tool.name, tool.aliasName] : [tool.name])),
  );
  const requested = expandToolGroups(
    toolsAllow.filter((entry): entry is string => typeof entry === "string"),
  );
  let select: ReturnType<typeof createCronCreatorToolSelector> | undefined;
  let missingNative: string | undefined;
  for (const name of requested) {
    if (creatorNames.has(name)) {
      continue;
    }
    if (!NATIVE_CRON_CREATOR_CAPABILITIES.has(name)) {
      return true;
    }
    select ??= createCronCreatorToolSelector(creatorTools);
    if (select(name).length > 0) {
      return true;
    }
    missingNative ??= name;
  }
  if (missingNative !== undefined) {
    throw unavailableCronToolError(missingNative, addedDefaults);
  }
  return false;
}

export function applyCronToolDefaults(
  value: unknown,
  defaultTools: readonly string[] | undefined,
  mode: unknown,
): string[] | undefined {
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
    const effective = resolveCronToolDefaults({ toolsAllow, defaultTools, mode });
    payload.toolsAllow = effective;
    const requested = new Set(normalizeToolList(toolsAllow));
    return effective?.map(normalizeToolPolicyName).filter((name) => !requested.has(name));
  }
  return undefined;
}

const CRON_DISCOVERY_FAILURE_TARGETS = Symbol.for("openclaw.cronDiscoveryFailureTargets");

type CronDiscoveryFailureTargets = {
  failedTools: readonly string[];
  failedSafeServers: readonly string[];
  runtimeWide: boolean;
};

function readCronDiscoveryFailureTargets(error: Error): CronDiscoveryFailureTargets | undefined {
  const candidate = (error as unknown as Record<symbol, unknown>)[CRON_DISCOVERY_FAILURE_TARGETS];
  if (
    !isRecord(candidate) ||
    !Array.isArray(candidate.failedTools) ||
    !Array.isArray(candidate.failedSafeServers)
  ) {
    return undefined;
  }
  return {
    failedTools: candidate.failedTools.filter(
      (entry): entry is string => typeof entry === "string",
    ),
    failedSafeServers: candidate.failedSafeServers.filter(
      (entry): entry is string => typeof entry === "string",
    ),
    runtimeWide: candidate.runtimeWide === true,
  };
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function messageMentionsExactIdentifier(lowerMessage: string, identifier: string): boolean {
  return new RegExp(`(?:^|[^a-z0-9_/-])${escapeRegExp(identifier)}(?:$|[^a-z0-9_/-])`).test(
    lowerMessage,
  );
}

export function annotateDefaultCronToolDiscoveryError(
  error: unknown,
  selection: readonly string[] | undefined,
  addedDefaults: readonly string[] | undefined,
  aborted?: boolean,
): unknown {
  if (!selection?.length || !addedDefaults?.length || aborted || !(error instanceof Error)) {
    return error;
  }
  const addedSet = new Set(addedDefaults.map(normalizeToolPolicyName));
  const explicitSelection = selection
    .map(normalizeToolPolicyName)
    .filter((name) => !addedSet.has(name));
  const explicitMcpServers = new Set(
    explicitSelection
      .filter((name) => name.includes("__"))
      .map((name) => name.slice(0, name.indexOf("__"))),
  );
  const explicitHasMcp = explicitMcpServers.size > 0;
  const targets = readCronDiscoveryFailureTargets(error);
  let blamedDefaults: string[];
  if (targets) {
    const failedTools = new Set(targets.failedTools.map(normalizeToolPolicyName));
    const failedSafeServers = new Set(targets.failedSafeServers.map(normalizeToolPolicyName));
    blamedDefaults = addedDefaults.filter((rawName) => {
      const name = normalizeToolPolicyName(rawName);
      if (!name) {
        return false;
      }
      if (failedTools.has(name)) {
        return true;
      }
      const sepIndex = name.indexOf("__");
      if (sepIndex <= 0) {
        return false;
      }
      const server = name.slice(0, sepIndex);
      if (!explicitMcpServers.has(server) && failedSafeServers.has(server)) {
        return true;
      }
      return targets.runtimeWide && !explicitHasMcp;
    });
  } else {
    const lowerMessage = error.message.toLowerCase();
    const mentionsMcp = lowerMessage.includes("mcp");
    blamedDefaults = addedDefaults.filter((rawName) => {
      const name = normalizeToolPolicyName(rawName);
      if (!name) {
        return false;
      }
      if (messageMentionsExactIdentifier(lowerMessage, name)) {
        return true;
      }
      const sepIndex = name.indexOf("__");
      if (sepIndex <= 0) {
        return false;
      }
      const server = name.slice(0, sepIndex);
      const tool = name.slice(sepIndex + 2);
      if (tool && messageMentionsExactIdentifier(lowerMessage, `${server}/${tool}`)) {
        return true;
      }
      if (
        !explicitMcpServers.has(server) &&
        (lowerMessage.includes(`${server}:`) || lowerMessage.includes(`${server}/`))
      ) {
        return true;
      }
      return mentionsMcp && !explicitHasMcp;
    });
  }
  if (blamedDefaults.length === 0) {
    return error;
  }
  return new Error(
    `${error.message} cron.defaultTools added ${JSON.stringify(blamedDefaults)}. To request only your explicit list, set toolsAllowMode to "exact".`,
    { cause: error },
  );
}

export function finiteCronCreateSelection(
  value: unknown,
  creatorToolAllowlist?: readonly CronCreatorToolAllowlistEntry[],
): string[] | undefined {
  if (
    !isRecord(value) ||
    !isRecord(value.payload) ||
    cronCreateRequiresStreamExecAuthority(value) ||
    (value.payload.kind !== "agentTurn" &&
      value.payload.kind !== "script" &&
      !hasCronTriggerScript(value.trigger))
  ) {
    return undefined;
  }
  const names = value.payload.toolsAllow;
  if (!isFiniteCronCreatorSelection(names, creatorToolAllowlist)) {
    return undefined;
  }
  return normalizeToolList([...names]);
}

export function cronCreateRequiresCreatorAuthority(
  value: unknown,
  creatorToolAllowlist?: readonly CronCreatorToolAllowlistEntry[],
  addedDefaults?: readonly string[],
): boolean {
  if (!isRecord(value)) {
    return false;
  }
  const payload = isRecord(value.payload) ? value.payload : undefined;
  if (cronCreateRequiresStreamExecAuthority(value)) {
    assertNoMissingNativeStreamTool(payload, creatorToolAllowlist);
    return true;
  }
  const explicitToolsAllow = classifyExplicitToolsAllow(
    payload,
    cronCreatorPluginGroupIds(creatorToolAllowlist),
  );
  if (explicitToolsAllow === "empty") {
    return false;
  }
  if (explicitToolsAllow === "finite") {
    return explicitFiniteToolsNeedResolution(payload, creatorToolAllowlist, addedDefaults);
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
  addedDefaults?: readonly string[];
  defaultToolsAllow?: unknown;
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
  const pluginGroupIds = cronCreatorPluginGroupIds(params.creatorToolAllowlist);
  const select = createCronCreatorToolSelector(creatorToolsAllow);
  const selected = new Set(
    requestedToolsAllow.flatMap((entry) => {
      const tools = select(entry);
      if (tools.length === 0) {
        throw unavailableCronToolError(entry, params.addedDefaults);
      }
      if (
        isFiniteCronToolSelection([entry], pluginGroupIds) &&
        tools.some((tool) => tool.ownerUnverified)
      ) {
        throw new Error(
          `Requested automation tool "${entry}" cannot be carried from this creator turn because its tool origin could not be verified. No automation changes were saved.`,
        );
      }
      return tools;
    }),
  );
  params.payload.toolsAllow = creatorToolsAllow
    .filter((tool) => selected.has(tool))
    .map((tool) => tool.name);
  delete params.payload.toolsAllowIsDefault;
}

export function capCronJobToolsAllowOnCreate(
  value: unknown,
  creatorToolAllowlist: readonly CronCreatorToolAllowlistEntry[] | undefined,
  creatorHoldsRuntimeAuthority?: boolean,
  addedDefaults?: readonly string[],
): void {
  if (!isRecord(value) || !isRecord(value.payload) || !creatorToolAllowlist) {
    return;
  }
  capCronJobToolsAllow({
    payload: value.payload,
    trigger: value.trigger,
    addedDefaults,
    creatorToolAllowlist,
    creatorHoldsRuntimeAuthority,
  });
}

function readCronPayloadKind(value: unknown): string | undefined {
  return isRecord(value) && typeof value.kind === "string" ? value.kind : undefined;
}

export function planCronJobUpdatePatch(params: {
  patch: Record<string, unknown>;
  creatorToolAllowlist: readonly CronCreatorToolAllowlistEntry[] | undefined;
  currentJob?: Record<string, unknown>;
  creatorAuthorityComplete?: boolean;
  refreshCreatorAuthority?: boolean;
  creatorHoldsRuntimeAuthority?: boolean;
  addedDefaults?: readonly string[];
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
    assertNoMissingNativeStreamTool(payload, params.creatorToolAllowlist);
    return { kind: "needs-creator-authority" };
  }
  const explicitPayloadKind = readCronPayloadKind(payload);
  const explicitToolsAllow = classifyExplicitToolsAllow(
    payload,
    cronCreatorPluginGroupIds(params.creatorToolAllowlist),
  );
  if (payload === undefined && !Object.hasOwn(patch, "trigger")) {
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
  const needsAdditionalTools =
    explicitToolsAllow === "finite" &&
    explicitFiniteToolsNeedResolution(payload, params.creatorToolAllowlist, params.addedDefaults);
  if (params.creatorAuthorityComplete === false && explicitToolsAllow === "finite") {
    if (needsAdditionalTools) {
      if (!params.currentJob) {
        return { kind: "needs-creator-authority" };
      }
    } else if (params.refreshCreatorAuthority) {
      return { kind: "needs-creator-authority", toolScope: "visible" };
    }
  }
  if (
    params.creatorToolAllowlist &&
    !needsAdditionalTools &&
    (explicitToolsAllow === "empty" || explicitToolsAllow === "finite") &&
    explicitPayloadKind !== undefined
  ) {
    capCronJobToolsAllow({
      payload: payload!,
      trigger: patch.trigger,
      creatorToolAllowlist: params.creatorToolAllowlist,
      addedDefaults: params.addedDefaults,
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
      (existingPayloadRecord.toolsAllow.includes("*") &&
        (payloadKind === "script" || startsToolTrigger)));
  const needsResolvedAuthority =
    explicitToolsAllow === "resolved" || reusesDefaultAuthority || needsAdditionalTools;
  if (needsResolvedAuthority && params.creatorAuthorityComplete === false) {
    const scopedToolsAllow =
      needsAdditionalTools &&
      explicitToolsAllow === "finite" &&
      !reusesDefaultAuthority &&
      !cronUpdateRequiresStreamExecAuthority(patch, params.currentJob) &&
      (payloadKind === "agentTurn" || payloadKind === "script" || hasCronTriggerScript(trigger)) &&
      Array.isArray(payload?.toolsAllow)
        ? normalizeToolList(
            payload.toolsAllow.filter((entry): entry is string => typeof entry === "string"),
          )
        : undefined;
    return {
      kind: "needs-creator-authority",
      ...(scopedToolsAllow?.length ? { toolsAllow: scopedToolsAllow } : {}),
    };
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
      addedDefaults: params.addedDefaults,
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
    addedDefaults: params.addedDefaults,
    defaultToolsAllow:
      existingPayloadRecord && existingPayloadRecord.toolsAllowIsDefault !== true
        ? existingPayloadRecord.toolsAllow
        : undefined,
    creatorHoldsRuntimeAuthority: params.creatorHoldsRuntimeAuthority,
  });
  return { kind: "ready", patch };
}
