import { beforeEach, expect, it, vi } from "vitest";
import { GatewayProtocolRequestTimeoutError } from "../../../packages/gateway-client/src/protocol-request.js";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import { unwrapGatewayMethodDispatchResponse } from "../../gateway/server-in-process-dispatch.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import type { UpdateRunRecord } from "../../infra/update-run-record.js";
import type { HandleCommandsParams } from "./commands-types.js";
import { handleUpdateCommand } from "./commands-update.js";
import { buildCommandTestParams } from "./commands.test-harness.js";
import { REPLY_OPERATION_RUN_STATE } from "./reply-operation-run-state.js";

const { dispatch, callGatewayTool, readChannelContextGatewayContextResolver, host } = vi.hoisted(
  () => ({
    dispatch: vi.fn(),
    callGatewayTool: vi.fn(),
    readChannelContextGatewayContextResolver: vi.fn(),
    host: { context: {} as GatewayRequestContext | undefined },
  }),
);
vi.mock("../../agents/tools/gateway.js", () => ({ callGatewayTool }));
vi.mock("../../channels/message-access/admission-evidence.js", () => ({
  readChannelContextGatewayContextResolver,
}));
vi.mock("../../gateway/server-plugin-in-process-dispatch.js", () => ({
  dispatchGatewayMethodInProcess: dispatch,
  getInProcessGatewayRequestContext: (resolve?: () => GatewayRequestContext | undefined) =>
    resolve ? resolve() : host.context,
}));
vi.mock("../../globals.js", () => ({ logVerbose: vi.fn() }));

const runId = "6631ecee-adbf-41e8-a0e3-1b88b28b0a59";
function startedHandoff(overrides: Record<string, unknown>) {
  return {
    ok: true,
    runId,
    result: { status: "skipped", reason: "managed-service-handoff-started", steps: [] },
    handoff: { status: "started", command: "openclaw update" },
    ...overrides,
  };
}

let params: HandleCommandsParams;
const run = () => handleUpdateCommand(params, true);
async function expectStopped(text?: string) {
  expect(await run()).toEqual({
    shouldContinue: false,
    ...(text === undefined ? {} : { reply: { text } }),
  });
}
beforeEach(() => {
  params = {
    ...buildCommandTestParams("/update", {}),
    ctx: {},
    command: {
      surface: "telegram",
      channel: "telegram",
      ownerList: [],
      senderIsOwner: true,
      isAuthorizedSender: true,
      senderId: "owner",
      rawBodyNormalized: "/update",
      commandBodyNormalized: "/update",
    },
    sessionKey: "agent:main:telegram:direct:owner:thread:topic",
  };
  dispatch.mockReset();
  callGatewayTool.mockReset();
  readChannelContextGatewayContextResolver.mockReset();
  host.context = {} as GatewayRequestContext;
});

it.each([
  { body: "/update", allowTextCommands: false },
  { body: "/updated", allowTextCommands: true },
])("ignores $body when text commands are $allowTextCommands", async (testCase) => {
  params.command.commandBodyNormalized = testCase.body;

  expect(await handleUpdateCommand(params, testCase.allowTextCommands)).toBeNull();
  expect(dispatch).not.toHaveBeenCalled();
});

it.each([
  ["unauthorized owner", false, true, undefined],
  [
    "non-owner",
    true,
    false,
    "You are not authorized to use this owner-only command. Ask the operator to run `openclaw config set commands.ownerAllowFrom '[\"telegram:123456789\"]'` in a terminal to make this sender a command owner.",
  ],
  ["disabled", true, true, "⚠️ /update is disabled (commands.restart=false)."],
] as const)("rejects %s without dispatching", async (gate, authorized, owner, text) => {
  Object.assign(params.command, { isAuthorizedSender: authorized, senderIsOwner: owner });
  if (!owner) {
    params.ctx.CommandSource = "text";
    params.command.senderId = "123456789";
  }
  if (gate === "disabled") {
    params.cfg.commands = { restart: false };
  }
  await expectStopped(text);
  expect(dispatch).not.toHaveBeenCalled();
});

it.each([
  ["required", { ackDelivered: true }, "delivered"],
  ["result-required", { ackDelivered: true }, "delivered"],
  ["required", { ackQueued: true }, "pending"],
  ["required", { noticeInApp: true }, "pending"],
] as const)(
  "records a %s turn without duplicating Gateway-owned delivery %j",
  async (expectation, ack, outcome) => {
    const runState = { replyCompletion: { expectation, outcome: "missing" as const } };
    params.opts = { [REPLY_OPERATION_RUN_STATE]: runState } as HandleCommandsParams["opts"];
    dispatch.mockResolvedValueOnce(startedHandoff(ack));

    await expectStopped();
    expect(runState.replyCompletion).toEqual({ expectation, outcome });
  },
);

it("hands off an owner update with session routing and only a request watchdog", async () => {
  const order: string[] = [];
  const onAdopted = vi.fn(async () => {
    await Promise.resolve();
    order.push("adopt");
  });
  const channelGateway = {} as GatewayRequestContext;
  readChannelContextGatewayContextResolver.mockReturnValue(() => channelGateway);
  params.opts = {
    turnAdoptionLifecycle: { onAdopted, assertDispatchable: () => void order.push("guard") },
  };
  dispatch.mockImplementationOnce(async () => {
    order.push("update");
    return startedHandoff({ ackDelivered: true });
  });

  await expectStopped();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(
    "update.run",
    {
      sessionKey: params.sessionKey,
      note: "/update",
      requester: { channel: "telegram", senderId: "owner", accountId: undefined },
    },
    {
      timeoutMs: 1_200_000,
      resolveGatewayContext: expect.any(Function),
      forceSyntheticClient: true,
      operatorRoleActor: { kind: "system" },
      syntheticScopes: ["operator.admin"],
      syntheticScopeMode: "minimum",
    },
  );
  expect(onAdopted).toHaveBeenCalledExactlyOnceWith({ beforeDispatch: true });
  expect(order).toEqual(["guard", "adopt", "update"]);
  expect(readChannelContextGatewayContextResolver).toHaveBeenCalledWith(params.ctx);
  expect(dispatch.mock.calls[0]?.[2].resolveGatewayContext()).toBe(channelGateway);
  expect(callGatewayTool).not.toHaveBeenCalled();
});

it("does not update when ingress adoption was lost to another owner", async () => {
  params.opts = {
    turnAdoptionLifecycle: {
      onAdopted: async () => {
        throw new Error("ingress adoption lost: guillotined");
      },
    },
  };

  await expect(run()).rejects.toThrow("ingress adoption lost");
  expect(dispatch).not.toHaveBeenCalled();
  expect(callGatewayTool).not.toHaveBeenCalled();
});

it("persists the webchat command before the Gateway posts its acknowledgement", async () => {
  params.command.channel = "webchat";
  const order: string[] = [];
  const { createUserTurnTranscriptRecorder } =
    await import("../../sessions/user-turn-transcript.js");
  const recorder = createUserTurnTranscriptRecorder({ target: () => undefined });
  vi.spyOn(recorder, "persistApproved").mockImplementation(async () => {
    await Promise.resolve();
    order.push("command");
    return undefined;
  });
  params.opts = { userTurnTranscriptRecorder: recorder };
  dispatch.mockImplementationOnce(async () => {
    order.push("acknowledgement");
    return startedHandoff({ ackDelivered: true });
  });
  await expectStopped();
  expect(order).toEqual(["command", "acknowledgement"]);
});

it("acknowledges an accepted OCM webchat update without waiting for readback", async () => {
  params.command.surface = "webchat";
  params.command.channel = "webchat";
  params.ctx.Provider = "webchat";
  dispatch.mockResolvedValueOnce(
    startedHandoff({
      runId: `ocm:${runId}`,
      result: { status: "skipped", reason: null },
      handoff: { status: "started" },
      message:
        "OCM owns this update. Use the Update status view to follow its progress and result.",
    }),
  );

  await expectStopped("OpenClaw is updating.");
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it.each([true, false])(
  "preserves queued ack custody without a duplicate reply (%s)",
  async (ackQueued) => {
    const acknowledgement = "⬆️ Updating OpenClaw… You'll get a message here when it's done.";
    dispatch.mockResolvedValueOnce(
      startedHandoff({
        ackDelivered: false,
        ackQueued,
        acknowledgement,
        result: { status: "skipped", reason: "managed-service-handoff-started" },
        handoff: { status: "started" },
      }),
    );
    await expectStopped(ackQueued ? undefined : acknowledgement);
  },
);

const handoffUnavailable = "managed-service-handoff-unavailable";
const notStarted = "The update didn’t start automatically.";
const unknownOutcome = "Couldn’t confirm the outcome of the update request.";
const directions = "Check Settings → Updates in the OpenClaw app.";

it.each([
  {
    gateway: {
      publicOrigin: "https://gateway.example.test",
      controlUi: { basePath: "/operator/" },
    },
    command: "openclaw update --channel stable",
    next: " Run `openclaw update --channel stable` in a terminal on the Gateway host to continue.\n\n[Open Updates](https://gateway.example.test/operator/settings/updates)",
  },
  { gateway: {}, command: "openclaw update; arbitrary text", next: " " + directions },
  {
    gateway: { controlUi: { enabled: false } },
    command: "openclaw update",
    next: " Run `openclaw update` in a terminal on the Gateway host to continue.",
  },
])(
  "reports a confirmed handoff refusal with the available next step (%j)",
  async ({ gateway, command, next }) => {
    params.cfg.gateway = gateway;
    dispatch.mockResolvedValueOnce({
      ok: false,
      runId,
      result: { status: "skipped", reason: handoffUnavailable },
      handoff: { status: "unavailable", command, message: "Internal handoff diagnostic." },
    });
    dispatch.mockResolvedValueOnce({
      run: { status: "skipped", reason: handoffUnavailable } satisfies Pick<
        UpdateRunRecord,
        "status" | "reason"
      >,
    });
    await expectStopped(notStarted + next);
    expect(dispatch.mock.calls[1]?.slice(0, 2)).toEqual(["update.runs.get", { runId }]);
  },
);

it.each([
  [
    "external-supervisor-update-required",
    "The update didn’t start. Use the service that manages this Gateway to update OpenClaw and restart the Gateway.",
  ],
  [
    "launcher-node-unavailable",
    "The Gateway launcher's Node.js is missing or can't run OpenClaw. Restart the Gateway with a supported Node.js installation, then retry the update.",
  ],
  [
    "restart-unavailable",
    "The Gateway can’t restart itself. Ask its operator to stop it, run `openclaw update` on the Gateway host, and start it again.",
  ],
  [
    "container-image-install",
    "This Gateway runs in a container. Update its image and redeploy it with the same state and configuration mounts.",
  ],
  [
    "unmanaged-package-install",
    "OpenClaw wasn’t updated. Use the installation’s original install method to update it.",
  ],
  [
    "package-update-requires-cli",
    "The update didn’t start from chat. Run `openclaw update` through this installation’s package-manager launcher on the Gateway host.",
  ],
  [
    "owner_required",
    "Only the OpenClaw owner can start an update from chat. Ask the owner to update OpenClaw.",
  ],
  [
    "restart-disabled",
    "Updates from chat are disabled. Ask the Gateway operator to update OpenClaw.",
  ],
  [
    "update-target-campaign-mismatch",
    "A scheduled update targets a different commit. Ask the Gateway operator to check the update target.",
  ],
  [
    "update-campaign-applying",
    "A scheduled update is already being applied. Wait for that update to finish.",
  ],
  ["new-refusal", "The update didn’t start. Ask the Gateway operator why the request was refused."],
] as const)(
  "explains the confirmed pre-run refusal %s without offering a report",
  async (reason, reply) => {
    params.cfg.gateway = { publicOrigin: "https://gateway.example.test" };
    dispatch.mockResolvedValueOnce({
      ok: false,
      runId: null,
      result: { status: "skipped", reason },
      message: "Internal diagnostic, not conversational copy.",
    });
    await expectStopped(reply);
    expect(dispatch).toHaveBeenCalledTimes(1);
  },
);

const admissionRefusal = (reason: string) => ({
  code: "UNAVAILABLE",
  message: "Internal diagnostic, not conversational copy: " + reason,
  details: { reason },
  retryable: false,
});

it.each([
  [
    "host-owned-install",
    "The update didn’t start. Update OpenClaw through the app or deployment that manages this installation.",
  ],
  [
    "immutable-native-updater-required",
    "The update didn’t start. Ask the installation owner to run `openclaw update` as root on the Gateway host, outside the Gateway service. Without explicitly enabled activation, the command prepares the release but doesn’t switch versions.",
  ],
] as const)(
  "explains the typed pre-run refusal %s without offering a report",
  async (reason, text) => {
    params.cfg.gateway = { publicOrigin: "https://gateway.example.test" };
    dispatch.mockImplementationOnce(async (method: string) =>
      unwrapGatewayMethodDispatchResponse(method, { ok: false, error: admissionRefusal(reason) }),
    );
    await expectStopped(text);
    expect(dispatch.mock.calls.map(([method]) => method)).toEqual(["update.run"]);
    expect(callGatewayTool).not.toHaveBeenCalled();
  },
);

it.each([
  { ...admissionRefusal("host-owned-install"), retryable: true },
  { ...admissionRefusal("host-owned-install"), code: "INVALID_REQUEST" },
  admissionRefusal("unclassified"),
])("keeps an unrelated Gateway error uncertain (%j)", async (error) => {
  dispatch.mockImplementationOnce(async (method: string) =>
    unwrapGatewayMethodDispatchResponse(method, { ok: false, error }),
  );
  await expectStopped(unknownOutcome + " " + directions);
  expect(dispatch.mock.calls.map(([method]) => method)).toEqual(["update.run"]);
});

it("does not treat a locally constructed request error as a Gateway refusal", async () => {
  dispatch.mockRejectedValueOnce(
    new GatewayClientRequestError(admissionRefusal("host-owned-install")),
  );
  await expectStopped(unknownOutcome + " " + directions);
  expect(dispatch.mock.calls.map(([method]) => method)).toEqual(["update.run"]);
});

it("keeps a typed update.run timeout uncertain", async () => {
  dispatch.mockRejectedValueOnce(
    new GatewayProtocolRequestTimeoutError(
      {
        method: "update.run",
        timeoutMs: 100,
        requestSent: true,
      },
      "The sent update.run timed out without a response",
    ),
  );
  await expectStopped(unknownOutcome + " " + directions);
  expect(dispatch.mock.calls.map(([method]) => method)).toEqual(["update.run"]);
});

it("does not treat a typed error on update.runs.get as a pre-run refusal", async () => {
  dispatch.mockResolvedValueOnce({ ok: false, runId, result: { status: "error" } });
  dispatch.mockImplementationOnce(async (method: string) =>
    unwrapGatewayMethodDispatchResponse(method, {
      ok: false,
      error: admissionRefusal("host-owned-install"),
    }),
  );
  await expectStopped(unknownOutcome + " " + directions);
  expect(dispatch.mock.calls.map(([method]) => method)).toEqual(["update.run", "update.runs.get"]);
});

it("does not infer a pre-run refusal from an ambiguous skipped response", async () => {
  dispatch.mockResolvedValueOnce({
    ok: true,
    runId: null,
    result: { status: "skipped", reason: "external-supervisor-update-required" },
  });
  await expectStopped(unknownOutcome + " " + directions);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it.each([
  [
    "webchat",
    { controlUi: { basePath: "/operator/" } },
    "\n\n[Check Settings → Updates in the Control UI](/operator/settings/updates)",
  ],
  ["telegram", {}, " " + directions],
  [
    "telegram",
    { controlUi: { enabled: false } },
    " Ask the Gateway operator to check its update status.",
  ],
] as const)(
  "checks rather than retries after an uncertain %s update (%j)",
  async (channel, gateway, next) => {
    params.command.channel = channel;
    params.cfg.gateway = gateway;
    dispatch.mockRejectedValueOnce(new Error("gateway connection refused"));
    await expectStopped(unknownOutcome + next);
    expect(dispatch).toHaveBeenCalledTimes(1);
  },
);

it("does not suggest a manual update if a request’s run cannot be read back", async () => {
  dispatch.mockResolvedValueOnce({
    ok: false,
    runId,
    result: { status: "skipped", reason: handoffUnavailable },
    handoff: { status: "unavailable", command: "openclaw update" },
  });
  dispatch.mockResolvedValueOnce({ run: null });
  await expectStopped(unknownOutcome + " " + directions);
  expect(dispatch).toHaveBeenCalledTimes(2);
});
