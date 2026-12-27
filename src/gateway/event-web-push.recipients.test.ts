import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { recordRequesterDelivery } from "../agents/subagents/registry/subagent-delivery-state.js";
import { settleRequesterTurnAfterSessionSpawns } from "../agents/subagents/registry/subagent-registry-requester-yield.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import type { BoundWebPushSubscription } from "../infra/push-web.js";
import { createWebPushNotificationDestination } from "./event-web-push.js";
import { makeSubscription, pairedOperator } from "./event-web-push.recipients.test-support.js";
import { createNotificationDelivery } from "./notification-delivery.js";
import type { NotificationIntent } from "./notification-intent.js";
import { captureNotificationRunFacts } from "./notification-run-facts.js";
import { startPeerApprovalForNotification } from "./session-communication-approval.test-support.js";

const mocks = vi.hoisted(() => ({
  subscriptions: vi.fn(),
  paired: vi.fn(),
  send: vi.fn(),
  publicationFinished: vi.fn(),
  target: null as null | Record<string, unknown>,
}));

// mock-isolation: Select synthetic paired subscriptions, allow the session, capture delivery.
vi.mock("../infra/push-web.js", () => ({
  getWebPushEventBindings: (async (mayNotify) => {
    const subscriptions: readonly BoundWebPushSubscription[] = await mocks.subscriptions();
    if (!subscriptions.some(mayNotify)) {
      return undefined;
    }
    return {
      subscriptions,
      withCurrent: async (prepare, start) => {
        if (prepare) {
          await prepare();
        }
        const result = await start(subscriptions);
        mocks.publicationFinished();
        return result;
      },
    };
  }) satisfies typeof import("../infra/push-web.js").getWebPushEventBindings,
  prepareWebPushNotificationSender: async () => mocks.send,
}));
vi.mock("../infra/device-pairing-worker.js", async (importOriginal) => {
  const { pairingSnapshot } = await import("./event-web-push.recipients.test-support.js");
  return {
    ...(await importOriginal<typeof import("../infra/device-pairing-worker.js")>()),
    withCurrentDevicePairingSnapshot: pairingSnapshot(mocks.paired),
  };
});
vi.mock("./session-sharing-preparation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-sharing-preparation.js")>()),
  prepareSessionMutationFacts: async () => ({
    prepareRead: () => undefined,
    readCurrent: () => ({ target: mocks.target, membership: new Set<string>() }),
    release: () => {},
  }),
}));
vi.mock("../state/user-profile-list.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/user-profile-list.js")>()),
  prepareUserProfileCatalog: async () => ({
    readCurrentIdentity: (profileId: string) => ({
      profileId,
      role: null,
      aliases: new Set([profileId]),
    }),
    release: () => {},
  }),
}));
vi.mock("./session-sharing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-sharing.js")>()),
  canReceiveSessionEvent: () => true,
}));

function browser(
  deviceId: string,
  detailLevel: "identified" | "detailed",
  userProfileId = "member-1",
  sessionScope: "involving-me" | "all" = "all",
): BoundWebPushSubscription {
  return makeSubscription(deviceId, userProfileId, {
    enabled: true,
    label: "",
    detailLevel,
    sessionScope,
    categories: { agentFinished: true, scheduledTaskFailed: true },
  });
}

function setBrowsers(...subscriptions: BoundWebPushSubscription[]) {
  mocks.subscriptions.mockReturnValue(subscriptions);
  mocks.paired.mockReturnValue(
    subscriptions.map(({ deviceId, devicePreferences }) => {
      const scopes = ["operator.read"];
      if (devicePreferences.categories?.agentQuestion) {
        scopes.push("operator.questions");
      }
      return pairedOperator(deviceId, scopes);
    }),
  );
}

async function finish(
  summarize: () => Promise<string | undefined>,
  resident?: Record<string, unknown>,
) {
  createNotificationDelivery(
    [
      createWebPushNotificationDestination(
        () => ({}) as OpenClawConfig,
        undefined,
        () =>
          ({ readCapabilityEntry: () => (resident ? { entry: resident } : undefined) }) as never,
      ),
    ],
    summarize,
  ).handleEvent(
    "chat",
    {
      state: "final",
      runId: "run-1",
      sessionKey: "agent:research:main",
      message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
    },
    {
      agentId: "research",
      sessionKeys: ["agent:research:main"],
      notificationRun: { automation: false },
    },
  );
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalled());
  return mocks.send.mock.calls.map(([call]) => ({
    body: call.payload.body,
    devices: call.subscriptions.map(
      (subscription: BoundWebPushSubscription) => subscription.deviceId,
    ),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.target = null;
  mocks.send.mockResolvedValue([]);
  mocks.publicationFinished.mockReset();
});

it("uses one summary for detailed browsers and the identified copy for others", async () => {
  setBrowsers(
    browser("laptop", "identified"),
    browser("phone", "detailed"),
    browser("tablet", "detailed"),
  );
  const summarize = vi.fn(async () => "Fixed the login redirect. Nothing is needed from you.");

  const sent = await finish(summarize);

  expect(summarize).toHaveBeenCalledTimes(1);
  expect(sent).toEqual(
    expect.arrayContaining([
      { body: "Finished its response.", devices: ["laptop"] },
      {
        body: "Fixed the login redirect. Nothing is needed from you.",
        devices: ["phone", "tablet"],
      },
    ]),
  );
});

it.each([
  { state: "pending", send: true },
  { state: "answered", send: false },
])("only sends the detailed peer approval if it is still pending ($state)", async ({ send }) => {
  const laptop = browser("laptop", "detailed");
  laptop.devicePreferences.categories = { agentQuestion: true };
  setBrowsers(laptop);
  const preparing = createDeferred();
  const summary = createDeferred<string>();
  const published = createDeferred();
  const delivery = createNotificationDelivery(
    [createWebPushNotificationDestination(() => ({}))],
    () => {
      preparing.resolve();
      return summary.promise;
    },
  );
  const { question, answer } = startPeerApprovalForNotification((event, payload, opts) =>
    delivery.handleEvent(event, payload, opts),
  );
  await preparing.promise;
  expect(mocks.send).not.toHaveBeenCalled();
  // Summary starts after the first publication; wait for the retry to reach handoff.
  mocks.publicationFinished.mockImplementationOnce(() => published.resolve());
  if (!send) {
    await answer();
  }
  summary.resolve("Pick a drink.");
  await published.promise;

  expect(mocks.send.mock.calls.map(([params]) => params.payload)).toEqual(
    send ? [expect.objectContaining({ body: "Pick a drink.", url: `ask/${question.id}` })] : [],
  );
});

it("checks pairing again after summary generation and sends only to current browsers", async () => {
  const laptop = browser("laptop", "identified");
  setBrowsers(laptop, browser("phone", "detailed"));
  const summary = createDeferred<string>();
  const summarize = vi.fn(() => summary.promise);
  const delivery = finish(summarize);
  await vi.waitFor(() => expect(summarize).toHaveBeenCalledOnce());
  const paired = mocks.paired();
  mocks.paired.mockReturnValue(
    paired.filter(({ deviceId }: { deviceId: string }) => deviceId !== "phone"),
  );
  summary.resolve("Private conversation summary.");
  expect(await delivery).toEqual([{ body: "Finished its response.", devices: ["laptop"] }]);
});

it("does not summarize without a detailed browser, and falls back when none arrives", async () => {
  setBrowsers(browser("laptop", "identified"));
  const unused = vi.fn(async () => "unused");
  expect(await finish(unused)).toEqual([{ body: "Finished its response.", devices: ["laptop"] }]);
  expect(unused).not.toHaveBeenCalled();

  mocks.send.mockClear();
  setBrowsers(browser("phone", "detailed"));
  expect(await finish(async () => undefined)).toEqual([
    { body: "Finished its response.", devices: ["phone"] },
  ]);
});

it("sends agent finished for sessions involving each person unless they chose all", async () => {
  mocks.target = {
    agentId: "research",
    storePath: "/sessions",
    canonicalKey: "agent:research:main",
    entry: { sessionId: "s1" },
  };
  const mention = { generation: "g", sequence: 1, timestamp: 1 };
  const resident = {
    sessionId: "s1",
    owner: { actor: { type: "human", id: "owner" } },
    participants: [
      { identity: { type: "profile", id: "prompter" } },
      { identity: { type: "profile", id: "hider" } },
    ],
    profileInvolvement: {
      key: "agent:research:main",
      profiles: {
        mentioned: { hidden: false, updatedAt: 1, lastMention: mention },
        hider: { hidden: true, updatedAt: 2 },
      },
    },
  };
  setBrowsers(
    browser("owner", "identified", "owner", "involving-me"),
    browser("prompter", "identified", "prompter", "involving-me"),
    browser("mentioned", "identified", "mentioned", "involving-me"),
    browser("hider", "identified", "hider", "involving-me"),
    browser("bystander", "identified", "bystander", "involving-me"),
    browser("everything", "identified", "everything", "all"),
  );
  const [sent] = await finish(async () => undefined, resident);
  expect(sent?.devices.toSorted()).toEqual(["everything", "mentioned", "owner", "prompter"]);
});

it("escapes display labels but preserves the raw agent filter", async () => {
  const agentId = "agent\n\u202E";
  const subscription = browser("laptop", "identified");
  subscription.devicePreferences.agentIds = [agentId];
  setBrowsers(subscription);
  createNotificationDelivery([
    createWebPushNotificationDestination(() => ({}) as OpenClawConfig),
  ]).handleEvent(
    "cron",
    { action: "finished", status: "error", jobId: "nightly", job: { name: "Nightly" } },
    { agentId },
  );
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalled());
  expect(mocks.send.mock.calls[0]?.[0].payload).toMatchObject({
    title: "agent\\u{A}\\u{202E}",
    body: "Nightly failed. Check Automations in OpenClaw.",
  });
});

it("sends only failed cron terminal events", async () => {
  setBrowsers(browser("laptop", "identified"));
  const delivery = createNotificationDelivery([
    createWebPushNotificationDestination(() => ({}) as OpenClawConfig),
  ]);
  delivery.handleEvent("cron", { action: "finished", jobId: "cron-1", status: "ok" });
  expect(mocks.send).not.toHaveBeenCalled();
  delivery.handleEvent("cron", {
    action: "finished",
    jobId: "cron-1",
    status: "error",
    job: { name: "Nightly\u2028run" },
  });
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  expect(mocks.send.mock.calls[0]?.[0].payload).toMatchObject({
    title: "Nightly\\u{2028}run",
    body: "An automation run failed. Check Automations in OpenClaw.",
  });
});

it("waits for final completion after a parent yields to its children", async () => {
  setBrowsers(browser("laptop", "identified"));
  const delivery = createNotificationDelivery([
    createWebPushNotificationDestination(() => ({}) as OpenClawConfig),
  ]);
  const notificationRun = { automation: false };
  delivery.handleEvent("chat", { state: "delta", runId: "run-1" });
  delivery.handleEvent(
    "chat",
    { state: "final", runId: "run-1", yielded: true, message: { role: "assistant", content: [] } },
    { notificationRun },
  );
  await Promise.resolve();
  expect(mocks.send).not.toHaveBeenCalled();
  delivery.handleEvent(
    "chat",
    {
      state: "final",
      runId: "run-1",
      sessionKey: "agent:research:main",
      message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
    },
    { agentId: "research", sessionKeys: ["agent:research:main"], notificationRun },
  );
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  expect(mocks.send.mock.calls[0]?.[0].payload).toMatchObject({
    tag: "openclaw-agent-finished-run-1",
    url: "chat/research",
  });
});

it("skips task-continuing completions before loading subscriptions or preparing a sender", async () => {
  setBrowsers(browser("laptop", "identified"));
  const destination = createWebPushNotificationDestination(() => ({}) as OpenClawConfig);
  const intent: NotificationIntent = {
    category: "agent-finished",
    title: "Agent finished",
    body: "Finished its response.",
    identifiedBody: "Finished its response.",
    tag: "openclaw-agent-finished-run-p3-filter",
    agentId: "research",
    sessionKeys: ["agent:research:main"],
    requiredScopes: ["operator.read"],
    urgency: "normal",
    canReceive: () => true,
  };

  expect(await destination.deliver({ ...intent, taskContinues: true })).toBe(false);
  expect(mocks.subscriptions).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();

  mocks.send.mockResolvedValueOnce([{ ok: true }]);
  expect(await destination.deliver(intent)).toBe(true);
  expect(mocks.subscriptions).toHaveBeenCalledTimes(1);
  expect(mocks.send).toHaveBeenCalledTimes(1);
});

it("waits for the final answer when the agent ends its turn without yielding", async () => {
  setBrowsers(browser("laptop", "identified"));
  const sessionKey = "agent:research:main";
  const delivery = createNotificationDelivery([
    createWebPushNotificationDestination(() => ({}) as OpenClawConfig),
  ]);
  const runIds = [
    "run-ask",
    "run-helper",
    "run-direct",
    "run-early",
    "run-other",
    "run-result",
  ] as const;
  for (const runId of runIds) {
    clearAgentRunContext(runId);
  }
  const helperRecord = (runId: string, turnRunId: string, terminal: boolean) => ({
    runId,
    requesterTurnRunId: turnRunId,
    childSessionKey: `agent:research:subagent:${runId}`,
    requesterSessionKey: sessionKey,
    requesterAgentId: "research",
    requesterDisplayKey: "main",
    task: "compare backup prices",
    cleanup: "keep" as const,
    createdAt: 1_000,
    execution: terminal
      ? { status: "terminal" as const, endedAt: 2_000 }
      : { status: "running" as const, startedAt: 1_000 },
    expectsCompletionMessage: true,
    completion: { required: true },
    delivery: {
      status: terminal ? ("delivered" as const) : ("pending" as const),
    },
  });
  const settleTurn = async (turnRunId: string, entry: ReturnType<typeof helperRecord>) => {
    registerAgentRunContext(turnRunId, { sessionKey });
    const runs = new Map([[entry.runId, entry]]);
    const settled = await settleRequesterTurnAfterSessionSpawns({
      requesterSessionKey: sessionKey,
      requesterAgentId: "research",
      requesterTurnRunId: turnRunId,
      requesterYielded: false,
      acceptedSessionSpawns: [
        {
          runId: entry.runId,
          childSessionKey: entry.childSessionKey,
          expectsCompletionMessage: true,
        },
      ],
      runs,
      transfer: async (transferParams) => {
        const drafts = transferParams.entries.map((item) => ({ ...item }));
        transferParams.mutate(drafts);
        transferParams.finish(drafts);
      },
      schedule: vi.fn(),
    });
    expect(settled).toBe(true);
  };
  const emitFinal = (runId: string, text: string, targetSessionKey = sessionKey) => {
    delivery.handleEvent(
      "chat",
      {
        state: "final",
        runId,
        sessionKey: targetSessionKey,
        message: { role: "assistant", content: [{ type: "text", text }] },
      },
      {
        agentId: "research",
        sessionKeys: [targetSessionKey],
        notificationRun: captureNotificationRunFacts(runId),
      },
    );
  };
  const sentTags = () => mocks.send.mock.calls.map(([call]) => call.payload.tag);
  try {
    await settleTurn("run-ask", helperRecord("helper-a", "run-ask", false));
    expect(captureNotificationRunFacts("run-ask")?.taskContinues).toBe(true);
    emitFinal("run-ask", "Checking with a helper.");

    registerAgentRunContext("run-helper", {
      sessionKey: "agent:research:subagent:helper-a",
      agentId: "research",
      taskContinues: true,
    });
    emitFinal("run-helper", "Helper internal result.", "agent:research:subagent:helper-a");

    registerAgentRunContext("run-direct", {
      sessionKey: "agent:research:subagent:direct",
      agentId: "research",
    });
    emitFinal("run-direct", "Direct thread answer.", "agent:research:subagent:direct");
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
    expect(sentTags()).toEqual(["openclaw-agent-finished-run-direct"]);

    await settleTurn("run-early", helperRecord("helper-b", "run-early", true));
    expect(captureNotificationRunFacts("run-early")?.taskContinues).toBeUndefined();
    emitFinal("run-early", "Already has helper result.");
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));

    registerAgentRunContext("run-other", { sessionKey });
    emitFinal("run-other", "Unrelated answer.");
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(3));

    registerAgentRunContext("run-result", { sessionKey });
    expect(captureNotificationRunFacts("run-result")?.taskContinues).toBeUndefined();
    emitFinal("run-result", "Final combined answer.");
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(4));
    expect(sentTags()).toEqual([
      "openclaw-agent-finished-run-direct",
      "openclaw-agent-finished-run-early",
      "openclaw-agent-finished-run-other",
      "openclaw-agent-finished-run-result",
    ]);
  } finally {
    for (const runId of runIds) {
      clearAgentRunContext(runId);
    }
  }
});

it("notifies the parent final answer when in_progress child results were already consumed", async () => {
  setBrowsers(browser("laptop", "identified"));
  const sessionKey = "agent:research:main";
  const delivery = createNotificationDelivery([
    createWebPushNotificationDestination(() => ({}) as OpenClawConfig),
  ]);
  const runIds = ["run-all-consumed", "run-mixed-consumed", "run-later-final"] as const;
  for (const runId of runIds) {
    clearAgentRunContext(runId);
  }
  const deliveringRecord = (
    runId: string,
    turnRunId: string,
    consumed: boolean,
  ): SubagentRunRecord => {
    const entry: SubagentRunRecord = {
      runId,
      requesterTurnRunId: turnRunId,
      childSessionKey: `agent:research:subagent:${runId}`,
      requesterSessionKey: sessionKey,
      requesterAgentId: "research",
      requesterDisplayKey: "main",
      task: "research options",
      cleanup: "keep",
      createdAt: 1_000,
      execution: { status: "terminal", endedAt: 2_000 },
      expectsCompletionMessage: true,
      completion: { required: true },
      delivery: { status: "in_progress", queueId: `queue-${runId}` },
    };
    if (consumed) {
      recordRequesterDelivery(entry, { state: "consumed", runId: turnRunId, at: Date.now() });
    }
    return entry;
  };
  const settleTurn = async (
    turnRunId: string,
    children: readonly SubagentRunRecord[],
  ): Promise<boolean> => {
    registerAgentRunContext(turnRunId, { sessionKey });
    const runs = new Map(children.map((entry) => [entry.runId, entry]));
    return settleRequesterTurnAfterSessionSpawns({
      requesterSessionKey: sessionKey,
      requesterAgentId: "research",
      requesterTurnRunId: turnRunId,
      requesterYielded: false,
      acceptedSessionSpawns: children.map((entry) => ({
        runId: entry.runId,
        childSessionKey: entry.childSessionKey,
        expectsCompletionMessage: true,
      })),
      runs,
      transfer: async (transferParams) => {
        const drafts = transferParams.entries.map((item) => structuredClone(item));
        transferParams.mutate(drafts);
        transferParams.finish(drafts);
      },
      schedule: vi.fn(),
    });
  };
  const emitFinal = (runId: string, text: string) => {
    delivery.handleEvent(
      "chat",
      {
        state: "final",
        runId,
        sessionKey,
        message: { role: "assistant", content: [{ type: "text", text }] },
      },
      {
        agentId: "research",
        sessionKeys: [sessionKey],
        notificationRun: captureNotificationRunFacts(runId),
      },
    );
  };
  try {
    expect(
      await settleTurn("run-all-consumed", [
        deliveringRecord("child-all-a", "run-all-consumed", true),
        deliveringRecord("child-all-b", "run-all-consumed", true),
      ]),
    ).toBe(true);
    expect(captureNotificationRunFacts("run-all-consumed")?.taskContinues).toBeUndefined();
    emitFinal("run-all-consumed", "All helper findings are already in.");
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));

    expect(
      await settleTurn("run-mixed-consumed", [
        deliveringRecord("child-mix-a", "run-mixed-consumed", true),
        deliveringRecord("child-mix-b", "run-mixed-consumed", false),
      ]),
    ).toBe(true);
    expect(captureNotificationRunFacts("run-mixed-consumed")?.taskContinues).toBe(true);
    emitFinal("run-mixed-consumed", "Still waiting on one helper.");

    registerAgentRunContext("run-later-final", { sessionKey });
    emitFinal("run-later-final", "Combined final answer.");
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
    expect(mocks.send.mock.calls.map(([call]) => call.payload.tag)).toEqual([
      "openclaw-agent-finished-run-all-consumed",
      "openclaw-agent-finished-run-later-final",
    ]);
  } finally {
    for (const runId of runIds) {
      clearAgentRunContext(runId);
    }
  }
});
