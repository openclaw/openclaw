import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, vi } from "vitest";
import { createOpenClawCodingToolsAsync } from "../../agents/agent-tools.js";
import type { AnyAgentTool } from "../../agents/agent-tools.types.js";
import { withPreparedEmbeddedGatewayTools } from "../../agents/embedded-agent-runner/run/attempt-gateway-tools.js";
import { AUTOMATIONS_TOOL_NAME } from "../../agents/tools/automations-tool-name.js";
import {
  captureFinalEffectiveCronCreatorToolAllowlist,
  type CronCreatorToolAllowlistEntry,
  type CronToolsAllowCaptureRef,
} from "../../agents/tools/cron-tool.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  type createCronFixture,
  inRun,
  installRequesterCronAuthorityTestHooks,
  SESSION,
  SESSION_ID,
  stateDir,
} from "../../gateway/server-methods/requester-cron-authority.test-support.js";
import type { PairedDevice } from "../../infra/device-pairing.types.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { resetAuthorityRunHarness } from "./run.authority.test-support.js";
import { realCronSession } from "./run.session.test-support.js";
import { runEmbeddedAgentMock } from "./run.test-harness.js";

export async function installOperatorRunFixture(
  actor: Parameters<typeof installRequesterCronAuthorityTestHooks>[0],
  resetRunner?: () => void,
) {
  const session = await realCronSession();
  installRequesterCronAuthorityTestHooks(actor);
  beforeEach(() => {
    resetAuthorityRunHarness();
    session.install();
    resetRunner?.();
  });
  afterEach(() => {
    runEmbeddedAgentMock.mockReset();
    vi.restoreAllMocks();
  });
  return session.accessor;
}

export function createControlUiDevice(): PairedDevice {
  return {
    deviceId: "control-ui-device",
    publicKey: "fixture-public-key",
    roles: ["operator"],
    approvedScopes: ["operator.admin"],
    tokens: {
      operator: {
        token: "fixture-device-token",
        role: "operator",
        scopes: ["operator.admin"],
        createdAtMs: 1,
      },
    },
    createdAtMs: 1,
    approvedAtMs: 1,
  };
}

export type AutomationCreator = {
  config: OpenClawConfig;
  context: ReturnType<typeof createCronFixture>["context"];
  runId: string;
  admitted: Parameters<typeof inRun>[1];
  operatorAuthority?: Parameters<typeof inRun>[3];
};

export function withCreatorAutomations<T>(
  params: AutomationCreator & {
    senderIsOwner: boolean;
    beforeCreate?: () => void;
    githubPublicationAvailable?: true;
    toolLabel?: string;
  },
  run: (automations: AnyAgentTool) => Promise<T>,
) {
  return inRun(
    params.runId,
    params.admitted,
    async (_identity, admitted, creator) => {
      bindGatewayContextResolver(admitted, () => params.context);
      try {
        return await withPreparedEmbeddedGatewayTools(
          {
            agentId: "main",
            sessionKey: SESSION,
            sessionId: SESSION_ID,
            agentHarnessId: "openclaw",
            admittedRunContext: admitted,
            cronCreatorAuthorityCapability: creator,
          },
          async () => {
            params.beforeCreate?.();
            const capturedTools: CronCreatorToolAllowlistEntry[] = [];
            const capture: CronToolsAllowCaptureRef = {};
            const tools = await createOpenClawCodingToolsAsync({
              config: params.config,
              agentId: "main",
              sessionKey: SESSION,
              sessionId: SESSION_ID,
              workspaceDir: stateDir,
              ...(params.githubPublicationAvailable ? { githubPublicationAvailable: true } : {}),
              toolConstructionPlan: {
                includeBaseCodingTools: false,
                includeShellTools: false,
                includeChannelTools: false,
                includeOpenClawTools: true,
                includePluginTools: false,
              },
              runId: params.runId,
              operationalRunInstance: admitted.operationalRunInstance,
              senderIsOwner: params.senderIsOwner,
              cronCreatorToolAllowlistRef: capturedTools,
              cronCreatorToolAllowlistCaptureRef: capture,
            });
            captureFinalEffectiveCronCreatorToolAllowlist(
              capturedTools,
              capture,
              tools,
              getPluginToolMeta,
            );
            const automations = expectDefined(
              tools.find((tool) => tool.name === AUTOMATIONS_TOOL_NAME),
              params.toolLabel ?? "creator automations",
            );
            return run(automations);
          },
        );
      } finally {
        clearGatewayContextResolver(admitted);
      }
    },
    params.operatorAuthority,
  );
}
