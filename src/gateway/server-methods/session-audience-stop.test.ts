import { beforeEach, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { chatRef } from "../../sessions/chat-ref.js";
import type { NodeWorkerProcessInput } from "../../worker/worker-process-observation.js";
import { stopWorkStartedBy } from "../chat-abort-stop-work.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import type { SessionRowProjection } from "../session-row-projection.js";
import { stopWorkerProcessesStartedBy } from "../worker-environments/stop-requester-processes.js";
import {
  requestStopForCommittedSessionAudience,
  stopForCommittedSourcePolicy,
} from "./session-audience-stop.js";
import type { GatewayRequestContext } from "./types.js";

const fixture = vi.hoisted(() => ({
  entry: undefined as unknown,
  identity: "physical-one",
  stop: vi.fn(),
}));
vi.mock(
  "../../config/sessions/session-accessor.sqlite-entry-admitted-read.js",
  async (original) => ({
    ...(await original<
      typeof import("../../config/sessions/session-accessor.sqlite-entry-admitted-read.js")
    >()),
    resolveSessionEntry: (_scope: unknown, options: { onReadSource: (source: object) => void }) => {
      options.onReadSource({
        agentId: "main",
        path: "/isolated/store",
        databaseIdentity: fixture.identity,
      });
      return { existing: fixture.entry };
    },
  }),
);
vi.mock("../../state/user-profile-list.js", async (original) => ({
  ...(await original<typeof import("../../state/user-profile-list.js")>()),
  listResidentUserProfileDisplayFacts: () => [{ id: "alice" }, { id: "bob" }],
  readResidentUserProfileId: (id: string) => (id === "alice-old" ? "alice" : id),
  readResidentUserProfileAliases: (id: string) =>
    new Set(id === "alice" ? ["alice", "alice-old"] : [id]),
}));
vi.mock("../chat-abort-stop-work.js", () => ({ stopWorkStartedBy: fixture.stop }));
vi.mock("./chat-aborted-partial.js", async (original) => ({
  ...(await original<typeof import("./chat-aborted-partial.js")>()),
  prepareChatAbortSessionSnapshot: async () => ({
    ok: true,
    value: { entry: { sessionId: "same-session" }, readSource: { path: "/isolated/store" } },
  }),
}));

const session = {
  ...chatRef({ agentId: "main", storePath: "/isolated/store", sessionKey: "agent:main:group" }),
  sessionId: "same-session",
  lifecycleRevision: "generation-one",
};
const before: SessionEntry = {
  sessionId: session.sessionId,
  lifecycleRevision: session.lifecycleRevision,
  updatedAt: 1,
  createdActor: { type: "human", source: "profile", id: "creator" },
  access: { mode: "audience", profileIds: ["alice-old", "bob", "creator", "admin"] },
};
const after: SessionEntry = {
  ...before,
  access: { mode: "audience", profileIds: ["bob"] },
};
const warn = vi.fn();
const context = {
  getRuntimeConfig: () => ({}),
  logGateway: { warn },
} as unknown as GatewayRequestContext;
const change = () => ({ context, cfg: {}, session, before, after });
const argsFor = (id: string) => {
  const call = vi.mocked(stopWorkStartedBy).mock.calls.find(([, args]) => args.profileId === id);
  expect(call).toBeDefined();
  return call![1];
};

beforeEach(() => {
  fixture.entry = structuredClone(after);
  fixture.identity = "physical-one";
  fixture.stop.mockReset().mockResolvedValue({ status: "stopped" });
  warn.mockReset();
});

it("selects only identities that lose effective ACL access and preserves privileged runs", async () => {
  await requestStopForCommittedSessionAudience(change());
  const selected = vi.mocked(stopWorkStartedBy).mock.calls.map(([, args]) => args.profileId);
  expect(selected).toContain("alice");
  expect(selected).toContain("alice-old");
  expect(selected).not.toContain("bob");
  expect(selected).not.toContain("creator");
  const alice = argsFor("alice");
  expect(alice.session).toEqual(session);
  expect(
    alice.lostWriteAccess!(createTestOperatorAuthority({ profileId: "alice", scopes: [] })),
  ).toBe(true);
  expect(
    argsFor("admin").lostWriteAccess!(
      createTestOperatorAuthority({
        profileId: "admin",
        scopes: ["operator.admin"],
      }),
    ),
  ).toBe(false);
  const workerAffected = alice.lostWorkerWriteAccess!;
  expect(
    workerAffected({ scopes: ["operator.write"], principalKind: "member", admittedSend: true }),
  ).toBe(true);
  expect(
    workerAffected({ scopes: ["operator.write"], principalKind: "member", admittedSend: false }),
  ).toBe(true);
  expect(
    workerAffected({ scopes: ["operator.admin"], principalKind: "member", admittedSend: true }),
  ).toBe(false);
  expect(
    workerAffected({ scopes: ["operator.write"], principalKind: "owner", admittedSend: true }),
  ).toBe(false);
  expect(
    alice.lostWriteAccess!(
      createTestOperatorAuthority({ profileId: "alice", scopes: ["operator.admin"] }),
    ),
  ).toBe(false);
  expect(
    alice.lostWriteAccess!(
      createTestOperatorAuthority({
        profileId: "alice",
        scopes: ["operator.write"],
        openclawIdPrincipal: { kind: "owner", peerKey: "owner" },
      }),
    ),
  ).toBe(false);
  alice.sessionLifecycleFence!.assertCurrent();
});

it("captures every affected local selector before awaiting settlement", async () => {
  let release!: () => void;
  const gate = new Promise<{ status: "stopped" }>((resolve) => {
    release = () => resolve({ status: "stopped" });
  });
  fixture.stop.mockReturnValue(gate);
  const pending = requestStopForCommittedSessionAudience(change());
  expect(vi.mocked(stopWorkStartedBy).mock.calls.map(([, args]) => args.profileId)).toEqual(
    expect.arrayContaining(["alice", "alice-old", "admin"]),
  );
  release();
  await pending;
});

it.each(["revision", "session", "access", "physical"] as const)(
  "rejects a delayed local stop when %s changes",
  async (kind) => {
    await requestStopForCommittedSessionAudience(change());
    const fence = argsFor("alice").sessionLifecycleFence!;
    if (kind === "physical") {
      fixture.identity = "physical-two";
    } else {
      fixture.entry = {
        ...after,
        ...(kind === "revision" ? { lifecycleRevision: "successor" } : {}),
        ...(kind === "session" ? { sessionId: "successor" } : {}),
        ...(kind === "access" ? { access: { mode: "unrestricted" } } : {}),
      };
    }
    expect(() => fence.assertCurrent()).toThrow();
  },
);

it("retains an exact foreground fence for a legacy row without claiming worker cancellation", async () => {
  const legacy = { ...before, lifecycleRevision: undefined };
  const legacyAfter = { ...after, lifecycleRevision: undefined };
  fixture.entry = legacyAfter;
  fixture.stop.mockResolvedValue({ status: "unconfirmed" });
  await requestStopForCommittedSessionAudience({
    ...change(),
    session: { ...session, lifecycleRevision: undefined },
    before: legacy,
    after: legacyAfter,
  });
  const alice = argsFor("alice");
  expect(alice.session).toEqual({ ...session, lifecycleRevision: undefined });
  const fence = alice.sessionLifecycleFence!;
  expect(fence.lifecycleRevision).toBeUndefined();
  expect(() => fence.assertCurrent()).not.toThrow();
  fixture.entry = { ...legacyAfter, lifecycleRevision: "successor" };
  expect(() => fence.assertCurrent()).toThrow();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("worker termination is not fenced"));
});

it("finds a loss from an unrestricted preimage without stopping a retained member", async () => {
  await requestStopForCommittedSessionAudience({
    ...change(),
    before: { ...before, access: { mode: "unrestricted" } },
  });
  const selected = vi.mocked(stopWorkStartedBy).mock.calls.map(([, args]) => args.profileId);
  expect(selected).toContain("alice");
  expect(selected).not.toContain("bob");
});

it.each(["retained", "missing-facts"] as const)(
  "uses fenced per-run worker Stop for %s requesters",
  async (kind) => {
    await requestStopForCommittedSessionAudience(change());
    const selector = argsFor("alice");
    const candidate = {
      state: "active" as const,
      executionMode: "worker-turn" as const,
      agentId: session.agentId,
      sessionKey: session.sessionKey,
      sessionId: session.sessionId,
      environmentId: "fixture-worker",
      activeOwnerEpoch: 1,
      generation: 2,
    };
    const requests: NodeWorkerProcessInput["operation"][] = [];
    const observeProcesses = vi.fn(
      async (
        input: Omit<NodeWorkerProcessInput, "gatewayNamespace" | "expectedBundleHash">,
        assertCurrent: () => void,
      ) => {
        assertCurrent();
        requests.push(input.operation);
        if (input.operation.action === "list-requesters") {
          const requester = {
            profileId: "alice",
            sessionLifecycleRevision: session.lifecycleRevision,
          };
          return {
            requesters:
              kind === "missing-facts"
                ? [{ runId: "unknown", requester }]
                : [
                    {
                      runId: "regular",
                      requester: {
                        ...requester,
                        sessionWrite: {
                          scopes: ["operator.write"],
                          principalKind: "member" as const,
                          admittedSend: true,
                        },
                      },
                    },
                    {
                      runId: "admin",
                      requester: {
                        ...requester,
                        sessionWrite: {
                          scopes: ["operator.admin"],
                          principalKind: "member" as const,
                          admittedSend: true,
                        },
                      },
                    },
                    {
                      runId: "owner",
                      requester: {
                        ...requester,
                        sessionWrite: {
                          scopes: ["operator.write"],
                          principalKind: "owner" as const,
                          admittedSend: true,
                        },
                      },
                    },
                  ],
          };
        }
        return { requested: true };
      },
    );
    const workerContext = {
      ...context,
      workerSessionPlacementService: {
        listAsync: async () => [candidate],
        prepareRuntimeRefresh: async () => ({
          placement: candidate,
          assertCurrent: () => {},
          release: () => {},
        }),
      },
      workerEnvironmentService: { observeProcesses },
    } as unknown as GatewayRequestContext;
    const result = await stopWorkerProcessesStartedBy(workerContext, selector);
    expect(result.unconfirmed).toBe(kind === "missing-facts");
    expect(requests).toEqual([
      {
        action: "list-requesters",
        requester: { profileId: "alice" },
        expectedLifecycleRevision: session.lifecycleRevision,
      },
      ...(kind === "retained"
        ? [
            {
              action: "stop-requester",
              requester: { profileId: "alice" },
              runId: "regular",
              expectedLifecycleRevision: session.lifecycleRevision,
            },
          ]
        : []),
    ]);
  },
);

it("stops only a removed source writer after a committed policy change without a session patch", async () => {
  const policy = (profileIds: string[]) => ({
    session: {
      sharing: {
        accessPolicy: {
          default: "creator" as const,
          groups: [
            { agentId: "main", channel: "telegram" as const, peerId: "-123456", profileIds },
          ],
        },
      },
    },
  });
  const row = { ...before, access: { mode: "source" as const } };
  fixture.entry = row;
  const key = "agent:main:telegram:group:-123456:topic:9";
  const projection = {
    needsSelectionPreparation: () => false,
    selectEntries: () => [
      { agentId: "main", key, storeTarget: { storePath: session.storePath }, entry: row },
    ],
  } as unknown as SessionRowProjection;
  const initial = policy(["alice", "bob"]);
  const reduced = policy(["bob"]);
  let active = reduced;
  const ctx = bindSessionRowProjection(
    { ...context, getCommittedRuntimeConfig: () => active },
    () => projection,
  );
  await stopForCommittedSourcePolicy(ctx, initial, reduced);
  expect(argsFor("alice").session?.sessionKey).toBe(key);
  expect(fixture.stop.mock.calls.some(([, args]) => args.profileId === "bob")).toBe(false);
  const affected = argsFor("alice").lostWriteAccess!;
  const run = createTestOperatorAuthority({ profileId: "alice", scopes: [] });
  expect(affected(run)).toBe(true);
  active = initial;
  expect(affected(run)).toBe(false);
  fixture.stop.mockClear();
  await stopForCommittedSourcePolicy(ctx, reduced, initial);
  expect(fixture.stop).not.toHaveBeenCalled();
});
