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
import { bindReplyInputLane } from "./reply-source-binding.types.js";

const preparation = vi.hoisted(() => ({
  hold: undefined as (() => Promise<void>) | undefined,
}));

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
  return { cfg, state };
}

function sdkMessage(body = "/usage cost") {
  return finalizeInboundContext({
    Provider: "webchat",
    Surface: "webchat",
    ChatType: "direct",
    SessionKey: "agent:main:dashboard:usage",
    Body: body,
    CommandAuthorized: true,
  });
}

it("settles the session read without releasing input after the aggregate fails", async () => {
  const { cfg } = await setupReply("followup");
  const cache = await import("../../infra/session-cost-usage-cache-runtime.js");
  const session = await import("../../infra/session-cost-usage-reporting.js");
  const failure = new Error("aggregate unavailable");
  const events: string[] = [];
  const read = session.loadSessionCostSummary;
  using sessionRead = vi.spyOn(session, "loadSessionCostSummary");
  using aggregateRead = vi.spyOn(cache, "loadCostUsageSummary");
  sessionRead.mockImplementationOnce((params) =>
    read(params).finally(() => events.push("settled")),
  );
  aggregateRead.mockRejectedValueOnce(failure);
  const turnAdoptionLifecycle = {
    onAdopted: () => {},
    ...bindReplyInputLane(
      () => events.push("release"),
      () => false,
    ),
  };
  await expect(getSdkReply(sdkMessage(), { turnAdoptionLifecycle }, cfg)).rejects.toBe(failure);
  expect(events).toEqual(["settled"]);
});

it.each(["costs", "cost today"])("keeps /usage %s in turn order", async (arg) => {
  const { cfg } = await setupReply("followup");
  const release = vi.fn();
  const turnAdoptionLifecycle = { onAdopted: vi.fn(), ...bindReplyInputLane(release, () => false) };
  const reply = await getSdkReply(sdkMessage(`/usage ${arg}`), { turnAdoptionLifecycle }, cfg);
  expect(Array.isArray(reply) ? reply[0]?.text : reply?.text).toContain("Usage cost");
  expect(release).not.toHaveBeenCalled();
});

it("cancels a direct SDK cost report after input release", async () => {
  const { cfg } = await setupReply("followup");
  const controller = new AbortController();
  const reason = new Error("cost lookup canceled");
  const reply = getSdkReply(
    sdkMessage(),
    {
      abortSignal: controller.signal,
      turnAdoptionLifecycle: {
        onAdopted: () => {},
        ...bindReplyInputLane(
          () => controller.abort(reason),
          () => false,
        ),
      },
    },
    cfg,
  );
  await expect(reply).rejects.toBe(reason);
});

it("returns the direct SDK reply while a cost report is pending", async () => {
  const { cfg } = await setupReply("followup");
  const cost = await prepareReplySourceInput(sdkMessage(), cfg, undefined);
  try {
    releaseReplyInputLane(cost.options);
    expect(cost.input?.phase).toBe("replying");
    const reply = await getSdkReply(sdkMessage("What is next?"), undefined, cfg);
    expect(Array.isArray(reply) ? reply[0] : reply).toMatchObject({
      text: "Synthetic provider result",
    });
  } finally {
    retireUnadoptedReplySource(cost.input);
  }
});

it("preserves a queued successor when interrupt input is canceled during runtime preparation", async () => {
  const { cfg } = await setupReply("interrupt");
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
