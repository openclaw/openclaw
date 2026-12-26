import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { listenLoopback } from "../../../test/helpers/gateway-integration-fixtures.js";
import { awaitGateBeforeSettlement as awaitBlocked } from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createEnteredGate as barrier } from "../../agents/entered-gate.test-support.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { createAvailablePortalTools } from "../../agents/tools/portal-tool.js";
import {
  ensureSessionEntrySync,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import {
  consumeDeviceBootstrapTokenWithSetupCompletion,
  verifyDeviceBootstrapToken,
} from "../../infra/device-bootstrap.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { NodeWorkerWorkspaceRuntime } from "../../node-host/node-worker-workspace.js";
import { decodePairingSetupCode } from "../../pairing/setup-code.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeOpenClawAgentDatabases } from "../../state/openclaw-agent-db-lifecycle.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { parseNodeWorkerWorkspaceRetainInput } from "../../worker/node-workspace-retain-protocol.js";
import {
  createCoreGatewayMethodDescriptors,
  createGatewayMethodRegistry,
} from "../methods/registry.js";
import { gatewayWithRole } from "../operator-role.test-support.js";
import { createGatewayPortalService } from "../portals/portal-service.js";
import { requestText } from "../portals/portal.test-support.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../server-methods.js";
import {
  environmentsSessionHandlers,
  resolveSessionEnvironmentCaller,
} from "../server-methods/environments.session.js";
import { portalHandlers } from "../server-methods/portals.js";
import type { GatewayRequestHandlerOptions } from "../server-methods/types.js";
import { withOperatorToolGatewayAuthority } from "../server-plugin-in-process-dispatch.js";
import { createOperatorClient } from "../server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { makeGatewayClient } from "../server-request-context.test-support.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createSessionRowProjection } from "../session-row-projection.js";
import { createWorkerNodeEnrollmentManager } from "./node-enrollment.js";
import { createNodeWorkerBundleTestNode } from "./node-worker-bundle.test-support.js";
import { createNodeWorkspaceRetainCoordinator } from "./node-workspace-retain-coordinator.js";
import { createWorkerNodePortalCarrier } from "./portal-node-carrier.js";
import {
  fakePortalBroker,
  pendingPortalTransport,
  portalNodeProof,
} from "./portal-node-carrier.test-support.js";
import * as support from "./service.test-support.js";
import { createWorkerBootstrapArtifactTransferService } from "./worker-bootstrap-artifact-transfer-service.js";

support.setupWorkerEnvironmentServiceSuite((config, root) => {
  config.session = { store: path.join(root, "sessions.json") };
});
const state = support.testState;
const identity = {
  sessionId: "conversation-one",
  sessionKey: "agent:main:crabbox",
  agentId: "main",
};
const request = { ...identity, profileId: "development", idempotencyKey: "open-desktop" };
const authorize = () => {};
type Service = ReturnType<typeof support.createService>;
let service: Service;
let provision = vi.fn(async () => ({ leaseId: "lease-1", ssh: support.SSH_ENDPOINT }));
const makeService = (
  overrides: Parameters<typeof support.createProvider>[0] = {},
  options: Parameters<typeof support.createService>[1] = {},
) => {
  service = support.createService(support.createProvider({ provision, ...overrides }), options);
};
const create = (
  overrides: Partial<Parameters<Service["createSessionAttachment"]>[0]> = {},
  onReserved?: Parameters<Service["createSessionAttachment"]>[3],
) =>
  service.createSessionAttachment({ ...request, ...overrides }, authorize, undefined, onReserved);
const stop = () => service.destroySessionAttachment({ sessionId: identity.sessionId }, authorize);
const outcome = <T>(operation: Promise<T>) =>
  operation.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
const runAsCaller = <T>(
  run: () => Promise<T> | T,
  overrides: Partial<NonNullable<Parameters<typeof withGatewayToolCallerIdentity>[0]>> = {},
) =>
  withGatewayToolCallerIdentity(
    {
      ...identity,
      operationalRunInstance: { instanceId: "run-instance", runId: "run-one" },
      receiptAuthority: () => true,
      ...overrides,
    },
    run,
  );
const scope = () => ({
  agentId: identity.agentId,
  sessionKey: identity.sessionKey,
  storePath: state.config.session!.store,
});
const replaceSession = () =>
  replaceSessionEntrySync(scope(), {
    sessionId: identity.sessionId,
    lifecycleRevision: "reset-incarnation",
    updatedAt: 2,
  });
function createRpc(
  params: Record<string, unknown> = {},
  overrides: Parameters<typeof createDirectChatContext>[0] = {},
  method = "environments.session.create",
  existingContext?: GatewayRequestHandlerOptions["context"],
) {
  const respond = vi.fn();
  const context =
    existingContext ??
    createDirectChatContext({
      getRuntimeConfig: () => state.config,
      workerEnvironmentService: service,
      ...overrides,
    });
  const options: GatewayRequestHandlerOptions = {
    req: { type: "req", id: "attachment-rpc", method },
    params:
      method === "environments.session.create"
        ? { profileId: request.profileId, idempotencyKey: request.idempotencyKey, ...params }
        : params,
    context,
    client: createSyntheticPluginRuntimeClient({ pluginRuntimeOwnerId: "crabbox" }),
    isWebchatConnect: () => false,
    respond,
  };
  const handlers = method === "portal.open" ? portalHandlers : environmentsSessionHandlers;
  return { options, respond, context, invoke: () => handlers[method]!(options) };
}
function expectReply(
  respond: ReturnType<typeof createRpc>["respond"],
  payload: Record<string, unknown>,
  ok = true,
) {
  expect(respond.mock.calls[0]).toMatchObject(ok ? [true, payload] : [false, undefined, payload]);
}

beforeEach(() => {
  provision = vi.fn(async () => ({ leaseId: "lease-1", ssh: support.SSH_ENDPOINT }));
  ensureSessionEntrySync(scope(), { sessionId: identity.sessionId, updatedAt: 1 });
  makeService();
});
afterEach(() => closeOpenClawAgentDatabases());

it("keeps attached workspace files between commands until the environment is destroyed", async () => {
  await service.stop();
  const gatewayNamespace = "gateway-attachment-retention";
  const runtime = new NodeWorkerWorkspaceRuntime({ root: path.join(state.root, "node-host") });
  const provisioning = barrier();
  const enrollmentManager = createWorkerNodeEnrollmentManager({
    store: state.store,
    getConfig: () => ({
      gateway: {
        publicOrigin: "https://gateway.example.test",
        auth: { mode: "token", token: "gateway-token" },
      },
    }),
    resolveAvailability: async () => ({ available: false }),
    prepareArtifact: async () => ({
      tarballPath: path.join(state.root, "node-runtime.tgz"),
      tarballSha256: "a".repeat(64),
      tarballBytes: 1,
      openclawVersion: "2026.8.1",
      buildId: "gateway-source-build",
      enabledPluginIds: [],
    }),
    transfer: createWorkerBootstrapArtifactTransferService(),
  });
  makeService(
    {
      provision: async () => {
        await provisioning.wait();
        return {
          leaseId: "attachment-lease",
          node: { deviceId: "attachment-node" },
          sharedHost: false,
        };
      },
    },
    {
      ensureNodeWorkerBundle: async () => structuredClone(support.BOOTSTRAP_RECEIPT),
      runSessionEnvironmentCommand: (binding, command) =>
        runtime.exec({
          gatewayNamespace,
          environmentId: binding.environmentId,
          sessionId: binding.sessionId,
          generation: binding.ownerEpoch,
          argv: [...command.argv],
        }),
    },
  );
  const files = {
    "runner-stability.txt": "still here\n",
    "checkout/node_modules/example/index.js": "export default 1;\n",
    "evidence/install.log": "installed\n",
  };
  const node = createNodeWorkerBundleTestNode({ nodeId: "attachment-node" });
  const warn = vi.fn();
  const coordinator = createNodeWorkspaceRetainCoordinator({
    gatewayNamespace,
    environments: service,
    placements: {
      prepareMaintenancePlacements: async () => ({
        placements: [],
        assertCurrent() {},
        release() {},
      }),
      prepareRuntimeRefresh: async () => {
        throw new Error("Conversation attachments have no session placement");
      },
    },
    warn,
  });
  coordinator.bindTransport({
    getCurrentNode: async () => node,
    listCurrentNodes: async () => [node],
    hasCurrentRunner: () => true,
    isCurrent: () => true,
    invoke: async ({ params }) => ({
      ok: true,
      payloadJSON: JSON.stringify(
        await runtime.applyRetainSnapshot(
          parseNodeWorkerWorkspaceRetainInput(JSON.stringify(params)),
          async () => [],
        ),
      ),
    }),
  });
  const creating = create();
  try {
    await provisioning.waitForEntry(creating, "attachment provisioning did not begin");
    const currentEnvironment = () => {
      const record = state.store.getSessionAttachmentRecord(identity.sessionId);
      const environment = record && state.store.get(record.environmentId);
      if (!environment) {
        throw new Error("attachment environment is missing");
      }
      return environment;
    };
    const connecting = await enrollmentManager.begin(currentEnvironment());
    if (connecting.mode !== "connect") {
      throw new Error("expected a new node enrollment");
    }
    const token = decodePairingSetupCode(connecting.setupCode).bootstrapToken;
    await expect(
      verifyDeviceBootstrapToken({
        baseDir: state.root,
        token,
        deviceId: "attachment-node",
        publicKey: "attachment-node-public-key",
        role: "node",
        scopes: [],
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      consumeDeviceBootstrapTokenWithSetupCompletion({
        baseDir: state.root,
        token,
        deviceId: "attachment-node",
        completedAtMs: Date.now(),
        admitsCloudWorkerSetup: enrollmentManager.admitsNodeSetupCompletion,
      }),
    ).resolves.toMatchObject({ completion: { deviceId: "attachment-node" } });
    enrollmentManager.close(connecting);
    expect((await enrollmentManager.begin(currentEnvironment())).mode).toBe("resume");
    expect(currentEnvironment()).toMatchObject({
      state: "provisioning",
      ownerEpoch: 0,
      nodeDeviceId: "attachment-node",
    });
    await coordinator.start();
    expect(warn).not.toHaveBeenCalled();
    provisioning.release();
    const { attachment } = await creating;
    const written = await service.execSessionAttachment(attachment, {
      transportRetry: "never",
      argv: [
        "node",
        "-e",
        `const fs = require("node:fs"); const path = require("node:path");
         for (const [file, content] of Object.entries(${JSON.stringify(files)})) {
           fs.mkdirSync(path.dirname(file), { recursive: true });
           fs.writeFileSync(file, content);
         }`,
      ],
    });
    expect(written.code).toBe(0);
    await coordinator.schedule();
    const read = await service.execSessionAttachment(attachment, {
      transportRetry: "never",
      argv: [
        "node",
        "-e",
        `const fs = require("node:fs");
         console.log(JSON.stringify(Object.fromEntries(
           ${JSON.stringify(Object.keys(files))}.map(file => [file, fs.readFileSync(file, "utf8")])
         )));`,
      ],
    });
    expect(read.code, read.stderr).toBe(0);
    expect(JSON.parse(read.stdout)).toEqual(files);
    await stop();
    await coordinator.schedule();
    expect(fs.existsSync(written.workspaceDir)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    provisioning.release();
    await creating.catch(() => undefined);
    enrollmentManager.stop();
    await coordinator.stop();
    await runtime.processes.close();
  }
});

it("admits the actual plugin RPC through ambient run authority", async () => {
  const { options, respond, invoke } = createRpc();
  await expect(resolveSessionEnvironmentCaller(options)).rejects.toThrow(
    "authenticated operator or admitted agent run",
  );
  await runAsCaller(async () => {
    const caller = await resolveSessionEnvironmentCaller(options);
    await expect(
      resolveSessionEnvironmentCaller(options, { sessionKey: "agent:main:other" }),
    ).rejects.toThrow("only manage its own");
    await invoke();
    expectReply(respond, { environment: { status: "available" } });
    caller.release();
  });
});

it.each([
  { sharedHost: false, owner: false },
  { sharedHost: undefined, owner: true },
  { sharedHost: true, owner: true },
])("opens attached preview ($owner/$sharedHost)", async ({ sharedHost, owner }) => {
  const previewIdentity = {
    ...identity,
    sessionKey: "agent:main:portal-preview",
    sessionId: "portal-preview",
  };
  const creator = ensureProfileForEmail("preview-owner@example.test");
  const outsider = ensureProfileForEmail("preview-outsider@example.test");
  state.config.gateway = gatewayWithRole("preview", {
    sessions: { others: "none" },
    agents: "*",
    scopes: ["operator.write"],
  });
  replaceSessionEntrySync(
    { ...scope(), sessionKey: previewIdentity.sessionKey },
    {
      sessionId: previewIdentity.sessionId,
      updatedAt: 1,
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: creator.id },
    },
  );
  await service.stop();
  makeService(
    {
      supportedExecutionModes: ["worker-turn", "remote-exec"],
      provision: async () => ({
        leaseId: "portal-lease",
        node: { deviceId: "portal-node" },
        sharedHost,
      }),
    },
    { ensureNodeWorkerBundle: async () => structuredClone(support.BOOTSTRAP_RECEIPT) },
  );
  const { attachment } = await create(previewIdentity);
  const { environmentId, ownerEpoch } = attachment;
  const target = http.createServer((_req, res) => res.end("attached application"));
  const websocket = new WebSocketServer({ server: target });
  websocket.on("connection", (socket) => socket.on("message", (data) => socket.send(data)));
  const port = Number(new URL(await listenLoopback(target)).port);
  const portalService = createGatewayPortalService({
    httpBindHosts: ["127.0.0.1"],
    httpServers: [],
  });
  const closeConnection = vi.fn(async () => {});
  const openNodePortal = vi
    .spyOn(service, "openNodePortal")
    .mockImplementation(async (portalRequest) => ({
      connect: async (assertCurrent, touch) => {
        assertCurrent?.();
        await touch?.();
        const socket = net.connect({ host: "127.0.0.1", port: portalRequest.remotePort });
        await once(socket, "connect");
        return socket;
      },
      close: closeConnection,
    }));
  const { context } = createRpc({}, { portalService, broadcast: vi.fn() });
  const projection = await createSessionRowProjection({
    cfg: state.config,
    getConfig: () => state.config,
    modelCatalog: [],
  });
  bindSessionRowProjection(context, () => projection);
  await projection.ensureMaterialized();
  const registry = createGatewayMethodRegistry(createCoreGatewayMethodDescriptors(portalHandlers));
  context.getGatewayMethodRegistry = () => registry;
  const ownerTool = createAvailablePortalTools()[0]!;
  const openFromTool = (selected?: string) =>
    ownerTool.execute("open", {
      action: "open",
      port,
      ...(selected ? { environmentId: selected } : {}),
    });
  const open = async (selected: string, asOwner = owner, retainedOwner = false) => {
    if (asOwner) {
      try {
        return [true, (await openFromTool(selected)).details, undefined] as const;
      } catch (error) {
        return [
          false,
          undefined,
          {
            ...(error instanceof GatewayClientRequestError ? { code: error.code } : {}),
            message: String(error),
          },
        ] as const;
      }
    }
    const rpc = createRpc({ environmentId: selected, port }, {}, "portal.open", context);
    if (retainedOwner) {
      rpc.options.client = createSyntheticPluginRuntimeClient({
        scopes: ["operator.write"],
        operatorRunAuthority: createTestOperatorAuthority({
          profileId: creator.id,
          scopes: ["operator.admin"],
        }),
      });
    }
    await handleGatewayRequest({
      ...rpc.options,
      req: { ...rpc.options.req, params: rpc.options.params },
      methodRegistry: registry,
    });
    return rpc.respond.mock.calls[0];
  };
  const operatorOpen = async (profileId: string, selected = environmentId) => {
    const respond = vi.fn();
    await handleGatewayRequest({
      req: {
        type: "req",
        id: "profile-preview",
        method: "portal.session.open",
        params: { sessionKey: previewIdentity.sessionKey, environmentId: selected, port },
      },
      context,
      client: createOperatorClient({ profileId, scopes: ["operator.write"] }),
      isWebchatConnect: () => false,
      respond,
      methodRegistry: registry,
    });
    return respond.mock.calls[0];
  };
  try {
    await runAsCaller(
      async () => {
        expect((await open("worker:another-conversation"))?.[0]).toBe(false);
        state.config.tools = { deny: ["portal"] };
        expect(await open(environmentId)).toMatchObject([
          false,
          undefined,
          {
            code: "FORBIDDEN",
            message: expect.stringContaining(
              "Ask a Gateway admin to change the session's tool policy",
            ),
          },
        ]);
        state.config.tools = { profile: "messaging", alsoAllow: ["portal"] };
        if (owner) {
          await expect(
            withOperatorToolGatewayAuthority(
              { scopes: ["operator.write"], operatorRoleActor: { kind: "system" } },
              () => openFromTool(),
            ),
          ).rejects.toThrow();
          await openFromTool();
          const host = portalService.list()[0]!;
          expect(await requestText(host.url!)).toMatchObject({ status: 200 });
          await portalService.close(host.id);
        }
        if (sharedHost !== false) {
          expect((await open(environmentId, false))?.[0]).toBe(false);
          expect((await open(environmentId, false, true))?.[0]).toBe(false);
        }
        expect(openNodePortal).not.toHaveBeenCalled();
        const response = await open(environmentId);
        expect(response?.[0], JSON.stringify(response?.[2])).toBe(true);
        expect(portalService.listWorkerPortals(environmentId, ownerEpoch)).toHaveLength(1);
        const opened = portalService.list()[0]!;
        expect(await requestText(opened.publicUrl)).toMatchObject({ status: 401 });
        expect(await requestText(opened.url!)).toMatchObject({
          status: 200,
          body: "attached application",
        });
        const socket = new WebSocket(opened.url!.replace(/^http/, "ws"));
        await once(socket, "open");
        socket.send("preview echo");
        expect((await once(socket, "message"))[0].toString()).toBe("preview echo");
        socket.close();
        await once(socket, "close");
        expect(openNodePortal).toHaveBeenCalledTimes(1);
        expect(closeConnection).not.toHaveBeenCalled();
      },
      { ...previewIdentity, gatewayContextResolver: () => context, assertToolAllowed: () => {} },
    );
    await runAsCaller(async () => expect((await open(environmentId))?.[0]).toBe(false), {
      ...previewIdentity,
      gatewayContextResolver: () => context,
      assertToolAllowed: () => {
        throw new Error("Captured policy denies portal");
      },
    });
    expect(openNodePortal).toHaveBeenCalledTimes(1);
    expect((await operatorOpen(outsider.id))?.[0]).toBe(false);
    expect((await operatorOpen(creator.id, "worker:another-conversation"))?.[0]).toBe(false);
    state.config.tools = { deny: ["portal"] };
    expect((await operatorOpen(creator.id))?.[0]).toBe(false);
    state.config.tools = { profile: "messaging", alsoAllow: ["portal"] };
    const owned = await operatorOpen(creator.id);
    if (sharedHost !== false) {
      expect(owned?.[0]).toBe(false);
      expect(openNodePortal).toHaveBeenCalledTimes(1);
      return;
    }
    expect(owned?.[0], JSON.stringify(owned?.[2])).toBe(true);
    expect(await requestText(owned?.[1].url)).toMatchObject({
      status: 200,
      body: "attached application",
    });
    expect(openNodePortal).toHaveBeenCalledTimes(2);
  } finally {
    await portalService.closeAll();
    projection.dispose();
    for (const socket of websocket.clients) {
      socket.terminate();
    }
    await new Promise<void>((resolve) => {
      websocket.close(() => resolve());
    });
    target.closeAllConnections();
    await new Promise<void>((resolve) => {
      target.close(() => resolve());
    });
  }
});

it.each([
  { presentation: "desktop", deniedBy: "captured" },
  { presentation: "portal", deniedBy: "live" },
  { presentation: "desktop", deniedBy: "missing" },
] as const)(
  "does not reserve or allocate a machine when $presentation presentation lacks $deniedBy screen authority",
  async ({ presentation, deniedBy }) => {
    if (deniedBy === "live") {
      state.config.tools = { deny: ["screen"] };
    }
    const { respond, context, invoke } = createRpc({ presentation });
    await runAsCaller(
      invoke,
      deniedBy === "missing"
        ? {}
        : {
            assertToolAllowed: (tool: string) => {
              expect(tool).toBe("screen");
              if (deniedBy === "captured") {
                throw new Error("Captured policy denies screen");
              }
            },
          },
    );
    expectReply(
      respond,
      { message: expect.stringMatching(/screen|captured tool authority/u) },
      false,
    );
    expect(state.store.list()).toEqual([]);
    expect(provision).not.toHaveBeenCalled();
    expect(context.broadcastToConnIds).not.toHaveBeenCalled();
  },
);

it("cancels its exact fresh reservation if screen policy narrows before presentation", async () => {
  const reserve = state.store.createSessionAttachmentIntent.bind(state.store);
  using reserveSpy = vi.spyOn(state.store, "createSessionAttachmentIntent");
  reserveSpy.mockImplementation(async (...args) => {
    const reserved = await reserve(...args);
    state.config.tools = { deny: ["screen"] };
    return reserved;
  });
  const { respond, context, invoke } = createRpc({ presentation: "portal" });
  await runAsCaller(invoke, { assertToolAllowed: () => {} });
  expectReply(respond, { message: "Conversation policy denies screen" }, false);
  const result = service.getSessionAttachmentStatus(identity.sessionId)!;
  expect(result.attachment.closedAtMs).not.toBeNull();
  expect(result.environment.state).toBe("failed");
  expect(provision).not.toHaveBeenCalled();
  expect(context.broadcastToConnIds).not.toHaveBeenCalled();
});

it("reuses concurrent and changed-key retries without moving the conversation or allowing placement adoption", async () => {
  const [first, retry] = await Promise.all([
    create({ os: "linux", machineClass: "tiny" }),
    create({ idempotencyKey: "retried-tool-call" }),
  ]);
  expect(retry.attachment).toEqual(first.attachment);
  expect(retry.reused).toBe(true);
  const snapshot = state.store.get(first.attachment.environmentId)?.profileSnapshot;
  expect(snapshot).toMatchObject({ os: "linux", machineClass: "tiny" });
  const explicitRetry = await create({ os: "linux", machineClass: "tiny" });
  expect(explicitRetry.attachment.environmentId).toBe(first.attachment.environmentId);
  for (const incompatible of [{ os: "windows" }, { machineClass: "large" }]) {
    await expect(create(incompatible)).rejects.toThrow("already owns a different environment");
  }
  expect(provision).toHaveBeenCalledOnce();
  expect(first.environment).toMatchObject({ state: "ready", attachedSessionIds: [] });
  expect(service.findSessionAttachment(identity)).toMatchObject({
    ...identity,
    environmentId: first.attachment.environmentId,
  });
  await expect(service.attachSession(first.attachment)).rejects.toThrow("cannot be adopted");
});

it("cancels creations registered while Stop is awaiting the inventory", async () => {
  const closingGate = barrier();
  const creationGate = barrier();
  const ready = state.store.ready.bind(state.store);
  const readySpy = vi.spyOn(state.store, "ready");
  for (const gate of [closingGate, creationGate]) {
    readySpy.mockImplementationOnce(async () => {
      await ready();
      await gate.wait();
    });
  }
  const closing = outcome(stop());
  let creation: Promise<unknown> | undefined;
  try {
    await awaitBlocked(closingGate.entered, closing, "Stop ended before inventory readiness");
    creation = outcome(create());
    await awaitBlocked(creationGate.entered, creation, "Creation ended before inventory readiness");
    closingGate.release();
    expect(await closing).toEqual({ value: undefined });
    creationGate.release();
    expect(await creation).toMatchObject({
      error: { message: "Conversation environment was stopped" },
    });
    expect(provision).not.toHaveBeenCalled();
    expect(state.store.list()).toEqual([]);
  } finally {
    closingGate.release();
    creationGate.release();
    await Promise.all([closing, creation]);
  }
});

it.each([
  { phase: "installation", authority: "allowed" },
  { phase: "provider", authority: "screen-revoked" },
] as const)(
  "checks $authority after deferred $phase preparation before allocation without an abort",
  async ({ phase, authority }) => {
    const preparation = barrier();
    const signalOwner = new AbortController();
    const allocate = vi.fn(async () => ({
      leaseId: "lease-authorized",
      ssh: support.SSH_ENDPOINT,
    }));
    if (phase === "installation") {
      state.prepareInstallation = async () => {
        await preparation.wait();
        return support.BUNDLE_ARTIFACT;
      };
    }
    makeService({
      prepareProvision: async () => {
        if (phase === "provider") {
          await preparation.wait();
        }
        return allocate;
      },
    });
    const requester = makeGatewayClient({
      connId: "requesting-preview-ui",
      clientId: GATEWAY_CLIENT_IDS.CONTROL_UI,
      mode: "ui",
      caps: [GATEWAY_CLIENT_CAPS.UI_COMMANDS],
    });
    const { respond, invoke } = createRpc(
      { presentation: "desktop" },
      {
        getClientConnIds: (filter) =>
          new Set(!filter || filter(requester) ? [requester.connId!] : []),
      },
    );
    await runAsCaller(
      async () => {
        const creation = invoke();
        await awaitBlocked(
          preparation.entered,
          Promise.resolve(creation),
          "Creation ended before provider preparation",
        );
        expect(allocate).not.toHaveBeenCalled();
        const reserved = service.getSessionAttachmentStatus(identity.sessionId)!;
        const queuedRecovery = service.reconcileOnce(reserved.attachment.environmentId);
        if (authority === "screen-revoked") {
          state.config.tools = { deny: ["screen"] };
        }
        preparation.release();
        await Promise.all([creation, queuedRecovery]);
      },
      {
        receiptAuthority: () => true,
        assertToolAllowed: () => {},
        approvalSignals: [signalOwner.signal],
        gatewayUiCommandTarget: { connId: requester.connId! },
      },
    );
    expect(signalOwner.signal.aborted).toBe(false);
    expect(respond.mock.calls[0]?.[0]).toBe(authority === "allowed");
    expect(allocate).toHaveBeenCalledTimes(authority === "allowed" ? 1 : 0);
    const result = service.getSessionAttachmentStatus(identity.sessionId)!;
    if (authority !== "allowed") {
      expect(result.attachment.closedAtMs).not.toBeNull();
      expect(result.environment.state).toBe("failed");
    }
    await service.reconcileOnce(result.attachment.environmentId);
    expect(allocate).toHaveBeenCalledTimes(authority === "allowed" ? 1 : 0);
  },
);

it("presents the actual reserved machine before allocation and keeps recovery behind required presentation", async () => {
  const reserved = createDeferredCore<string>();
  const presented = createDeferredCore();
  const creation = create({}, async ({ environmentId, reused }) => {
    expect(reused).toBe(false);
    expect(service.get(environmentId)?.state).toBe("requested");
    expect(service.getSessionAttachmentStatus(identity.sessionId)?.attachment.environmentId).toBe(
      environmentId,
    );
    reserved.resolve(environmentId);
    await presented.promise;
  });
  const environmentId = await reserved.promise;
  const recovery = service.reconcileOnce(environmentId);
  await Promise.resolve();
  expect(provision).not.toHaveBeenCalled();
  presented.resolve();
  const [{ attachment }] = await Promise.all([creation, recovery]);
  expect(attachment.environmentId).toBe(environmentId);
  const showExisting = vi.fn(async () => {});
  await create({ idempotencyKey: "show-again" }, showExisting);
  expect(showExisting).toHaveBeenCalledWith({ environmentId, reused: true });
  expect(provision).toHaveBeenCalledOnce();
});

it("preserves the attachment through reopen and rejects the old session incarnation after replacement", async () => {
  const provider = support.createProvider();
  service = support.createService(provider);
  const { attachment } = await create();
  await support.reopenWorkerEnvironmentStore();
  service = support.createService(provider);
  await service.reconcileSessionAttachments();
  expect(service.findSessionAttachment(identity)).toMatchObject({
    ...identity,
    environmentId: attachment.environmentId,
  });
  replaceSession();
  expect(service.findSessionAttachment(identity)).toBeUndefined();
  expect(() => service.assertSessionAttachment(attachment)).toThrow("no longer current");
  await service.reconcileSessionAttachments();
  expect(service.get(attachment.environmentId)?.state).toBe("destroyed");
});

it("retires prepared attachment authority before reset cleanup awaits inventory readiness", async () => {
  const { attachment } = await create();
  const captured = service.captureSessionAttachment(attachment);
  service.start();
  await service.reconcileOnce();
  const resetGate = barrier();
  const ready = state.store.ready.bind(state.store);
  vi.spyOn(state.store, "ready").mockImplementationOnce(async () => {
    await resetGate.wait();
    await ready();
  });
  try {
    replaceSession();
    await resetGate.entered;
    expect(() => captured.assertCurrent()).toThrow("no longer current");
    expect(() => service.captureSessionAttachment(attachment)).toThrow();
  } finally {
    resetGate.release();
    await service.stop();
  }
});

it("keeps concurrent portal connections open while attachment activity commits", async () => {
  const { attachment } = await create();
  await state.store.transition({
    environmentId: attachment.environmentId,
    from: "ready",
    to: "idle",
    patch: { sshEndpoint: null, nodeDeviceId: "portal-node" },
  });
  const captured = service.captureSessionAttachment(attachment);
  const transport = pendingPortalTransport({
    proof: portalNodeProof("portal-node"),
    isProofCurrent: () => true,
  });
  const streamed = fakePortalBroker();
  const invoke = transport.invoke.getMockImplementation()!;
  transport.invoke.mockImplementation((invocation) => {
    streamed.attachNext();
    return invoke(invocation);
  });
  const carrier = createWorkerNodePortalCarrier({ store: state.store });
  carrier.bindRuntime({ transport: transport.transport, streamBroker: streamed.broker });
  const portal = await carrier.open({ ...attachment, remotePort: 4321 });
  let concurrent:
    | Promise<{ value: Awaited<ReturnType<typeof portal.connect>> } | { error: unknown }>
    | undefined;
  const observer = probe.admission(workerAdmission, (admission, grant, admit) => {
    admit(admission, () => {
      if (admission.stage === "commit" && !concurrent) {
        concurrent = outcome(portal.connect(captured.assertCurrent, captured.touch));
      }
      return grant();
    });
  });
  state.nowMs += 1;
  try {
    const first = await portal.connect(captured.assertCurrent, captured.touch);
    expect(concurrent).toBeDefined();
    const second = await concurrent;
    expect(streamed.streams).toHaveLength(2);
    expect(second).toEqual({ value: streamed.streams[1] });
    expect(first.destroyed).toBe(false);
    expect(streamed.streams[1]?.destroyed).toBe(false);
  } finally {
    observer.mockRestore();
    await portal.close();
  }
});

it("warns on failed attachment activity writes while still rejecting retired bindings", async () => {
  const warn = vi.fn<(message: string) => void>();
  makeService({}, { logger: { warn } });
  const { attachment } = await create();
  const captured = service.captureSessionAttachment(attachment);
  const write = vi
    .spyOn(state.store, "touchSessionAttachment")
    .mockRejectedValueOnce(new Error("activity storage unavailable"));
  try {
    await expect(captured.touch()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("activity storage unavailable"));
    await stop();
    await expect(captured.touch()).rejects.toThrow("no longer current");
  } finally {
    write.mockRestore();
  }
});

it("closes authorization before waiting for provider teardown and requires a fresh key for a replacement", async () => {
  const stopped = createDeferredCore();
  const destroy = vi.fn(async () => await stopped.promise);
  let allocations = 0;
  makeService({
    destroy,
    provision: async () => ({ leaseId: `lease-${++allocations}`, ssh: support.SSH_ENDPOINT }),
  });
  const { attachment } = await create();
  const teardown = stop();
  expect(service.findSessionAttachment(identity)).toBeUndefined();
  expect(() => service.assertSessionAttachment(attachment)).toThrow("no longer current");
  stopped.resolve();
  await teardown;
  expect(service.get(attachment.environmentId)?.state).toBe("destroyed");
  await expect(create()).rejects.toThrow("already stopped");
  const next = await create({ idempotencyKey: "new-box" });
  expect(next.attachment.generation).toBe(attachment.generation + 1);
});

it.each([false, true])(
  "preserves the original failure through cleanup (parked=%s)",
  async (park) => {
    const originalFailure = "worker bootstrap could not finish";
    const firstCleanupFailure = "initial provider cleanup is unavailable";
    vi.mocked(state.bootstrapWorker).mockRejectedValue(new Error(originalFailure));
    const destroy = vi.fn().mockRejectedValue(new Error(firstCleanupFailure));
    const warn = vi.fn<(message: string) => void>();
    makeService({ destroy }, { logger: { warn } });

    await expect(create()).rejects.toThrow(originalFailure);
    await expect(stop()).rejects.toThrow(firstCleanupFailure);
    const environmentId = service.getSessionAttachmentStatus(identity.sessionId)!.environment
      .environmentId;
    const pending = state.store.get(environmentId)!;
    expect(pending).toMatchObject({
      state: "destroying",
      leaseId: "lease-1",
      teardownTerminalState: "failed",
      lastError: originalFailure,
    });
    expect(warn).not.toHaveBeenCalled();
    const secret = `synthetic-cleanup-auth-${"x".repeat(48)}`;
    const currentDiagnosis = "provider stop timed out while confirming release";
    destroy.mockRejectedValue(
      new Error(
        `Current cleanup failed: Authorization: Bearer ${secret}\n${"provider progress ".repeat(200)}\n${currentDiagnosis}`,
      ),
    );
    state.nowMs += 30_000;
    await service.reconcileSessionAttachments();

    expect(warn).toHaveBeenCalledOnce();
    const warning = warn.mock.calls[0]![0];
    const prefix = `Conversation environment cleanup will retry (${environmentId}): `;
    expect.soft(warning).toContain(prefix);
    expect.soft(warning).toContain("Current cleanup failed:");
    expect.soft(warning).toContain(currentDiagnosis);
    expect(warning).not.toContain(secret);
    expect(warning).not.toContain(originalFailure);
    expect(warning.length).toBeLessThanOrEqual(prefix.length + 1_024);
    expect(state.store.get(environmentId)).toMatchObject({
      state: "destroying",
      leaseId: pending.leaseId,
      lastError: originalFailure,
    });

    destroy.mockResolvedValue(undefined);
    if (park) {
      state.nowMs += 3_600_000;
      await service.reconcileSessionAttachments();
      await support.reopenWorkerEnvironmentStore();
      makeService({ destroy }, { logger: { warn } });
      await stop();
    } else {
      state.nowMs += 60_000;
      await service.reconcileSessionAttachments();
    }
    expect(state.store.get(environmentId)).toMatchObject({
      state: "failed",
      leaseId: null,
      lastError: originalFailure,
    });
    expect(warn).toHaveBeenCalledTimes(park ? 2 : 1);
  },
);

it.each(["deadline", "attempts"])(
  "keeps cleanup parked across restarts after %s",
  async (budget) => {
    const failure =
      "Crabbox stop failed with exit code 3: Machine0 authentication is required; run machine0 login";
    const destroy = vi.fn().mockRejectedValue(new Error(failure));
    const warn = vi.fn<(message: string) => void>();
    makeService({ id: "crabbox", destroy }, { logger: { warn } });
    support.getDevelopmentProfile().provider = "crabbox";
    const { attachment } = await create();
    await expect(stop()).rejects.toThrow(failure);
    for (let sweep = 0; sweep < (budget === "deadline" ? 2 : 95); sweep++) {
      state.nowMs += budget === "deadline" ? 3_600_000 : 150_000;
      await service.reconcileOnce();
      await service.reconcileEnvironment(attachment.environmentId);
    }
    expect(destroy).toHaveBeenCalledTimes(budget === "deadline" ? 1 : 10);
    expect(warn).toHaveBeenCalledTimes(budget === "deadline" ? 1 : 9);
    const parked = warn.mock.calls.filter(([message]) => message.includes("cleanup parked"));
    expect(parked).toHaveLength(1);
    expect(parked[0]![0]).toContain(failure);
    expect(parked[0]![0]).toContain("crabbox inspect --provider <backend> --id lease-1 --json");
    expect(service.get(attachment.environmentId)?.error).toBe(parked[0]![0]);
    await runAsCaller(async () => {
      const { respond, invoke } = createRpc({}, {}, "environments.session.status");
      await invoke();
      expectReply(respond, {
        closed: true,
        environment: { status: "error", worker: { state: "destroying", error: parked[0]![0] } },
      });
    });
    destroy.mockClear();
    warn.mockClear();
    for (let sweep = 0; sweep < 3; sweep += 1) {
      await support.reopenWorkerEnvironmentStore();
      makeService({ id: "crabbox", destroy }, { logger: { warn } });
      await service.reconcileSessionAttachments();
      state.nowMs += 300_000;
    }
    expect(destroy).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(service.get(attachment.environmentId)).toMatchObject({
      state: "destroying",
      leaseId: "lease-1",
      error: expect.stringContaining("cleanup parked"),
    });
    expect(service.get(attachment.environmentId)?.error).toContain(failure);

    destroy.mockResolvedValue(undefined);
    await stop();
    expect(destroy).toHaveBeenCalledOnce();
    expect(service.get(attachment.environmentId)).toMatchObject({ state: "destroyed" });
    expect(service.get(attachment.environmentId)?.error).toBeUndefined();
  },
);

it("keeps an unconfirmed orphaned lease parked across status reads and sweeps", async () => {
  const warn = vi.fn<(message: string) => void>();
  makeService({}, { logger: { warn } });
  const { attachment } = await create();
  const environmentId = attachment.environmentId;
  await state.store.transition({ environmentId, from: "ready", to: "orphaned" });
  await expect(stop()).rejects.toThrow("cleanup is not confirmed (orphaned)");
  state.nowMs += 3_600_000;
  for (let sweep = 0; sweep < 3; sweep += 1) {
    await service.reconcileSessionAttachments();
    expect(service.get(environmentId)).toMatchObject({
      state: "orphaned",
      leaseId: "lease-1",
      error: expect.stringContaining("cleanup parked"),
    });
  }
  expect(warn).toHaveBeenCalledOnce();
});

it("does not allocate after caller revocation and expires only the unchanged idle attachment", async () => {
  await expect(
    service.createSessionAttachment(request, () => {
      throw new Error("run ended");
    }),
  ).rejects.toThrow("run ended");
  expect(provision).not.toHaveBeenCalled();
  expect(state.store.list()).toEqual([]);
  support.getDevelopmentProfile().suspendAfter = "1m";
  const { attachment } = await create();
  state.nowMs += 59_000;
  await service.touchSessionAttachment(attachment);
  state.nowMs += 59_000;
  await service.reconcileSessionAttachments();
  expect(service.findSessionAttachment(identity)).toBeDefined();
  state.nowMs += 1_001;
  await service.reconcileSessionAttachments();
  expect(service.findSessionAttachment(identity)).toBeUndefined();
  expect(service.get(attachment.environmentId)?.state).toBe("destroyed");
});
