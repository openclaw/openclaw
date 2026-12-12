import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createMockReplyOperation } from "../auto-reply/reply/test-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { markReplyOperationUserReplyAccepted } from "../sessions/reply-operation-accepted-reply.js";
import {
  canNotificationRecipientReceive,
  resolveNotificationPath,
  withNotificationSessionFacts,
} from "./notification-authority.js";
import {
  createNotificationDelivery,
  type NotificationDestination,
} from "./notification-delivery.js";
import {
  approvalNotificationIntent,
  approvalRequestDetail,
  renderNotificationCopy,
  resolveEventNotificationIntent,
  type NotificationIntent,
} from "./notification-intent.js";
import { captureNotificationRunFacts } from "./notification-run-facts.js";
import type { GatewayClient } from "./server-methods/types.js";
import { SessionMutationFactsUnavailableError } from "./session-sharing-preparation.js";

const mocks = vi.hoisted(() => ({
  canReceive: vi.fn(),
  prepareFacts: vi.fn(),
  operationByRunId: vi.fn(),
}));

vi.mock("../sessions/session-controller.queries.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-controller.queries.js")>()),
  findSessionControllerOperationByRunId: mocks.operationByRunId,
}));

vi.mock("./session-sharing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-sharing.js")>()),
  canReceiveSessionEvent: mocks.canReceive,
}));

vi.mock("./session-sharing-preparation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-sharing-preparation.js")>()),
  prepareSessionMutationFacts: mocks.prepareFacts,
}));

const client = { connect: { scopes: ["operator.read"] } } as unknown as GatewayClient;
const namedRoles: OpenClawConfig = { gateway: { roles: { default: "viewer" } } } as OpenClawConfig;

const reply = { role: "assistant", content: [{ type: "text", text: "Done." }] };

/** Registers a run as the runner does. */
function registered(
  runId: string,
  context: Partial<Parameters<typeof registerAgentRunContext>[1]> = {},
) {
  registerAgentRunContext(runId, { sessionKey: "agent:research:thread.1", ...context });
  onTestFinished(() => clearAgentRunContext(runId));
}

/** The facts a broadcaster captures from the run's registry record and carries with the final. */
const run = (runId: string) => ({ notificationRun: captureNotificationRunFacts(runId) });

function recordingDestination() {
  const intents: NotificationIntent[] = [];
  const destination: NotificationDestination = { deliver: (intent) => intents.push(intent) };
  return { intents, destination };
}

describe("notification intents", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canReceive.mockReturnValue(true);
  });

  it("hands one intent per event to every destination", () => {
    const first = recordingDestination();
    const second = recordingDestination();
    const delivery = createNotificationDelivery([first.destination, second.destination]);

    delivery.handleEvent("chat", { state: "delta" });
    delivery.handleEvent(
      "cron",
      {
        action: "finished",
        status: "error",
        jobId: "nightly",
        runId: "run-7",
        job: { name: "Nightly" },
      },
      { agentId: "ops" },
    );

    expect(first.intents).toHaveLength(1);
    expect(second.intents).toEqual(first.intents);
    expect(first.intents[0]).toMatchObject({
      category: "scheduled-task-failed",
      tag: "openclaw-cron-failed-nightly",
      path: "automations?job=nightly&run=run-7",
      agentId: "ops",
      urgency: "high",
      requiredScopes: ["operator.read"],
    });
    expect(renderNotificationCopy(first.intents[0]!, "private")).toEqual({
      title: "Scheduled task failed",
      body: "A scheduled task needs attention.",
    });
    expect(renderNotificationCopy(first.intents[0]!, "detailed", { agentName: "Ops" })).toEqual({
      title: "Ops",
      body: "Nightly failed and needs attention.",
    });
    // Without an agent, the automation titles itself.
    delivery.handleEvent("cron", {
      action: "finished",
      status: "error",
      jobId: "nightly",
      job: { name: "Nightly" },
    });
    expect(renderNotificationCopy(first.intents[1]!, "identified")).toEqual({
      title: "Nightly",
      body: "Failed and needs attention.",
    });
  });

  it("targets mentions at their recipient with admin visibility", () => {
    const { intents, destination } = recordingDestination();
    const isCurrent = () => true;
    createNotificationDelivery([destination]).deliverMention({
      id: "mention-1",
      recipientProfileId: "bob",
      sessionKey: "agent:research:thread.1",
      agentId: "research",
      senderLabel: "Alice",
      sessionTitle: "Launch",
      prepare: async () => {},
      isCurrent,
    });

    expect(intents[0]).toMatchObject({
      category: "human-mentioned",
      sessionKeys: ["agent:research:thread.1"],
      requiredScopes: ["operator.read"],
      visibilityScopes: ["operator.admin"],
      recipient: { profileId: "bob", isCurrent },
    });
    expect(renderNotificationCopy(intents[0]!, "identified", { agentName: "Caius" })).toEqual({
      title: "Launch",
      body: "Alice mentioned you.",
    });
    expect(renderNotificationCopy(intents[0]!, "private")).toEqual({
      title: "Mention",
      body: "Someone mentioned you in a conversation.",
    });
  });

  it("titles by session label, then agent name, and stays generic at private", () => {
    registered("run-1");
    const finished = resolveEventNotificationIntent(
      "chat",
      { state: "final", runId: "run-1", message: reply },
      { agentId: "research", sessionKeys: ["agent:research:thread.1"], ...run("run-1") },
    )!;
    const approval = approvalNotificationIntent({
      approvalId: "a/1",
      terminal: false,
      agentId: "research",
      canReceive: () => true,
    });
    const labels = { sessionLabel: "Launch", agentName: "Caius" };

    expect(renderNotificationCopy(finished, "identified", labels)).toEqual({
      title: "Launch",
      body: "Finished its response.",
    });
    expect(renderNotificationCopy(finished, "identified", { agentName: "Caius" })).toEqual({
      title: "Caius",
      body: "Finished its response.",
    });
    expect(renderNotificationCopy(finished, "private", labels)).toEqual({
      title: "Agent finished",
      body: "An agent completed its response.",
    });
    expect(renderNotificationCopy(approval, "identified", labels)).toEqual({
      title: "Launch",
      body: "Needs your approval.",
    });
    expect(renderNotificationCopy(approval, "private", labels).title).toBe("Approval requested");
    expect(
      renderNotificationCopy(
        approvalNotificationIntent({ approvalId: "a/1", terminal: true, canReceive: () => true }),
        "identified",
        labels,
      ),
    ).toEqual({ title: "Approval updated", body: "This approval is no longer pending." });
    expect(approval).toMatchObject({ path: "approve/a%2F1", tag: "openclaw-approval-a/1" });
  });

  it("never announces an automation run as agent finished", () => {
    const { intents, destination } = recordingDestination();
    const delivery = createNotificationDelivery([destination]);

    registered("run-cron", { sessionKey: "agent:main:cron:cleanup:run:r1" });
    delivery.handleEvent(
      "chat",
      {
        state: "final",
        runId: "run-cron",
        sessionKey: "agent:main:cron:cleanup:run:r1",
        message: reply,
      },
      { agentId: "main", sessionKeys: ["agent:main:cron:cleanup:run:r1"], ...run("run-cron") },
    );
    registered("run-bound", {
      sessionKey: "agent:main:main",
      cronRunsByJobId: new Map([["cleanup", { nextCheckEnabled: false }]]),
    });
    delivery.handleEvent(
      "chat",
      { state: "final", runId: "run-bound", sessionKey: "agent:main:main", message: reply },
      { agentId: "main", sessionKeys: ["agent:main:main"], ...run("run-bound") },
    );
    expect(intents).toHaveLength(0);

    // A person's message taking over the run makes its reply an ordinary one.
    registered("run-taken-over", {
      sessionKey: "agent:main:main",
      cronRunsByJobId: new Map([["cleanup", { nextCheckEnabled: false }]]),
    });
    // The reply operation records the person's input that took the run over.
    const { replyOperation: takenOver } = createMockReplyOperation();
    markReplyOperationUserReplyAccepted(takenOver, "required");
    mocks.operationByRunId.mockImplementation((runId: string) =>
      runId.endsWith("taken-over") ? takenOver : undefined,
    );
    delivery.handleEvent(
      "chat",
      { state: "final", runId: "run-taken-over", sessionKey: "agent:main:main", message: reply },
      { agentId: "main", sessionKeys: ["agent:main:main"], ...run("run-taken-over") },
    );
    // The same holds for a person writing into the automation's own session.
    registered("run-cron-taken-over", { sessionKey: "agent:main:cron:cleanup:run:r1" });
    delivery.handleEvent(
      "chat",
      {
        state: "final",
        runId: "run-cron-taken-over",
        sessionKey: "agent:main:cron:cleanup:run:r1",
        message: reply,
      },
      {
        agentId: "main",
        sessionKeys: ["agent:main:cron:cleanup:run:r1"],
        ...run("run-cron-taken-over"),
      },
    );
    expect(intents.map((intent) => intent.category)).toEqual(["agent-finished", "agent-finished"]);
  });

  it("announces agent finished as session news, only for a run that replied", () => {
    const { intents, destination } = recordingDestination();
    const delivery = createNotificationDelivery([destination]);
    const scope = { agentId: "research", sessionKeys: ["agent:research:thread.1"] };
    registered("run-member", {
      replyOrigin: { channel: "slack", accountId: "work", to: "user:U1" },
    });
    registered("run-addressed");

    // A post addressed to people finalizes without an agent reply.
    delivery.handleEvent(
      "chat",
      { state: "final", runId: "run-addressed" },
      { ...scope, ...run("run-addressed") },
    );
    // A queued reply whose text the session-message stream already delivered.
    registered("run-queued");
    delivery.handleEvent(
      "chat",
      { state: "final", runId: "run-queued" },
      {
        ...scope,
        notificationRun: { ...captureNotificationRunFacts("run-queued")!, replied: true },
      },
    );
    expect(intents.map((intent) => intent.category)).toEqual(["agent-finished"]);
    intents.length = 0;
    // No registered run at all, such as an injected message.
    delivery.handleEvent("chat", { state: "final", runId: "inject-1", message: reply }, scope);
    expect(intents).toHaveLength(0);

    delivery.handleEvent(
      "chat",
      { state: "final", runId: "run-member", message: reply },
      { ...scope, ...run("run-member") },
    );
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({
      sessionScoped: true,
      replyOrigin: { channel: "slack", accountId: "work", to: "user:U1" },
    });
    expect(intents[0]!.recipient).toBeUndefined();
  });
});

describe("notification recipient recheck", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canReceive.mockReturnValue(true);
  });

  it("checks session visibility against the snapshot for session events", () => {
    const intent = resolveEventNotificationIntent(
      "question.requested",
      { id: "q1" },
      { agentId: "research", sessionKeys: ["agent:research:thread.1"] },
    )!;
    const snapshot = { cfg: {}, sessions: new Map() };
    expect(intent.sessionScoped).toBe(true);

    mocks.canReceive.mockReturnValueOnce(false);
    expect(canNotificationRecipientReceive(intent, snapshot, client)).toBe(false);
    expect(canNotificationRecipientReceive(intent, snapshot, client)).toBe(true);
    expect(mocks.canReceive).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cfg: snapshot.cfg,
        client,
        sessionKeys: ["agent:research:thread.1"],
        agentId: "research",
        event: "question.requested",
        prepared: expect.objectContaining({ target: expect.any(Function) }),
      }),
    );
  });

  it("withholds sessionless events under named-role enforcement", () => {
    const intent = resolveEventNotificationIntent("question.requested", { id: "q1" })!;

    expect(canNotificationRecipientReceive(intent, { cfg: {}, sessions: new Map() }, client)).toBe(
      true,
    );
    expect(
      canNotificationRecipientReceive(intent, { cfg: namedRoles, sessions: new Map() }, client),
    ).toBe(false);
    expect(mocks.canReceive).not.toHaveBeenCalled();
  });

  it("opens targeted intents only at their session", () => {
    const mention = mentionIntent({ sessionKey: "" });
    expect(resolveNotificationPath(mention!, {})).toBeUndefined();
    expect(resolveNotificationPath({ ...mention!, recipient: undefined }, {})).toBe("sessions");
  });
});

function mentionIntent(overrides: { sessionKey: string }) {
  const { intents, destination } = recordingDestination();
  createNotificationDelivery([destination]).deliverMention({
    id: "m",
    recipientProfileId: "bob",
    agentId: "research",
    prepare: async () => {},
    isCurrent: () => true,
    ...overrides,
  });
  return intents[0];
}

describe("notification session facts", () => {
  it("joins producer and session publication, then releases facts", async () => {
    const order: string[] = [];
    const release = vi.fn();
    mocks.prepareFacts.mockResolvedValue({
      prepareRead: () => {
        order.push("session");
        return Promise.resolve();
      },
      readCurrent: () => ({ target: null, membership: new Set() }),
      release,
    });

    const result = await withNotificationSessionFacts(
      { getRuntimeConfig: () => ({}), sessionKeys: ["agent:main:a", "agent:main:a"] },
      async (facts) => {
        await facts.publication(async () => {
          order.push("producer");
        })?.();
        expect(release).not.toHaveBeenCalled();
        return facts.read({}).size;
      },
    );

    expect(result).toBe(1);
    expect(order).toEqual(["producer", "session"]);
    expect(mocks.prepareFacts).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("passes the producer publication through when no session applies", async () => {
    const prepare = async () => {};
    await withNotificationSessionFacts({ getRuntimeConfig: () => ({}) }, async (facts) => {
      expect(facts.publication(prepare)).toBe(prepare);
      expect(facts.publication()).toBeUndefined();
    });
  });

  it("reacquires transiently unavailable facts once for completion delivery", async () => {
    mocks.prepareFacts.mockReset();
    const release = vi.fn();
    mocks.prepareFacts
      .mockRejectedValueOnce(new SessionMutationFactsUnavailableError())
      .mockResolvedValue({
        prepareRead: () => undefined,
        readCurrent: () => ({ target: null, membership: new Set() }),
        release,
      });

    const result = await withNotificationSessionFacts(
      {
        getRuntimeConfig: () => ({}),
        sessionKeys: ["agent:main:retry"],
        retryUnavailableOnce: true,
      },
      async (facts) => facts.read({}).size,
    );

    expect(result).toBe(1);
    expect(mocks.prepareFacts).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledOnce();
  });

  it("stops after one failed reacquisition", async () => {
    mocks.prepareFacts.mockReset();
    mocks.prepareFacts.mockRejectedValue(new SessionMutationFactsUnavailableError());

    await expect(
      withNotificationSessionFacts(
        {
          getRuntimeConfig: () => ({}),
          sessionKeys: ["agent:main:retry"],
          retryUnavailableOnce: true,
        },
        async () => undefined,
      ),
    ).rejects.toThrow(SessionMutationFactsUnavailableError);
    expect(mocks.prepareFacts).toHaveBeenCalledTimes(2);
  });
});

describe("detailed notification content", () => {
  const finished = {
    state: "final",
    runId: "run-1",
    sessionKey: "agent:research:main",
    message: { role: "assistant", content: [{ type: "text", text: "Fixed the login redirect." }] },
  };

  beforeEach(() => {
    registered("run-1");
    registered("run-2");
  });

  it("generates one summary per intent, shared by every destination", async () => {
    const summarize = vi.fn(async () => "Fixed the login redirect. Nothing needed.");
    const first = recordingDestination();
    const second = recordingDestination();
    const delivery = createNotificationDelivery([first.destination, second.destination], summarize);

    delivery.handleEvent("chat", finished, {
      agentId: "research",
      sessionKeys: ["agent:research:main"],
      ...run("run-1"),
    });
    const [a, b] = [first.intents[0]!, second.intents[0]!];
    const summaries = await Promise.all([a.readSummary?.(), b.readSummary?.(), a.readSummary?.()]);

    expect(summaries).toEqual(Array(3).fill("Fixed the login redirect. Nothing needed."));
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(summarize).toHaveBeenCalledWith({
      kind: "agent-finished",
      sessionKey: "agent:research:main",
      agentId: "research",
      reply: "Fixed the login redirect.",
    });

    delivery.handleEvent(
      "chat",
      { ...finished, runId: "run-2" },
      { agentId: "research", ...run("run-2") },
    );
    await first.intents[1]!.readSummary?.();
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it("leaves intents without conversation content unsummarized", () => {
    const summarize = vi.fn(async () => "unused");
    const { intents, destination } = recordingDestination();
    createNotificationDelivery([destination], summarize).handleEvent(
      "chat",
      { state: "final", runId: "run-1", message: { role: "assistant", content: [] } },
      run("run-1"),
    );
    expect(intents[0]!.readSummary).toBeUndefined();
  });

  it("shows summaries and snippets only at the detailed level", () => {
    const intent = resolveEventNotificationIntent("chat", finished, {
      agentId: "research",
      ...run("run-1"),
    })!;
    const summary = "Fixed the login redirect. Nothing needed.";

    const labels = { sessionLabel: "Login fix", agentName: "research" };
    expect(renderNotificationCopy(intent, "private", labels, summary)).toEqual({
      title: "Agent finished",
      body: "An agent completed its response.",
    });
    expect(renderNotificationCopy(intent, "identified", labels, summary)).toEqual({
      title: "Login fix",
      body: "Finished its response.",
    });
    expect(renderNotificationCopy(intent, "detailed", labels, summary)).toEqual({
      title: "Login fix",
      body: summary,
    });
    // Without a summary, detailed falls back to the identified copy.
    expect(renderNotificationCopy(intent, "detailed", labels).body).toBe("Finished its response.");

    const { intents, destination } = recordingDestination();
    createNotificationDelivery([destination]).deliverMention({
      id: "m1",
      recipientProfileId: "bob",
      sessionKey: "agent:research:main",
      agentId: "research",
      senderLabel: "Alice",
      sessionTitle: "Launch",
      excerpt: "**@bob** can you check the\nrelease notes?",
      prepare: async () => {},
      isCurrent: () => true,
    });
    expect(renderNotificationCopy(intents[0]!, "identified").body).toBe("Alice mentioned you.");
    expect(renderNotificationCopy(intents[0]!, "detailed").body).toBe(
      "Alice mentioned you.\n“@bob can you check the release notes?”",
    );
  });

  it("uses a short question as its own gist and summarizes long ones", () => {
    const question = (text: string) =>
      resolveEventNotificationIntent("question.requested", {
        id: "q1",
        sessionKey: "agent:research:main",
        questions: [{ questionId: "target", header: "Target", question: text, options: [] }],
      })!;
    const short = question("Deploy to staging or production?");
    expect(short.detail).toBe("Deploy to staging or production?");
    expect(short.summarySource).toBeUndefined();

    const long = question(`Which of these should I do first? ${"context ".repeat(40)}`);
    expect(long.summarySource).toMatchObject({ kind: "agent-question" });
    expect(long.detail?.endsWith("…")).toBe(true);
  });

  it("shows an approval's request text at the detailed level only", () => {
    const detail = approvalRequestDetail({ command: "pnpm test --filter gateway" });
    const intent = approvalNotificationIntent({
      approvalId: "a1",
      terminal: false,
      agentId: "research",
      canReceive: () => true,
      ...(detail ? { detail } : {}),
    });
    expect(renderNotificationCopy(intent, "identified").body).toBe("Needs your approval.");
    expect(renderNotificationCopy(intent, "detailed").body).toBe(
      "Needs your approval.\nCommand: pnpm test --filter gateway",
    );
    // Commands keep their shell syntax; they are not read as Markdown.
    expect(approvalRequestDetail({ command: "echo `date` *.log" })).toBe(
      "Command: echo `date` *.log",
    );
    // Chat apps read Markdown, so there the command sits in a code fence.
    expect(approvalRequestDetail({ command: "echo `date` *.log" }, { fenceCommand: true })).toBe(
      "Command:\n```\necho `date` *.log\n```",
    );
    expect(
      approvalNotificationIntent({
        approvalId: "a1",
        terminal: true,
        canReceive: () => true,
        detail,
      }).detail,
    ).toBeUndefined();
  });
});
