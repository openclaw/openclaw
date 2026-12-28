import { buildDeliveryResult } from "../../command/delivery-result.js";
import { buildTraceToolSummary } from "../../embedded-agent-runner/run/run-attempt-result.js";
import type { EmbeddedAgentRunResult } from "../../embedded-agent-runner/types.js";

const privateSourceTarget = {
  tool: "message",
  provider: "discord",
  to: "dm:U123",
  accountId: "acct-1",
  sourceReplyFinal: true,
};
const privateSourceFinal = {
  payloads: [{ text: "NO_REPLY" }],
  didSendViaMessagingTool: true,
  messagingToolSentTargets: [privateSourceTarget],
};

/** Results built by the host's own projections, so these rows use the fields a real turn has. */
const buildHostResult = (result: EmbeddedAgentRunResult) =>
  buildDeliveryResult({ payloads: [], meta: result.meta, result });
const ranTool = (toolName: string): EmbeddedAgentRunResult["meta"] => ({
  durationMs: 1,
  toolSummary: buildTraceToolSummary({ toolMetas: [{ toolName }] }),
});

export const privateCompletionCases = [
  {
    name: "private text",
    result: { payloads: [{ text: "private parent review" }] },
    recordsVisibleFinal: false,
  },
  {
    name: "source final",
    result: privateSourceFinal,
    recordsVisibleFinal: true,
  },
  {
    name: "source progress only",
    result: {
      ...privateSourceFinal,
      messagingToolSentTargets: [{ ...privateSourceTarget, sourceReplyFinal: false }],
    },
  },

  {
    name: "off-target final",
    result: {
      ...privateSourceFinal,
      messagingToolSentTargets: [{ ...privateSourceTarget, to: "dm:OTHER" }],
    },
  },
  {
    name: "private text after a reaction",
    result: buildHostResult({ meta: ranTool("message") }),
  },
  {
    name: "private text after other tools",
    result: buildHostResult({ meta: ranTool("read") }),
    recordsVisibleFinal: false,
  },
  {
    name: "private text before re-yield",
    result: { payloads: [], meta: { yielded: true } },
  },
  {
    name: "private text before pending continuation",
    result: { payloads: [], meta: { continuationPending: true } },
  },
  {
    name: "source final before re-yield",
    result: { ...privateSourceFinal, meta: { yielded: true } },
  },
  {
    name: "source final before pending continuation",
    result: { ...privateSourceFinal, meta: { continuationPending: true } },
  },
  {
    name: "nested parent source final",
    result: privateSourceFinal,
    params: {
      requesterIsSubagent: true,
      requesterSessionKey: "agent:main:subagent:parent",
    },
  },
  {
    name: "source final without captured channel",
    result: privateSourceFinal,
    params: { origin: { to: "dm:U123", accountId: "acct-1" } },
  },
  {
    name: "source reply without captured target",
    result: buildHostResult({
      meta: { durationMs: 1 },
      didDeliverSourceReplyViaMessageTool: true,
    }),
    params: { origin: { channel: "discord", accountId: "acct-1" } },
  },
  {
    name: "source final without captured target",
    result: privateSourceFinal,
    params: { origin: { channel: "discord", accountId: "acct-1" } },
  },
];
