import type { PluginRuntime } from "openclaw/plugin-sdk/channel-core";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { createChannelInteractiveDispatcher } from "openclaw/plugin-sdk/plugin-runtime";
import type { ChannelInteractionBindingV1 } from "openclaw/plugin-sdk/session-binding-runtime";
import { beforeAll, beforeEach, onTestFinished, vi } from "vitest";
import type { SlackInteractiveHandlerContext } from "../../interactive-dispatch.js";
import type { SlackMessageHandler } from "../message-handler.js";
import { createContext } from "./interactions.test-support.js";

const enqueueSessionEventMock = vi.hoisted(() =>
  vi.fn<PluginRuntime["system"]["enqueueSessionEvent"]>(),
);
const captureSessionEventTargetMock = vi.hoisted(() =>
  vi.fn<PluginRuntime["system"]["captureSessionEventTarget"]>(),
);
const captureChannelInteractionTargetMock = vi.hoisted(() =>
  vi.fn<ChannelInteractionBindingV1["captureChannelInteractionTargetV1"]>(),
);
const canReportRefusal = vi.hoisted(() =>
  vi.fn<ChannelInteractionBindingV1["canReportChannelInteractionRefusalV1"]>(),
);
const ack = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
const respond = vi
  .fn<
    NonNullable<
      Parameters<ReturnType<ReturnType<typeof createContext>["getHandler"]>>[0]["respond"]
    >
  >()
  .mockResolvedValue(undefined);
const readSlackMessagesMock = vi.hoisted(() =>
  vi.fn<typeof import("../../actions.js").readSlackMessages>(),
);
export type DispatchPluginInteractiveHandlerResult = {
  matched: boolean;
  handled: boolean;
  duplicate: boolean;
  result?: unknown;
};
type PluginDispatchParams = Parameters<
  ReturnType<
    typeof createChannelInteractiveDispatcher<
      "slack",
      "interaction",
      SlackInteractiveHandlerContext
    >
  >
>[0];
const dispatchPluginInteractiveHandlerMock = vi.hoisted(() =>
  vi.fn<(arg: PluginDispatchParams) => Promise<DispatchPluginInteractiveHandlerResult>>(),
);
const resolvePluginConversationBindingApprovalMock = vi.hoisted(() =>
  vi.fn<
    typeof import("openclaw/plugin-sdk/conversation-runtime").resolvePluginConversationBindingApproval
  >(),
);
const buildPluginBindingResolvedTextMock = vi.hoisted(() =>
  vi.fn<typeof import("openclaw/plugin-sdk/conversation-runtime").buildPluginBindingResolvedText>(
    () => "Binding updated.",
  ),
);
type ApprovalResolveMockResult = {
  applied: boolean;
  approval: { presentation: { kind: "exec" | "plugin" | "system-agent" } } & (
    | { status: "allowed"; decision: "allow-once" | "allow-always" }
    | { status: "denied"; decision: "deny" }
    | { status: "expired" | "cancelled" }
  );
};
const resolveApprovalOverGatewayMock = vi.hoisted(() =>
  vi.fn<(arg: unknown) => Promise<ApprovalResolveMockResult>>(async (_arg: unknown) => ({
    applied: true,
    approval: { status: "allowed", decision: "allow-once", presentation: { kind: "exec" } },
  })),
);
const resolveQuestionOverGatewayMock = vi.hoisted(() =>
  vi.fn(async (_arg: unknown) => ({
    status: "answered" as const,
    questionId: "target",
    optionValue: "Production",
  })),
);

export let registerSlackInteractionEvents: typeof import("./interactions.js").registerSlackInteractionEvents;

vi.mock("../../test-runtime.test-support.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../test-runtime.test-support.js")>();
  return {
    ...actual,
    installSlackTestRuntime: () =>
      actual.installSlackInteractionTestRuntime(
        {
          system: {
            captureSessionEventTarget: captureSessionEventTargetMock,
            enqueueSessionEvent: enqueueSessionEventMock,
          },
        },
        captureChannelInteractionTargetMock,
        canReportRefusal,
      ),
  };
});

vi.mock("openclaw/plugin-sdk/approval-gateway-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/approval-gateway-runtime")>()),
  resolveApprovalOverGateway: (arg: unknown) => resolveApprovalOverGatewayMock(arg),
}));

vi.mock("../../actions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../actions.js")>()),
  readSlackMessages: readSlackMessagesMock,
}));

vi.mock("openclaw/plugin-sdk/question-gateway-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/question-gateway-runtime")>();
  return {
    ...actual,
    questionGatewayRuntime: {
      ...actual.questionGatewayRuntime,
      resolveOption: (arg: unknown) => resolveQuestionOverGatewayMock(arg),
    },
  };
});

vi.mock("openclaw/plugin-sdk/plugin-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/plugin-runtime")>();
  return {
    ...actual,
    createChannelInteractiveDispatcher: () => dispatchPluginInteractiveHandlerMock,
  };
});

vi.mock("openclaw/plugin-sdk/conversation-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/conversation-runtime")>();

  return {
    ...actual,
    buildPluginBindingResolvedText: buildPluginBindingResolvedTextMock,
    resolvePluginConversationBindingApproval: resolvePluginConversationBindingApprovalMock,
  };
});

beforeAll(async () => {
  ({ registerSlackInteractionEvents } = await import("./interactions.js"));
});

beforeEach(() => {
  ack.mockClear();
  respond.mockClear();
  readSlackMessagesMock.mockReset();
  readSlackMessagesMock.mockResolvedValue({ messages: [], hasMore: false });
  enqueueSessionEventMock.mockReset();
  enqueueSessionEventMock.mockReturnValue({
    id: "slack-interaction",
    cancel: () => false,
    accepted: Promise.resolve({ ok: true }),
    settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: true }),
  });
  const { captureSessionEventTarget } = createPluginRuntimeMock().system;
  captureSessionEventTargetMock.mockReset().mockImplementation(captureSessionEventTarget);
  captureChannelInteractionTargetMock.mockReset().mockImplementation(captureSessionEventTarget);
  canReportRefusal.mockReset().mockReturnValue(true);
  dispatchPluginInteractiveHandlerMock.mockClear();
  resolvePluginConversationBindingApprovalMock.mockClear();
  resolvePluginConversationBindingApprovalMock.mockResolvedValue({ status: "expired" });
  buildPluginBindingResolvedTextMock.mockClear();
  buildPluginBindingResolvedTextMock.mockReturnValue("Binding updated.");
  resolveApprovalOverGatewayMock.mockClear();
  resolveApprovalOverGatewayMock.mockResolvedValue({
    applied: true,
    approval: { status: "allowed", decision: "allow-once", presentation: { kind: "exec" } },
  });
  resolveQuestionOverGatewayMock.mockClear();
  resolveQuestionOverGatewayMock.mockResolvedValue({
    status: "answered",
    questionId: "target",
    optionValue: "Production",
  });
  dispatchPluginInteractiveHandlerMock.mockResolvedValue({
    matched: false,
    handled: false,
    duplicate: false,
  });
});

export async function verifyInteractionSender() {
  const ingress = await import("../ingress.js");
  const authentication = vi
    .spyOn(ingress, "resolveSlackSenderAuthentication")
    .mockReturnValue("verified");
  onTestFinished(() => authentication.mockRestore());
}

export function setupInteractions(
  options?: Parameters<typeof createContext>[0],
  beforeRegister?: () => void,
) {
  const context = createContext(options);
  const handleSlackMessage = vi.fn<SlackMessageHandler>(async () => false);
  beforeRegister?.();
  // SAFETY: createContext supplies the listener registration, policy, routing, and runtime fields exercised by these handlers; unrelated monitor services stay absent.
  registerSlackInteractionEvents({ ctx: context.ctx as never, handleSlackMessage });
  return { ...context, handleSlackMessage };
}

export function getSlackInteractionMocks() {
  return {
    enqueueSessionEventMock,
    captureSessionEventTargetMock,
    captureChannelInteractionTargetMock,
    canReportRefusal,
    ack,
    respond,
    readSlackMessagesMock,
    dispatchPluginInteractiveHandlerMock,
    resolvePluginConversationBindingApprovalMock,
    buildPluginBindingResolvedTextMock,
    resolveApprovalOverGatewayMock,
    resolveQuestionOverGatewayMock,
  };
}
