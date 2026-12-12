import { expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { getReplyFromConfig as getSdkReply } from "../../plugin-sdk/reply-runtime.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withFullRuntimeReplyConfig } from "./get-reply-fast-path.js";
import { getReplyFromConfig } from "./get-reply.js";
import { finalizeInboundContext } from "./inbound-context.js";
import {
  prepareReplySourceInput,
  releaseReplyInputLane,
  retireUnadoptedReplySource,
} from "./reply-source-binding.js";

const preparation = vi.hoisted(() => ({
  hold: undefined as (() => Promise<void>) | undefined,
}));

// Delay the real runtime import, retaining the production admission and queue owners.
vi.mock("./get-reply-run-helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./get-reply-run-helpers.js")>();
  return {
    ...actual,
    loadEmbeddedAgentRuntime: async () => {
      await preparation.hold?.();
      return actual.loadEmbeddedAgentRuntime();
    },
  };
});

// Provider execution is external I/O; cancellation must prevent reaching it.
vi.mock("../../agents/embedded-agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/embedded-agent.js")>()),
  runEmbeddedAgent: vi.fn(async () => ({
    payloads: [{ text: "Synthetic provider result" }],
    meta: { durationMs: 1 },
  })),
}));

async function setupReply(mode: "interrupt" | "followup") {
  const state = await createOpenClawTestState({
    label: "cancelled-interrupt",
    env: { OPENCLAW_TEST_FAST: "0" },
  });
  onTestFinished(async () => {
    preparation.hold = undefined;
    await state.cleanup();
    clearRuntimeConfigSnapshot();
    vi.clearAllMocks();
  });
  const cfg = withFullRuntimeReplyConfig({
    agents: {
      defaults: {
        workspace: state.workspaceDir,
        skipBootstrap: true,
        model: { primary: "mock-openai/gpt-4o" },
        models: { "mock-openai/gpt-4o": { agentRuntime: { id: "openclaw" } } },
      },
    },
    plugins: { enabled: false },
    messages: { queue: { mode } },
  });
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  return cfg;
}

it("returns the direct SDK reply while a cost report is pending", async () => {
  const cfg = await setupReply("followup");
  const message = (body: string) =>
    finalizeInboundContext({
      Provider: "webchat",
      Surface: "webchat",
      ChatType: "direct",
      SessionKey: "agent:main:dashboard:pending-cost",
      Body: body,
    });
  const cost = await prepareReplySourceInput(message("/usage cost"), cfg, undefined);
  try {
    releaseReplyInputLane(cost.options);
    expect(cost.input?.phase).toBe("replying");
    const reply = await getSdkReply(message("What is next?"), undefined, cfg);
    expect(Array.isArray(reply) ? reply[0] : reply).toMatchObject({
      text: "Synthetic provider result",
    });
  } finally {
    retireUnadoptedReplySource(cost.input);
  }
});

it("preserves a queued successor when interrupt input is canceled during runtime preparation", async () => {
  const cfg = await setupReply("interrupt");
  const sessionKey = "agent:main:dashboard:cancelled-interrupt";
  const queuedCancellation = new AbortController();
  const admission = {
    sessionKey,
    agentId: "main",
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    abortSignal: queuedCancellation.signal,
  };
  const enteredPreparation = createDeferred();
  const releasePreparation = createDeferred();
  const enteredBlocker = createDeferred();
  const releaseBlocker = createDeferred();
  const controller = new AbortController();
  preparation.hold = async () => {
    enteredPreparation.resolve();
    await releasePreparation.promise;
  };
  const canceledReply = getReplyFromConfig(
    finalizeInboundContext({
      Provider: "webchat",
      Surface: "webchat",
      ChatType: "direct",
      SessionKey: sessionKey,
      Body: "Replace the earlier request",
    }),
    { abortSignal: controller.signal },
    cfg,
  ).catch((error: unknown) => error);

  let blocker: Promise<void> | undefined;
  let successor: Promise<PromiseSettledResult<string>[]> | undefined;
  try {
    await awaitGateBeforeSettlement(
      enteredPreparation.promise,
      canceledReply,
      "Reply ended before reaching runtime preparation",
    );
    controller.abort(new Error("Input canceled by the user"));
    blocker = withSessionTurn(admission, async () => {
      enteredBlocker.resolve();
      await releaseBlocker.promise;
    });
    await enteredBlocker.promise;
    successor = Promise.allSettled([
      withSessionTurn(
        { ...admission, sessionId: "successor-session" },
        async () => "successor completed",
      ),
    ]);

    releasePreparation.resolve();
    await canceledReply;
    releaseBlocker.resolve();
    await blocker;
    expect(await successor).toEqual([{ status: "fulfilled", value: "successor completed" }]);
  } finally {
    releasePreparation.resolve();
    releaseBlocker.resolve();
    queuedCancellation.abort(new Error("test cleanup"));
    await Promise.allSettled([canceledReply, blocker, successor]);
  }
});
