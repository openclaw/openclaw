import "./sessions-list.mocks.test-support.js";
import { beforeEach, expect, it, vi } from "vitest";
import { createSessionsListTool } from "./sessions-list-tool.js";
import { VALID_CONFIG, getSessionsListDetails } from "./sessions-list.test-support.js";

const { mocks } = await import("./sessions-list.mocks.test-support.js");
const privateEntries = new Map([
  ["agent:main:private:sealed", { privateSession: true as const }],
  [
    "agent:main:subagent:sealed-child",
    { privateSession: true as const, spawnedBy: "agent:main:private:sealed" },
  ],
]);

// mock-isolation: serves private lineage rows without a session store.
vi.mock("./sessions-private-target.js", async () => {
  const { isPrivateSessionHiddenFrom } = await import("../../config/sessions/private-session.js");
  return {
    readPrivateLineageEntries: vi.fn(async () => privateEntries),
    isPrivateSessionHiddenFromRequester: vi.fn(
      async (params: { targetKey: string; requesterKey: string }) =>
        isPrivateSessionHiddenFrom({
          ...params,
          readEntry: async (key) => privateEntries.get(key),
        }),
    ),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSessionStateVersions.mockReturnValue({});
  mocks.gatewayCall.mockImplementation(async (opts: unknown) =>
    (opts as { method?: string }).method === "sessions.list"
      ? {
          path: "/tmp/sessions.json",
          sessions: [
            { key: "agent:main:telegram:direct:111", kind: "direct", classification: "custom" },
            { key: "agent:main:private:sealed", kind: "direct", classification: "custom" },
            { key: "agent:main:subagent:sealed-child", kind: "direct", classification: "subagent" },
          ],
        }
      : {},
  );
});

async function listFrom(requesterSessionKey: string) {
  const tool = createSessionsListTool({
    config: VALID_CONFIG,
    agentSessionKey: requesterSessionKey,
  });
  return getSessionsListDetails(await tool.execute("list", {}));
}

it("leaves private sessions and their children out of other sessions' lists", async () => {
  const details = await listFrom("agent:main:main");
  expect(details.sessions?.map(({ key }) => key)).toEqual(["agent:main:telegram:direct:111"]);
});

it("leaves other private sessions out of a private session's list", async () => {
  const details = await listFrom("agent:main:private:other");
  expect(details.sessions?.map(({ key }) => key)).toEqual(["agent:main:telegram:direct:111"]);
});

it("keeps a private session's own children in its list", async () => {
  const details = await listFrom("agent:main:private:sealed");
  expect(details.sessions?.map(({ key }) => key)).toEqual([
    "agent:main:telegram:direct:111",
    "agent:main:private:sealed",
    "agent:main:subagent:sealed-child",
  ]);
});
