import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createMockReplyOperation } from "../auto-reply/reply/test-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { markReplyOperationUserReplyAccepted } from "../sessions/reply-operation-accepted-reply.js";
import { AsyncWorkScope, trackAsyncWork } from "../shared/async-work-scope.js";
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
import { setOpenClawIdMemberAccountLookup } from "./openclaw-id/tunnel-principal.js";
import type { GatewayClient } from "./server-methods/types.js";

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

function registered(
  runId: string,
  context: Partial<Parameters<typeof registerAgentRunContext>[1]> = {},
) {
  registerAgentRunContext(runId, { sessionKey: "agent:research:thread.1", ...context });
  onTestFinished(() => clearAgentRunContext(runId));
}

const run = (runId: string) => ({ notificationRun: captureNotificationRunFacts(runId) });

function recordingDestination() {
  const intents: NotificationIntent[] = [];
  const destination: NotificationDestination = {
    deliver: (intent) => {
      intents.push(intent);
    },
  };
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
    delivery.handleEvent("cron", {
      action: "finished",
      status: "ok",
      completionStatus: "failed",
      deliveryStatus: "not-delivered",
      jobId: "delivery-only",
    });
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
      title: "Automation failed",
      body: "Check Automations in OpenClaw.",
    });
    expect(renderNotificationCopy(first.intents[0]!, "detailed", { agentName: "Ops" })).toEqual({
      title: "Ops",
      body: "Nightly failed. Check Automations in OpenClaw.",
    });
    delivery.handleEvent("cron", {
      action: "finished",
      status: "error",
      jobId: "nightly",
      job: { name: "Nightly" },
    });
    expect(renderNotificationCopy(first.intents[1]!, "identified")).toEqual({
      title: "Nightly",
      body: "An automation run failed. Check Automations in OpenClaw.",
    });
  });

  it("emits scheduled-task-finished with per-run tags, names-only copy, and deleted one-shot links", () => {
    const first = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        completionStatus: "succeeded",
        delivered: true,
        deliveryStatus: "delivered",
        jobId: "briefing",
        runId: "run-1",
        sessionId: "sess-1",
        sessionKey: "agent:ops:cron:briefing:run:sess-1",
        job: { name: "Morning Briefing", agentId: "ops" },
      },
      {
        agentId: "ops",
        sessionKeys: ["agent:ops:main"],
        cronNotification: {
          hasOutput: true,
          replyOrigins: [{ channel: "telegram", accountId: "default", to: "42" }],
        },
      },
    )!;
    const second = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "briefing",
        runAtMs: 1_700_000_000_000,
        job: { name: "Morning Briefing" },
      },
      {
        cronNotification: { hasOutput: true, jobDeleted: true },
      },
    )!;
    const deletedConversationRun = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "oneshot-conv",
        runId: "run-conv",
        sessionId: "sess-conv",
        sessionKey: "agent:ops:shared-thread",
        job: { name: "Shared One-Shot", agentId: "ops" },
      },
      {
        agentId: "ops",
        sessionKeys: ["agent:ops:shared-thread"],
        cronNotification: { hasOutput: true, jobDeleted: true },
      },
    )!;
    const deletedIsolatedRun = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "briefing",
        runId: "run-del-iso",
        sessionId: "sess-del-1",
        sessionKey: "agent:ops:cron:briefing:run:sess-del-1",
        job: { name: "One-Shot Briefing", agentId: "ops" },
      },
      {
        agentId: "ops",
        sessionKeys: ["agent:ops:shared-thread"],
        cronNotification: { hasOutput: true, jobDeleted: true },
      },
    )!;
    const deletedFailure = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "error",
        jobId: "oneshot-fail",
        runId: "run-fail",
        job: { name: "One-Shot Check", agentId: "ops" },
      },
      {
        agentId: "ops",
        cronNotification: { jobDeleted: true },
      },
    )!;
    const structured = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "digest",
        job: { name: "Daily Digest" },
        result: { outcome: "done", summary: "Published 3 items." },
      },
      {
        cronNotification: { hasOutput: true },
      },
    )!;
    expect(
      resolveEventNotificationIntent("cron", {
        action: "finished",
        status: "ok",
        delivered: true,
        deliveryStatus: "delivered",
        jobId: "missing-facts-delivered",
        summary: "Delivered notice without producer facts",
        result: { outcome: "done", summary: "Published 3 items." },
        job: { name: "Missing Facts" },
      }),
    ).toBeNull();
    expect(
      resolveEventNotificationIntent(
        "cron",
        {
          action: "finished",
          status: "ok",
          delivered: true,
          deliveryStatus: "delivered",
          jobId: "empty-facts-delivered",
          summary: "Delivered notice without positive decision",
          job: { name: "Empty Facts" },
        },
        { cronNotification: {} },
      ),
    ).toBeNull();
    const commandOutput = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "backup",
        runId: "run-3",
        job: { name: "Nightly Backup", agentId: "ops" },
      },
      {
        agentId: "ops",
        sessionKeys: ["agent:ops:main"],
        cronNotification: { hasOutput: true },
      },
    )!;

    const outsideAnnounceFinalReport = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        completionStatus: "succeeded",
        delivered: false,
        deliveryStatus: "not-delivered",
        deliverySuppressionReason: "silent",
        jobId: "outside-report",
        runId: "run-outside-1",
        job: { name: "Outside Route Report", agentId: "ops" },
      },
      {
        agentId: "ops",
        sessionKeys: ["agent:ops:main"],
        cronNotification: {
          hasOutput: true,
          replyOrigins: [{ channel: "telegram", accountId: "default", to: "42" }],
        },
      },
    )!;
    expect(outsideAnnounceFinalReport).toMatchObject({
      category: "scheduled-task-finished",
      tag: "openclaw-cron-finished-outside-report-run-outside-1",
      replyOrigins: [{ channel: "telegram", accountId: "default", to: "42" }],
    });
    expect(
      resolveEventNotificationIntent(
        "cron",
        {
          action: "finished",
          status: "ok",
          completionStatus: "succeeded",
          delivered: false,
          deliveryStatus: "not-delivered",
          deliveryError: "channel unreachable",
          jobId: "failed-best-effort",
          runId: "run-fail-1",
          job: { name: "Failed Best Effort", agentId: "ops" },
        },
        {
          agentId: "ops",
          sessionKeys: ["agent:ops:main"],
          cronNotification: { hasOutput: true },
        },
      ),
    ).toBeNull();
    expect(
      resolveEventNotificationIntent(
        "cron",
        {
          action: "finished",
          status: "ok",
          completionStatus: "succeeded",
          delivered: true,
          deliveryStatus: "delivered",
          jobId: "conflict-notice-only",
          runId: "run-notice-1",
          job: { name: "Conflict Notice Only", agentId: "ops" },
        },
        {
          agentId: "ops",
          sessionKeys: ["agent:ops:main"],
          cronNotification: { suppressed: true },
        },
      ),
    ).toBeNull();

    expect(first).toMatchObject({
      category: "scheduled-task-finished",
      tag: "openclaw-cron-finished-briefing-run-1",
      path: "automations?job=briefing&run=run-1",
      agentId: "ops",
      urgency: "normal",
      requiredScopes: ["operator.read"],
      sessionKeys: [
        "agent:ops:main",
        "agent:ops:cron:briefing:run:sess-1",
        "agent:ops:cron:briefing",
      ],
      replyOrigins: [{ channel: "telegram", accountId: "default", to: "42" }],
    });
    expect(first.summarySource).toBeUndefined();
    expect(first.detail).toBeUndefined();
    expect(first.sessionScoped).toBeUndefined();
    expect(commandOutput.summarySource).toBeUndefined();
    expect(commandOutput.detail).toBeUndefined();
    expect(renderNotificationCopy(commandOutput, "detailed", { agentName: "Ops" })).toEqual({
      title: "Ops",
      body: "Nightly Backup finished. Check Automations in OpenClaw.",
    });
    expect(second.tag).toBe("openclaw-cron-finished-briefing-cron:briefing:1700000000000");
    expect(second.tag).not.toBe(first.tag);
    expect(second.path).toBe("automations?activity");
    expect(
      resolveNotificationPath(
        deletedConversationRun,
        {},
        {
          cfg: {},
          sessions: new Map([
            [
              "agent:ops:shared-thread",
              { target: { entry: { sessionId: "shared-1" } } as never, membership: new Set() },
            ],
          ]),
        },
      ),
    ).toBe("chat/ops/shared-thread");
    expect(
      resolveNotificationPath(
        deletedConversationRun,
        {},
        {
          cfg: {},
          sessions: new Map([["agent:ops:shared-thread", { target: null, membership: new Set() }]]),
        },
      ),
    ).toBe("automations?activity");
    expect(
      resolveNotificationPath(
        deletedIsolatedRun,
        {},
        {
          cfg: {},
          sessions: new Map([
            [
              "agent:ops:cron:briefing:run:sess-del-1",
              { target: { entry: { sessionId: "sess-del-1" } } as never, membership: new Set() },
            ],
          ]),
        },
      ),
    ).toBe("automations?activity");
    expect(
      resolveNotificationPath(
        deletedIsolatedRun,
        {},
        {
          cfg: {},
          sessions: new Map([
            [
              "agent:ops:cron:briefing",
              { target: { entry: { sessionId: "sess-del-1" } } as never, membership: new Set() },
            ],
          ]),
        },
      ),
    ).toBe("automations?activity");
    expect(
      resolveNotificationPath(
        deletedIsolatedRun,
        {},
        {
          cfg: {},
          sessions: new Map([
            ["agent:ops:cron:briefing:run:sess-del-1", { target: null, membership: new Set() }],
            ["agent:ops:cron:briefing", { target: null, membership: new Set() }],
          ]),
        },
      ),
    ).toBe("automations?activity");
    expect(deletedFailure.path).toBe("automations?activity");

    const keylessFailure = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "error",
        jobId: "keyless-cmd",
        job: { name: "Keyless Command" },
      },
      undefined,
    )!;
    expect(keylessFailure.category).toBe("scheduled-task-failed");
    expect(keylessFailure.agentId).toBeUndefined();
    const assignedKeylessFailure = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "error",
        jobId: "assigned-keyless-cmd",
        job: { name: "Assigned Keyless Command", agentId: "main" },
      },
      undefined,
    )!;
    expect(assignedKeylessFailure.category).toBe("scheduled-task-failed");
    expect(assignedKeylessFailure.agentId).toBeUndefined();
    const keylessCompletion = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        jobId: "keyless-cmd",
        job: { name: "Keyless Command" },
      },
      { cronNotification: { hasOutput: true, effectiveAgentId: "main" } },
    )!;
    expect(keylessCompletion.category).toBe("scheduled-task-finished");
    expect(keylessCompletion.agentId).toBe("main");
    const assignedKeylessCompletion = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        jobId: "assigned-keyless-cmd",
        job: { name: "Assigned Keyless Command", agentId: "main" },
      },
      { cronNotification: { hasOutput: true } },
    )!;
    expect(assignedKeylessCompletion.category).toBe("scheduled-task-finished");
    expect(assignedKeylessCompletion.agentId).toBe("main");

    expect(renderNotificationCopy(first, "private")).toEqual({
      title: "Automation finished",
      body: "Check Automations in OpenClaw.",
    });
    expect(renderNotificationCopy(first, "identified", { agentName: "Ops" })).toEqual({
      title: "Ops",
      body: "Morning Briefing finished. Check Automations in OpenClaw.",
    });
    expect(renderNotificationCopy(first, "detailed", { agentName: "Ops" })).toEqual({
      title: "Ops",
      body: "Morning Briefing finished. Check Automations in OpenClaw.",
    });
    expect(renderNotificationCopy(second, "identified")).toEqual({
      title: "Morning Briefing",
      body: "An automation run finished. Check Automations in OpenClaw.",
    });
    expect(structured.summarySource).toBeUndefined();
    expect(structured.detail).toBeUndefined();
    expect(renderNotificationCopy(structured, "detailed")).toEqual({
      title: "Daily Digest",
      body: "An automation run finished. Check Automations in OpenClaw.",
    });
  });

  it("authorizes both owning and recorded run sessions and handles retained isolated runs", () => {
    const runKey = "agent:ops:cron:briefing:run:sess-1";
    const baseKey = "agent:ops:cron:briefing";
    const intent = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "briefing",
        runId: "run-1",
        sessionId: "sess-1",
        sessionKey: runKey,
        job: { name: "Morning Briefing", agentId: "ops" },
      },
      {
        agentId: "ops",
        sessionKeys: ["agent:ops:owner-thread"],
        cronNotification: { hasOutput: true },
      },
    )!;

    const makeAccess = (targets: Record<string, { entry: { sessionId?: string } } | null>) => ({
      cfg: namedRoles,
      client,
      sessionAccess: () => ({
        sharing: {} as never,
        target: (key: string) => (targets[key] ?? null) as never,
      }),
    });

    mocks.canReceive.mockImplementation(
      ({ sessionKeys }: { sessionKeys: readonly string[] }) => !sessionKeys.includes(runKey),
    );
    expect(
      intent.canReceive(
        makeAccess({
          "agent:ops:owner-thread": { entry: { sessionId: "owner-1" } },
          [runKey]: { entry: { sessionId: "sess-1" } },
        }),
      ),
    ).toBe(false);
    expect(mocks.canReceive).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKeys: ["agent:ops:owner-thread"] }),
    );
    expect(mocks.canReceive).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKeys: [runKey] }),
    );

    mocks.canReceive.mockReset();
    mocks.canReceive.mockImplementation(({ sessionKeys }: { sessionKeys: readonly string[] }) =>
      sessionKeys.every((key) => key === "agent:ops:owner-thread" || key === baseKey),
    );
    expect(
      intent.canReceive(
        makeAccess({
          "agent:ops:owner-thread": { entry: { sessionId: "owner-1" } },
          [baseKey]: { entry: { sessionId: "sess-1" } },
        }),
      ),
    ).toBe(true);
    expect(
      intent.canReceive(
        makeAccess({
          "agent:ops:owner-thread": { entry: { sessionId: "owner-1" } },
          [baseKey]: { entry: { sessionId: "different-session" } },
        }),
      ),
    ).toBe(false);
  });

  it("matches cron.runs keyless-job visibility under named roles for sessionless commands", () => {
    const roleCfg = {
      agents: {
        defaults: { systemAgent: { agentId: "main" } },
        entries: { main: {}, ops: {}, research: {} },
      },
      gateway: {
        roles: {
          default: "viewer",
          definitions: {
            administrator: {
              agents: "*",
              sessions: { others: "write" },
              scopes: ["operator.admin"],
            },
            reader: {
              agents: "*",
              sessions: { others: "view" },
              scopes: ["operator.read"],
            },
            suggester: {
              agents: "*",
              sessions: { others: "suggest" },
              scopes: ["operator.read"],
            },
            mainOnly: {
              agents: ["main"],
              sessions: { others: "view" },
              scopes: ["operator.read"],
            },
            researchOnly: {
              agents: ["research"],
              sessions: { others: "view" },
              scopes: ["operator.read"],
            },
            viewer: {
              agents: "*",
              sessions: { others: "invited" },
              scopes: ["operator.read"],
            },
            restricted: {
              agents: "*",
              sessions: { others: "none" },
              scopes: ["operator.read"],
            },
            revokedRead: {
              agents: "*",
              sessions: { others: "view" },
              scopes: [],
            },
          },
        },
      },
    } as OpenClawConfig;
    const ambiguousCfg = {
      ...roleCfg,
      agents: { entries: { main: {}, research: {} } },
    } as OpenClawConfig;
    const intent = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "cli-backup",
        runId: "run-cli",
        job: { name: "CLI Backup", agentId: "ops" },
      },
      {
        agentId: "ops",
        sessionKeys: [],
        cronNotification: { hasOutput: true },
      },
    )!;
    const defaultAgentIntent = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "cli-default",
        runId: "run-cli-default",
        job: { name: "CLI Default" },
      },
      {
        sessionKeys: [],
        cronNotification: { hasOutput: true },
      },
    )!;

    const makeRoleClient = (
      profileId: string,
      role: string,
      scopes: string[] = ["operator.read"],
    ) =>
      ({
        connect: { scopes },
        authenticatedUserProfile: { profileId, displayName: null, hasAvatar: false, updatedAt: 0 },
        preparedSessionProfile: { profileId, role, aliases: new Set([profileId]) },
      }) as unknown as GatewayClient;

    const check = (candidate: GatewayClient, targetIntent = intent, cfg = roleCfg) =>
      canNotificationRecipientReceive(targetIntent, { cfg, sessions: new Map() }, candidate);

    expect(check(makeRoleClient("admin-1", "administrator"))).toBe(true);
    expect(check(makeRoleClient("reader-1", "reader"))).toBe(true);
    expect(check(makeRoleClient("suggester-1", "suggester"))).toBe(true);
    expect(check(makeRoleClient("res-1", "researchOnly"))).toBe(true);
    expect(check(makeRoleClient("viewer-1", "viewer"))).toBe(false);
    expect(check(makeRoleClient("none-1", "restricted"))).toBe(false);
    expect(check(makeRoleClient("revoked-1", "revokedRead"))).toBe(false);
    expect(check(client)).toBe(false);
    expect(check({ connect: { scopes: ["operator.admin"] } } as unknown as GatewayClient)).toBe(
      true,
    );
    expect(check(makeRoleClient("res-1", "researchOnly"), defaultAgentIntent, roleCfg)).toBe(true);
    expect(check(makeRoleClient("main-1", "mainOnly"), defaultAgentIntent, roleCfg)).toBe(true);
    expect(check(makeRoleClient("main-1", "mainOnly"), defaultAgentIntent, ambiguousCfg)).toBe(
      true,
    );
    expect(check(makeRoleClient("reader-1", "reader"), defaultAgentIntent, ambiguousCfg)).toBe(
      true,
    );
    const openclawIdOnlyCfg = {
      agents: roleCfg.agents,
      gateway: {
        roles: {
          definitions: roleCfg.gateway!.roles!.definitions,
        },
      },
    } as OpenClawConfig;
    const openclawIdNoRolesCfg = {
      agents: roleCfg.agents,
      gateway: { openclawId: { enabled: true } },
    } as OpenClawConfig;
    const makeOpenClawIdMemberClient = (profileId: string, role: string) =>
      ({
        connect: { scopes: ["operator.read"] },
        authenticatedUserProfile: { profileId, displayName: null, hasAvatar: false, updatedAt: 0 },
        preparedSessionProfile: {
          profileId,
          role,
          aliases: new Set([profileId]),
          openclawIdAccountIds: [`oid-${profileId}`],
        },
      }) as unknown as GatewayClient;
    const deletedOwnedCommand = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "oneshot-cmd",
        runId: "run-oneshot-cmd",
        job: { name: "One-Shot Command", agentId: "ops" },
      },
      {
        agentId: "ops",
        sessionKeys: ["agent:ops:shared-thread"],
        cronNotification: { hasOutput: true, jobDeleted: true },
      },
    )!;

    setOpenClawIdMemberAccountLookup((accountId) => accountId.startsWith("oid-"));
    try {
      expect(
        check(makeOpenClawIdMemberClient("oid-viewer", "viewer"), intent, openclawIdOnlyCfg),
      ).toBe(false);
      expect(
        check(makeOpenClawIdMemberClient("oid-viewer", "viewer"), intent, openclawIdNoRolesCfg),
      ).toBe(false);
      expect(
        check(makeOpenClawIdMemberClient("oid-res", "researchOnly"), intent, openclawIdOnlyCfg),
      ).toBe(true);
      expect(
        check(makeOpenClawIdMemberClient("oid-reader", "reader"), intent, openclawIdOnlyCfg),
      ).toBe(true);
    } finally {
      setOpenClawIdMemberAccountLookup(undefined);
    }
    expect(check(makeRoleClient("viewer-1", "viewer"), deletedOwnedCommand)).toBe(false);
    expect(check(makeRoleClient("reader-1", "reader"), deletedOwnedCommand)).toBe(true);

    const retiredDeletedIsolated = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "oneshot-isolated",
        runId: "run-oneshot-isolated",
        sessionKey: "agent:ops:cron:oneshot-isolated:run:sess-gone",
        sessionId: "sess-gone",
        job: { name: "Deleted Isolated One-Shot", agentId: "ops" },
      },
      {
        agentId: "ops",
        sessionKeys: ["agent:ops:cron:oneshot-isolated:run:sess-gone"],
        cronNotification: { hasOutput: true, jobDeleted: true },
      },
    )!;
    expect(check(makeRoleClient("viewer-1", "viewer"), retiredDeletedIsolated)).toBe(false);
    expect(check(makeRoleClient("researcher-1", "researchOnly"), retiredDeletedIsolated)).toBe(
      true,
    );
    expect(check(makeRoleClient("reader-1", "reader"), retiredDeletedIsolated)).toBe(true);
  });

  it.each([
    ["skipped run", { action: "finished", status: "skipped", jobId: "j1" }, undefined],
    [
      "quiet trigger",
      { action: "finished", status: "ok", jobId: "j1", triggerFired: false, delivered: true },
      undefined,
    ],
    [
      "run not started (empty scratch)",
      { action: "finished", status: "ok", deliveryStatus: "not-requested", jobId: "j1" },
      {
        cronNotification: {
          runNotStarted: true as const,
          hasOutput: true as const,
        },
      },
    ],
    [
      "delivery-only failure",
      {
        action: "finished",
        status: "ok",
        completionStatus: "failed",
        deliveryStatus: "not-delivered",
        jobId: "j1",
      },
      { cronNotification: { hasOutput: true as const } },
    ],
    [
      "unknown delivery outcome",
      {
        action: "finished",
        status: "ok",
        completionStatus: "unknown",
        deliveryStatus: "unknown",
        jobId: "j1",
      },
      { cronNotification: { hasOutput: true as const } },
    ],
    [
      "heartbeat suppression reason",
      { action: "finished", status: "ok", deliverySuppressionReason: "heartbeat", jobId: "j1" },
      { cronNotification: { hasOutput: true as const } },
    ],
    [
      "silent suppression reason",
      { action: "finished", status: "ok", deliverySuppressionReason: "silent", jobId: "j1" },
      undefined,
    ],
    [
      "empty suppression reason",
      { action: "finished", status: "ok", deliverySuppressionReason: "empty", jobId: "j1" },
      undefined,
    ],
    [
      "channel transform suppression reason",
      {
        action: "finished",
        status: "ok",
        deliverySuppressionReason: "channel_transform",
        jobId: "j1",
      },
      undefined,
    ],
    [
      "structured no_change result",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "j1",
        result: { outcome: "no_change" },
      },
      { cronNotification: { hasOutput: true as const } },
    ],
    [
      "HEARTBEAT_OK summary without delivery",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "j1",
        summary: "**HEARTBEAT_OK**",
      },
      undefined,
    ],
    [
      "NO_REPLY summary without delivery",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "j1",
        summary: "NO_REPLY",
      },
      undefined,
    ],
    [
      "suppressed cronNotification",
      { action: "finished", status: "ok", delivered: true, jobId: "j1" },
      { cronNotification: { suppressed: true as const, hasOutput: true as const } },
    ],
    [
      "bare ok event without delivered output or summary",
      { action: "finished", status: "ok", jobId: "j1" },
      undefined,
    ],
    [
      "deleted ok event without delivered output",
      { action: "finished", status: "ok", jobId: "j1" },
      { cronNotification: { jobDeleted: true as const } },
    ],
  ] as const)("suppresses scheduled-task-finished for %s", (_label, payload, opts) => {
    expect(resolveEventNotificationIntent("cron", payload, opts)).toBeNull();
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
      body: "Review this request in OpenClaw.",
    });
    expect(renderNotificationCopy(approval, "private", labels)).toEqual({
      title: "Approval requested",
      body: "Review this request in OpenClaw.",
    });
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

    registered("run-taken-over", {
      sessionKey: "agent:main:main",
      cronRunsByJobId: new Map([["cleanup", { nextCheckEnabled: false }]]),
    });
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

  it("announces a hidden helper only once a person has written to it", () => {
    const { intents, destination } = recordingDestination();
    const delivery = createNotificationDelivery([destination]);
    const sessionKey = "agent:main:subagent:helper";
    registered("run-helper", { sessionKey, hiddenHelper: true });
    const finish = () =>
      delivery.handleEvent(
        "chat",
        { state: "final", runId: "run-helper", sessionKey, message: reply },
        { agentId: "main", sessionKeys: [sessionKey], ...run("run-helper") },
      );
    finish();
    expect(intents).toHaveLength(0);

    const { replyOperation } = createMockReplyOperation();
    markReplyOperationUserReplyAccepted(replyOperation, "required");
    mocks.operationByRunId.mockReturnValueOnce(replyOperation);
    finish();
    expect(intents.map((intent) => intent.category)).toEqual(["agent-finished"]);
  });

  it("announces agent finished as session news, only for a run that replied", () => {
    const { intents, destination } = recordingDestination();
    const delivery = createNotificationDelivery([destination]);
    const scope = { agentId: "research", sessionKeys: ["agent:research:thread.1"] };
    registered("run-member", {
      replyOrigin: { channel: "slack", accountId: "work", to: "user:U1" },
    });
    registered("run-addressed");

    delivery.handleEvent(
      "chat",
      { state: "final", runId: "run-addressed" },
      { ...scope, ...run("run-addressed") },
    );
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

  it("detaches async delivery and summarization from a closing caller work scope", async () => {
    const scope = new AsyncWorkScope();
    let releaseDelivery!: () => void;
    const scopeClosed = new Promise<void>((resolve) => {
      releaseDelivery = resolve;
    });
    let deliveredSummary: string | undefined;
    let deliveredCronTag: string | undefined;
    const delivered = new Promise<void>((resolve, reject) => {
      let seen = 0;
      const destination: NotificationDestination = {
        deliver: async (intent) => {
          try {
            await scopeClosed;
            if (intent.category === "agent-finished") {
              deliveredSummary = await intent.readSummary?.();
            } else if (intent.category === "scheduled-task-finished") {
              deliveredCronTag = await trackAsyncWork(async () => intent.tag);
            }
            seen += 1;
            if (seen === 2) {
              resolve();
            }
            return true;
          } catch (error) {
            reject(error);
            return false;
          }
        },
      };
      const delivery = createNotificationDelivery([destination], async () => {
        await Promise.resolve();
        return await trackAsyncWork(async () => "Reply summarized outside closed scope.");
      });
      registered("run-scope");
      void scope.track(async () => {
        delivery.handleEvent(
          "chat",
          { ...finished, runId: "run-scope" },
          { agentId: "research", ...run("run-scope") },
        );
        delivery.handleEvent(
          "cron",
          {
            action: "finished",
            status: "ok",
            deliveryStatus: "not-requested",
            jobId: "briefing",
            runId: "run-scope",
            sessionKey: "agent:ops:cron:briefing:run:sess-scope",
            job: { name: "Morning Briefing", agentId: "ops" },
          },
          {
            agentId: "ops",
            sessionKeys: ["agent:ops:main"],
            cronNotification: { hasOutput: true },
          },
        );
      });
    });
    await scope.drain();
    releaseDelivery();
    await delivered;
    expect(deliveredSummary).toBe("Reply summarized outside closed scope.");
    expect(deliveredCronTag).toBe("openclaw-cron-finished-briefing-run-scope");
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

  it("describes an ordinary pending question without exposing its details by default", () => {
    const question = (text: string) =>
      resolveEventNotificationIntent(
        "question.requested",
        {
          id: "q1",
          sessionKey: "agent:research:main",
          questions: [{ questionId: "target", header: "Target", question: text, options: [] }],
        },
        { ordinaryQuestionNotice: true },
      )!;
    const short = question("Deploy to staging or production?");
    const labels = { sessionLabel: "Launch" };
    const body = "Waiting for your answer.";
    expect(renderNotificationCopy(short, "private", labels)).toEqual({
      title: "Agent question",
      body,
    });
    expect(renderNotificationCopy(short, "identified", labels)).toEqual({ title: "Launch", body });
    expect(renderNotificationCopy(short, "detailed", labels).body).toBe(
      `${body}\nDeploy to staging or production?`,
    );
    expect(short.summarySource).toBeUndefined();

    const long = question(`Which of these should I do first? ${"context ".repeat(40)}`);
    expect(long.summarySource).toMatchObject({ kind: "agent-question" });
    expect(renderNotificationCopy(long, "detailed", labels)).toEqual({ title: "Launch", body });
    expect(renderNotificationCopy(long, "detailed", labels, "Choose the rollout order.").body).toBe(
      "Choose the rollout order.",
    );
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
    expect(renderNotificationCopy(intent, "identified").body).toBe(
      "Review this request in OpenClaw.",
    );
    expect(renderNotificationCopy(intent, "detailed").body).toBe(
      "Review this request in OpenClaw.\nCommand: pnpm test --filter gateway",
    );
    expect(approvalRequestDetail({ command: "echo `date` *.log" })).toBe(
      "Command: echo `date` *.log",
    );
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
