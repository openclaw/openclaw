import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveExecModePolicy } from "../../infra/exec-approvals-core.js";
import type { ExecElevatedDefaults, ExecToolDefaults } from "../bash-tools.js";
import { withPreparedExecDefaults } from "../exec-defaults.preparation.js";
import { resolveExecToolConfig, resolveModelExecCeilings } from "../lazy-exec-tool.js";
import type { ParticipationCeiling } from "../participation-ceiling.js";
import type { resolveSandboxContext } from "../sandbox/context.js";
import { normalizeNetworkMode } from "../sandbox/network-mode.js";
import type { ScheduledToolPolicyContext } from "../scheduled-tool-policy.js";
import {
  projectEffectiveExecPolicy,
  resolveCanonicalExecMode,
} from "../session-permission-exec-mode.js";
import type { ExecPermissionFact } from "../system-prompt-control.js";
import {
  withPreparedToolConstruction,
  type ToolConstructionPreparationOptions,
} from "../tool-construction-preparation.js";
import type { EmbeddedFullAccessBlockedReason, EmbeddedSandboxInfo } from "./types.js";

type EmbeddedFullAccessExecPolicy = Pick<ExecToolDefaults, "mode" | "security" | "ask">;
type EmbeddedFullAccessHostPolicy = Pick<ExecToolDefaults, "security" | "ask">;
type EmbeddedSandboxInfoExecOverrides = Pick<
  ExecToolDefaults,
  "host" | "security" | "ask" | "node"
>;

export function resolveEmbeddedFullAccessState(params: {
  execElevated?: ExecElevatedDefaults;
  execPolicy?: EmbeddedFullAccessExecPolicy;
  hostPolicy?: EmbeddedFullAccessHostPolicy;
}): {
  available: boolean;
  blockedReason?: EmbeddedFullAccessBlockedReason;
} {
  const blockedByPolicy =
    (params.execPolicy?.mode !== undefined && params.execPolicy.mode !== "full") ||
    (params.execPolicy?.security !== undefined && params.execPolicy.security !== "full") ||
    params.execPolicy?.ask === "always" ||
    (params.hostPolicy?.security !== undefined && params.hostPolicy.security !== "full") ||
    params.hostPolicy?.ask === "always";
  const available =
    !blockedByPolicy &&
    (params.execElevated?.fullAccessAvailable ??
      Boolean(params.execElevated?.enabled && params.execElevated.allowed));
  return available
    ? { available }
    : {
        available,
        blockedReason:
          !blockedByPolicy && params.execElevated?.fullAccessAvailable === false
            ? (params.execElevated.fullAccessBlockedReason ?? "host-policy")
            : "host-policy",
      };
}

export async function resolveEmbeddedSandboxInfoExecPolicy(
  params: {
    config?: OpenClawConfig;
    agentId?: string;
    sessionKey?: string;
    permissionMode?: SessionEntry["permissionMode"];
    sandboxAvailable?: boolean;
    execOverrides?: EmbeddedSandboxInfoExecOverrides;
  },
  source: ToolConstructionPreparationOptions,
): Promise<EmbeddedFullAccessExecPolicy> {
  return withPreparedToolConstruction(params.config, source, async (shared) =>
    withPreparedExecDefaults(
      {
        cfg: shared.config,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        sessionEntry: params.permissionMode ? { permissionMode: params.permissionMode } : undefined,
        sandboxAvailable: params.sandboxAvailable,
        elevatedRequested: true,
        execOverrides: params.execOverrides,
      },
      shared,
      async (defaults) => ({ mode: defaults.mode, security: defaults.security, ask: defaults.ask }),
    ),
  );
}

export async function resolveEmbeddedExecPermission(
  params: {
    config?: OpenClawConfig;
    agentId?: string;
    sessionKey?: string;
    permissionMode?: SessionEntry["permissionMode"];
    sandboxAvailable: boolean;
    execOverrides?: Pick<
      ExecToolDefaults,
      "host" | "mode" | "security" | "ask" | "node" | "strictInlineEval"
    >;
    participationCeiling?: ParticipationCeiling;
    scheduledExecTarget?: ScheduledToolPolicyContext["execTarget"];
    model: { provider?: string; id?: string };
  },
  source: ToolConstructionPreparationOptions,
): Promise<ExecPermissionFact | undefined> {
  const execConfig = resolveExecToolConfig({ cfg: params.config, agentId: params.agentId });
  const projected = projectEffectiveExecPolicy({
    base: execConfig,
    overrides: params.execOverrides,
    permissionPolicy: params.permissionMode ? { mode: params.permissionMode } : undefined,
    participationCeiling: params.participationCeiling,
    scheduledExecTarget: params.scheduledExecTarget,
    modelExecCeilings: resolveModelExecCeilings({
      cfg: params.config,
      agentId: params.agentId,
      modelProvider: params.model.provider,
      modelId: params.model.id,
    }),
  });
  const defaults = await withPreparedToolConstruction(params.config, source, async (shared) =>
    withPreparedExecDefaults(
      {
        cfg: shared.config,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        sessionEntry: projected.bypassHostApprovalFloors ? { permissionMode: "full" } : undefined,
        sandboxAvailable: params.sandboxAvailable,
        execOverrides: projected,
        participationCeiling: params.participationCeiling,
      },
      shared,
      async (resolved) => resolved,
    ),
  );
  if (defaults.effectiveHost === "sandbox") {
    if (!params.sandboxAvailable) {
      return undefined;
    }
    if (projected.mode === "deny" || projected.security === "deny") {
      return "deny";
    }
    const { ask } = resolveExecModePolicy({
      mode: projected.mode,
      security: projected.security ?? "deny",
      ask: projected.ask ?? "off",
    });
    return ask === "off" ? "sandbox" : undefined;
  }
  if (
    defaults.effectiveHost !== "gateway" ||
    (params.execOverrides?.strictInlineEval ?? execConfig.strictInlineEval)
  ) {
    return undefined;
  }
  return resolveCanonicalExecMode(defaults);
}

export function buildEmbeddedSandboxInfo(
  sandbox?: Awaited<ReturnType<typeof resolveSandboxContext>>,
  execElevated?: ExecElevatedDefaults,
  execPolicy?: EmbeddedFullAccessExecPolicy,
  hostPolicy?: EmbeddedFullAccessHostPolicy,
): EmbeddedSandboxInfo | undefined {
  if (!sandbox?.enabled) {
    return undefined;
  }
  const elevatedConfigured = execElevated?.enabled === true;
  const elevatedAllowed =
    !sandbox.required && Boolean(execElevated?.enabled && execElevated.allowed);
  const fullAccess = sandbox.required
    ? { available: false, blockedReason: "host-policy" as const }
    : resolveEmbeddedFullAccessState({
        execElevated,
        execPolicy,
        hostPolicy,
      });
  return {
    enabled: true,
    workspaceDir: sandbox.workspaceDir,
    containerWorkspaceDir: sandbox.containerWorkdir,
    workspaceAccess: sandbox.workspaceAccess,
    agentWorkspaceMount: sandbox.workspaceAccess === "ro" ? "/agent" : undefined,
    browserBridgeUrl: sandbox.browser?.bridgeUrl,
    hostBrowserAllowed: sandbox.browserAllowHostControl,
    ...((sandbox.backendId === "docker" || sandbox.backendId === "podman") &&
    normalizeNetworkMode(sandbox.docker.network) === "none"
      ? { networkDisabled: true as const }
      : {}),
    ...(elevatedConfigured
      ? {
          elevated: {
            allowed: elevatedAllowed,
            defaultLevel: sandbox.required ? "off" : (execElevated?.defaultLevel ?? "off"),
            fullAccessAvailable: fullAccess.available,
            ...(fullAccess.blockedReason
              ? { fullAccessBlockedReason: fullAccess.blockedReason }
              : {}),
          },
        }
      : {}),
  };
}
