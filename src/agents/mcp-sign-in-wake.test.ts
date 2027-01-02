import { beforeEach, expect, it, vi } from "vitest";
import { startChatMcpSignIn, wakeChatsAfterMcpSignIn } from "./mcp-sign-in-wake.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

const mocks = vi.hoisted(() => ({
  startLink: vi.fn(),
  enqueue: vi.fn(),
  release: vi.fn(),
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
  }),
  enqueueSessionEventForHost: mocks.enqueue,
}));

const signIn = (sessionKey: string, state: string, wake?: { turnToolNames?: string[] }) => {
  mocks.startLink.mockResolvedValueOnce({
    status: "redirect",
    serverName: "docs",
    authorizationUrl: `https://accounts.example/authorize?state=${state}`,
    redirectUrl: "http://127.0.0.1:18789/oauth/mcp/callback",
    usesPublicOrigin: true,
  });
  return withGatewayToolCallerIdentity({ agentId: "main", sessionKey }, () =>
    startChatMcpSignIn({ cfg: {}, serverName: "docs" }, wake),
  );
};
const text = (result: Awaited<ReturnType<typeof signIn>>) => JSON.stringify(result.content);

beforeEach(() => {
  mocks.startLink.mockReset();
  mocks.release.mockReset();
  mocks.enqueue.mockReset().mockResolvedValue({ settled: Promise.resolve({ status: "ok" }) });
});

it("continues only the chat whose sign-in finished, once, with its own tools plus the server's", async () => {
  const asked = await signIn("agent:main:asked", "state-asked", { turnToolNames: ["read"] });
  await signIn("agent:main:other", "state-other", { turnToolNames: ["exec"] });
  expect(text(asked)).toContain("continues by itself");

  wakeChatsAfterMcpSignIn("state-unknown");
  wakeChatsAfterMcpSignIn("state-asked");
  wakeChatsAfterMcpSignIn("state-asked");

  await vi.waitFor(() => expect(mocks.release).toHaveBeenCalledExactlyOnceWith("agent:main:asked"));
  expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('"docs" is connected'),
    expect.objectContaining({
      sessionKey: "agent:main:asked",
      expectedTarget: expect.objectContaining({ toolsAllow: ["read", "docs__*"] }),
    }),
  );
});

it.each([
  { chat: "a turn with a narrowed tool list", sessionKey: "agent:main:narrowed", wake: undefined },
  {
    chat: "an automation run",
    sessionKey: "agent:main:cron:nightly:run:r1",
    wake: { turnToolNames: ["read"] },
  },
])("does not continue $chat", async ({ sessionKey, wake }) => {
  const result = await signIn(sessionKey, "state-refused", wake);
  expect(text(result)).toContain("works on their next message");
  wakeChatsAfterMcpSignIn("state-refused");
  expect(mocks.enqueue).not.toHaveBeenCalled();
});

it("lets go of the request when the chat can no longer be continued", async () => {
  mocks.enqueue.mockRejectedValueOnce(new Error("chat was reset"));
  await signIn("agent:main:reset", "state-reset", { turnToolNames: ["read"] });
  expect(() => wakeChatsAfterMcpSignIn("state-reset")).not.toThrow();
  await vi.waitFor(() => expect(mocks.release).toHaveBeenCalledExactlyOnceWith("agent:main:reset"));
});
