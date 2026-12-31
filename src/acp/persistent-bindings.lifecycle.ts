import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { SessionAcpMeta } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { logVerbose } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { getAcpSessionManager } from "./control-plane/manager.js";
import { isRejectedConfigOptionValue } from "./control-plane/manager.runtime-controls.js";
import {
  buildConfiguredAcpSessionKey,
  normalizeText,
  type ConfiguredAcpBindingSpec,
  type ConfiguredAcpTarget,
  type ResolvedConfiguredAcpBinding,
} from "./persistent-bindings.types.js";

function sessionStructurallyMatchesConfiguredTarget(params: {
  cfg: OpenClawConfig;
  spec: ConfiguredAcpTarget;
  meta: SessionAcpMeta;
}): boolean {
  if (params.meta.state === "error") {
    return false;
  }

  const desiredAgent = normalizeLowercaseStringOrEmpty(
    params.spec.acpAgentId ?? params.spec.agentId,
  );
  const currentAgent = normalizeLowercaseStringOrEmpty(params.meta.agent);
  if (!currentAgent || currentAgent !== desiredAgent) {
    return false;
  }

  if (params.meta.mode !== params.spec.mode) {
    return false;
  }

  const desiredBackend =
    normalizeText(params.spec.backend) ?? normalizeText(params.cfg.acp?.backend) ?? "";
  if (desiredBackend) {
    const currentBackend = (params.meta.backend ?? "").trim();
    if (!currentBackend || currentBackend !== desiredBackend) {
      return false;
    }
  }

  const desiredCwd = normalizeText(params.spec.cwd);
  if (desiredCwd !== undefined) {
    const currentCwd = (params.meta.runtimeOptions?.cwd ?? params.meta.cwd ?? "").trim();
    if (desiredCwd !== currentCwd) {
      return false;
    }
  }
  return true;
}

export async function ensureConfiguredAcpBindingSession(params: {
  assertActive?: () => void;
  cfg: OpenClawConfig;
  spec: ConfiguredAcpBindingSpec;
}): Promise<{ ok: true; sessionKey: string } | { ok: false; sessionKey: string; error: string }> {
  return await ensureConfiguredAcpSession({
    ...params,
    sessionKey: buildConfiguredAcpSessionKey(params.spec),
  });
}

export async function ensureConfiguredAcpSession(params: {
  assertActive?: () => void;
  cfg: OpenClawConfig;
  sessionKey: string;
  spec: ConfiguredAcpTarget;
}): Promise<{ ok: true; sessionKey: string } | { ok: false; sessionKey: string; error: string }> {
  const { sessionKey } = params;
  const acpManager = getAcpSessionManager();
  const runtimeOptions = {
    ...(params.spec.model ? { model: params.spec.model } : {}),
    ...(params.spec.thinking ? { thinking: params.spec.thinking } : {}),
  };
  try {
    const resolution = await acpManager.resolveSessionAsync({
      cfg: params.cfg,
      agentId: params.spec.agentId,
      sessionKey,
      assertCurrent: params.assertActive,
    });
    params.assertActive?.();
    if (
      resolution.kind === "ready" &&
      sessionStructurallyMatchesConfiguredTarget({
        cfg: params.cfg,
        spec: params.spec,
        meta: resolution.meta,
      })
    ) {
      let currentOptions = resolution.meta.runtimeOptions;
      for (const key of ["model", "thinking"] as const) {
        const value = runtimeOptions[key];
        if (value !== undefined && normalizeText(currentOptions?.[key]) !== value) {
          params.assertActive?.();
          try {
            currentOptions = await acpManager.setSessionConfigOption({
              ...(params.assertActive ? { assertActive: params.assertActive } : {}),
              cfg: params.cfg,
              agentId: params.spec.agentId,
              sessionKey,
              key,
              value,
            });
          } catch (error) {
            if (key !== "thinking" || !isRejectedConfigOptionValue(error)) {
              throw error;
            }
            logVerbose(
              `acp-configured-binding: ${sessionKey} keeps its accepted thinking level: ${formatErrorMessage(error)}`,
            );
          }
        }
      }
      return {
        ok: true,
        sessionKey,
      };
    }

    if (resolution.kind !== "none") {
      await acpManager.closeSession({
        ...(params.assertActive ? { assertActive: params.assertActive } : {}),
        cfg: params.cfg,
        agentId: params.spec.agentId,
        sessionKey,
        reason: "config-binding-reconfigure",
        clearMeta: false,
        allowBackendUnavailable: true,
        requireAcpSession: false,
      });
    }

    params.assertActive?.();
    await acpManager.initializeSession({
      ...(params.assertActive ? { assertActive: params.assertActive } : {}),
      cfg: params.cfg,
      agentId: params.spec.agentId,
      sessionKey,
      agent: params.spec.acpAgentId ?? params.spec.agentId,
      mode: params.spec.mode,
      runtimeOptions,
      cwd: params.spec.cwd,
      backendId: params.spec.backend,
    });

    return {
      ok: true,
      sessionKey,
    };
  } catch (error) {
    const message = formatErrorMessage(error);
    logVerbose(`acp-configured-session: failed ensuring ${sessionKey}: ${message}`);
    return {
      ok: false,
      sessionKey,
      error: message,
    };
  }
}

export async function ensureConfiguredAcpBindingReadyCore(params: {
  assertActive?: () => void;
  cfg: OpenClawConfig;
  configuredBinding: ResolvedConfiguredAcpBinding | null;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!params.configuredBinding) {
    return { ok: true };
  }
  const ensured = await ensureConfiguredAcpBindingSession({
    ...(params.assertActive ? { assertActive: params.assertActive } : {}),
    cfg: params.cfg,
    spec: params.configuredBinding.spec,
  });
  if (ensured.ok) {
    return { ok: true };
  }
  return {
    ok: false,
    error: ensured.error,
  };
}
