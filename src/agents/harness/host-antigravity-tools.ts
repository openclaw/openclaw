import { hasAntigravitySessionFullAccess } from "../../config/sessions/session-antigravity-full-access.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { EmbeddedRunAttemptInternalParams } from "../embedded-agent-runner/run/internal-params.js";
import { AgentHarnessPreflightError } from "./errors.js";
import type { AgentHarnessHostCapabilityParams } from "./host-capability-internal.types.js";
import type {
  AgentHarnessHostCapabilities,
  HostToolSurfaceOptions,
} from "./host-capability-types.js";

type ToolBindingOptions = Parameters<
  NonNullable<AgentHarnessHostCapabilities["createToolSurfaceAsync"]>
>[1];

/** Capture Antigravity permission at host admission, before handing capabilities to the plugin. */
export async function prepareAntigravityFullToolAdmission(
  params: Pick<
    EmbeddedRunAttemptInternalParams,
    "preparedSessionTarget" | "permissionMode" | "provider" | "modelId"
  >,
): Promise<boolean> {
  const prepared = params.preparedSessionTarget;
  if (params.permissionMode !== "full" || !prepared) {
    return false;
  }
  const { target, assertCurrent } = prepared;
  const entry = await readSessionEntryReadOnlyInWorker(
    { ...target, projection: "full" },
    assertCurrent,
  );
  return hasAntigravitySessionFullAccess(entry, {
    target,
    provider: params.provider,
    modelId: params.modelId,
  });
}

/** Capture the deployment and session facts before the plugin can supply tool options. */
export function captureAntigravityToolPlacement(params: AgentHarnessHostCapabilityParams) {
  if (params.pluginId !== "antigravity-native") {
    return undefined;
  }
  const { workspaceDir: workspace, sessionRoot, permissionMode } = params.attempt;
  return Object.freeze({
    fullAccess: params.antigravityFullAccess === true && permissionMode === "full",
    workspace,
    sessionRoot,
    permissionMode,
  });
}

export function prepareAntigravityToolPlacement(
  placement: NonNullable<ReturnType<typeof captureAntigravityToolPlacement>>,
  options: HostToolSurfaceOptions,
  bindingOptions: ToolBindingOptions,
  localGatewayAllowed: boolean,
): { options: HostToolSurfaceOptions; bindingOptions: ToolBindingOptions } {
  const { workspace, sessionRoot, permissionMode = "guarded", fullAccess } = placement;
  if (permissionMode === "full" && !fullAccess) {
    throw new AgentHarnessPreflightError(
      "Antigravity needs a new administrator approval for Gateway Full Access.",
      {
        userMessage:
          "Choose Ask me to continue. An administrator can then select Full access for this Antigravity chat.",
      },
    );
  }
  if (!localGatewayAllowed || !workspace || bindingOptions?.nativeLocalExecution) {
    throw new AgentHarnessPreflightError(
      "Antigravity tools need a workspace on the local Gateway.",
    );
  }
  const preparedOptions: HostToolSurfaceOptions = {
    ...options,
    workspaceDir: workspace,
    cwd: workspace,
    sessionPermissionPolicy: {
      mode: permissionMode,
      root: sessionRoot ?? workspace,
    },
    toolConstructionPlan: {
      includeShellTools:
        permissionMode !== "read-only" && options.toolConstructionPlan?.includeShellTools !== false,
      includeBaseCodingTools: options.toolConstructionPlan?.includeBaseCodingTools !== false,
      includeChannelTools: false,
      includeOpenClawTools: false,
      includePluginTools: false,
    },
  };
  return { options: preparedOptions, bindingOptions: { cwd: workspace } };
}
