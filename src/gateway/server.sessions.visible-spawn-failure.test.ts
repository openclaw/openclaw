import "../agents/subagents/spawn/subagent-spawn-model.mocks.shared.js";
import { beforeEach, afterEach, expect, test, vi } from "vitest";
import { resolveDefaultModelForAgent } from "../agents/model-selection.js";
import { createSessionsCreateTool } from "../agents/tools/sessions-create-tool.js";
import { createSessionsSpawnTool } from "../agents/tools/sessions-spawn-tool.js";
import {
  listSessionEntriesCore,
  loadSessionEntry,
  patchSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { chatRef } from "../sessions/chat-ref.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { rollBackUnstartedSpawnChild } from "./server-methods/session-create-spawn.js";
import { disposeSessionReadContexts } from "./server-methods/sessions-read-cache.test-support.js";
import { agentDiscoveryMock, testState } from "./test-helpers.js";
import {
  directSessionReq,
  getGatewayConfigModule,
  setupGatewaySessionsHandlerTestHarness,
} from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();
const parentKey = "agent:main:visible-parent";
let storePath: string;

beforeEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  testState.sessionConfig = {
    sendPolicy: {
      default: "allow",
      rules: [{ action: "deny", match: { keyPrefix: "agent:main:dashboard:" } }],
    },
  };
  ({ storePath } = await createSessionStoreDir());
  const { getRuntimeConfig } = await getGatewayConfigModule();
  const defaultModel = resolveDefaultModelForAgent({ cfg: getRuntimeConfig(), agentId: "main" });
  if (!defaultModel) {
    throw new Error("gateway test config must configure a model");
  }
  const { provider, model } = defaultModel;
  agentDiscoveryMock.models = [{ provider, id: model, name: "Fixture model", reasoning: false }];
});

afterEach(async () => {
  testState.sessionConfig = undefined;
  await disposeSessionReadContexts();
  await closeOpenClawStateDatabaseAsync();
  vi.restoreAllMocks();
  closeOpenClawStateDatabaseForTest();
});

function adminControlUiClient(): GatewayClient {
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      client: {
        id: GATEWAY_CLIENT_NAMES.CONTROL_UI,
        version: "test",
        platform: "web",
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
      },
      scopes: ["operator.admin"],
    },
  } as GatewayClient;
}

function writeOnlyOperatorClient(): GatewayClient {
  const profile = ensureProfileForEmail("write-operator@example.test");
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      client: { id: "openclaw-android", version: "test", platform: "android", mode: "node" },
      role: "operator",
      scopes: ["operator.approvals", "operator.questions", "operator.read", "operator.write"],
    },
    authenticatedUserId: profile.id,
    authenticatedUserProfile: {
      profileId: profile.id,
      displayName: null,
      hasAvatar: false,
      updatedAt: 1,
    },
  } as GatewayClient;
}

async function runAgentTool(
  client: GatewayClient,
  createTool: typeof createSessionsSpawnTool,
  args: Record<string, unknown>,
  privateParent = false,
) {
  const parent = await directSessionReq(
    "sessions.create",
    { key: parentKey, agentId: "main" },
    { client },
  );
  expect(parent.ok, JSON.stringify(parent.error)).toBe(true);
  if (privateParent) {
    await patchSessionEntryCore({ agentId: "main", sessionKey: parentKey, storePath }, () => ({
      privateSession: true,
    }));
  }
  const { getRuntimeConfig } = await getGatewayConfigModule();
  const context = createDirectChatContext({
    getRuntimeConfig,
    trackExecution: async (run) => await run(),
  });
  const tool = createTool({
    agentSessionKey: parentKey,
    config: getRuntimeConfig(),
    registerRun: vi.fn(),
    countActiveRuns: () => 0,
  });
  return withPluginRuntimeGatewayRequestScope(
    { client, isWebchatConnect: () => false, resolveGatewayContext: () => context },
    () => tool.execute("denied-child", args),
  );
}

function listSessionKeys() {
  return listSessionEntriesCore({ agentId: "main", storePath }).map(({ sessionKey }) => sessionKey);
}

test.each([
  { caller: "admin Control UI", createClient: adminControlUiClient },
  { caller: "write-only operator", createClient: writeOnlyOperatorClient },
])(
  "visible spawn by $caller reports the child start rejection and leaves no child",
  async ({ createClient }) => {
    await expect(
      runAgentTool(createClient(), createSessionsSpawnTool, { task: "Inspect", visible: true }),
    ).rejects.toThrow("send blocked by session policy");
    expect(listSessionKeys()).toEqual([parentKey]);
  },
);

test("independent sessions_create keeps its child after a rejected first send", async () => {
  const result = await runAgentTool(writeOnlyOperatorClient(), createSessionsCreateTool, {
    message: "Inspect",
  });

  expect(result.details).toMatchObject({
    runStarted: false,
    runError: "send blocked by session policy",
  });
  const { sessionKey } = result.details as { sessionKey: string };
  expect(listSessionKeys().toSorted()).toEqual([parentKey, sessionKey].toSorted());
});

test("independent sessions_create from a private session creates a private session", async () => {
  const result = await runAgentTool(
    writeOnlyOperatorClient(),
    createSessionsCreateTool,
    { message: "Inspect" },
    true,
  );
  const { sessionKey } = result.details as { sessionKey: string };
  expect(loadSessionEntry({ agentId: "main", sessionKey, storePath })).toMatchObject({
    privateSession: true,
    $creatorSession: { sessionKey: parentKey },
  });
});

test("an operator's own sessions.create keeps its child after a rejected first send", async () => {
  const childKey = "agent:main:dashboard:operator-child";
  const created = await directSessionReq<{ runStarted: boolean; runError?: { message: string } }>(
    "sessions.create",
    { key: childKey, agentId: "main", task: "Inspect" },
    { client: writeOnlyOperatorClient() },
  );

  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  expect(created.payload).toMatchObject({
    runStarted: false,
    runError: { message: "send blocked by session policy" },
  });
  expect(loadSessionEntry({ agentId: "main", sessionKey: childKey, storePath })).toBeDefined();
});

async function createRollbackTarget(childKey: string) {
  const client = adminControlUiClient();
  const created = await directSessionReq<{ sessionId: string; entry: SessionEntry }>(
    "sessions.create",
    { key: childKey, agentId: "main" },
    { client },
  );
  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  const { getRuntimeConfig } = await getGatewayConfigModule();
  return {
    client,
    created: created.payload!,
    rollBack: () =>
      rollBackUnstartedSpawnChild({
        client: null,
        context: createDirectChatContext({ getRuntimeConfig }),
        assertCurrent: () => {},
        chat: chatRef({ agentId: "main", storePath, sessionKey: childKey }),
        pin: created.payload!.entry,
      }),
  };
}

test("unstarted spawn rollback removes the exact child it created", async () => {
  const childKey = "agent:main:dashboard:rolled-back-child";
  const { rollBack } = await createRollbackTarget(childKey);

  await expect(rollBack()).resolves.toBe(true);
  expect(loadSessionEntry({ agentId: "main", sessionKey: childKey, storePath })).toBeUndefined();
});

test("unstarted spawn rollback keeps a child that was reset", async () => {
  const childKey = "agent:main:dashboard:reset-child";
  const { client, created, rollBack } = await createRollbackTarget(childKey);
  const reset = await directSessionReq("sessions.reset", { key: childKey }, { client });
  expect(reset.ok, JSON.stringify(reset.error)).toBe(true);
  const afterReset = loadSessionEntry({ agentId: "main", sessionKey: childKey, storePath });

  await expect(rollBack()).resolves.toBe(false);
  const kept = loadSessionEntry({ agentId: "main", sessionKey: childKey, storePath });
  expect(kept).toBeDefined();
  expect(kept?.lifecycleRevision).toBe(afterReset?.lifecycleRevision);
  expect(kept?.lifecycleRevision).not.toBe(created.entry.lifecycleRevision);
});

test("unstarted spawn rollback keeps a child replaced under the same key", async () => {
  const childKey = "agent:main:dashboard:replaced-child";
  const { client, created, rollBack } = await createRollbackTarget(childKey);
  const removed = await directSessionReq("sessions.delete", { key: childKey }, { client });
  expect(removed.ok, JSON.stringify(removed.error)).toBe(true);
  const replacement = await directSessionReq<{ sessionId: string }>(
    "sessions.create",
    { key: childKey, agentId: "main" },
    { client },
  );
  expect(replacement.ok, JSON.stringify(replacement.error)).toBe(true);
  expect(replacement.payload!.sessionId).not.toBe(created.sessionId);

  await expect(rollBack()).resolves.toBe(false);
  expect(loadSessionEntry({ agentId: "main", sessionKey: childKey, storePath })?.sessionId).toBe(
    replacement.payload!.sessionId,
  );
});
