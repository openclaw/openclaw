import { beforeEach, expect, it, vi } from "vitest";
import type { InternalSessionEntry } from "../../config/sessions.js";

const forkMocks = vi.hoisted(() => ({
  forkSessionFromParent: vi.fn(async () => ({ sessionId: "forked-session" })),
  resolveParentForkDecision: vi.fn(async () => ({ status: "fork" })),
}));

vi.mock("./session-fork.js", () => forkMocks);

import { prepareReplySessionParentFork } from "./session-parent-fork-prepare.js";

const prepare = (overrides: Partial<Parameters<typeof prepareReplySessionParentFork>[0]>) =>
  prepareReplySessionParentFork({
    agentId: "main",
    alreadyForked: false,
    config: {},
    parentSessionKey: "agent:main:parent",
    readEntry: () => ({ sessionId: "parent-session", updatedAt: 1 }),
    sessionEntry: { sessionId: "provisional-session", updatedAt: 2 },
    sessionKey: "agent:main:child",
    storePath: "/tmp/sessions.json",
    warn: vi.fn(),
    ...overrides,
  });

beforeEach(() => vi.clearAllMocks());

it("clears run identities when the parent fork replaces the transcript generation", async () => {
  const sessionEntry: InternalSessionEntry = {
    sessionId: "provisional-session",
    updatedAt: 2,
    lifecycleRunId: "active-provisional-run",
    lastRunId: "settled-provisional-run",
  };

  const result = await prepare({ sessionEntry });
  expect(result).toMatchObject({
    sessionId: "forked-session",
    lifecycleRunId: undefined,
    lastRunId: undefined,
  });
});

it("keeps a thread forked from a private parent private, also when the fork is skipped", async () => {
  const readEntry = () => ({
    sessionId: "parent-session",
    updatedAt: 1,
    privateSession: true as const,
  });
  expect((await prepare({ readEntry })).privateSession).toBe(true);
  forkMocks.resolveParentForkDecision.mockResolvedValueOnce({
    status: "skip",
    parentTokens: 1,
    maxTokens: 0,
  } as never);
  expect((await prepare({ readEntry })).privateSession).toBe(true);
  expect((await prepare({})).privateSession).toBeUndefined();
});
