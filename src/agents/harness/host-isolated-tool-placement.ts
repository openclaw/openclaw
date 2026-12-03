import { realpath } from "node:fs/promises";
import { hasAntigravitySessionFullAccess } from "../../config/sessions/session-antigravity-full-access.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { ANTIGRAVITY_FULL_PROJECTS } from "../../infra/antigravity-full-layout.js";
import type { EmbeddedRunAttemptInternalParams } from "../embedded-agent-runner/run/internal-params.js";
import { prepareIsolatedLocalToolRunner } from "../isolated-local-tool-runner.js";
import { createAntigravityIsolatedFileBridge } from "./antigravity-isolated-files.js";
import { AgentHarnessPreflightError } from "./errors.js";
import type { AgentHarnessHostCapabilityParams } from "./host-capability-internal.types.js";
import type {
  AgentHarnessHostCapabilities,
  HostToolSurfaceOptions,
} from "./host-capability-types.js";

const guardedRunner = "/usr/local/libexec/openclaw-antigravity-tools/tool-runner.py";
const fullRunner = "/usr/local/libexec/openclaw-antigravity-tools/full-tool-runner.py";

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
export function captureIsolatedHostToolPlacement(params: AgentHarnessHostCapabilityParams) {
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

export async function prepareIsolatedHostToolPlacement(
  placement: NonNullable<ReturnType<typeof captureIsolatedHostToolPlacement>>,
  options: HostToolSurfaceOptions,
  bindingOptions: ToolBindingOptions,
  localGatewayAllowed: boolean,
  assertActive: SessionSourceAssertion,
  turnSignal?: AbortSignal,
) {
  assertActive();
  const { workspace, sessionRoot, permissionMode, fullAccess } = placement;
  const readOnly = permissionMode === "read-only";
  if (
    !localGatewayAllowed ||
    !workspace ||
    (!readOnly && permissionMode !== "guarded" && !fullAccess) ||
    options.sandbox?.enabled ||
    bindingOptions?.nativeLocalExecution
  ) {
    throw new AgentHarnessPreflightError(
      "Antigravity tools require a local Gateway and an Ask me, Read only, or explicit Antigravity Full Access session, without sandbox or project placement.",
    );
  }
  const [root, permissionRoot, runner] = await Promise.all([
    realpath(workspace),
    sessionRoot ? realpath(sessionRoot) : undefined,
    fullAccess
      ? prepareIsolatedLocalToolRunner(fullRunner, "full")
      : prepareIsolatedLocalToolRunner(guardedRunner),
  ]);
  assertActive();
  if (!runner || root === "/" || (permissionRoot !== undefined && permissionRoot !== root)) {
    throw new AgentHarnessPreflightError(
      "Antigravity's isolated local tool runner or session workspace is unavailable. Ask the Gateway operator to check tool placement.",
    );
  }
  if (
    fullAccess &&
    root !== ANTIGRAVITY_FULL_PROJECTS &&
    !root.startsWith(ANTIGRAVITY_FULL_PROJECTS + "/")
  ) {
    throw new AgentHarnessPreflightError(
      "Antigravity Full Access requires a workspace in the operator-provisioned Full projects directory.",
    );
  }
  const preparedOptions: HostToolSurfaceOptions = {
    ...options,
    workspaceDir: root,
    cwd: root,
    sessionPermissionPolicy: {
      mode: fullAccess ? "full" : readOnly ? "read-only" : "guarded",
      root,
    },
    toolConstructionPlan: {
      includeShellTools: !readOnly && options.toolConstructionPlan?.includeShellTools !== false,
      includeBaseCodingTools: options.toolConstructionPlan?.includeBaseCodingTools !== false,
      includeChannelTools: false,
      includeOpenClawTools: false,
      includePluginTools: false,
    },
  };
  const preparedBinding: NonNullable<ToolBindingOptions> = { cwd: root };
  const fileWorkspace = {
    root,
    bridge: createAntigravityIsolatedFileBridge(runner, root, assertActive, turnSignal, readOnly),
  };
  return { options: preparedOptions, bindingOptions: preparedBinding, runner, fileWorkspace };
}
