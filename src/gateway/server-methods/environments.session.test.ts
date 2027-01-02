import { createHash } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  computeSandboxBrowserRuntimeHash,
  SANDBOX_BROWSER_AGENT_WORKSPACE_LABEL,
} from "../../agents/sandbox/browser-config-hash.js";
import {
  resolveSandboxBrowserDockerCreateConfig,
  resolveSandboxConfigForAgent,
} from "../../agents/sandbox/config.js";
import * as containerEngine from "../../agents/sandbox/container-engine.js";
import * as dockerMountSource from "../../agents/sandbox/docker-mount-source.js";
import * as mountPlan from "../../agents/sandbox/mount-plan.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../../agents/sandbox/shared.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import {
  createPersonalToolParticipant as participant,
  withPersonalToolTurn,
} from "../../auto-reply/reply/personal-tool-turn.test-support.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  ensureSessionEntrySync,
  replaceSessionEntrySync,
  resetSessionEntryLifecycle,
} from "../../config/sessions/session-accessor.js";
import { closeOpenClawAgentDatabases } from "../../state/openclaw-agent-db-lifecycle.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { expectUnauthorizedUpgrade } from "../desktop/desktop.test-support.js";
import { startObserveGateway } from "../desktop/observe.test-support.js";
import { createDesktopSessionRegistry } from "../desktop/session-registry.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { createOperatorClient } from "../server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import * as support from "../worker-environments/service.test-support.js";
import { environmentsSessionHandlers } from "./environments.session.js";
import { invokeEnvironment, workerRecord, workerService } from "./environments.test-support.js";

const owner = participant("alice", "Alice");
const steerer = participant("bob", "Bob");
const identity = {
  agentId: "main",
  sessionKey: "agent:main:personal-tools",
  sessionId: "personal-tools",
};

support.setupWorkerEnvironmentServiceSuite();
beforeEach(() => {
  ensureSessionEntrySync(
    {
      ...identity,
      storePath: resolveSessionStorePathCore(undefined, { agentId: identity.agentId }),
    },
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
  vi.stubEnv("DOCKER_CONTEXT", undefined);
  vi.stubEnv("DOCKER_HOST", undefined);
  const config = support.testState.config;
  const workspace = path.resolve("sandbox-observer-fixture");
  const skillLibrarySelections = [
    { skillId: "sample-skill", revision: "a".repeat(64), name: "sample", ownerProfileId: null },
  ];
  const sessionStore = {
    ...identity,
    storePath: resolveSessionStorePathCore(undefined, { agentId: identity.agentId }),
  };
  const storedEntry = {
    sessionId: identity.sessionId,
    updatedAt: 1,
    spawnedBy: "agent:main:parent",
    spawnedWorkspaceDir: workspace,
    spawnedCwd: path.join(workspace, "nested"),
    skillLibrarySelections,
  };
  replaceSessionEntrySync(sessionStore, storedEntry);
  config.agents = {
    ...config.agents,
    defaults: {
      ...config.agents?.defaults,
      sandbox: {
        mode: "all",
        scope: "session",
        browser: { enabled: true },
        docker: { user: "1000:1000" },
      },
    },
  };
  config.tools = { sandbox: { tools: { allow: ["browser"] } } };
  const cfg = {
    ...resolveSandboxConfigForAgent(config, identity.agentId),
    scope: "agent" as const,
  };
  const skillsHash = createHash("sha256")
    .update(JSON.stringify(skillLibrarySelections))
    .digest("hex");
  const layout = resolveSandboxWorkspaceLayoutPaths({
    cfg,
    rawSessionKey: identity.sessionKey,
    agentId: identity.agentId,
    workspaceDir: workspace,
    isolationSubject: {
      kind: "session",
      sessionKey: `${identity.sessionKey}:skills:${skillsHash}`,
    },
  });
  const docker = resolveSandboxBrowserDockerCreateConfig({
    docker: cfg.docker,
    browser: cfg.browser,
  });
  const configHash = computeSandboxBrowserRuntimeHash({
    ...layout,
    cfg,
    docker,
    managedMounts: [`${layout.workspaceDir}:${docker.workdir}:z`],
  });
  const listen = async () => {
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP listener address");
    }
    return { server, port: String(address.port) };
  };
  const viewer = await listen();
  const closed = await listen();
  await new Promise<void>((resolve) => {
    closed.server.close(() => resolve());
  });
  const id = "a".repeat(64);
  const inspect = {
    Id: id,
    State: { Running: true, Paused: false },
    Labels: {
      "openclaw.sessionKey": layout.scopeKey,
      "openclaw.sandboxBrowser": "1",
      "openclaw.configHash": configHash,
    } as Record<string, string>,
    Mounts: [{ Type: "bind", Source: layout.workspaceDir, Destination: docker.workdir, RW: true }],
    Tmpfs: {},
    Env: ["OPENCLAW_BROWSER_NOVNC_PASSWORD=example1"],
    Ports: { [`${cfg.browser.noVncPort}/tcp`]: [{ HostIp: "127.0.0.1", HostPort: viewer.port }] },
  };
  const namespace = vi
    .spyOn(dockerMountSource, "resolveDockerSourceNamespace")
    .mockResolvedValue(undefined);
  const execute = vi
    .spyOn(containerEngine, "execContainer")
    .mockImplementation(async (_engine, args) => {
      if (args[0] === "context") {
        return {
          code: 0,
          stdout: JSON.stringify({ Host: "unix:///var/run/docker.sock" }),
          stderr: "",
        };
      }
      if (args[0] === "inspect" && args[2]?.includes('"Id"')) {
        return { code: 0, stdout: JSON.stringify(inspect), stderr: "" };
      }
      throw new Error(`Unexpected Docker operation: ${JSON.stringify(args)}`);
    });
  const desktopSessionRegistry = createDesktopSessionRegistry();
  const environment = workerRecord({ state: "attached" });
  let attached = true;
  let closedAtMs: number | null = 2;
  const service = workerService({
    getSessionAttachmentStatus: () =>
      attached
        ? {
            attachment: {
              ...identity,
              environmentId: environment.environmentId,
              ownerEpoch: 1,
              generation: 1,
              createdAtMs: 1,
              lastUsedAtMs: 1,
              closedAtMs,
            },
            environment,
          }
        : undefined,
  });
  let runtimeConfig = config;
  const context = createDirectChatContext({
    getRuntimeConfig: () => runtimeConfig,
    desktopSessionRegistry,
    workerEnvironmentService: { ...service, startTunnel: vi.fn(), stopTunnel: vi.fn() },
  });
  const client = createOperatorClient({ profileId: owner.profileId, scopes: ["operator.admin"] });
  const cleanup: Array<() => Promise<void>> = [];
  const statusRequest = { sessionKey: identity.sessionKey, includeSandboxBrowser: true };
  const status = (operator = client, isCurrent?: () => boolean) =>
    invokeEnvironment("environments.session.status", statusRequest, context, operator, isCurrent);
  const expectWorkerStatusWithoutSandbox = async (operator = client) => {
    const [ok, body] = await status(operator);
    expect(ok).toBe(true);
    expect(body).toMatchObject({ closed: closedAtMs !== null });
    expect(body).not.toHaveProperty("sandboxBrowser");
  };
  try {
    expect(await status()).toMatchObject([
      true,
      {
        closed: true,
        sandboxBrowser: {
          sessionId: identity.sessionId,
          environment: { id: `sandbox:${identity.sessionKey}`, desktop: true },
        },
      },
    ]);
    const [binding] = inspect.Ports[`${cfg.browser.noVncPort}/tcp`]!;
    binding!.HostPort = closed.port;
    const [unreachable, , unreachableError] = await invokeEnvironment(
      "desktop.observe",
      { source: { kind: "sandbox", sessionKey: identity.sessionKey } },
      context,
      client,
    );
    expect(unreachable).toBe(false);
    expect(unreachableError.message).toMatch(/viewer did not answer/);
    binding!.HostPort = viewer.port;
    expect(namespace).toHaveBeenLastCalledWith(containerEngine.DOCKER_SANDBOX_ENGINE);
    closedAtMs = null;
    execute.mockClear();
    for (const [state, desktopAvailable] of [
      ["attached", true],
      ["attached", false],
      ["provisioning", false],
      ["failed", false],
    ] as const) {
      Object.assign(environment, { state, desktopAvailable });
      await expectWorkerStatusWithoutSandbox();
      expect(execute).not.toHaveBeenCalled();
    }
    Object.assign(environment, { state: "attached" });
    closedAtMs = 2;
    const nonAdmin = createOperatorClient({
      profileId: owner.profileId,
      scopes: ["operator.read"],
    });
    await expectWorkerStatusWithoutSandbox(nonAdmin);
    expect(execute).not.toHaveBeenCalled();

    const expectObserveRefused = async (reason: string) => {
      const [observed, , refused] = await invokeEnvironment(
        "desktop.observe",
        { source: { kind: "sandbox", sessionKey: identity.sessionKey } },
        context,
        client,
      );
      expect(observed).toBe(false);
      expect(refused.message).toContain(reason);
      expect(refused.message).not.toContain("example");
    };
    const expectOffered = async () =>
      expect(await status()).toMatchObject([
        true,
        { sandboxBrowser: { environment: { id: `sandbox:${identity.sessionKey}` } } },
      ]);
    for (const [configured, expected] of [
      [undefined, 5_000],
      [0, 5_000],
      [1_500, 1_500],
      [45_000, 45_000],
    ]) {
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "sandbox.browser-lookup": configured }));
      const deadline = new AbortController().signal;
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline);
      execute.mockClear();
      await expectOffered();
      expect(timeout.mock.calls[0]).toEqual([expected]);
      for (const operation of ["context", "inspect"]) {
        expect(execute).toHaveBeenCalledWith(
          expect.anything(),
          expect.arrayContaining([operation]),
          expect.objectContaining({ signal: deadline }),
        );
      }
      timeout.mockRestore();
    }
    vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
    const expectReason = async (reason: string) => {
      await expectOffered();
      expect(context.logGateway.warn).not.toHaveBeenCalled();
      await expectObserveRefused(reason);
      vi.mocked(context.logGateway.warn).mockClear();
    };
    const removal = `docker --host 'unix:///var/run/docker.sock' rm --force ${id}`;
    const bindings = inspect.Ports[`${cfg.browser.noVncPort}/tcp`]!;
    bindings.push({ HostIp: "0.0.0.0", HostPort: viewer.port });
    await expectReason(removal);
    bindings.pop();
    inspect.Ports = {};
    await expectReason(removal);
    inspect.Ports = { [`${cfg.browser.noVncPort}/tcp`]: bindings };
    inspect.Labels["openclaw.configHash"] = "stale";
    await expectReason("Leave every agent that shares this browser idle");
    inspect.Labels["openclaw.configHash"] = configHash;
    const [mount] = inspect.Mounts.splice(0);
    await expectReason(removal);
    if (mount) {
      inspect.Mounts.push(mount);
    }
    const inspectDocker = execute.getMockImplementation()!;
    let dockerFailure = "";
    execute.mockImplementation(async (engine, args, options) =>
      args[0] === "inspect"
        ? { code: 1, stdout: "", stderr: dockerFailure }
        : inspectDocker(engine, args, options),
    );
    for (const [failure, reason] of [
      ["Cannot connect to the Docker daemon at unix:///example.sock", "not running"],
      [
        "permission denied while trying to connect to the Docker daemon socket at unix:///example.sock",
        "Docker refused access",
      ],
      ["authorization denied by plugin example-policy", "Docker's authorization policy refused"],
      ["example daemon failure", "The cause is in the Gateway log"],
    ] as const) {
      dockerFailure = failure;
      expect(await status()).toMatchObject([
        true,
        { sandboxBrowser: { unavailableReason: expect.stringContaining(reason) } },
      ]);
      expect(context.logGateway.warn).toHaveBeenLastCalledWith(expect.stringContaining(failure));
      await expectObserveRefused(reason);
      expect(context.logGateway.warn).toHaveBeenLastCalledWith(expect.stringContaining(failure));
    }
    execute.mockRejectedValueOnce(new Error("docker inspect timed out"));
    await expectOffered();
    expect(context.logGateway.warn).toHaveBeenCalledWith(
      expect.stringContaining("docker inspect timed out"),
    );
    attached = false;
    execute.mockRejectedValueOnce(new Error("docker inspect timed out"));
    await expectOffered();
    for (const attachedBefore of [false, true]) {
      attached = attachedBefore;
      closedAtMs = 2;
      execute.mockImplementation(async (engine, args, options) => {
        attached = true;
        closedAtMs = null;
        return inspectDocker(engine, args, options);
      });
      await expectWorkerStatusWithoutSandbox();
      expect(closedAtMs).toBeNull();
    }
    closedAtMs = 2;
    execute.mockImplementation(inspectDocker);
    const prepareMounts = vi.spyOn(mountPlan, "prepareSandboxMountPlan");
    for (const [code, reason] of [
      ["ENOENT", "is missing on the Gateway"],
      ["EACCES", "has no permission to read a folder"],
      ["EIO", "The cause is in the Gateway log"],
    ] as const) {
      const failure = Object.assign(new Error(`${code}: example path`), { code });
      prepareMounts.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
      await expectOffered();
      expect(context.logGateway.warn).toHaveBeenLastCalledWith(expect.stringContaining(code));
      vi.mocked(context.logGateway.warn).mockClear();
      await expectObserveRefused(reason);
      expect(context.logGateway.warn).toHaveBeenLastCalledWith(expect.stringContaining(code));
    }
    await withEnvAsync(
      { DOCKER_CONTEXT: undefined, DOCKER_HOST: "ssh://docker.example.test" },
      async () => {
        await expectOffered();
        await expectObserveRefused("local Unix socket");
        inspect.State.Running = false;
        await expectWorkerStatusWithoutSandbox();
        inspect.State.Running = true;
        for (const failure of ["error during connect: example", "context deadline exceeded"]) {
          const refused = new Error(failure);
          execute.mockRejectedValueOnce(refused).mockRejectedValueOnce(refused);
          vi.mocked(context.logGateway.warn).mockClear();
          await expectWorkerStatusWithoutSandbox();
          expect(context.logGateway.warn).toHaveBeenLastCalledWith(
            expect.stringContaining(failure),
          );
          await expectObserveRefused("sandbox browser");
        }
      },
    );
    inspect.State.Paused = true;
    await expectOffered();
    await expectObserveRefused("is paused");
    for (const label of ["openclaw.sandboxBrowser", "openclaw.sessionKey"]) {
      const own = inspect.Labels[label]!;
      inspect.Labels[label] = "example";
      for (const paused of [true, false]) {
        inspect.State.Paused = paused;
        await expectWorkerStatusWithoutSandbox();
        await expectObserveRefused("No sandbox browser runs for this session");
      }
      inspect.Labels[label] = own;
    }
    let current = true;
    execute.mockImplementation(async (engine, args, options) => {
      if (args[0] === "inspect") {
        current = false;
      }
      return inspectDocker(engine, args, options);
    });
    expect(await status(client, () => current)).toMatchObject([
      false,
      undefined,
      { message: "Conversation environment access expired. Reconnect and retry." },
    ]);
    execute.mockImplementation(inspectDocker);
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
    const observerUrl = await startObserveGateway(cleanup, desktopSessionRegistry);
    const issueTicket = async (control: boolean) => {
      const [issued, ticket] = await invokeEnvironment(
        "desktop.observe",
        { source: { kind: "sandbox", sessionKey: identity.sessionKey }, control },
        context,
        client,
      );
      expect(issued).toBe(true);
      return observerUrl + ticket.wsPath;
    };
    const denied = structuredClone(config);
    denied.tools = { sandbox: { tools: { deny: ["browser"] } } };
    const disabledBrowser = structuredClone(config);
    disabledBrowser.agents!.defaults!.sandbox!.browser!.enabled = false;
    const headless = structuredClone(config);
    headless.agents!.defaults!.sandbox!.browser!.headless = true;
    const unsandboxed = structuredClone(config);
    unsandboxed.agents!.defaults!.sandbox!.mode = "off";
    execute.mockClear();
    for (const [changed, reason] of [
      [denied, "does not allow the browser tool"],
      [disabledBrowser, "is turned off"],
      [headless, "has no live view"],
      [unsandboxed, "does not run in a sandbox"],
    ] as const) {
      const tickets = [await issueTicket(false), await issueTicket(true)];
      execute.mockClear();
      runtimeConfig = changed;
      for (const ticket of tickets) {
        await expectUnauthorizedUpgrade(ticket, cleanup);
      }
      await expectObserveRefused(reason);
      await expectWorkerStatusWithoutSandbox();
      expect(execute).not.toHaveBeenCalled();
      runtimeConfig = config;
    }
    const otherStore = structuredClone(config);
    otherStore.session = {
      ...config.session,
      store: path.join(path.dirname(sessionStore.storePath), "other", "sessions.json"),
    };
    const otherStorePath = resolveSessionStorePathCore(otherStore.session.store, {
      agentId: identity.agentId,
    });
    for (const sessionId of [identity.sessionId, "other-conversation"]) {
      replaceSessionEntrySync(
        { ...sessionStore, storePath: otherStorePath },
        { ...storedEntry, sessionId },
      );
      const ticket = await issueTicket(false);
      runtimeConfig = otherStore;
      await expectUnauthorizedUpgrade(ticket, cleanup);
      const reopened = new WebSocket(await issueTicket(false));
      await once(reopened, "open");
      reopened.terminate();
      runtimeConfig = config;
    }
    const allowed = new WebSocket(await issueTicket(false));
    await once(allowed, "open");
    allowed.terminate();
    const beforeMove = await issueTicket(false);
    replaceSessionEntrySync(sessionStore, { ...storedEntry, execNode: "example-node" });
    await expectUnauthorizedUpgrade(beforeMove, cleanup);
    await expectObserveRefused("does not work on the Gateway host");
    replaceSessionEntrySync(sessionStore, storedEntry);
    let placementState = "local";
    context.workerSessionPlacementService = {
      prepareSessionPlacement: async () => ({
        prepareRead: async () => {},
        current: () => ({ state: placementState }),
        release: () => {},
      }),
    } as unknown as NonNullable<typeof context.workerSessionPlacementService>;
    const shared = structuredClone(config);
    shared.agents!.defaults!.sandbox!.scope = "shared";
    for (const change of [
      ...[denied, disabledBrowser, headless, unsandboxed, shared].map((changed) => () => {
        runtimeConfig = changed;
      }),
      () => replaceSessionEntrySync(sessionStore, { ...storedEntry, execNode: "example-node" }),
      () => {
        placementState = "remote";
      },
      () => {
        client.invalidated = true;
      },
    ]) {
      for (const control of [false, true]) {
        const ticket = await issueTicket(control);
        let looked = false;
        execute.mockImplementation(async (engine, args, options) => {
          const found = await inspectDocker(engine, args, options);
          if (args[0] === "inspect") {
            looked = true;
            change();
          }
          return found;
        });
        await expectUnauthorizedUpgrade(ticket, cleanup);
        expect(looked).toBe(true);
        execute.mockImplementation(inspectDocker);
        runtimeConfig = config;
        placementState = "local";
        client.invalidated = false;
        replaceSessionEntrySync(sessionStore, storedEntry);
      }
    }
    const busy = await issueTicket(false);
    execute.mockImplementation(async (engine, args, options) => {
      const found = await inspectDocker(engine, args, options);
      runtimeConfig = structuredClone(config);
      runtimeConfig.messages = { responsePrefix: "example" };
      replaceSessionEntrySync(sessionStore, { ...storedEntry, updatedAt: 2, totalTokens: 1 });
      return found;
    });
    const duringTurn = new WebSocket(busy);
    await once(duringTurn, "open");
    duringTurn.terminate();
    execute.mockImplementation(inspectDocker);
    runtimeConfig = config;
    replaceSessionEntrySync(sessionStore, storedEntry);
    delete context.workerSessionPlacementService;
    const beforeStop = await issueTicket(false);
    inspect.State.Running = false;
    await expectUnauthorizedUpgrade(beforeStop, cleanup);
    await expectObserveRefused("No sandbox browser runs for this session");
    inspect.State.Running = true;
    await resetSessionEntryLifecycle({
      agentId: identity.agentId,
      storePath: sessionStore.storePath,
      target: { canonicalKey: identity.sessionKey, storeKeys: [identity.sessionKey] },
      buildNextEntry: () => ({
        sessionId: identity.sessionId,
        lifecycleRevision: "reset",
        updatedAt: 2,
      }),
    });
    await expectUnauthorizedUpgrade(observerUrl + result.wsPath, cleanup);
    const agentWorkspace = path.join(workspace, "this-agent");
    const otherWorkspace = path.join(workspace, "other-agent");
    runtimeConfig = structuredClone(config);
    runtimeConfig.agents!.defaults!.sandbox!.scope = "shared";
    runtimeConfig.agents!.entries = {
      [identity.agentId]: { workspace: agentWorkspace },
      other: { workspace: otherWorkspace },
    };
    const sharedCfg = resolveSandboxConfigForAgent(runtimeConfig, identity.agentId);
    const sharedLayout = resolveSandboxWorkspaceLayoutPaths({
      cfg: sharedCfg,
      rawSessionKey: identity.sessionKey,
      agentId: identity.agentId,
      workspaceDir: agentWorkspace,
    });
    const startedIn = (agentWorkspaceDir: string) =>
      computeSandboxBrowserRuntimeHash({
        ...sharedLayout,
        agentWorkspaceDir,
        cfg: sharedCfg,
        docker,
        managedMounts: [`${sharedLayout.workspaceDir}:${docker.workdir}:z`],
      });
    const formerWorkspace = path.join(workspace, "former-agent");
    inspect.Labels["openclaw.sessionKey"] = sharedLayout.scopeKey;
    inspect.Mounts = [
      { Type: "bind", Source: sharedLayout.workspaceDir, Destination: docker.workdir, RW: true },
    ];
    const expectShown = async () =>
      expect(
        await invokeEnvironment(
          "desktop.observe",
          { source: { kind: "sandbox", sessionKey: identity.sessionKey } },
          context,
          client,
        ),
      ).toMatchObject([true, { control: false }]);
    inspect.Labels["openclaw.configHash"] = startedIn(otherWorkspace);
    await expectShown();
    inspect.Labels["openclaw.configHash"] = startedIn(formerWorkspace);
    await expectObserveRefused("Leave every agent that shares this browser idle");
    inspect.Labels[SANDBOX_BROWSER_AGENT_WORKSPACE_LABEL] = formerWorkspace;
    await expectShown();
    runtimeConfig = config;
    execute.mockClear();

    replaceSessionEntrySync(sessionStore, {
      sessionId: identity.sessionId,
      lifecycleRevision: "reset",
      updatedAt: 3,
      localWorkspaceHandoff: {
        worktreeId: "unfinished-checkout",
        fromSessionId: "predecessor",
        toSessionId: identity.sessionId,
        lifecycleRevision: "reset",
        projectionRevision: 1,
      },
    });
    await expectWorkerStatusWithoutSandbox();
    expect(execute).not.toHaveBeenCalled();
  } finally {
    execute.mockRestore();
    namespace.mockRestore();
    await new Promise<void>((resolve) => {
      viewer.server.close(() => resolve());
    });
    await desktopSessionRegistry.stopAll();
    for (const dispose of cleanup.toReversed()) {
      await dispose();
    }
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
