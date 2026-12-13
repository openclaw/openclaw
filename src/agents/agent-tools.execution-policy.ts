import { createRuntimeConfigReader, selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import { resolveSessionFullAccessConsent } from "../config/sessions/permission-selection.js";
import type { ExecApprovalsFile } from "../infra/exec-approvals-core.js";
import {
  prepareExecApprovalsCurrentRead,
  loadExecApprovalsReadOnlyAsync,
} from "../infra/exec-approvals-store.js";
import { loadExecApprovals } from "../infra/exec-approvals.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { InternalCodingToolsOptions } from "./agent-tools.options.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { isConversationToolAllowed } from "./conversation-tool-policy-pipeline.js";
import {
  prepareExecDefaults,
  resolvePreparedExecDefaultsAsync,
  type ResolveExecDefaultsParams,
} from "./exec-defaults.js";
import { isUnrestrictedGatewayExecPolicy } from "./execution-authority.js";
import { isGatewayToolAllowedWithoutAction } from "./gateway-tool-policy.js";
import { resolveExecToolConfig, resolveModelExecCeilings } from "./lazy-exec-tool.js";
import {
  resolveSandboxRuntimeStatus,
  withSandboxRuntimeStatusInWorker,
} from "./sandbox/runtime-status.js";
import { projectEffectiveExecPolicy } from "./session-permission-exec-mode.js";
import type { PreparedToolConstruction } from "./tool-construction-preparation.js";

export function projectAgentToolsExecPolicy(params: {
  options?: InternalCodingToolsOptions;
  execConfig?: Parameters<typeof projectEffectiveExecPolicy>[0]["base"] & {
    strictInlineEval?: boolean;
  };
  agentId?: string;
  model: { provider?: string; id?: string };
}) {
  const { options } = params;
  const execConfig =
    params.execConfig ?? resolveExecToolConfig({ cfg: options?.config, agentId: params.agentId });
  const policy = projectEffectiveExecPolicy({
    base: execConfig,
    overrides: options?.exec,
    permissionPolicy: options?.sessionPermissionPolicy,
    participationCeiling: options?.pluginExecutionAuthority?.participationCeiling,
    scheduledExecTarget: options?.scheduledToolPolicy?.execTarget,
    modelExecCeilings: resolveModelExecCeilings({
      cfg: options?.config,
      agentId: params.agentId,
      modelProvider: params.model.provider,
      modelId: params.model.id,
    }),
  });
  const sessionFullAccessConsent =
    policy.security === "full" &&
    policy.ask === "off" &&
    resolveSessionFullAccessConsent({
      sessionId: options?.sessionId,
      permissionMode: options?.sessionPermissionPolicy?.mode,
      fullAccessConsentSessionId: options?.sessionPermissionPolicy?.fullAccessConsentSessionId,
    }) !== undefined;
  return {
    ...policy,
    strictInlineEval: options?.exec?.strictInlineEval ?? execConfig.strictInlineEval,
    sessionFullAccessConsent,
  };
}

export async function canUseUnrestrictedHostExec(
  params: ResolveExecDefaultsParams & {
    model: { provider?: string; id?: string };
  },
  sandbox: ReturnType<typeof resolveSandboxRuntimeStatus>,
): Promise<boolean> {
  const policy = projectAgentToolsExecPolicy({
    options: {
      config: params.cfg,
      exec: params.execOverrides,
    },
    agentId: params.agentId,
    model: params.model,
  });
  if (policy.strictInlineEval) {
    return false;
  }
  const resolved = await resolvePreparedExecDefaultsAsync(
    prepareExecDefaults(
      {
        ...params,
        execOverrides: { ...params.execOverrides, ...policy },
        allowSessionFullAccess: false,
      },
      sandbox,
    ),
    loadExecApprovalsReadOnlyAsync,
  );
  return isUnrestrictedGatewayExecPolicy(resolved);
}

type BrowserLoopbackParams = {
  options?: InternalCodingToolsOptions;
  execApprovals?: ExecApprovalsFile;
  capabilityProfile: ResolvedConversationCapabilityProfile;
  effectiveExecPolicy: ReturnType<typeof projectEffectiveExecPolicy>;
  sandboxed: boolean;
  workspaceOnly: boolean;
  assertConfigCurrent?: () => void;
};

export function captureLocalBrowserLoopbackConfig(
  config: InternalCodingToolsOptions["config"],
): () => void {
  const readConfig = config ? createRuntimeConfigReader(config) : () => selectLiveRuntimeConfig();
  const capturedConfig = readConfig();
  return () => {
    if (readConfig() !== capturedConfig) {
      throw new Error(
        "Automatic loopback preview policy changed; retry with the current tool catalog",
      );
    }
  };
}

function canPrepareLocalBrowserLoopback(params: BrowserLoopbackParams): boolean {
  return (
    !params.sandboxed &&
    !params.workspaceOnly &&
    params.options?.config?.browser?.ssrfPolicy === undefined &&
    isConversationToolAllowed(params.capabilityProfile, "exec") &&
    (params.options?.nativeHarnessExecution === true ||
      isGatewayToolAllowedWithoutAction("exec", params.options?.config))
  );
}

function prepareLocalBrowserLoopbackPolicy(
  params: BrowserLoopbackParams,
  sandbox?: ReturnType<typeof resolveSandboxRuntimeStatus>,
) {
  if (!canPrepareLocalBrowserLoopback(params) || sandbox?.sandboxed) {
    return undefined;
  }
  const sessionPermissionPolicy = params.options?.sessionPermissionPolicy;
  const preparation = prepareExecDefaults(
    {
      cfg: params.options?.config,
      execApprovals: params.execApprovals,
      agentId: params.capabilityProfile.policy.agentId,
      sessionKey: params.options?.sessionKey,
      sandboxAvailable: false,
      sessionEntry: sessionPermissionPolicy
        ? { permissionMode: sessionPermissionPolicy.mode }
        : undefined,
      execOverrides: params.effectiveExecPolicy,
    },
    sandbox,
  );
  const possible =
    preparation.kind === "resolved" ? preparation.defaults : preparation.resolve({ version: 1 });
  return possible.effectiveHost === "gateway" &&
    possible.security === "full" &&
    possible.ask === "off"
    ? preparation
    : undefined;
}

function createLocalBrowserLoopbackAssertion(
  params: BrowserLoopbackParams,
  readExecApprovals?: () => ExecApprovalsFile,
  preparation = prepareLocalBrowserLoopbackPolicy(params),
): (() => void) | undefined {
  if (!preparation) {
    return undefined;
  }
  const assertConfigCurrent =
    params.assertConfigCurrent ?? captureLocalBrowserLoopbackConfig(params.options?.config);
  assertConfigCurrent();
  const resolve =
    preparation.kind === "resolved"
      ? () => preparation.defaults
      : () =>
          preparation.resolve(readExecApprovals?.() ?? params.execApprovals ?? loadExecApprovals());
  const allowed = () => {
    const current = resolve();
    return current.security === "full" && current.ask === "off";
  };
  if (!allowed()) {
    return undefined;
  }
  return () => {
    params.options?.abortSignal?.throwIfAborted();
    params.options?.assertInvocationCurrent?.();
    assertConfigCurrent();
    if (!allowed()) {
      throw new Error("Automatic loopback preview requires current unrestricted local execution");
    }
  };
}

export function createLocalBrowserLoopbackPreparation(params: BrowserLoopbackParams) {
  if (!canPrepareLocalBrowserLoopback(params)) {
    return undefined;
  }
  const pending: {
    assertCurrent: (() => void) | undefined;
    sync(): void;
    prepare(shared: PreparedToolConstruction): Promise<void>;
  } = {
    assertCurrent: undefined,
    sync() {
      try {
        const sandbox = params.options?.sessionKey
          ? resolveSandboxRuntimeStatus({
              cfg: params.options.config,
              agentId: params.capabilityProfile.policy.agentId,
              sessionKey: params.options.sessionKey,
            })
          : undefined;
        const policy = prepareLocalBrowserLoopbackPolicy(params, sandbox);
        if (policy) {
          pending.assertCurrent = createLocalBrowserLoopbackAssertion(
            params,
            loadExecApprovals,
            policy,
          );
        }
      } catch {
        pending.assertCurrent = undefined;
      }
    },
    async prepare(shared: PreparedToolConstruction) {
      try {
        const prepare = async (sandbox?: ReturnType<typeof resolveSandboxRuntimeStatus>) => {
          const policy = prepareLocalBrowserLoopbackPolicy(params, sandbox);
          if (!policy) {
            return;
          }
          const read =
            policy.kind === "needs-approvals"
              ? await prepareExecApprovalsCurrentRead(
                  captureOpenClawStateWorkerContext({ env: shared.env }),
                )
              : undefined;
          shared.assertCurrent();
          pending.assertCurrent = createLocalBrowserLoopbackAssertion(params, read, policy);
        };
        if (params.options?.sessionKey) {
          await withSandboxRuntimeStatusInWorker(
            {
              cfg: params.options.config,
              agentId: params.capabilityProfile.policy.agentId,
              sessionKey: params.options.sessionKey,
            },
            shared,
            prepare,
          );
        } else {
          await prepare();
        }
      } catch {
        pending.assertCurrent = undefined;
      }
      shared.assertCurrent();
    },
  };
  return pending;
}
