import { Type } from "typebox";
import { ObjectOptions, UnionOptions } from "typebox/type";
import {
  PresenceQueryParamsSchema,
  PresenceQueryResultSchema,
  type PresenceQueryResult,
} from "../../../packages/gateway-protocol/src/schema/presence.js";
import { bindActiveOperatorTurnAuthority } from "../cron-creator-authority-context.js";
import { optionalStringEnum } from "../schema/string-enum.js";
import { jsonResult, type AnyAgentTool } from "./common.js";
import { bindAgentToolGatewayRequest } from "./in-process-gateway.js";
import { capturePresenceToolAuthority } from "./presence-tool-authority.js";
import { PRESENCE_QUERY_TIMEOUT_MS, PRESENCE_TOOL_DESCRIPTION } from "./presence-tool-contract.js";

const presenceQueryAction = PresenceQueryParamsSchema.properties.action;
const presenceToolParams = Type.Object(
  {
    ...PresenceQueryParamsSchema.properties,
    // Project the RPC action choices as the string enum Gateway tool policy can narrow.
    action: optionalStringEnum(
      presenceQueryAction.anyOf.map((choice) => choice.const),
      { description: UnionOptions(presenceQueryAction).description },
    ),
  },
  { additionalProperties: ObjectOptions(PresenceQueryParamsSchema).additionalProperties },
);

export function createPresenceTool(options?: {
  runId?: string;
  assertSourceCurrent?: () => void;
}): AnyAgentTool {
  const ownerAuthority = bindActiveOperatorTurnAuthority(options?.runId);
  return {
    name: "presence",
    label: "Presence",
    description: PRESENCE_TOOL_DESCRIPTION,
    parameters: presenceToolParams,
    outputSchema: PresenceQueryResultSchema,
    execute: async (_toolCallId, params, signal) => {
      const assertSourceCurrent =
        options?.assertSourceCurrent ??
        capturePresenceToolAuthority({ runId: options?.runId, ownerAuthority });
      assertSourceCurrent();
      const request = bindAgentToolGatewayRequest({ hostedOnly: true });
      const result = await request<PresenceQueryResult>({
        method: "presence.query",
        params,
        signal,
        assertDispatchCurrent: assertSourceCurrent,
        timeoutMs: PRESENCE_QUERY_TIMEOUT_MS,
      });
      assertSourceCurrent();
      return jsonResult(result);
    },
  };
}
