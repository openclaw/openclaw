import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  type UiPortalPresentation,
  validateUiCommandParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  createGatewayToolCallerWrapper,
  getGatewayToolCallerIdentity,
  withoutGatewayToolCallerIdentity,
} from "../../agents/tools/gateway-caller-context.js";
import * as gateway from "../../agents/tools/in-process-gateway.js";
import { createScreenTool } from "../../agents/tools/screen-tool.js";
import {
  createPersonalToolParticipant as participant,
  callPersonalToolUiCommand as call,
  withPersonalToolTurn,
} from "../../auto-reply/reply/personal-tool-turn.test-support.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { GatewayBroadcastToConnIdsFn } from "../server-broadcast-types.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { gatewayProfile } from "../server/client-fixtures.test-support.js";
import { expectRpcError } from "./rpc-response.test-support.js";
import type { GatewayClient } from "./types.js";
import { uiCommandHandlers } from "./ui-command.js";

afterEach(() => vi.restoreAllMocks());

function client(
  connId: string,
  id: string = GATEWAY_CLIENT_IDS.CONTROL_UI,
  caps: string[] = [GATEWAY_CLIENT_CAPS.UI_COMMANDS],
  profileId?: string,
): GatewayClient {
  return {
    connId,
    ...(profileId
      ? {
          authenticatedUserProfile: gatewayProfile(profileId),
        }
      : {}),
    connect: {
      client: { id, version: "test", platform: "web", mode: "ui" },
      caps,
    },
  } as GatewayClient;
}

function captureScreenRequests(recipients: GatewayClient[]) {
  const results: Awaited<ReturnType<typeof call>>[] = [];
  vi.spyOn(gateway, "callInProcessGatewayTool").mockImplementation(
    async <T>(_method: string, params: Record<string, unknown>): Promise<T> => {
      await Promise.resolve();
      results.push(await call(params, recipients));
      return { ok: true } as T;
    },
  );
  return results;
}

type CommandResult = Awaited<ReturnType<typeof call>>;

function expectRejected(result: CommandResult, message?: string, code = "INVALID_REQUEST") {
  expectRpcError(result.respond, {
    code,
    ...(message ? { message: expect.stringContaining(message) } : {}),
  });
  expect(result.broadcastToConnIds).not.toHaveBeenCalled();
}

function expectTarget(result: CommandResult, connId: string) {
  expect(result.respond).toHaveBeenCalledWith(true, { ok: true });
  expect(result.broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
    "ui.command",
    { command: { kind: "sidebar", visible: false } },
    new Set([connId]),
  );
}

describe("ui.command gateway method", () => {
  it("rejects invalid params", async () => {
    expectRejected(await call({ command: { kind: "sidebar", visible: "yes" } }, []));
  });

  it("reports when no capable Control UI client is connected", async () => {
    const requester = client("legacy-ui", GATEWAY_CLIENT_IDS.CONTROL_UI, []);
    const result = await call(
      { command: { kind: "sidebar", visible: true } },
      [requester, client("capable-cli", GATEWAY_CLIENT_IDS.CLI)],
      requester,
    );

    expectRejected(result, undefined, "UNAVAILABLE");
  });

  it("requires action-level support for GitHub identity settings", async () => {
    const requester = client("older-ui");
    const unsupported = await call(
      { command: { kind: "agent-github-settings" } },
      [requester],
      requester,
    );
    expectRejected(unsupported, undefined, "UNAVAILABLE");

    const capable = client("current-ui", GATEWAY_CLIENT_IDS.CONTROL_UI, [
      GATEWAY_CLIENT_CAPS.UI_COMMANDS,
      GATEWAY_CLIENT_CAPS.UI_AGENT_GITHUB_SETTINGS,
    ]);
    const supported = await call(
      { command: { kind: "agent-github-settings" } },
      [capable],
      capable,
    );
    expect(supported.respond).toHaveBeenCalledWith(true, { ok: true });
    expect(supported.broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
      "ui.command",
      { command: { kind: "agent-github-settings" } },
      new Set(["current-ui"]),
    );
  });

  it.each([
    GATEWAY_CLIENT_IDS.CONTROL_UI,
    GATEWAY_CLIENT_IDS.MACOS_APP,
    GATEWAY_CLIENT_IDS.LINUX_APP,
    GATEWAY_CLIENT_IDS.IOS_APP,
    GATEWAY_CLIENT_IDS.ANDROID_APP,
  ])("navigates only the capable %s requester, not another user or tab", async (id) => {
    const params = {
      command: { kind: "navigate", sessionKey: "agent:main:other" },
      sessionKey: "agent:main:main",
    };
    const requester = client("alice-tab-one", id, undefined, "alice");
    const result = await call(
      params,
      [
        requester,
        client("alice-tab-two", undefined, undefined, "alice"),
        client("bob-tab", undefined, undefined, "bob"),
        client("legacy-ui", GATEWAY_CLIENT_IDS.CONTROL_UI, []),
        client("cli", GATEWAY_CLIENT_IDS.CLI),
      ],
      requester,
    );

    expect(result.broadcastToConnIds).toHaveBeenCalledWith(
      "ui.command",
      {
        ...params,
        agentId: "main",
        sessionKey: "agent:main:other",
      },
      new Set(["alice-tab-one"]),
    );
    expect(result.respond).toHaveBeenCalledWith(true, { ok: true });
  });

  it("keeps the agent screen tool bound to its requesting browser across async execution", async () => {
    const requester = client("requester");
    const recipients = [requester, client("bystander")];
    const results = captureScreenRequests(recipients);
    const screen = createGatewayToolCallerWrapper("main", {
      agentSessionKey: "agent:main:main",
      gatewayUiCommandTarget: { connId: requester.connId! },
    })(
      createScreenTool({
        agentSessionKey: "agent:main:main",
      }),
    );

    await screen.execute("select", { action: "navigate", sessionKey: "agent:main:selected" });

    expect(results).toHaveLength(1);
    const result = expectDefined(results[0], "screen handler result");
    expect(result.respond).toHaveBeenCalledWith(true, { ok: true });
    expect(result.broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
      "ui.command",
      expect.any(Object),
      new Set(["requester"]),
    );
  });

  async function screenFromAgent(params: {
    cfg: OpenClawConfig;
    agentId: string;
    action: "focus" | "navigate";
    sessionKey: string;
  }) {
    const requester = client("requester");
    const recipients = [requester, client("bystander")];
    const respond = vi.fn();
    const broadcastToConnIds = vi.fn();
    vi.spyOn(gateway, "callInProcessGatewayTool").mockImplementation(
      async <T>(_method: string, request: Record<string, unknown>): Promise<T> => {
        await uiCommandHandlers["ui.command"]!({
          req: { type: "req", id: "screen", method: "ui.command", params: request },
          params: request,
          client: null,
          isWebchatConnect: () => false,
          respond,
          context: {
            ...createContext([], () => params.cfg),
            broadcastToConnIds,
            getClientConnIds: (filter) =>
              new Set(
                recipients
                  .filter((entry) => filter?.(entry) !== false)
                  .flatMap((entry) => (entry.connId ? [entry.connId] : [])),
              ),
          },
        });
        return { ok: true } as T;
      },
    );
    const agentSessionKey = `agent:${params.agentId}:main`;
    const screen = createGatewayToolCallerWrapper(params.agentId, {
      agentSessionKey,
      gatewayUiCommandTarget: { connId: requester.connId! },
    })(createScreenTool({ agentSessionKey, agentId: params.agentId }));
    await screen.execute("select", { action: params.action, sessionKey: params.sessionKey });
    return { respond, broadcastToConnIds };
  }

  it.each([
    { action: "focus", sessionKey: "agent:ops-bot:slack:channel:c1" },
    { action: "navigate", sessionKey: "agent:ops-bot:slack:channel:c1" },
    { action: "navigate", sessionKey: "agent:ops.bot:slack:channel:c1" },
  ] as const)(
    "lets an agent $action to another agent's session $sessionKey in its requesting browser",
    async ({ action, sessionKey }) => {
      const { respond, broadcastToConnIds } = await screenFromAgent({
        cfg: { agents: { ownership: "explicit", entries: { main: {}, "ops-bot": {} } } },
        agentId: "main",
        action,
        sessionKey,
      });

      expect(respond).toHaveBeenCalledWith(true, { ok: true });
      expect(broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
        "ui.command",
        expect.objectContaining({
          command: { kind: action, sessionKey: expect.any(String) },
          agentId: "ops-bot",
        }),
        new Set(["requester"]),
      );
    },
  );

  it.each(["research", "main"])(
    "keeps the fixed global store owner check when %s navigates to a global alias",
    async (agentId) => {
      const result = await screenFromAgent({
        cfg: {
          session: { scope: "global", store: "/fixed/sessions.sqlite" },
          agents: {
            ownership: "explicit",
            defaults: { sessionStore: { agentId: "ops" } },
            entries: { main: {}, ops: {}, research: {} },
          },
        },
        agentId,
        action: "navigate",
        sessionKey: "agent:research:main",
      });

      expectRejected(result, 'agent "research" does not match session key agent "ops"');
    },
  );

  it.each([
    { backendKind: "embedded", hiddenQuestion: false },
    { backendKind: "cli", hiddenQuestion: false },
    { backendKind: "embedded", hiddenQuestion: true },
  ] as const)(
    "routes personal screen requests only to the admitted $backendKind requester (hidden question: $hiddenQuestion)",
    async ({ backendKind, hiddenQuestion }) => {
      const owner = participant("alice", "Alice");
      const steerer = participant("bob", "Bob");
      const recipients = [
        client("alice-tab", undefined, undefined, owner.profileId),
        client("alice-other-tab", undefined, undefined, owner.profileId),
        client("bob-tab", undefined, undefined, steerer.profileId),
      ];
      const results = captureScreenRequests(recipients);
      const screen = createScreenTool();
      const execute = async (user?: string) => {
        await screen.execute("screen", { action: "sidebar_hide", ...(user ? { user } : {}) });
        return expectDefined(results.at(-1), "screen handler result");
      };
      await withPersonalToolTurn({ owner, backendKind, hiddenQuestion }, async (turn) => {
        expectTarget(await execute(), "alice-tab");
        expectTarget(await execute(owner.profileId), "alice-tab");
        expectRejected(await execute(owner.senderId), "Alice (user: alice)");
        expectRejected(await execute(steerer.profileId));

        expect(await turn.steer(owner, { scopes: ["operator.read"] })).toMatchObject({
          status: "rejected",
          reason: hiddenQuestion ? "input_visibility_mismatch" : "tool_authority_mismatch",
        });
        expectTarget(await execute(), "alice-tab");
        expectRejected(await execute(steerer.profileId));
        expect(await turn.steer(owner, { reject: true })).toMatchObject({
          status: "rejected",
          reason: "runtime_rejected",
        });
        expectTarget(await execute(), "alice-tab");

        expect(await turn.steer(steerer)).toMatchObject({
          status: "rejected",
          reason: hiddenQuestion ? "input_visibility_mismatch" : "tool_authority_mismatch",
        });
        expectTarget(await execute(), "alice-tab");
        expectRejected(await execute(steerer.profileId), "Alice (user: alice)");
        expectRejected(await execute("nonparticipant"), "Alice (user: alice)");
        expect(
          await turn.steer({
            ...owner,
            senderId: "alice-reconnected",
            gatewayUiCommandTarget: { connId: "alice-other-tab", profileId: owner.profileId },
          }),
        ).toMatchObject({
          status: "accepted",
        });
        expectTarget(await execute(owner.profileId), "alice-tab");
        await turn.complete();
        expect(turn.releaseCounts.get(owner.profileId)).toBe(1);
        expectRejected(await execute(owner.profileId));
      });
      await withPersonalToolTurn({ owner: steerer, backendKind, hiddenQuestion }, async (turn) => {
        expectTarget(await execute(), "bob-tab");
        expectTarget(await execute(steerer.profileId), "bob-tab");
        expectRejected(await execute(owner.profileId), "Bob (user: bob)");
        expectRejected(await execute(steerer.senderId), "Bob (user: bob)");
        await turn.complete();
        expect(turn.releaseCounts.get(steerer.profileId)).toBe(1);
        expectRejected(await execute(steerer.profileId));
      });
    },
  );

  it("resolves an identity-only request through its exact registered turn participant owner", async () => {
    const owner = participant("alice", "Alice");
    const steerer = participant("bob", "Bob");
    const recipients = [
      client("alice-tab", undefined, undefined, "alice"),
      client("bob-tab", undefined, undefined, "bob"),
    ];
    await withPersonalToolTurn({ owner }, async (turn) => {
      const runtimeClient = client("runtime", GATEWAY_CLIENT_IDS.GATEWAY_CLIENT);
      runtimeClient.internal = {
        syntheticClient: true,
        agentRuntimeIdentity: turn.runtimeIdentity,
      };
      const request = () =>
        withoutGatewayToolCallerIdentity(() => {
          expect(getGatewayToolCallerIdentity()).toBeUndefined();
          return call({ command: { kind: "sidebar", visible: false } }, recipients, runtimeClient);
        });
      const original = await request();
      expect(original.broadcastToConnIds).toHaveBeenCalledWith(
        "ui.command",
        expect.any(Object),
        new Set(["alice-tab"]),
      );
      for (const mismatch of [
        { sessionKey: "agent:main:other" },
        { agentId: "other" },
        {
          operationalRunInstance: {
            ...turn.runtimeIdentity.operationalRunInstance,
            instanceId: "other-instance",
          },
        },
      ]) {
        runtimeClient.internal.agentRuntimeIdentity = { ...turn.runtimeIdentity, ...mismatch };
        const rejected = await request();
        expectRejected(rejected);
      }
      runtimeClient.internal.agentRuntimeIdentity = turn.runtimeIdentity;
      expect(await turn.steer(steerer)).toMatchObject({
        status: "rejected",
        reason: "tool_authority_mismatch",
      });
      const unchanged = await request();
      expect(unchanged.respond).toHaveBeenCalledWith(true, { ok: true });
      expect(unchanged.broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
        "ui.command",
        expect.any(Object),
        new Set(["alice-tab"]),
      );
      await turn.complete();
      const ended = await request();
      expectRejected(ended);
    });
  });

  it.each([
    "missing",
    "disconnected",
    "invalidated",
    "retired",
    "synthetic",
    "backend",
    "different-profile",
  ])("does not redirect a %s requester to another browser", async (state) => {
    const requester = client("requester", undefined, undefined, "alice");
    if (state === "synthetic") {
      requester.internal = { syntheticClient: true };
    }
    if (state === "backend") {
      requester.connect.client.id = GATEWAY_CLIENT_IDS.GATEWAY_CLIENT;
    }
    const recipient = {
      ...requester,
      ...(state === "invalidated" ? { invalidated: true } : {}),
      ...(state === "retired" ? { connectionSignal: AbortSignal.abort() } : {}),
      ...(state === "different-profile"
        ? {
            authenticatedUserProfile: client("requester", undefined, undefined, "bob")
              .authenticatedUserProfile,
          }
        : {}),
    };
    const result = await call(
      { command: { kind: "navigate", sessionKey: "agent:main:selected" } },
      [client("bystander"), ...(state === "disconnected" ? [] : [recipient])],
      state === "missing" ? undefined : requester,
    );

    expectRejected(result, undefined, "UNAVAILABLE");
  });

  it("rejects caller-supplied browser targeting in RPC params", async () => {
    const requester = client("requester");
    const result = await call(
      {
        command: { kind: "sidebar", visible: true },
        gatewayUiCommandTarget: { connId: "bystander" },
      },
      [requester, client("bystander")],
      requester,
    );

    expectRejected(result);
  });
});

describe("portal presentation feedback", () => {
  function fixture(id: string = GATEWAY_CLIENT_IDS.CONTROL_UI) {
    const requester = client("portal-requester", id);
    const connection = new AbortController();
    requester.connectionSignal = connection.signal;
    const respond = vi.fn();
    const dispatch = vi.fn<GatewayBroadcastToConnIdsFn>();
    const context = {
      ...createContext(),
      getClientConnIds: (filter?: (entry: GatewayClient) => boolean) =>
        new Set(filter?.(requester) ? [requester.connId!] : []),
      broadcastToConnIds: dispatch,
    };
    const invoke = (
      method: string,
      params: Record<string, unknown>,
      source = requester,
      reply = respond,
    ) =>
      uiCommandHandlers[method]!({
        req: { type: "req", id: "presentation", method, params },
        params,
        client: source,
        context,
        respond: reply,
        isWebchatConnect: () => false,
      });
    const show = () =>
      invoke("ui.command", {
        command: { kind: "panel", panel: "portal", portalId: "app", open: true },
      });
    const report = (presentation: UiPortalPresentation, source = requester) => {
      const payload = dispatch.mock.calls[0]?.[1];
      if (!validateUiCommandParams(payload)) {
        throw new Error("Expected a valid UI command broadcast");
      }
      const requestId = expectDefined(payload.requestId, "portal presentation request");
      const reply = vi.fn();
      return Promise.resolve(
        invoke("ui.command.result", { requestId, presentation }, source, reply),
      ).then(() => reply);
    };
    return { show, report, respond, connection };
  }

  it.each([
    GATEWAY_CLIENT_IDS.CONTROL_UI,
    GATEWAY_CLIENT_IDS.MACOS_APP,
    GATEWAY_CLIENT_IDS.LINUX_APP,
  ])(
    "returns the requesting %s renderer's block, rejecting another client and portal",
    async (id) => {
      const f = fixture(id);
      const finished = f.show();
      const blocked = {
        portalId: "app",
        status: "blocked",
        reason: "remote-ingress-required",
      } as const;
      expect(await f.report(blocked, client("other-tab"))).toHaveBeenCalledWith(true, {
        ok: false,
      });
      expect(await f.report({ ...blocked, portalId: "other-app" })).toHaveBeenCalledWith(true, {
        ok: false,
      });
      expect(f.respond).not.toHaveBeenCalled();
      await f.report(blocked);
      await finished;
      expect(f.respond).toHaveBeenCalledWith(true, {
        ok: true,
        delivery: "dispatched",
        presentation: blocked,
      });
      expect(await f.report(blocked)).toHaveBeenCalledWith(true, { ok: false });
    },
  );

  it.each(["timeout", "disconnect"] as const)(
    "never reports delivery verified after %s",
    async (end) => {
      vi.useFakeTimers();
      try {
        const f = fixture();
        const finished = f.show();
        if (end === "disconnect") {
          f.connection.abort();
        } else {
          await vi.advanceTimersByTimeAsync(8_000);
        }
        await finished;
        expect(f.respond).toHaveBeenCalledWith(true, {
          ok: true,
          delivery: "dispatched",
          presentation: {
            portalId: "app",
            status: "unverified",
            reason: end === "timeout" ? "client-timeout" : "client-disconnected",
          },
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

it.each([GATEWAY_CLIENT_IDS.IOS_APP, GATEWAY_CLIENT_IDS.ANDROID_APP])(
  "routes only desktop commands to the exact desktop-capable %s connection",
  async (id) => {
    const requester = client("phone", id, [GATEWAY_CLIENT_CAPS.UI_DESKTOP_COMMANDS], "alice");
    const recipients = [
      requester,
      client("other-phone", id, [GATEWAY_CLIENT_CAPS.UI_DESKTOP_COMMANDS], "alice"),
      client("browser"),
    ];
    const params = {
      command: { kind: "panel", panel: "desktop", open: true, environmentId: "node:mac-1" },
      sessionKey: "agent:main:main",
    };
    const result = await call(params, recipients, requester);
    expect(result.respond).toHaveBeenCalledWith(true, { ok: true });
    expect(result.broadcastToConnIds).toHaveBeenCalledExactlyOnceWith(
      "ui.command",
      expect.objectContaining(params),
      new Set(["phone"]),
    );
    expectRejected(
      await call(
        { command: { kind: "panel", panel: "terminal", open: true } },
        recipients,
        requester,
      ),
      undefined,
      "UNAVAILABLE",
    );
    expectRejected(await call(params, recipients.slice(1), requester), undefined, "UNAVAILABLE");
  },
);
