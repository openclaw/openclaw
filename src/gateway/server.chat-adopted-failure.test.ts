import { randomUUID } from "node:crypto";
import path from "node:path";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { upsertAuthProfile } from "../agents/auth-profiles.js";
import { GENERIC_EXTERNAL_RUN_FAILURE_TEXT } from "../agents/failover/user-copy.js";
import {
  mockRouteResolverFactory,
  platformRoute,
  routeResolverFactory,
} from "../agents/model-auth-availability.test-support.js";
import { modelDefinition, providerEntry } from "../agents/model-auth.fixtures.test-support.js";
import { withFullRuntimeReplyConfig } from "../auto-reply/reply/get-reply-fast-path.js";
import * as replyRun from "../auto-reply/reply/get-reply-run.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import { getRuntimeConfig, readConfigFileSnapshot, writeConfigFile } from "../config/config.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { captureSessionControllerSettlement } from "../sessions/session-controller.lifecycle.js";
import { rpcSourceTesting } from "../sessions/session-lifecycle-admission.test-support.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./server-methods/types.js";
import { gatewayConnect } from "./server/client-fixtures.test-support.js";
import {
  connectOk,
  createGatewaySuiteHarness,
  dispatchInboundMessageMock,
  gatewayReplyMock,
  installGatewayTestHooks,
  onceMessage,
  prepareGatewayReplyRuntimeForTest,
  rpcReq,
  testState,
  writeSessionStore,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });
const temporaryDirectories = useSessionStoreTempDirs(afterAll, "openclaw-adopted-failure-");
let gateway: Awaited<ReturnType<typeof createGatewaySuiteHarness>>;

beforeAll(async () => {
  gateway = await createGatewaySuiteHarness();
});
afterAll(async () => {
  await gateway.close();
});
afterEach(() => {
  gatewayReplyMock.mockReset();
  testState.sessionStorePath = undefined;
});

it("reports an adopted pre-model failure as one visible failure over the Gateway WebSocket", async () => {
  testState.sessionStorePath = path.join(temporaryDirectories.make(), "sessions.json");
  await writeSessionStore({
    entries: { main: { sessionId: "adopted-failure-session", updatedAt: Date.now() } },
  });
  const socket = await gateway.openWs();
  const runId = "adopted-before-model-failure";
  const terminalStates: string[] = [];
  socket.on("message", (raw) => {
    const frame = JSON.parse(rawDataToString(raw)) as {
      event?: string;
      payload?: { runId?: string; state?: string };
    };
    const state = frame.payload?.state;
    if (
      frame.event === "chat" &&
      frame.payload?.runId === runId &&
      state &&
      ["error", "final", "aborted"].includes(state)
    ) {
      terminalStates.push(state);
    }
  });
  const originalError = new Error("private synthetic dispatch failure detail");
  gatewayReplyMock.mockImplementationOnce(async (_ctx, options) => {
    await options?.turnAdoptionLifecycle?.onAdopted();
    throw originalError;
  });
  try {
    await connectOk(socket);
    await prepareGatewayReplyRuntimeForTest({ force: true });
    const terminal = onceMessage(
      socket,
      (frame) =>
        frame.type === "event" &&
        frame.event === "chat" &&
        frame.payload?.runId === runId &&
        frame.payload?.state === "error",
    );
    void terminal.catch(() => undefined);
    const request = {
      sessionKey: "main",
      message: "Please answer this message.",
      idempotencyKey: runId,
    };
    const accepted = await rpcReq(socket, "chat.send", request);
    expect(accepted).toMatchObject({ ok: true, payload: { runId, status: "started" } });
    const failed = await terminal;
    expect(failed.payload).toMatchObject({
      state: "error",
      errorMessage: GENERIC_EXTERNAL_RUN_FAILURE_TEXT,
    });
    expect(JSON.stringify(failed)).not.toContain(originalError.message);
    const replay = await rpcReq(socket, "chat.send", request);
    expect(replay).toMatchObject({ ok: false, payload: { runId, status: "error" } });
    expect(gatewayReplyMock).toHaveBeenCalledOnce();
    expect(terminalStates).toEqual(["error"]);
  } finally {
    socket.close();
  }
});

describe("chat.send quoted model profiles", () => {
  const sessionKey = "agent:main:main";
  const sessionId = "quoted-profile-session";
  const siblingKey = "agent:main:sibling";
  const platform = { ...platformRoute, baseUrl: "https://openai.example.test/v1" };
  const priorSelection = {
    providerOverride: "openai",
    modelOverride: "current-model",
    modelOverrideSource: "user" as const,
    modelOverrideRouteResolution: "resolved" as const,
    authProfileOverride: "openai:before",
    authProfileOverrideSource: "user" as const,
  };
  const client: GatewayClient = {
    connId: "quoted-profile-ui",
    connect: gatewayConnect(["operator.read", "operator.write", "operator.admin"]),
  };
  let context: GatewayRequestContext;
  let storePath: string;
  let runPreparedReply: MockInstance<typeof replyRun.runPreparedReply>;
  const settle = () =>
    captureSessionControllerSettlement({ scope: storePath, identities: [sessionKey, sessionId] });
  function addProfile(profileId: string, provider = "openai") {
    upsertAuthProfile({
      agentDir: resolveAgentDir(getRuntimeConfig(), "main"),
      profileId,
      credential: { type: "api_key", provider, key: "synthetic-profile-key" },
    });
  }

  beforeEach(async () => {
    runPreparedReply = vi.spyOn(replyRun, "runPreparedReply");
    const directory = temporaryDirectories.make();
    storePath = path.join(directory, "sessions.json");
    testState.sessionStorePath = storePath;
    testState.agentConfig = {
      workspace: path.join(directory, "workspace"),
      model: { primary: "openai/default-model" },
      models: {
        "openai/default-model": {},
        "openai/current-model": {},
        "openai/test-model": {},
        "openai/alias-model": { alias: "opus" },
        "sample/model name@20260101": {},
      },
    };
    const provider = (baseUrl: string, ids: string[]) =>
      providerEntry(baseUrl, {
        api: platform.api,
        models: ids.map((id) => modelDefinition(id, { reasoning: false })),
      });
    await writeConfigFile({
      ...getRuntimeConfig(),
      models: {
        providers: {
          openai: provider(platform.baseUrl, [
            "default-model",
            "current-model",
            "test-model",
            "alias-model",
          ]),
          sample: provider("https://sample.example.test/v1", ["model name@20260101"]),
        },
      },
    });
    await writeSessionStore({
      entries: {
        main: { sessionId, updatedAt: Date.now(), ...priorSelection },
        [siblingKey]: {
          sessionId: "sibling-profile-session",
          updatedAt: Date.now(),
          ...priorSelection,
        },
      },
    });
    addProfile("openai:before");
    await prepareGatewayReplyRuntimeForTest({ force: true });
    context = createDirectChatContext({ getRuntimeConfig });
    gatewayReplyMock.mockImplementation((ctx, options, config) =>
      getReplyFromConfig(ctx, options, withFullRuntimeReplyConfig(config ?? getRuntimeConfig())),
    );
    dispatchInboundMessageMock.mockReset();
    runPreparedReply.mockResolvedValue({ text: "Model received the message." });
  });

  afterEach(async () => {
    await settle();
    testState.agentConfig = undefined;
    runPreparedReply.mockRestore();
  });

  async function sendChat(message: string) {
    const configBefore = await readConfigFileSnapshot();
    const respond = vi.fn<RespondFn>();
    const requestId = randomUUID();
    await handleGatewayRequest({
      req: {
        type: "req",
        id: requestId,
        method: "chat.send",
        params: { sessionKey, message, idempotencyKey: requestId },
      },
      context,
      client,
      respond,
      isWebchatConnect: () => true,
    });
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(respond.mock.calls[0]?.[1]).toMatchObject({ status: "started" });
    await settle();
    expect(context.logGateway.error).not.toHaveBeenCalled();
    expect(rpcSourceTesting.size).toBe(0);
    expect(loadSessionEntry({ sessionKey: siblingKey, storePath })).toMatchObject(priorSelection);
    expect(getRuntimeConfig().agents?.defaults?.model).toEqual({ primary: "openai/default-model" });
    expect((await readConfigFileSnapshot()).raw).toBe(configBefore.raw);
  }

  it.each([
    [
      String.raw`/model openai/test-model@"openai:Work \"account\"\\primary" -s`,
      'openai:Work "account"\\primary',
      "openai",
      "test-model",
    ],
    [
      '/model "sample/model name@20260101"@"sample:team/work" -s',
      "sample:team/work",
      "sample",
      "model name@20260101",
    ],
  ])(
    "persists the exact model and profile only in this session: %s",
    async (command, profile, provider, model) => {
      addProfile(profile, provider);
      if (provider === "openai") {
        mockRouteResolverFactory(routeResolverFactory({ kind: "routes", routes: [platform] }));
      }
      await sendChat(command);
      expect(loadSessionEntry({ sessionKey, storePath })).toMatchObject({
        sessionId,
        providerOverride: provider,
        modelOverride: model,
        authProfileOverride: profile,
        authProfileOverrideSource: "user",
      });
      expect(runPreparedReply).not.toHaveBeenCalled();
    },
  );

  it.each([
    String.raw`openai/test@"work\N"`,
    'openai/test@"unfinished',
    String.raw`"sample/model\N"@"work"`,
    String.raw`"sample/model\q"@"work"`,
  ])(
    "rejects malformed accounts without running the task or selecting a trailing alias: %s",
    async (reference) => {
      await sendChat(`/model ${reference} -s /opus -g summarize this`);
      const reply = await gatewayReplyMock.mock.results.at(-1)?.value;
      expect(reply).toMatchObject({
        isError: true,
        text: expect.stringContaining("complete account ID"),
      });
      expect(runPreparedReply).not.toHaveBeenCalled();
      expect(loadSessionEntry({ sessionKey, storePath })).toMatchObject(priorSelection);
    },
  );

  it("preserves an unrecognized quoted model without selecting its trailing alias", async () => {
    const command = String.raw`/model "sample/model\q" -s /opus -g`;
    await sendChat(command);
    expect(runPreparedReply).toHaveBeenCalledOnce();
    expect(runPreparedReply.mock.calls[0]?.[0]).toMatchObject({
      provider: "openai",
      model: "current-model",
      sessionCtx: { agentText: command, BodyForAgent: command },
      directives: { hasModelDirective: false, cleaned: command },
    });
    const directives = runPreparedReply.mock.calls[0]?.[0].directives;
    expect(directives?.rawModelDirective).toBeUndefined();
    expect(directives?.rawModelProfile).toBeUndefined();
    expect(directives?.modelScope).toBeUndefined();
    expect(loadSessionEntry({ sessionKey, storePath })).toMatchObject(priorSelection);
  });
});
