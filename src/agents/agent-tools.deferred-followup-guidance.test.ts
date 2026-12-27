import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { getPluginToolMeta, setPluginToolMeta } from "../plugins/tool-metadata.js";
import { expectText as expectGuidance } from "../test-utils/text-assertions.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { applyToolAvailabilityDescriptions } from "./agent-tools.deferred-followup.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { getChannelAgentToolMeta, setChannelAgentToolMeta } from "./channel-tool-metadata.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import {
  describeSessionsSearchTool,
  describeSessionsSendTool,
  describeSessionsSpawnTool,
} from "./tool-description-presets.js";
import { createAgentsWaitTool } from "./tools/agents-wait-tool.js";
import { createHostedConversationTools } from "./tools/conversation-tools.js";
import { createNodesTool } from "./tools/nodes-tool.js";
import { createSessionsSpawnTool } from "./tools/sessions-spawn-tool.js";
import { createSessionsYieldTool } from "./tools/sessions-yield-tool.js";

function tool(name: string, description = "available"): AnyAgentTool {
  return { ...createStubTool(name), description };
}
function describeFirst(source: AnyAgentTool, siblings: string[] = []) {
  return expectDefined(
    applyToolAvailabilityDescriptions([source, ...siblings.map((name) => tool(name))])[0],
    "described tool",
  );
}

it.each([
  ["agent list", () => tool("agents_list"), "sessions_spawn", "sessions_spawn"],
  ["collector", () => tool("agents_wait"), "sessions_spawn", "sessions_spawn"],
] as const)(
  "gates %s follow-up guidance on its executable sibling",
  (_label, create, sibling, guidance) => {
    expect(describeFirst(create()).description).not.toContain(guidance);
    expect(describeFirst(create(), [sibling]).description).toContain(guidance);
  },
);

it("keeps the yield definition unchanged when sibling tools appear or disappear", () => {
  const yieldTool = createSessionsYieldTool();
  const definition = ({ name, description, parameters }: AnyAgentTool) =>
    JSON.stringify({ name, description, parameters });
  const expected = definition(yieldTool);
  for (const siblings of [
    [],
    ["sessions_send"],
    ["agents_wait"],
    ["sessions_send", "agents_wait"],
    [],
  ]) {
    expect(definition(describeFirst(yieldTool, siblings))).toBe(expected);
  }
});

it.each([undefined, false, true])(
  "names only executable conversation routes (thread targets: %s)",
  (allowThreadTargets) => {
    const source = tool("sessions_send", describeSessionsSendTool({ allowThreadTargets }));
    expect(source.description.includes("Thread chats rejected")).toBe(!allowThreadTargets);
    expect(source.description).toContain('status: "accepted"');
    expect(source.description).toContain('targetDisposition: "queued"');
    expectGuidance(
      describeFirst(source, ["conversations_list", "conversations_send"]).description,
      ["conversations_list", "conversations_send"],
      ["conversations_turn"],
    );
  },
);

it.each([false, true])("adds canonical scheduler guidance only when available: %s", (available) => {
  const names = ["exec", "process", ...(available ? ["cron"] : [])];
  const tools = withMockedPlatform("linux", () =>
    applyToolAvailabilityDescriptions(names.map((name) => tool(name))),
  );
  const [exec, process] = tools.map((entry) => entry.description);
  expect(/\bautomations\b/.test(exec ?? "")).toBe(available);
  expect(/\bautomations\b/.test(process ?? "")).toBe(available);
});

it("preserves plugin and channel metadata when replacing a description", () => {
  const original = tool("process", "plugin process");
  setPluginToolMeta(original, { pluginId: "example", optional: false });
  setChannelAgentToolMeta(original as never, { channelId: "example-channel" });
  const updated = describeFirst(original);
  expect(updated).not.toBe(original);
  expect(getPluginToolMeta(updated)).toEqual({ pluginId: "example", optional: false });
  expect(getChannelAgentToolMeta(updated as never)).toEqual({ channelId: "example-channel" });
});

it("inserts history guidance before the preserved session URL", () => {
  const base = "https://gateway.example/control";
  const text = describeFirst(
    tool("sessions_search", describeSessionsSearchTool({ sessionLinkBase: base })),
    ["sessions_history"],
  ).description;
  expectGuidance(text, ["sessionKey", "sessionId", "messageId", base + "/chat/<agentId>"]);
  expect(text.match(/\bsessions_history\b/g)).toHaveLength(2);
  expect(text.lastIndexOf("sessions_history")).toBeLessThan(text.indexOf(base));
});

it("names authorized conversation lookup", () => {
  const send = expectDefined(
    createHostedConversationTools(undefined, "main", {}).find(
      (t) => t.name === "conversations_send",
    ),
    "conversation send tool",
  );
  expect(describeFirst(send).description).not.toContain("conversations_list");
  expect(describeFirst(send, ["conversations_list"]).description).toContain("conversations_list");
});

it.each([false, true])(
  "gates spawn follow-ups while preserving configured visibility: %s",
  (full) => {
    const source = full
      ? createSessionsSpawnTool({ config: { tools: { swarm: true } } })
      : tool(
          "sessions_spawn",
          describeSessionsSpawnTool({
            acpAvailable: false,
            threadAvailable: true,
            sessionToolsVisibility: "self",
            swarmEnabled: true,
          }),
        );
    const siblings = [
      tool("agents_list"),
      tool("sessions_history"),
      ...(full ? [createAgentsWaitTool({}), tool("subagents")] : []),
    ];
    const text = expectDefined(
      applyToolAvailabilityDescriptions([source, ...siblings])[0],
      "spawn",
    ).description;
    expectGuidance(text, ["agents_list", "`sessions_history`"]);
    if (full) {
      expectGuidance(text, ["collect=true", "groupId", "agents_wait", "(all:", "`subagents`"]);
    } else {
      expectGuidance(
        text,
        ['mode="session"', "(self:"],
        ["agents_wait", "`subagents`", 'runtime="acp"'],
      );
    }
  },
);

it("adds node file-listing guidance without changing the argument description", () => {
  const nodes = createNodesTool();
  const withExec = describeFirst(nodes, ["exec"]);
  expect(describeFirst(nodes).description).not.toContain("host=node");
  expect(withExec.description).toContain("host=node");
  expect(withExec.parameters).toEqual(nodes.parameters);
});
