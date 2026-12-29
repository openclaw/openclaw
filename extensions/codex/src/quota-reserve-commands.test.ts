import {
  replaceRuntimeAuthProfileStoreSnapshots,
  resolveAgentDir,
} from "openclaw/plugin-sdk/agent-runtime";
import { setRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  maybeCompactCodexAppServerSession,
  writeCompactionTestBinding,
} from "./app-server/compact.test-support.js";
import {
  createCodexRuntimeContextOverrides,
  runCommand,
  useCodexCommandTestState,
  writeTestBinding,
} from "./commands.test-support.js";

const requestMock = vi.hoisted(() => vi.fn());

vi.mock("./app-server/request.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./app-server/request.js")>()),
  requestCodexAppServerJson: requestMock,
  withCodexAppServerJsonClient: async (
    _params: unknown,
    run: (request: unknown, client: unknown, scope: unknown) => Promise<unknown>,
  ) =>
    run(
      requestMock,
      { addNotificationHandler: () => () => {}, getInstanceId: () => "client" },
      { assertCurrent() {} },
    ),
}));

const sessionKey = "agent:main:session-1";
let tempDir: string;
let usedPercent: number;
let accounts = 0;

/** A fresh identity per test keeps the process-wide usage readings apart. */
async function attachAccount(source: "auto" | "user", reservePercent = 20) {
  accounts += 1;
  const name = `private-${accounts}@example.test`;
  const profileId = `openai:${name}`;
  const runtime = await createCodexRuntimeContextOverrides(tempDir, sessionKey);
  const config = {
    ...runtime.config,
    auth: {
      profiles: {
        [profileId]: {
          provider: "openai",
          mode: "oauth" as const,
          quotaReservePercent: reservePercent,
        },
      },
    },
  };
  setRuntimeConfigSnapshot(config);
  const claims = {
    "https://api.openai.com/auth": {
      chatgpt_account_id: `account-${accounts}`,
      chatgpt_user_id: `user-${accounts}`,
    },
  };
  const agentDir = resolveAgentDir(config, "main");
  replaceRuntimeAuthProfileStoreSnapshots([
    {
      agentDir,
      store: {
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth",
            provider: "openai",
            access: `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`,
            refresh: "synthetic-refresh",
            expires: Date.now() + 3_600_000,
            accountId: `account-${accounts}`,
          },
        },
      },
    },
  ]);
  await upsertSessionEntry({
    storePath: runtime.sessionTarget.storePath,
    sessionKey,
    entry: {
      sessionId: "session-1",
      updatedAt: Date.now(),
      agentHarnessId: "codex",
      authProfileOverride: profileId,
      authProfileOverrideSource: source,
    },
  });
  await writeTestBinding(
    { kind: "session", agentId: "main", sessionId: "session-1", sessionKey },
    { cwd: tempDir, threadId: "thread-1", authProfileId: profileId },
  );
  return { name, profileId, config, context: { ...runtime, config, sessionId: "session-1" } };
}

const command = async (args: string, context: Parameters<typeof runCommand>[2]) =>
  (await runCommand(args, { codexControlRequest: undefined }, context)).text ?? "";

const dispatched = () =>
  requestMock.mock.calls.map(([request]) => (request as { method: string }).method);

useCodexCommandTestState({
  onSetup: (stateDir) => {
    tempDir = stateDir;
  },
});

beforeEach(() => {
  requestMock.mockReset().mockResolvedValue({ goal: null });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      const accountId = new Headers(init?.headers).get("ChatGPT-Account-Id") ?? "";
      return Response.json({
        account_id: accountId,
        user_id: accountId.replace("account-", "user-"),
        rate_limit: {
          limit_reached: false,
          primary_window: { used_percent: usedPercent, reset_after_seconds: 3_600 },
        },
      });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const modelWork = [
  { args: "review", method: "review/start" },
  { args: "goal set ship it", method: "thread/goal/set" },
  { args: "goal resume", method: "thread/goal/set" },
];

describe("Codex model work on an attached account with a quota reserve", () => {
  it.each(modelWork)("refuses /codex $args at the reserve", async ({ args }) => {
    usedPercent = 85;
    const { name, context } = await attachAccount("auto");

    const text = await command(args, context);

    expect(text).toContain("OpenClaw is keeping your quota reserve");
    expect(text).not.toContain(name);
    expect(dispatched()).toEqual([]);
  });

  it.each(modelWork)(
    "runs /codex $args above the reserve and on a chosen account",
    async ({ args, method }) => {
      usedPercent = 10;
      const above = await attachAccount("auto");
      await command(args, above.context);
      usedPercent = 85;
      const chosen = await attachAccount("user");
      await command(args, chosen.context);

      expect(dispatched()).toEqual([method, method]);
    },
  );

  it.each(
    ["goal set ship it", "goal resume", "goal status"].flatMap((args) => [
      { args, source: "auto" as const, unavailable: true },
      { args, source: "user" as const, unavailable: false },
    ]),
  )(
    "/codex $args on an $source account reports unavailable continuation: $unavailable",
    async ({ args, source, unavailable }) => {
      usedPercent = 10;
      requestMock.mockResolvedValue({ goal: { objective: "ship it", status: "active" } });
      const { context } = await attachAccount(source);

      const text = await command(args, context);

      expect(text).toContain("Codex goal: ship it");
      expect(text.includes("Goal continuation is unavailable on this thread")).toBe(unavailable);
    },
  );

  it("still pauses a goal at the reserve", async () => {
    usedPercent = 85;
    const { context } = await attachAccount("auto");

    await command("goal pause", context);

    expect(dispatched()).toEqual(["thread/goal/set"]);
  });

  it("refuses native compaction at the reserve without naming the account", async () => {
    usedPercent = 85;
    const { name, profileId, config, context } = await attachAccount("auto");
    const sessionFile = await writeCompactionTestBinding(
      tempDir,
      { authProfileId: profileId },
      sessionKey,
    );
    const clientFactory = vi.fn();

    const result = await maybeCompactCodexAppServerSession(
      {
        sessionId: "session-1",
        sessionKey,
        sessionFile,
        sessionTarget: context.sessionTarget,
        workspaceDir: tempDir,
        trigger: "manual",
        config,
      },
      { clientFactory },
    );

    expect(result).toMatchObject({ ok: false, compacted: false });
    expect(result?.reason).toContain("OpenClaw is keeping your quota reserve");
    expect(result?.reason).not.toContain(name);
    expect(clientFactory).not.toHaveBeenCalled();
  });
});
