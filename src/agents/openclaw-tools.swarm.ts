import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  findSwarmCollectorSession,
  subagentRuns,
} from "./subagents/registry/subagent-registry-memory.js";
import { recordSwarmStructuredOutput } from "./subagents/registry/subagent-registry.js";
import { resolveSwarmConfig } from "./subagents/swarm/swarm-config.js";
import { createAgentsWaitTool } from "./tools/agents-wait-tool.js";
import type { AnyAgentTool } from "./tools/common.js";
import { createStructuredOutputTool } from "./tools/structured-output-tool.js";

export type SwarmCollectorToolContext = {
  runId: string;
  swarmOutputSchema?: Record<string, unknown>;
};

export type SwarmCollectorAdmission = {
  childSessionKey?: string;
  childAgentId?: string;
  admittedRunId?: string;
};

function ownsAdmittedCollectorRun(
  entry: { runId: string; swarmRunId?: string },
  admittedRunId: string,
): boolean {
  return entry.runId === admittedRunId || entry.swarmRunId === admittedRunId;
}

export function resolveSwarmCollectorToolContext(
  admission: SwarmCollectorAdmission,
): SwarmCollectorToolContext | undefined {
  const admittedRunId = admission.admittedRunId?.trim();
  if (!admittedRunId) {
    return undefined;
  }
  const entry = findSwarmCollectorSession(admission.childSessionKey, admission.childAgentId);
  if (entry?.collect !== true || !ownsAdmittedCollectorRun(entry, admittedRunId)) {
    return undefined;
  }
  return {
    runId: entry.runId,
    ...(entry.outputSchema && !entry.collectorCompletion
      ? { swarmOutputSchema: entry.outputSchema }
      : {}),
  };
}

export function createSwarmCollectorWriteAuthority(params: {
  admission: SwarmCollectorAdmission;
  isGrantCurrent?: () => boolean;
}): () => void {
  return () => {
    if (params.isGrantCurrent && !params.isGrantCurrent()) {
      throw new Error("collector run grant is no longer active");
    }
    if (!resolveSwarmCollectorToolContext(params.admission)) {
      throw new Error("caller no longer owns the admitted collector run");
    }
  };
}

export function createOpenClawSwarmToolGroups(params: {
  config?: OpenClawConfig;
  effectiveRequesterAgentId: string;
  agentSessionKey?: string;
  runSessionKey?: string;
  runId?: string;
  swarmCollector?: boolean;
  swarmOutputSchema?: Record<string, unknown>;
  assertCollectorWriteAuthority?: () => void;
}): { structuredOutput: AnyAgentTool[]; agentsWait: AnyAgentTool[] } {
  const childSessionKey = params.runSessionKey ?? params.agentSessionKey;
  const collectorEntry =
    params.swarmCollector && params.swarmOutputSchema
      ? ((params.runId ? subagentRuns.get(params.runId) : undefined) ??
        findSwarmCollectorSession(childSessionKey, params.effectiveRequesterAgentId))
      : undefined;
  const structuredOutputRunId = collectorEntry?.runId ?? params.runId;
  const structuredOutput =
    params.swarmCollector && structuredOutputRunId && params.swarmOutputSchema
      ? [
          createStructuredOutputTool({
            runId: structuredOutputRunId,
            schema: params.swarmOutputSchema,
            initialState: collectorEntry?.structuredOutput,
            onStateChange: (state) => {
              return recordSwarmStructuredOutput(
                {
                  runId: structuredOutputRunId,
                  childSessionKey,
                  childAgentId: params.effectiveRequesterAgentId,
                },
                state,
                params.assertCollectorWriteAuthority,
              );
            },
          }),
        ]
      : [];
  const agentsWait = resolveSwarmConfig(params.config, params.effectiveRequesterAgentId).enabled
    ? [
        createAgentsWaitTool({
          agentSessionKey: params.agentSessionKey,
          runSessionKey: params.runSessionKey,
          agentId: params.effectiveRequesterAgentId,
          config: params.config,
        }),
      ]
    : [];
  return { structuredOutput, agentsWait };
}
