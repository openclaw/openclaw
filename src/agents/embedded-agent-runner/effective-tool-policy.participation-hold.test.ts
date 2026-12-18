import { expect, it, vi } from "vitest";
import { resolveConversationCapabilityProfile } from "../conversation-capability-profile.js";
import { createParticipationTestAuthority } from "../participation-ceiling.test-support.js";
import { createStubTool } from "../test-helpers/agent-tool-stubs.js";
import { applyFinalEffectiveToolPolicy } from "./effective-tool-policy.js";

const delegated = vi.hoisted(() => ({ assertions: [] as string[] }));

vi.mock("../conversation-tool-policy-pipeline.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../conversation-tool-policy-pipeline.js")>()),
  createDelegatedToolExecutionAssertion: () => (tool: { name: string }) => () => {
    delegated.assertions.push(tool.name);
  },
}));

vi.mock("../participation-access-request.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../participation-access-request.js")>()),
  requestParticipationToolAccess: vi.fn(async () => ({ status: "allowed", forSession: false })),
}));

it("runs an allowed held participant call under the delegated execution assertion", async () => {
  const execute = vi.fn(async () => ({ content: [], details: {} }));
  const held = { ...createStubTool("browser"), execute };
  const base = resolveConversationCapabilityProfile({
    pluginExecutionAuthority: createParticipationTestAuthority({
      kind: "send",
      profileId: "participant",
      sessionKey: "agent:main:held",
      tools: ["read"],
    }),
  });
  const profile = {
    ...base,
    policy: {
      ...base.policy,
      delegatedToolPolicy: {
        requesterSessionKey: "agent:main:requester",
        targetAgentId: "main",
        allow: [["*"]],
        deny: [],
        requesterDeny: [],
      },
    },
  };
  const listed = applyFinalEffectiveToolPolicy({
    bundledTools: [held],
    config: {},
    conversationCapabilityProfile: profile,
    warn: () => {},
    fixedListing: true,
  }).find((tool) => tool.name === "browser");
  await listed!.execute("held-call", {});
  expect(execute).toHaveBeenCalledOnce();
  expect(delegated.assertions).toContain("browser");
});
