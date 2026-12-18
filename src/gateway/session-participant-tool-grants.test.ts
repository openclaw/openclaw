import { expect, it, vi } from "vitest";
import { resolveTurnToolSurface } from "../agents/agent-tools.turn-authority.js";
import { holdParticipationTool } from "../agents/participation-access-hold.js";
import {
  filterParticipationTools,
  type ParticipationCeiling,
} from "../agents/participation-ceiling.js";
import { createStubTool } from "../agents/test-helpers/agent-tool-stubs.js";
import { bindToolPolicyNames } from "../agents/tool-operation-identity.js";
import { restrictToolOperations } from "../agents/tool-operation-policy.js";
import { isToolOperationAdmitted } from "../agents/tool-operation-scope.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { withSessionToolGrants } from "./session-participant-tool-grants.js";

vi.mock("../state/user-profile-list.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/user-profile-list.js")>()),
  readResidentUserProfileId: () => undefined,
}));

const requestAccess = vi.hoisted(() =>
  vi.fn(async () => ({ status: "allowed" as const, forSession: false })),
);
vi.mock("../agents/participation-access-request.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/participation-access-request.js")>()),
  requestParticipationToolAccess: requestAccess,
}));

it("keeps a granted tool to the operations its other policies admit", async () => {
  const routes: string[] = [];
  const history = bindToolPolicyNames(
    {
      ...createStubTool("knowledge_history"),
      execute: async (_id: string, args: unknown) => {
        const route =
          typeof args === "object" && args !== null && "sequence" in args
            ? "knowledge_revision"
            : "knowledge_history";
        if (!isToolOperationAdmitted(route)) {
          return { content: [{ type: "text" as const, text: `${route} refused` }], details: {} };
        }
        routes.push(route);
        return { content: [{ type: "text" as const, text: `${route} ran` }], details: {} };
      },
    },
    ["knowledge_history", "knowledge_revision"],
  );
  const read = createStubTool("read");
  const senderLimited = restrictToolOperations(history, (id) => id !== "knowledge_revision")!;
  const entry = {
    sessionId: "granted",
    updatedAt: 1,
    participantToolGrants: {
      sessionId: "granted",
      grants: [
        { profileId: "participant", tool: "knowledge_history", grantedBy: "owner", grantedAt: 1 },
      ],
    },
  } satisfies InternalSessionEntry;
  const ceiling: ParticipationCeiling = {
    kind: "send",
    profileId: "participant",
    sessionKey: "agent:main:granted",
    tools: withSessionToolGrants(["read"], entry, "participant", "agent:main:granted"),
  };
  expect(ceiling.tools).toEqual(["read", "knowledge_history"]);
  const beforeParticipation = [read, senderLimited];
  const { tools } = resolveTurnToolSurface({
    turnTools: filterParticipationTools(beforeParticipation, ceiling),
    sessionTools: [read, history],
    outsideTurnReason: (name) => `${name} is outside the tools this run allows.`,
    ownerOnlyDenied: new Set(),
    participation: {
      toolsBeforeParticipation: beforeParticipation,
      gate: (tool, admitted) => holdParticipationTool(tool, ceiling, admitted),
    },
  });
  const granted = tools.find((tool) => tool.name === "knowledge_history")!;
  const text = async (args: unknown) =>
    JSON.stringify((await granted.execute("call", args)).content);
  expect(await text({ sequence: 1 })).toContain("knowledge_revision refused");
  expect(await text({})).toContain("knowledge_history ran");
  expect(routes).toEqual(["knowledge_history"]);
  expect(requestAccess).not.toHaveBeenCalled();
});
