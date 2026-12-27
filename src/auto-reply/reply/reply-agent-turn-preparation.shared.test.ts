import { assert, beforeEach, expect, it, vi } from "vitest";
import { prepareCandidateModelProfile } from "../../agents/model-profile-selection.js";
import type { SessionControllerMailboxClaim } from "../../sessions/session-controller.mailbox.js";
import { prepareQueuedOriginDelivery } from "./get-reply-run-queue.js";
import { createPreparationRun as createRun } from "./reply-agent-turn-preparation.test-support.js";
import { createMockReplyOperation, createMockTypingController } from "./test-helpers.js";

const state = vi.hoisted(() => ({
  admit: vi.fn(),
}));

vi.mock("../../sessions/session-controller.mailbox.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-controller.mailbox.js")>()),
  attachSessionControllerInputOperation: vi.fn(),
  bindSessionControllerInputOperation: vi.fn(),
  claimSessionControllerInput: vi.fn(),
  releaseSessionControllerClaim: vi.fn(),
}));
vi.mock("./agent-runner-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runner-utils.js")>()),
  resolveQueuedReplyExecutionConfig: async (config: unknown) => config,
}));
vi.mock("./reply-turn-admission.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./reply-turn-admission.js")>()),
  admitReplyTurn: state.admit,
}));

const { prepareReplyAgentTurn } = await import("./reply-agent-turn-preparation.js");
const { reserveSessionControllerSource, retireSessionControllerInput } =
  await import("../../sessions/session-controller.mailbox.js");

beforeEach(() => {
  vi.clearAllMocks();
  state.admit.mockImplementation(async () => ({
    status: "owned",
    operation: createMockReplyOperation().replyOperation,
  }));
});

type Turn = Parameters<typeof prepareReplyAgentTurn>[0];
type PrepareOptions = Partial<Omit<Turn, "defaults">> & { opts?: Turn["defaults"]["opts"] };
function prepare({ opts, queued = createRun(), ...params }: PrepareOptions = {}) {
  return prepareReplyAgentTurn({
    queued,
    claimSource: async () =>
      ({ abortController: new AbortController() }) as SessionControllerMailboxClaim,
    ...params,
    defaults: {
      typing: createMockTypingController(),
      typingMode: "never",
      defaultModel: "default-model",
      opts,
    },
  });
}

it.each([
  { kind: "visible", mode: "message_tool_only" },
  { kind: "queued_followup", mode: "message_tool_only" },
  { kind: "visible", mode: "automatic" },
] as const)(
  "binds the source send slot only for an admitted explicit-reply turn ($kind/$mode)",
  async ({ kind, mode }) => {
    const queued = createRun();
    queued.run.sourceReplyDeliveryMode = mode;
    const acquireSourceReplySendSlot = vi.fn(async () => () => {});
    const result = await prepare({ kind, queued, opts: { acquireSourceReplySendSlot } });
    assert(result.kind === "admitted", "Expected turn admission");
    expect(result.turn.operation.acquireSourceReplySendSlot).toBe(
      mode === "message_tool_only" ? acquireSourceReplySendSlot : undefined,
    );
    await result.turn.releaseSourceAdmission?.();
    expect(result.turn.operation.acquireSourceReplySendSlot).toBeUndefined();
  },
);

it.each([
  ["matrix", "message_tool_only", true],
  ["matrix", "automatic", false],
  ["discord", "message_tool_only", false],
] as const)(
  "opens a fresh progress group only for the queued source (%s/%s)",
  async (channel, mode, opens) => {
    const progress = {
      acquireSourceReplySendSlot: vi.fn(async () => () => {}),
      render: vi.fn(),
      close: vi.fn(),
      isFinalDelivered: () => false,
    };
    const createQueuedToolProgress = vi.fn(() => progress);
    const queued = createRun({
      originatingChannel: channel,
      originatingTo: "room:!dm:example.org",
      ...prepareQueuedOriginDelivery({ groupedToolProgress: true, createQueuedToolProgress }),
      run: { messageProvider: "matrix", sourceReplyDeliveryMode: mode },
    });
    const result = await prepare({ kind: "queued_followup", queued });
    assert(result.kind === "admitted", "Expected queued turn admission");
    expect(result.turn.queuedToolProgress).toBe(opens ? progress : undefined);
    expect(result.turn.operation.acquireSourceReplySendSlot).toBe(
      opens ? progress.acquireSourceReplySendSlot : undefined,
    );
    await result.turn.releaseSourceAdmission?.();
    expect(progress.close).toHaveBeenCalledTimes(opens ? 1 : 0);
  },
);

it("gives consecutive unbound queued turns distinct execution identities", async () => {
  const opts = { runId: "immediate" };
  const runIds: string[] = [];
  for (let index = 0; index < 2; index++) {
    const result = await prepare({ opts, kind: "queued_followup" });
    assert(result.kind === "admitted", "Expected queued turn admission");
    runIds.push(result.turn.runId);
    expect(result.turn.runId).not.toBe(opts.runId);
  }
  expect(runIds[0]).not.toBe(runIds[1]);
});

it("captures the queued candidate at the admission writer fence", async () => {
  const original = prepareCandidateModelProfile({
    provider: "provider",
    modelId: "model",
    runtime: "openclaw",
  });
  const selected = prepareCandidateModelProfile({
    provider: "provider",
    modelId: "new-model",
    runtime: "openclaw",
  });
  const base = createRun();
  const queued = { ...base, run: { ...base.run, preparedModelProfile: original } };
  state.admit.mockImplementation(async ({ captureRunSelection }) => {
    queued.run.model = "new-model";
    queued.run.preparedModelProfile = selected;
    captureRunSelection();
    return { status: "owned", operation: createMockReplyOperation().replyOperation };
  });
  const result = await prepare({ queued });
  assert(result.kind === "admitted");
  expect(result.turn.queued.run.preparedModelProfile).toBe(selected);
  expect(result.turn.queued.run.model).toBe("new-model");
});

it.each(["visible", "queued_followup"] as const)(
  "preserves an explicit protocol run identity for %s turns",
  async (kind) => {
    const signalRunStart = vi.fn(async () => {});
    const input = reserveSessionControllerSource("run-identity-test", {
      protocolRunId: "protocol-turn",
      policy: { mode: "followup" },
    });
    try {
      const queued = createRun({ controllerInput: input });
      const result = await prepare({ queued, opts: { runId: "immediate" }, kind, signalRunStart });
      expect(result).toMatchObject({ kind: "admitted", turn: { runId: "protocol-turn" } });
      expect(signalRunStart).toHaveBeenCalledOnce();
    } finally {
      retireSessionControllerInput(input);
    }
  },
);

it.each([null, "aborted_by_user", "aborted_for_restart"] as const)(
  "settles rejected admission once without replacing %s",
  async (code) => {
    const { replyOperation: operation, failMock } = createMockReplyOperation();
    const complete = vi.spyOn(operation, "complete");
    Object.assign(operation, { result: code ? { kind: "aborted", code } : null });
    state.admit.mockResolvedValue({ status: "owned", operation });
    const failure = new Error("source adoption failed");
    const settled = vi.fn(async () => {});

    await expect(
      prepare({
        opts: {
          onQueuedFollowupAdmitted: vi.fn().mockRejectedValue(failure),
          onQueuedFollowupSettled: settled,
        },
      }),
    ).rejects.toBe(failure);

    expect(settled).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
    if (code) {
      expect(failMock).not.toHaveBeenCalled();
      expect(operation.result).toEqual({ kind: "aborted", code });
    } else {
      expect(failMock).toHaveBeenCalledExactlyOnceWith("run_failed", failure);
    }
  },
);
