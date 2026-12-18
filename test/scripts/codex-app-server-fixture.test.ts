import { spawnSync } from "node:child_process";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  createDefaultCodexFixtureHandlers,
  createFakeThreadStartResponse,
} from "../../scripts/e2e/lib/codex-app-server-fixture.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function request(fixture: string, requests: unknown[]) {
  const log = path.join(tempDirs.make("codex-fixture-"), "requests.jsonl");
  const result = spawnSync(process.execPath, [fixture], {
    encoding: "utf8",
    env: {
      ...process.env,
      OPENCLAW_QA_CODEX_APP_SERVER_VERSION: "0.153.0",
      OPENCLAW_QA_CODEX_AUTH_APP_SERVER_LOG: log,
      OPENCLAW_QA_CODEX_NATIVE_APPROVAL_LOG: log,
      OPENCLAW_CODEX_MEDIA_PATH_APP_SERVER_LOG: log,
    },
    input: requests.map((value) => JSON.stringify(value)).join("\n") + "\n",
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

it.each([
  { expected: null, params: {} },
  { expected: "project-1", params: { projectId: "project-1" } },
])("returns the protocol-required projectId as $expected", ({ expected, params }) => {
  const response = createFakeThreadStartResponse({
    params,
    sessionId: "session-1",
    threadId: "thread-1",
    version: "0.149.1",
  });

  expect(response.thread.projectId).toBe(expected);
});
it.each([
  ["auth", "test/e2e/qa-lab/runtime/codex-auth-app-server.fixture.mjs"],
  ["approval", "test/e2e/qa-lab/runtime/codex-native-approval-app-server.fixture.mjs"],
  ["media", "scripts/e2e/lib/codex-media-path/fake-codex-app-server.mjs"],
])("%s exposes empty effective config and no managed requirements", (_name, fixture) => {
  expect(
    request(fixture, [
      { id: 1, method: "config/read", params: { cwd: process.cwd(), includeLayers: true } },
      { id: 2, method: "configRequirements/read" },
    ]),
  ).toEqual([
    { id: 1, result: { config: {}, origins: {}, layers: [] } },
    { id: 2, result: { requirements: null } },
  ]);
});

it("allocates distinct auth fixture threads across clients and preserves resumed identity", () => {
  const resumedThreadId = "0199be31-cb00-7000-8000-000000000001";
  const startedThreadIds: string[] = [];
  for (let client = 0; client < 2; client++) {
    const responses = request("test/e2e/qa-lab/runtime/codex-auth-app-server.fixture.mjs", [
      { id: 1, method: "thread/start", params: {} },
      { id: 2, method: "thread/start", params: {} },
      { id: 3, method: "thread/resume", params: { threadId: resumedThreadId } },
    ]);
    expect(responses).toHaveLength(3);
    expect(responses[2]).toMatchObject({
      id: 3,
      result: { thread: { id: resumedThreadId } },
    });
    for (const response of responses.slice(0, 2)) {
      expect(response.result.thread.id).toEqual(expect.any(String));
      expect(response.result.thread.id).not.toBe(resumedThreadId);
      startedThreadIds.push(response.result.thread.id);
    }
  }
  expect(new Set(startedThreadIds).size).toBe(4);
});

it("builds shared default Codex fixture handlers backed by caller account state", () => {
  let account: string | undefined;
  const results: unknown[] = [];
  const sendResult = (value: unknown) => {
    results.push(value);
  };
  const handlers = createDefaultCodexFixtureHandlers({
    name: "shared-proof",
    version: "0.153.0",
    getAccount: () => account,
    setAccount: (next: string) => {
      account = next;
    },
  });
  handlers.initialize({ sendResult });
  handlers["account/login/start"]({
    params: { chatgptAccountId: "acct-1", type: "chatgptAuthTokens" },
    sendResult,
  });
  handlers["account/read"]({ sendResult });
  handlers["hooks/list"]({ params: { cwds: ["/tmp/work"] }, sendResult });
  handlers["mcpServerStatus/list"]({ sendResult });
  handlers["skills/list"]({ sendResult });

  expect(account).toBe("acct-1");
  expect(results).toEqual([
    {
      protocolVersion: "2",
      serverInfo: { name: "shared-proof", version: "0.153.0" },
      userAgent: "openclaw/0.153.0 (test)",
    },
    { type: "chatgptAuthTokens" },
    {
      account: {
        type: "chatgpt",
        id: "acct-1",
        email: "synthetic@example.test",
        planType: "pro",
      },
      requiresOpenaiAuth: true,
    },
    { data: [{ cwd: "/tmp/work", hooks: [], errors: [], warnings: [] }], nextCursor: null },
    { data: [], nextCursor: null },
    { data: [] },
  ]);
});

it("completes the native approval fixture turn after receiving the approval response", () => {
  const responses = request(
    "test/e2e/qa-lab/runtime/codex-native-approval-app-server.fixture.mjs",
    [
      { id: 1, method: "turn/start", params: {} },
      { id: "approval-private-native-approval", result: { decision: "accept" } },
    ],
  );
  expect(responses).toContainEqual(
    expect.objectContaining({
      id: 1,
      result: expect.objectContaining({
        turn: expect.objectContaining({ id: "turn-private-native-approval", status: "inProgress" }),
      }),
    }),
  );
  expect(responses).toContainEqual(
    expect.objectContaining({
      method: "turn/completed",
      params: expect.objectContaining({
        turn: expect.objectContaining({ status: "completed" }),
      }),
    }),
  );
});
