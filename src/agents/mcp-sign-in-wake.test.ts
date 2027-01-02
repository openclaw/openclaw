import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startChatMcpSignIn, wakeChatAfterMcpSignIn } from "./mcp-sign-in-wake.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

const mocks = vi.hoisted(() => ({
  startLink: vi.fn(),
  enqueue: vi.fn(),
  release: vi.fn(),
  settings: vi.fn(),
  generation: vi.fn(),
}));

// mock-isolation: The provider redirect is external I/O.
vi.mock("./mcp-oauth-link.js", () => ({ startOperatorMcpOAuthLink: mocks.startLink }));
// mock-isolation: The real Gateway owner needs an admitted connection; record whose custody is used.
vi.mock("../gateway/server-plugin-in-process-dispatch.js", () => ({
  captureOperatorToolGatewayContinuationContext: async (target: { sessionKey: string }) => ({
    assertCurrent: () => {},
    release: () => mocks.release(target.sessionKey),
    runWithRequester: (run: () => Promise<unknown>) => run(),
  }),
}));
// mock-isolation: Record the event instead of starting a model turn.
vi.mock("../auto-reply/reply/session-event-handoff.js", () => ({
  captureSessionEventTargetForHost: async (agentId: string, sessionKey: string) => ({
    agentId,
    sessionKey,
    settings: mocks.settings(),
    ...mocks.generation(),
    deliveryContext: { channel: "telegram", to: "42" },
  }),
  enqueueSessionEventForHost: mocks.enqueue,
}));

const server = { url: "https://mcp.example/rpc", auth: "oauth" as const };
const cfg = { mcp: { servers: { "my-docs": server, "my:docs": server } } };
const CONTINUES = "continues by itself";
const NEXT_MESSAGE = "works on their next message";

async function signIn(
  sessionKey: string,
  state: string,
  toolNames: string[] | undefined,
  turnSourceChannel?: string,
  turnSourceAccountId?: string,
) {
  mocks.startLink.mockResolvedValueOnce({
    status: "redirect",
    serverName: "my:docs",
    authorizationUrl: `https://accounts.example/authorize?state=${state}`,
    redirectUrl: "http://127.0.0.1:18789/oauth/mcp/callback",
    usesPublicOrigin: true,
  });
  const result = await withGatewayToolCallerIdentity(
    {
      agentId: "main",
      sessionKey,
      turnSourceChannel,
      turnSourceAccountId,
      turnSourceTo: turnSourceChannel === "telegram" ? "telegram:42" : undefined,
    },
    () =>
      startChatMcpSignIn(
        { cfg, serverName: "my:docs" },
        toolNames && { workspaceDir: "/workspace", toolNames },
      ),
  );
  return JSON.stringify(result.content);
}

beforeEach(() => {
  mocks.startLink.mockReset();
  mocks.release.mockReset();
  mocks.settings.mockReset();
  mocks.generation
    .mockReset()
    .mockReturnValue({ sessionId: "conversation", lifecycleRevision: "original" });
  mocks.enqueue.mockReset().mockResolvedValue({ settled: Promise.resolve({ status: "ok" }) });
});
afterEach(() => vi.useRealTimers());

it("continues only the chat that started a shared link, once, with that server's tools", async () => {
  expect(await signIn("agent:main:first", "shared", ["read"])).toContain(CONTINUES);
  expect(await signIn("agent:main:second", "shared", ["exec"])).toContain(NEXT_MESSAGE);
  expect(mocks.release.mock.calls).toEqual([["agent:main:second"]]);

  expect(["unknown", "shared", "shared"].map(wakeChatAfterMcpSignIn)).toEqual([false, true, false]);
  await vi.waitFor(() => expect(mocks.release).toHaveBeenCalledTimes(2));

  expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('"my:docs" is connected'),
    expect.objectContaining({
      sessionKey: "agent:main:first",
      expectedTarget: expect.objectContaining({ toolsAllow: ["read", "my-docs-2__*"] }),
    }),
  );
  expect(mocks.release.mock.calls).toEqual([["agent:main:second"], ["agent:main:first"]]);
});

it("uses the server name this chat sees when it has switched another server off", async () => {
  mocks.settings.mockReturnValue({ toolOverrides: { mcpServers: { "my-docs": false } } });
  await signIn("agent:main:overrides", "overrides", ["read"]);
  wakeChatAfterMcpSignIn("overrides");
  await vi.waitFor(() => expect(mocks.enqueue).toHaveBeenCalledOnce());
  expect(mocks.enqueue.mock.calls[0]?.[1].expectedTarget.toolsAllow).toEqual([
    "read",
    "my-docs__*",
  ]);
});

it.each([
  { chat: "a turn with a narrowed tool list", sessionKey: "agent:main:narrowed", tools: undefined },
  { chat: "an automation run", sessionKey: "agent:main:cron:nightly:run:r1", tools: ["read"] },
])("does not continue $chat", async ({ sessionKey, tools }) => {
  expect(await signIn(sessionKey, "refused", tools)).toContain(NEXT_MESSAGE);
  expect(wakeChatAfterMcpSignIn("refused")).toBe(false);
  expect(mocks.enqueue).not.toHaveBeenCalled();
});

it.each([
  { asked: "webchat", answers: { channel: "webchat" } },
  { asked: "telegram", answers: { channel: "telegram", to: "telegram:42" } },
])("answers where the person asked: $asked", async ({ asked, answers }) => {
  await signIn("agent:main:route", "route", ["read"], asked);
  wakeChatAfterMcpSignIn("route");
  await vi.waitFor(() => expect(mocks.enqueue).toHaveBeenCalledOnce());
  expect(mocks.enqueue.mock.calls[0]?.[1].deliveryContext).toEqual(answers);
});

it("keeps the first destination when channels or accounts share a chat", async () => {
  const ask = (channel: string, account?: string) =>
    signIn("agent:main:main", "both", ["read"], channel, account);
  expect(await ask("telegram", "first-bot")).toContain(CONTINUES);
  expect(await ask("webchat")).toContain(NEXT_MESSAGE);
  expect(await ask("telegram", "second-bot")).toContain(NEXT_MESSAGE);
  wakeChatAfterMcpSignIn("both");
  await vi.waitFor(() => expect(mocks.enqueue).toHaveBeenCalledOnce());
  expect(mocks.enqueue.mock.calls[0]?.[1].deliveryContext).toEqual({
    channel: "telegram",
    to: "telegram:42",
    accountId: "first-bot",
  });
});

it.each([
  { change: "reset", now: { sessionId: "conversation", lifecycleRevision: "reset" } },
  { change: "deleted", now: {} },
])("does not continue a chat that was $change", async ({ now }) => {
  await signIn("agent:main:changed", "changed", ["read"], "telegram");
  mocks.generation.mockReturnValue(now);
  wakeChatAfterMcpSignIn("changed");
  await vi.waitFor(() =>
    expect(mocks.release).toHaveBeenCalledExactlyOnceWith("agent:main:changed"),
  );
  expect(mocks.enqueue).not.toHaveBeenCalled();
});

it("stops waiting when the sign-in link expires", async () => {
  vi.useFakeTimers();
  await signIn("agent:main:expired", "expired", ["read"]);
  vi.advanceTimersByTime(10 * 60 * 1000);
  expect(mocks.release).toHaveBeenCalledExactlyOnceWith("agent:main:expired");
  expect(wakeChatAfterMcpSignIn("expired")).toBe(false);
  expect(mocks.enqueue).not.toHaveBeenCalled();
});

it("settles when the chat can no longer be continued", async () => {
  mocks.enqueue.mockRejectedValueOnce(new Error("chat was reset"));
  await signIn("agent:main:reset", "reset", ["read"]);
  expect(wakeChatAfterMcpSignIn("reset")).toBe(true);
  await vi.waitFor(() => expect(mocks.release).toHaveBeenCalledExactlyOnceWith("agent:main:reset"));
});
