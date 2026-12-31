import { isAgentToolExecutionAvailable } from "../agents/agent-tool-availability.js";
import { pinExecToolTarget, retargetProcessFollowUp } from "../agents/exec-tool-target-pinning.js";
import type { AgentHarnessHostCapabilities } from "../agents/harness/host-capability-types.js";
import {
  resolveAgentHarnessScheduledToolProjectionCapability,
  resolveAgentHarnessTtsProvenanceTransferCapability,
  type AgentHarnessScheduledToolProjectionFactory,
  type AgentHarnessTtsProvenanceTransfer,
} from "../agents/harness/host-private-capabilities.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type {
  CronCreatorToolAllowlistEntry,
  CronToolsAllowCaptureRef,
} from "../agents/tools/cron-tool.types.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";

export { resolveHarnessRecordingReader as resolveCodexRecordingReader } from "../agents/harness/host-private-capabilities.js";
export async function prepareCodexMcpOAuthProjection(
  params: import("../agents/codex-mcp-config.types.js").LocalCodexMcpConnection & {
    threadId?: string;
  },
) {
  const { prepareCodexMcpOAuthProjection: prepare } = await import("../agents/codex-mcp-oauth.js");
  return prepare(params);
}
export async function reconcileCodexMcpOAuthProjection(
  connection: import("../agents/codex-mcp-config.types.js").LocalCodexMcpConnection,
  config: unknown,
) {
  const { reconcileCodexMcpOAuthProjection: reconcile } =
    await import("../agents/codex-mcp-oauth.js");
  return reconcile(connection, config);
}
export { pinExecToolTarget, retargetProcessFollowUp };
export { classifyAgentToolSource } from "../plugins/tool-metadata.js";
export { resolveBootstrapFilesForPreparation } from "../agents/bootstrap-files.js";
export { loadCodexBundleMcpApprovalConfig } from "../agents/codex-mcp-config.js";
export {
  formatMcpCodexApprovalRemedy,
  requiresMcpCodexToolApproval,
  resolveProjectedMcpCodexToolApprovalMode,
} from "../agents/mcp-codex-tool-approval.js";
export type CodexScheduledToolProjectionFactory = AgentHarnessScheduledToolProjectionFactory;
export type CodexTtsProvenanceTransfer = AgentHarnessTtsProvenanceTransfer;

const CODEX_NATIVE_CRON_CREATOR_AUTHORITY = ["read", "exec"] as const;

export function resolveCodexScheduledToolProjectionFactory(
  hostCapabilities: AgentHarnessHostCapabilities,
): CodexScheduledToolProjectionFactory | undefined {
  return resolveAgentHarnessScheduledToolProjectionCapability({
    hostCapabilities,
    ownerPluginId: "codex",
  });
}

export function resolveCodexTtsProvenanceTransfer(
  hostCapabilities: AgentHarnessHostCapabilities,
): CodexTtsProvenanceTransfer | undefined {
  return resolveAgentHarnessTtsProvenanceTransferCapability({
    hostCapabilities,
    ownerPluginId: "codex",
  });
}

export {
  buildCodexUserMcpServersThreadConfigPatchForRuntime,
  buildCodexUserMcpServersThreadConfigPatchForRun,
  resolveCodexMcpToolOverridesForAgent,
} from "../agents/cli-runner/bundle-mcp-codex.js";
export {
  runWithCronCreatorAuthorityCapabilityResolver,
  runWithCronCreatorAuthorityResolver,
} from "../agents/cron-creator-authority-context.js";

export async function materializeStaticMcpToolsForHarnessRun(
  params: Parameters<
    typeof import("../agents/agent-bundle-mcp-harness.js").materializeStaticMcpToolsForHarnessRunCore
  >[0],
) {
  const { materializeStaticMcpToolsForHarnessRunCore: materialize } =
    await import("../agents/agent-bundle-mcp-harness.js");
  return materialize(params);
}

export async function captureFinalCodexCronCreatorToolAllowlist(
  target: CronCreatorToolAllowlistEntry[],
  captureRef: CronToolsAllowCaptureRef,
  tools: readonly AnyAgentTool[],
  options: { nativeToolSurfaceEnabled?: boolean } = {},
) {
  const { captureFinalEffectiveCronCreatorToolAllowlist: capture } =
    await import("../agents/tools/cron-tool.js");
  return capture(
    target,
    captureRef,
    tools.filter(
      (tool) =>
        isAgentToolExecutionAvailable(tool) && !getPluginToolMeta(tool)?.mcp?.oauthConnectBootstrap,
    ),
    (tool) => getPluginToolMeta(tool),
    {
      canonicalToolNames: options.nativeToolSurfaceEnabled
        ? CODEX_NATIVE_CRON_CREATOR_AUTHORITY
        : undefined,
    },
  );
}

export type AgentHarnessMcpFormResourceParamsV1 = {
  version: 1;
  requestId: string | number;
  snapshot: Record<string, unknown>;
  signal: AbortSignal;
  origin: {
    runtime: import("../agents/agent-bundle-mcp-types.js").SessionMcpRuntime;
    serverName: string;
    agentId: string;
    sessionKey: string;
    requesterId?: string;
    assertCurrent: () => void;
    prepareToolCall?: (request: {
      toolName: string;
      input: Record<string, unknown>;
      assertCurrent: () => void;
      signal?: AbortSignal;
    }) => Promise<void>;
  };
};

export async function createHarnessMcpFormResourceContext(
  params: AgentHarnessMcpFormResourceParamsV1,
) {
  const { createMcpAppFormResourceContext } = await import("../gateway/mcp-app-form-resources.js");
  params.origin.assertCurrent();
  const { prepareMcpAppFormUpload } = await import("../agents/mcp-form-resource-upload.js");
  const prepare = params.origin.prepareToolCall;
  const origin: AgentHarnessMcpFormResourceParamsV1["origin"] = {
    ...params.origin,
    prepareToolCall: prepare
      ? async ({ toolName, input, assertCurrent, signal }) =>
          prepare({ toolName, input, assertCurrent, signal })
      : undefined,
  };
  return await createMcpAppFormResourceContext({
    origin,
    snapshot: params.snapshot,
    signal: params.signal,
    uploadResources: await prepareMcpAppFormUpload(origin),
  });
}

export type {
  AgentHarnessSessionRuntimeParamsV1,
  AgentHarnessSessionPreparationV1,
} from "../agents/harness/types.js";
export { captureMcpClientElicitation } from "../agents/mcp-client-elicitation.js";
export {
  readMcpAppIcons,
  readMcpAppSettingsCapability,
  readMcpAppToolExtensions,
} from "../agents/mcp-app-extension-metadata.js";
export { normalizeMcpCodexToolAnnotations } from "../agents/mcp-codex-tool-approval.js";
