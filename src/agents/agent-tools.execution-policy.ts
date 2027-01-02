import { createRuntimeConfigReader, selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import { resolveSessionFullAccessConsent } from "../config/sessions/permission-selection.js";
import type { ExecApprovalsFile } from "../infra/exec-approvals-core.js";
import { prepareExecApprovalsCurrentRead } from "../infra/exec-approvals-store.js";
import { loadExecApprovals, resolveExecModeFromPolicy } from "../infra/exec-approvals.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { InternalCodingToolsOptions } from "./agent-tools.options.js";
import {
  isApprovedDocsShellCommand,
  resolveExecApprovalFloor,
} from "./bash-tools.exec-approval-floor.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { isConversationToolAllowed } from "./conversation-tool-policy-pipeline.js";
import { prepareExecDefaults } from "./exec-defaults.js";
import { isGatewayToolAllowedWithoutAction } from "./gateway-tool-policy.js";
import { resolveExecToolConfig, resolveModelExecCeilings } from "./lazy-exec-tool.js";
import type { ParticipationCeiling } from "./participation-ceiling.js";
import {
  resolveSandboxRuntimeStatus,
  withSandboxRuntimeStatusInWorker,
} from "./sandbox/runtime-status.js";
import { projectEffectiveExecPolicy } from "./session-permission-exec-mode.js";
import type { PreparedToolConstruction } from "./tool-construction-preparation.js";
import type { PreparedSessionPermissionPolicy } from "./tool-fs-policy.types.js";

export function prepareEffectiveExecPolicy(params: {
  config?: InternalCodingToolsOptions["config"];
  execConfig?: Parameters<typeof projectEffectiveExecPolicy>[0]["base"];
  agentId?: string;
  model: { provider?: string; id?: string };
  execOverrides?: Parameters<typeof projectEffectiveExecPolicy>[0]["overrides"];
  sessionPermissionPolicy?: PreparedSessionPermissionPolicy;
  participationCeiling?: ParticipationCeiling;
  scheduledExecTarget?: Parameters<typeof projectEffectiveExecPolicy>[0]["scheduledExecTarget"];
  sessionId?: string;
}) {
  const policy = projectEffectiveExecPolicy({
    base:
      params.execConfig ?? resolveExecToolConfig({ cfg: params.config, agentId: params.agentId }),
    overrides: params.execOverrides,
    permissionPolicy: params.sessionPermissionPolicy,
    participationCeiling: params.participationCeiling,
    scheduledExecTarget: params.scheduledExecTarget,
    modelExecCeilings: resolveModelExecCeilings({
      cfg: params.config,
      agentId: params.agentId,
      modelProvider: params.model.provider,
      modelId: params.model.id,
    }),
  });
  const sessionFullAccessConsent =
    policy.security === "full" &&
    policy.ask === "off" &&
    resolveSessionFullAccessConsent({
      sessionId: params.sessionId,
      permissionMode: params.sessionPermissionPolicy?.mode,
      fullAccessConsentSessionId: params.sessionPermissionPolicy?.fullAccessConsentSessionId,
    }) !== undefined;
  return { ...policy, sessionFullAccessConsent };
}

export async function prepareHostAwareExecPolicy(
  params: Parameters<typeof prepareEffectiveExecPolicy>[0] & {
    execApprovals?: ExecApprovalsFile;
  },
  docsRoute?: { docsPaths: readonly string[]; cwd?: string },
) {
  const policy = prepareEffectiveExecPolicy(params);
  if (policy.host === "node" || policy.host === "sandbox" || policy.security === "deny") {
    return policy;
  }
  const floor = await resolveExecApprovalFloor({
    agentId: params.agentId,
    host: policy.host,
    security: policy.security,
    ask: policy.ask,
    bypassHostApprovalFloors: policy.bypassHostApprovalFloors,
    execApprovals: params.execApprovals,
  });
  const { security, ask } = floor;
  let docsShellApprovedPath: string | undefined;
  if (
    docsRoute !== undefined &&
    security === "allowlist" &&
    (ask === "off" || policy.participationDenyMisses)
  ) {
    for (const docsPath of docsRoute.docsPaths) {
      if (
        await isApprovedDocsShellCommand({
          allowlist: floor.allowlist,
          docsPath,
          cwd: docsRoute.cwd,
          safeBinConfig: resolveExecToolConfig({ cfg: params.config, agentId: params.agentId }),
        })
      ) {
        docsShellApprovedPath = docsPath;
        break;
      }
    }
  }
  if (security === (policy.security ?? "full") && ask === (policy.ask ?? "off")) {
    return docsShellApprovedPath ? { ...policy, docsShellApprovedPath } : policy;
  }
  return {
    ...policy,
    security,
    ask,
    mode: resolveExecModeFromPolicy({ security, ask }),
    ...(docsShellApprovedPath ? { docsShellApprovedPath } : {}),
  };
}

export function preparePromptExecPolicy(params: Parameters<typeof prepareHostAwareExecPolicy>[0]) {
  const { execApprovals: _execApprovals, ...effectiveParams } = params;
  return {
    effectiveExecPolicy: prepareEffectiveExecPolicy(effectiveParams),
    resolveHostExecPolicy: (docsPaths?: readonly string[], cwd?: string) =>
      prepareHostAwareExecPolicy(params, docsPaths?.length ? { docsPaths, cwd } : undefined),
  };
}

export function projectAgentToolsExecPolicy(params: {
  options?: InternalCodingToolsOptions;
  execConfig: Parameters<typeof projectEffectiveExecPolicy>[0]["base"];
  agentId?: string;
  model: { provider?: string; id?: string };
}) {
  const { options } = params;
  return prepareEffectiveExecPolicy({
    config: options?.config,
    execConfig: params.execConfig,
    agentId: params.agentId,
    model: params.model,
    execOverrides: options?.exec,
    sessionPermissionPolicy: options?.sessionPermissionPolicy,
    participationCeiling: options?.pluginExecutionAuthority?.participationCeiling,
    scheduledExecTarget: options?.scheduledToolPolicy?.execTarget,
    sessionId: options?.sessionId,
  });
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
