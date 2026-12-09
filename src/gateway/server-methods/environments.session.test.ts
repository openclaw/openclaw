import { createHash } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
} from "../../../packages/gateway-protocol/src/client-info.js";
import * as containerEngine from "../../agents/sandbox/container-engine.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import {
  createPersonalToolParticipant as participant,
  withPersonalToolTurn,
} from "../../auto-reply/reply/personal-tool-turn.test-support.js";
import { ensureSessionEntrySync } from "../../config/sessions/session-accessor.js";
import { closeOpenClawAgentDatabases } from "../../state/openclaw-agent-db-lifecycle.js";
import { createDesktopSessionRegistry } from "../desktop/session-registry.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { createOperatorClient } from "../server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import * as support from "../worker-environments/service.test-support.js";
import { environmentsSessionHandlers } from "./environments.session.js";
import { invokeEnvironment } from "./environments.test-support.js";

const owner = participant("alice", "Alice");
const steerer = participant("bob", "Bob");
const identity = {
  agentId: "main",
  sessionKey: "agent:main:personal-tools",
  sessionId: "personal-tools",
};

support.setupWorkerEnvironmentServiceSuite((config, root) => {
  config.session = { store: path.join(root, "sessions.json") };
});
beforeEach(() => {
  ensureSessionEntrySync(
    { ...identity, storePath: support.testState.config.session!.store },
    { sessionId: identity.sessionId, updatedAt: 1 },
  );
});
afterEach(() => closeOpenClawAgentDatabases());

function fixture() {
  const provision = vi.fn(async () => ({ leaseId: "lease-one", ssh: support.SSH_ENDPOINT }));
  const service = support.createService(support.createProvider({ provision }));
  const clients = [owner, steerer].map((person) => {
    const client = createOperatorClient({
      profileId: person.profileId,
      scopes: [],
      caps: [GATEWAY_CLIENT_CAPS.UI_COMMANDS],
    });
    client.connId = person.gatewayUiCommandTarget.connId;
    client.connect.client.id = GATEWAY_CLIENT_IDS.CONTROL_UI;
    return client;
  });
  const context = createDirectChatContext({
    getRuntimeConfig: () => support.testState.config,
    workerEnvironmentService: service,
    getClientConnIds: (filter) =>
      new Set(clients.filter(filter ?? (() => true)).map((client) => client.connId!)),
  });
  const respond = vi.fn();
  const call = (presentation?: "desktop" | "portal") =>
    withGatewayToolCallerIdentity(
      { ...identity, assertToolAllowed: () => {}, gatewayContextResolver: () => context },
      () =>
        environmentsSessionHandlers["environments.session.create"]!({
          req: { type: "req", id: "create-preview", method: "environments.session.create" },
          params: {
            profileId: "development",
            idempotencyKey: "open-preview",
            ...(presentation ? { presentation } : {}),
          },
          client: createSyntheticPluginRuntimeClient({ pluginRuntimeOwnerId: "crabbox" }),
          context,
          isWebchatConnect: () => false,
          respond,
        }),
    );
  const expectRejected = (message: RegExp) => {
    expect(provision).not.toHaveBeenCalled();
    expect(context.broadcastToConnIds).not.toHaveBeenCalled();
    expect(respond.mock.lastCall).toMatchObject([
      false,
      undefined,
      { message: expect.stringMatching(message) },
    ]);
  };
  const expectAvailable = () => {
    expect(respond.mock.lastCall).toMatchObject([true, { environment: { status: "available" } }]);
    expect(provision).toHaveBeenCalledOnce();
  };
  return { call, service, context, expectRejected, expectAvailable };
}

it("discovers and observes an existing sandbox browser through the session operator surface", async () => {
  const config = support.testState.config;
  config.agents = {
    ...config.agents,
    defaults: {
      ...config.agents?.defaults,
      workspace: "/tmp/openclaw-sandbox-observer-fixture",
      sandbox: { mode: "all", scope: "session", browser: { enabled: true } },
    },
  };
  config.tools = { sandbox: { tools: { allow: ["browser"] } } };
  const id = "a".repeat(64);
  const execute = vi
    .spyOn(containerEngine, "execContainer")
    .mockImplementation(async (_engine, args) => {
      let stdout: string;
      if (args[0] === "port") {
        expect(args[1]).toBe(id);
        stdout = "127.0.0.1:40608";
      } else if (args[2]?.includes('"Id"')) {
        stdout = JSON.stringify({
          Id: id,
          State: { Running: true, Paused: false },
          Labels: {},
          Mounts: [],
          Tmpfs: {},
        });
      } else if (args[2]?.includes("openclaw.sessionKey")) {
        stdout = `${identity.sessionKey}:workspace:${createHash("sha256")
          .update("/tmp/openclaw-sandbox-observer-fixture")
          .digest("hex")
          .slice(0, 32)}`;
      } else if (args[2]?.includes("openclaw.sandboxBrowser")) {
        stdout = "1";
      } else if (args[2]?.includes(".Config.Env")) {
        stdout = "OPENCLAW_BROWSER_NOVNC_PASSWORD=example1";
      } else {
        throw new Error(`Unexpected Docker operation: ${JSON.stringify(args)}`);
      }
      return { code: 0, stdout, stderr: "" };
    });
  const desktopSessionRegistry = createDesktopSessionRegistry();
  const context = createDirectChatContext({
    getRuntimeConfig: () => config,
    desktopSessionRegistry,
  });
  const client = createOperatorClient({ profileId: owner.profileId, scopes: ["operator.admin"] });
  try {
    const [listed, status] = await invokeEnvironment(
      "environments.session.status",
      {
        sessionKey: identity.sessionKey,
        includeSandboxBrowser: true,
      },
      context,
      client,
    );
    expect(listed).toBe(true);
    expect(status).toMatchObject({
      attachment: null,
      sandboxBrowser: {
        sessionId: identity.sessionId,
        environment: { id: `sandbox:${identity.sessionKey}`, desktop: true },
      },
    });
    const [observed, result] = await invokeEnvironment(
      "desktop.observe",
      {
        source: { kind: "sandbox", sessionKey: identity.sessionKey },
      },
      context,
      client,
    );
    expect(observed).toBe(true);
    expect(result).toMatchObject({
      transport: "rfb",
      control: false,
      preauthenticated: true,
      wsPath: expect.stringMatching(/^\/desktop\/observe\?token=/),
    });
    expect(JSON.stringify(result)).not.toContain("example1");
    expect(result).not.toHaveProperty("vncPassword");
    expect(
      (await invokeEnvironment("desktop.release", { wsPath: result.wsPath }, context, client))[1],
    ).toEqual({ released: true });
    config.agents.defaults!.sandbox!.browser!.enabled = false;
    execute.mockClear();
    const [disabled, , error] = await invokeEnvironment(
      "desktop.observe",
      {
        source: { kind: "sandbox", sessionKey: identity.sessionKey },
      },
      context,
      client,
    );
    expect(disabled).toBe(false);
    expect(error.message).toContain("No running headed sandbox browser");
    expect(execute).not.toHaveBeenCalled();
  } finally {
    execute.mockRestore();
    await desktopSessionRegistry.stopAll();
  }
});

it("rejects ambiguous presentation but permits creation without presentation", async () => {
  const test = fixture();
  await withPersonalToolTurn({ owner, allowCollaborativeSteering: true }, async (turn) => {
    expect(await turn.steer(steerer)).toMatchObject({ status: "accepted" });
    await test.call("portal");
    test.expectRejected(
      /without presentation.*screen.*desktop_show.*portal_show.*environmentId.*requester_profile.id/s,
    );
    await test.call();
    test.expectAvailable();
  });
});

it("presents a single-owner environment only in that owner's connection", async () => {
  const test = fixture();
  await withPersonalToolTurn({ owner }, () => test.call("desktop"));
  test.expectAvailable();
  expect(test.context.broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
    "ui.command",
    expect.objectContaining({
      command: expect.objectContaining({ panel: "desktop", open: true }),
    }),
    new Set(["alice-tab"]),
  );
});

it("cancels before allocation when another participant steers", async () => {
  const test = fixture();
  await withPersonalToolTurn({ owner, allowCollaborativeSteering: true }, async (turn) => {
    const store = support.testState.store;
    const reserve = store.createSessionAttachmentIntent.bind(store);
    vi.spyOn(store, "createSessionAttachmentIntent").mockImplementation(async (...args) => {
      const reservation = await reserve(...args);
      expect(await turn.steer(steerer)).toMatchObject({ status: "accepted" });
      return reservation;
    });
    await test.call("portal");
    test.expectRejected(/Several people.*Alice.*Bob/s);
    expect(test.service.getSessionAttachmentStatus(identity.sessionId)).toMatchObject({
      attachment: { closedAtMs: expect.any(Number) },
      environment: { state: "failed" },
    });
  });
});
