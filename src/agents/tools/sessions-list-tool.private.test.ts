import "./sessions-list.mocks.test-support.js";
import { beforeEach, expect, it, vi } from "vitest";
import { createSessionsListTool } from "./sessions-list-tool.js";
import { VALID_CONFIG, getSessionsListDetails } from "./sessions-list.test-support.js";

const { mocks } = await import("./sessions-list.mocks.test-support.js");
const privateKeys = new Set(["agent:main:private:sealed", "agent:main:subagent:sealed-child"]);

// mock-isolation: serves private session facts without a session store.
vi.mock("./sessions-private-target.js", () => ({
  isPrivateSessionTarget: vi.fn(async (_cfg: unknown, key: string) => privateKeys.has(key)),
}));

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
