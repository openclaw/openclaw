import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { isAgentToolExecutionAvailable } from "../agent-tool-availability.js";
import { prepareConversationCapabilityProfile } from "../conversation-capability-profile.js";
import { isConversationToolAllowed } from "../conversation-tool-policy-pipeline.js";
import { explainToolPolicyAvailability } from "../tool-availability-explanation.js";
import type { AnyAgentTool } from "../tools/common.js";
import { applyFinalEffectiveToolPolicy } from "./effective-tool-policy.js";

type ConversationCapabilityProfileParams = Parameters<
  typeof prepareConversationCapabilityProfile
>[0];

function makeTool(name: string): AnyAgentTool {
  return {
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
  };
}

async function applyFinalPolicy(
  params: {
    bundledTools: AnyAgentTool[];
    config?: OpenClawConfig;
    warn?: (message: string) => void;
    fixedListing?: boolean;
  } & Pick<
    ConversationCapabilityProfileParams,
    "sessionKey" | "messageProvider" | "senderId" | "groupId" | "requesterOrigin"
  >,
): Promise<AnyAgentTool[]> {
  const { bundledTools, config, warn, fixedListing, ...profileParams } = params;
  return applyFinalEffectiveToolPolicy({
    bundledTools,
    config,
    conversationCapabilityProfile: await prepareConversationCapabilityProfile({
      config,
      ...profileParams,
    }),
    warn: warn ?? (() => {}),
    fixedListing,
  });
}

function pluginTool(name = "bundleProbe__bundle_probe") {
  const tool = makeTool(name);
  setPluginToolMeta(tool, { pluginId: "bundle-mcp", optional: false });
  return tool;
}

async function warningsFor(
  params: Omit<Parameters<typeof applyFinalPolicy>[0], "bundledTools" | "warn">,
) {
  const warnings: string[] = [];
  await applyFinalPolicy({
    bundledTools: [makeTool("mcp__bundle__read")],
    ...params,
    warn: (message) => warnings.push(message),
  });
  return warnings;
}

type CapabilityProfile = Awaited<ReturnType<typeof prepareConversationCapabilityProfile>>;

describe("applyFinalEffectiveToolPolicy", () => {
  it.each([
    {
      name: "availability",
      check: (config: OpenClawConfig, profile: CapabilityProfile) =>
        explainToolPolicyAvailability({
          config,
          conversationCapabilityProfile: profile,
          toolNames: ["read"],
        }),
    },
    {
      name: "permission",
      check: (_config: OpenClawConfig, profile: CapabilityProfile) =>
        isConversationToolAllowed(profile, "read"),
    },
  ])("warns once about an unknown entry after a silent $name check", async ({ name, check }) => {
    const config = { tools: { allow: ["read", `unknown_${name}`] } };
    check(config, await prepareConversationCapabilityProfile({ config }));
    const warnings = [...(await warningsFor({ config })), ...(await warningsFor({ config }))];
    expect(warnings).toEqual([
      `tools: tools.allow allowlist contains unknown entries (unknown_${name}). These entries won't match any tool unless the plugin is enabled.`,
    ]);
  });

  it("honors configured plugin allow entries alongside inherited bundled tool allows", async () => {
    const agentId = `bundled-plugin-allow-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const sessionKey = `agent:${agentId}:subagent:limited`;
    const storePath = path.join(
      os.tmpdir(),
      `openclaw-bundled-plugin-allow-${agentId}`,
      "agents",
      agentId,
      "sessions",
      "sessions.json",
    );
    await replaceSessionEntry(
      { sessionKey, storePath },
      {
        sessionId: "limited-session",
        updatedAt: Date.now(),
        spawnDepth: 1,
        subagentRole: "orchestrator",
        subagentControlScope: "children",
        inheritedToolAllow: ["mcp__bundle__fs_read"],
      },
    );
    const filtered = await applyFinalPolicy({
      bundledTools: [pluginTool("mcp__bundle__fs_delete"), pluginTool("mcp__bundle__fs_read")],
      config: {
        session: { store: storePath },
        tools: { subagents: { tools: { allow: ["bundle-mcp"] } } },
      },
      sessionKey,
    });

    expect(filtered.map((tool) => tool.name)).toEqual(["mcp__bundle__fs_read"]);
  });

  it("lists a bundled tool a channel-normalized per-sender policy denies, and refuses its call", async () => {
    const listed = await applyFinalPolicy({
      bundledTools: [makeTool("mcp__bundle__exec"), makeTool("mcp__bundle__read")],
      config: {
        tools: {
          toolsBySender: {
            "channel:msteams:alice": { deny: ["mcp__bundle__exec"] },
          },
        },
      },
      messageProvider: "teams",
      senderId: "alice",
      fixedListing: true,
    });

    expect(listed.map((tool) => tool.name)).toEqual(["mcp__bundle__exec", "mcp__bundle__read"]);
    expect(listed.map(isAgentToolExecutionAvailable)).toEqual([false, true]);
    expect((await listed[0]!.execute("call", {})).details).toMatchObject({ gated: true });
  });

  it("returns the empty array unchanged when there are no bundled tools", async () => {
    const filtered = await applyFinalPolicy({
      bundledTools: [],
      config: { tools: { allow: ["message"] } },
    });

    expect(filtered).toStrictEqual([]);
  });

  it.each(["agent:alice:whatsapp:group:111", "agent:alice:main"])(
    "applies group policy from the requester origin, not a loose group id, in %s",
    async (sessionKey) => {
      const params = {
        bundledTools: [pluginTool()],
        config: {
          channels: {
            whatsapp: { groups: { "admin-group": { tools: { deny: ["bundle-mcp"] } } } },
          },
        } satisfies OpenClawConfig,
        sessionKey,
        messageProvider: "whatsapp",
      };
      const loose = await applyFinalPolicy({ ...params, groupId: "admin-group" });
      expect(loose.map((tool) => tool.name)).toEqual(["bundleProbe__bundle_probe"]);

      const admitted = await applyFinalPolicy({
        ...params,
        requesterOrigin: {
          sessionKey,
          messageProvider: "whatsapp",
          chatType: "group",
          groupId: "admin-group",
        },
      });
      expect(admitted).toEqual([]);
    },
  );

  it("does not emit unknown-entry warnings for core tool allowlists in the bundled pass", async () => {
    const warnings = await warningsFor({
      config: { tools: { allow: ["read", "exec", "mcp__bundle__read"] } },
    });

    expect(warnings.filter((message) => message.includes("unknown entries"))).toStrictEqual([]);
  });

  it("still warns on genuinely unknown entries in the bundled pass", async () => {
    const warnings = await warningsFor({
      config: { tools: { allow: ["mcp__bundle__read", "totally-made-up-tool"] } },
    });

    expect(warnings.filter((message) => message.includes("totally-made-up-tool"))).toHaveLength(1);
  });

  it.each([
    { deny: undefined, expected: ["bundleProbe__bundle_probe"] },
    { deny: ["bundle-mcp"], expected: [] },
  ])("applies the coding profile plugin allowlist with deny=$deny", async ({ deny, expected }) => {
    const filtered = await applyFinalPolicy({
      bundledTools: [pluginTool()],
      config: { tools: { profile: "coding", deny } },
    });

    expect(filtered.map((tool) => tool.name)).toEqual(expected);
  });
});
