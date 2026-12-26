/**
 * Behavioural proof for PR #227379 (fix(matrix): stop member-info and
 * channel-info from failing or guessing the wrong room).
 *
 * Isolated loopback environment: a synthetic Matrix homeserver (plain HTTP,
 * no real network) plus the shipped OpenClaw plugin runtime, driven through
 * the public message-action route (prepareMessageRoute ->
 * dispatchChannelMessageAction). No read-policy or provider functions are
 * mocked: every assertion below is backed by a real HTTP request the Matrix
 * adapter made, or by the real error the shipped route returned.
 */
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matrixPlugin } from "../extensions/matrix/api.js";
import { registerMatrixFullRuntime } from "../extensions/matrix/index.js";
import { setMatrixRuntime } from "../extensions/matrix/test-api.js";
import { resolveMessageToolDiscovery } from "../src/agents/tools/message-tool-discovery.js";
import { dispatchChannelMessageAction } from "../src/channels/plugins/message-action-dispatch.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../src/config/config.js";
import { prepareMessageRoute } from "../src/infra/outbound/message-action-routing.js";
import { getPluginInstance } from "../src/plugins/plugin-instance-scope.js";
import { createPluginRegistry } from "../src/plugins/registry.js";
import {
  getActivePluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../src/plugins/runtime.js";
import { createPluginRuntime } from "../src/plugins/runtime/index.js";
import { createPluginRecord } from "../src/plugins/status.test-fixtures.js";
import { closeOpenClawStateDatabaseAsync } from "../src/state/openclaw-state-db.js";
import {
  closeHttpServer,
  listenLoopback,
  respondJson,
} from "./helpers/gateway-integration-fixtures.js";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";
import { createMessageReadAuthority } from "./message-read-authority.test-support.js";

const selfId = "@proofbot:example.org";
const currentRoom = "!current:example.org";
const otherRoom = "!other:example.org";
const bobId = "@bob:example.org";
const accessToken = "synthetic-matrix-proof-fixture";
const currentPath = `/_matrix/client/v3/rooms/${currentRoom}`;
const otherPath = `/_matrix/client/v3/rooms/${otherRoom}`;

const responses: Record<string, unknown> = {
  [`${currentPath}/state/m.room.name/`]: { name: "Current room" },
  [`${currentPath}/state/m.room.canonical_alias/`]: { alias: null, alt_aliases: [] },
  [`${currentPath}/state/m.room.topic/`]: { topic: "Current room topic" },
  [`${currentPath}/joined_members`]: { joined: { [selfId]: {} } },
  [`${otherPath}/state/m.room.name/`]: { name: "Other room" },
  [`${otherPath}/state/m.room.canonical_alias/`]: { alias: null, alt_aliases: [] },
  [`${otherPath}/state/m.room.topic/`]: { topic: "Other room topic" },
  [`${otherPath}/joined_members`]: { joined: { [selfId]: {}, [bobId]: {} } },
  [`/_matrix/client/v3/profile/${bobId}`]: { displayname: "Bob" },
};

function createConfig(homeserver: string) {
  return {
    channels: {
      matrix: {
        enabled: true,
        homeserver,
        userId: selfId,
        accessToken,
        deviceId: "FIXTURE",
        encryption: false,
        network: { dangerouslyAllowPrivateNetwork: true },
        groupPolicy: "allowlist" as const,
        groups: {
          [currentRoom]: { enabled: true },
          [otherRoom]: { enabled: true },
        },
        actions: {
          messages: true,
          reactions: true,
          pins: true,
          memberInfo: true,
          channelInfo: true,
        },
      },
    },
  };
}

const baseToolContext = {
  currentChannelProvider: "matrix",
  currentChannelId: currentRoom,
  currentChatType: "group" as const,
};

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);

beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-matrix-proof-"));
  for (const key of Object.keys(process.env).filter((name) => name.startsWith("MATRIX_"))) {
    vi.stubEnv(key, undefined);
  }
  for (const key of "HTTPS_PROXY HTTP_PROXY https_proxy http_proxy ALL_PROXY all_proxy".split(
    " ",
  )) {
    vi.stubEnv(key, undefined);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  resetPluginRuntimeStateForTest();
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});

type ProofRequest = { method: string | undefined; path: string };

async function createProofHarness() {
  const requests: ProofRequest[] = [];
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url!, "http://127.0.0.1").pathname);
    requests.push({ method: request.method, path });
    request.resume();
    const body =
      request.method === "GET" && Object.hasOwn(responses, path) ? responses[path] : undefined;
    respondJson(
      response,
      body ?? { errcode: "M_NOT_FOUND", error: "Unexpected fixture request" },
      body === undefined ? 404 : 200,
    );
  });
  const closeServer = () => closeHttpServer(server);
  const cfg = createConfig(await listenLoopback(server));
  const owner = createPluginRegistry({
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    runtime: createPluginRuntime(),
    activateGlobalSideEffects: false,
  });
  const record = createPluginRecord({ id: "matrix", origin: "bundled" });
  owner.registry.plugins.push(record);
  const api = owner.createApi(record, { config: cfg, registrationMode: "full" });
  const instance = getPluginInstance(record);
  if (!instance) {
    await closeServer();
    throw new Error("Expected the Matrix registrar to own a plugin instance");
  }
  try {
    instance.run(() => {
      setMatrixRuntime(api.runtime);
      registerMatrixFullRuntime(api);
      api.registerChannel({ plugin: { ...matrixPlugin, status: undefined } });
    });
    setActivePluginRegistry(owner.registry);
    const run = createMessageReadAuthority({
      runId: "matrix-metadata-proof",
      sessionKey: `agent:main:matrix:group:${currentRoom}`,
      requesterSenderId: selfId,
      toolContext: baseToolContext,
      gatewayContext: "expiry-only",
    });
    return {
      cfg,
      requests,
      run,
      instance,
      /** Public route: normalize (prepareMessageRoute) then dispatch. */
      invoke: async (
        action: Parameters<typeof dispatchChannelMessageAction>[0]["action"],
        params: Record<string, unknown>,
        context: {
          toolContext?: Parameters<typeof dispatchChannelMessageAction>[0]["toolContext"];
        } = {},
      ) => {
        const toolContext = context.toolContext ?? baseToolContext;
        const route = await prepareMessageRoute({
          input: {
            cfg,
            action,
            params,
            toolContext,
            conversationReadOrigin: "delegated",
            defaultAccountId: "default",
          },
          actionParams: { ...params },
        });
        return dispatchChannelMessageAction({
          cfg,
          channel: "matrix",
          action,
          params: route.params,
          accountId: "default",
          requesterAccountId: "default",
          requesterSenderId: selfId,
          conversationReadOrigin: "delegated",
          assertDirectAdapterHandoff: run.assert,
          toolContext,
        });
      },
      dispose: async () => {
        run.dispose();
        try {
          expect((await instance.dispose()).errors).toEqual([]);
        } finally {
          await closeServer();
        }
      },
    };
  } catch (error) {
    try {
      await instance.dispose();
    } finally {
      await closeServer();
    }
    throw error;
  }
}

type ProofHarness = Awaited<ReturnType<typeof createProofHarness>>;

async function withHarness(run: (fixture: ProofHarness) => Promise<void>) {
  const fixture = await createProofHarness();
  try {
    await run(fixture);
  } finally {
    await fixture.dispose();
  }
}

function since(harness: ProofHarness) {
  return harness.requests.slice(-harness.requests.length);
}

function redactTrace(actions: string[], requests: ProofRequest[]) {
  return requests
    .map((request) => `    request: ${request.method} ${request.path}`)
    .concat(actions)
    .join("\n");
}

describe("PR #227379 behavioural proof (isolated Gateway-side Matrix environment)", () => {
  it("member-info without a room returns actionable channelId guidance, then succeeds with channelId", async () => {
    await withHarness(async (fixture) => {
      setRuntimeConfigSnapshot(fixture.cfg, fixture.cfg);
      let missingMessage = "";
      try {
        await fixture.invoke("member-info", { userId: bobId });
      } catch (error) {
        missingMessage = String((error as Error)?.message ?? error);
      }
      console.log(
        `[proof] member-info without room:\n${redactTrace(["    error: " + missingMessage], since(fixture))}`,
      );
      expect(missingMessage).toMatch(/channelId/);
      expect(missingMessage).toMatch(/room/i);

      const ok = await fixture.invoke("member-info", { userId: bobId, channelId: otherRoom });
      const okText = JSON.stringify(ok);
      console.log(
        `[proof] member-info with channelId:\n${redactTrace(["    result: " + okText], since(fixture))}`,
      );
      expect(okText).toMatch(/Bob/);
      const paths = fixture.requests.map((request) => request.path);
      expect(paths).toContain(`${otherPath}/joined_members`);
      expect(paths).toContain(`/_matrix/client/v3/profile/${bobId}`);
      expect(paths).not.toContain(`${currentPath}/joined_members`);
    });
  });

  it("channel-info from the current room with chatId reads the requested room, never the current one", async () => {
    await withHarness(async (fixture) => {
      setRuntimeConfigSnapshot(fixture.cfg, fixture.cfg);
      const before = fixture.requests.length;
      const result = await fixture.invoke("channel-info", { chatId: otherRoom });
      const text = JSON.stringify(result);
      const newRequests = fixture.requests.slice(before);
      console.log(
        `[proof] channel-info chatId=${otherRoom} while current=${currentRoom}:\n${redactTrace(["    result: " + text], newRequests)}`,
      );
      expect(text).toContain(otherRoom);
      expect(text).toContain("Other room topic");
      expect(text).not.toContain("Current room topic");
      expect(newRequests.map((request) => request.path)).toContain(
        `${otherPath}/state/m.room.topic/`,
      );
      expect(newRequests.map((request) => request.path)).not.toContain(
        `${currentPath}/state/m.room.topic/`,
      );
    });
  });

  it("channel-info without a room or current context returns actionable guidance", async () => {
    await withHarness(async (fixture) => {
      setRuntimeConfigSnapshot(fixture.cfg, fixture.cfg);
      const before = fixture.requests.length;
      let message = "";
      try {
        await fixture.invoke("channel-info", {}, { toolContext: {} });
      } catch (error) {
        message = String((error as Error)?.message ?? error);
      }
      console.log(`[proof] channel-info without room or current context:\n    error: ${message}`);
      expect(message).toMatch(/channelId|target/);
      expect(fixture.requests.length).toBe(before);
    });
  });

  it("a WebChat session with Matrix configured still advertises both metadata actions", async () => {
    await withHarness(async (fixture) => {
      setRuntimeConfigSnapshot(fixture.cfg, fixture.cfg);
      const discovery = resolveMessageToolDiscovery({
        cfg: fixture.cfg,
        currentChannelProvider: "webchat",
        agentId: "main",
      });
      console.log(
        `[proof] WebChat message-tool discovery actions:\n    actions: ${JSON.stringify(discovery.actions)}`,
      );
      expect(discovery.actions).toContain("member-info");
      expect(discovery.actions).toContain("channel-info");
    });
  });
});
