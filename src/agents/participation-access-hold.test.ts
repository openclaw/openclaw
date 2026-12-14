import { expect, it, vi } from "vitest";
import { resolveTurnToolSurface } from "./agent-tools.turn-authority.js";
import { gateBoundTool } from "./harness/host-bound-tool.js";
import {
  holdParticipationTool,
  rebindHeldParticipationTool,
  type ParticipationCeiling,
} from "./participation-ceiling.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import { bindToolPolicyNames } from "./tool-operation-identity.js";
import { restrictToolOperations } from "./tool-operation-policy.js";
import { isToolOperationAdmitted } from "./tool-operation-scope.js";

vi.mock("./participation-access-request.js", () => ({
  requestParticipationToolAccess: vi.fn(async () => ({ status: "allowed" })),
}));

const ceiling: ParticipationCeiling = {
  kind: "send",
  profileId: "participant",
  sessionKey: "agent:main:held",
  tools: ["read"],
};

it("runs an allowed held call only with the operations its other policies admit", async () => {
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
  const { tools } = resolveTurnToolSurface({
    turnTools: [read],
    sessionTools: [read, history],
    outsideTurnReason: (name) => `${name} is outside the tools this run allows.`,
    ownerOnlyDenied: new Set(),
    participation: {
      toolsBeforeParticipation: [read, senderLimited],
      gate: (tool, admitted) => holdParticipationTool(tool, ceiling, admitted),
    },
  });
  const held = tools.find((tool) => tool.name === "knowledge_history")!;
  const text = async (args: unknown) => JSON.stringify((await held.execute("call", args)).content);
  expect(await text({ sequence: 1 })).toContain("knowledge_revision refused");
  expect(await text({})).toContain("knowledge_history ran");
  expect(routes).toEqual(["knowledge_history"]);
});

it("runs an allowed host-bound held call through its rebound source inside the binding", async () => {
  const order: string[] = [];
  const source = {
    ...createStubTool("browser"),
    execute: vi.fn(async () => {
      order.push("source");
      return { content: [], details: {} };
    }),
  };
  const bound = gateBoundTool(
    holdParticipationTool(source, ceiling, source),
    () => {
      order.push("binding");
    },
    () => {},
  );
  expect(
    rebindHeldParticipationTool(bound, (held) => ({
      ...held,
      execute: async (...args) => {
        order.push("hook");
        return await held.execute(...args);
      },
    })),
  ).toBe(true);
  await bound.execute("call", {});
  expect(order).toEqual(["binding", "hook", "source", "binding"]);
});
