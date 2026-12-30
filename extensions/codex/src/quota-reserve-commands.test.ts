import {
  replaceRuntimeAuthProfileStoreSnapshots,
  resolveAgentDir,
} from "openclaw/plugin-sdk/agent-runtime";
import { setRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
}));

const sessionKey = "agent:main:session-1";
let tempDir: string;
let usedPercent: number;
let accounts = 0;

/** A fresh identity per test keeps the process-wide usage readings apart. */
async function attachAccount() {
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
          quotaReservePercent: 20,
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
      authProfileOverrideSource: "auto",
    },
  });
  await writeTestBinding(
    { kind: "session", agentId: "main", sessionId: "session-1", sessionKey },
    { cwd: tempDir, threadId: "thread-1", authProfileId: profileId },
  );
  return { ...runtime, config, sessionId: "session-1" };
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

describe("Codex commands on an attached account at its quota reserve", () => {
  it.each([
    { args: "review", method: "review/start" },
    { args: "goal set ship it", method: "thread/goal/set" },
    { args: "goal resume", method: "thread/goal/set" },
  ])("runs /codex $args", async ({ args, method }) => {
    usedPercent = 85;
    const context = await attachAccount();

    await command(args, context);

    expect(dispatched()).toEqual([method]);
  });
});
