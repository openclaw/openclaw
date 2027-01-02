import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveConversationCapabilityProfile } from "../agents/conversation-capability-profile.js";
import { isConversationToolAllowed } from "../agents/conversation-tool-policy-pipeline.js";
import { createOperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveMessageActionTurnAuthorization } from "../gateway/message-action-turn-capability.js";
import { decideTurnGrant } from "../gateway/operator-admission.js";
import { linkUserChannelIdentity } from "../state/user-channel-identities.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { CronStoredJob } from "./types.js";

const readSessionEntryInWorker = vi.fn<(params: { sessionKey: string }) => Promise<unknown>>();
const generationRelease = vi.fn();
const generationAssert = vi.fn();
const prepareSessionGenerationFacts = vi.fn(async (_input: unknown) => ({
  assertCurrent: generationAssert,
  release: generationRelease,
}));

vi.mock("../config/sessions/session-entry-read-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/session-entry-read-runtime.js")>()),
  readSessionEntryInWorker: (params: { sessionKey: string }) => readSessionEntryInWorker(params),
}));
vi.mock("../config/sessions/session-delivery-generation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/session-delivery-generation.js")>()),
  prepareLeaseFacts: (input: unknown) => prepareSessionGenerationFacts(input),
}));

const { admitScheduledOccurrence, resolveCronJobToolPolicyContext } =
  await import("./execution-context-admission.js");
const { resolveCronOwnerSender } = await import("./scheduled-owner-sender.js");
const { markCronJobActive, resetCronActiveJobs } = await import("./active-jobs.js");
const { prepareCronRunAdmission } = await import("./run-admission.js");
const { readScheduledMemoryParent, readScheduledToolTargets, resolveScheduledRunMemoryReceipt } =
  await import("./execution-context-registry.js");
const { buildScheduledParentPauseNotice } = await import("./scheduled-occurrence.js");
const { sessionChanges } = await import("../sessions/session-row-changes.js");

const PARENT_KEY = "agent:main:dashboard:parent";
const RESTORED_OPERATOR: AdmittedRunOperatorAuthority = {
  canonicalIdentity: null,
  profileId: "requester",
  scopes: ["operator.admin"],
  grant: decideTurnGrant(["operator.admin"]),
};

function job(overrides: Partial<CronStoredJob> = {}): CronStoredJob {
  return {
    id: "job-1",
    agentId: "main",
    name: "Job",
    enabled: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "work", toolsAllow: ["*"] },
    delivery: { mode: "none" },
    state: {},
    ...overrides,
  } as CronStoredJob;
}

const RUN = {
  cfg: {},
  agentId: "main",
  runId: "run-1",
  runSessionKey: "agent:main:cron:job-1:run:s1",
  toolsAllow: ["*"],
};

function admit(stored: CronStoredJob) {
  return admitScheduledOccurrence({ cfg: {}, job: stored, agentId: "main", trigger: "cron" });
}

async function mint(stored: CronStoredJob) {
  const occurrence = await admit(stored);
  return { occurrence, minted: await occurrence.mint(RUN) };
}

beforeEach(() => {
  readSessionEntryInWorker.mockReset();
  prepareSessionGenerationFacts.mockClear();
  generationRelease.mockReset();
  generationAssert.mockReset();
});

afterEach(resetCronActiveJobs);

const LINKED_JOB = {
  owner: { agentId: "main", sessionKey: PARENT_KEY, accountId: "default" },
  scheduledToolPolicy: {
    version: 1 as const,
    mode: "account" as const,
    ownerSessionKey: PARENT_KEY,
    ownerAccountId: "default",
  },
  sourceConversation: {
    sessionKey: PARENT_KEY,
    sessionId: "parent-session",
    lifecycleRevision: "rev-1",
  },
};

describe("admitScheduledOccurrence", () => {
  it.each([
    ["cron", "isolated", undefined, ["other"]],
    ["cron", "session:agent:main:named", { channel: "telegram", to: "123" }, ["other"]],
    ["cron", "main", { channel: "telegram", to: "123" }, ["other"]],
    ["cron", "current", { channel: "telegram", to: "123" }, ["other"]],
    ["event", "isolated", undefined, ["other"]],
    ["event", "session:agent:main:hook", undefined, ["other"]],
    ["event", "session:agent:main:hook", { channel: "telegram", to: "123" }, undefined],
  ] as const)(
    "scopes Telegram senders for %s %s runs with route %j",
    async (trigger, sessionTarget, executionSessionDelivery, blocked) => {
      const cfg: OpenClawConfig = {
        bindings: [
          { agentId: "main", match: { channel: "telegram", accountId: "own" } },
          { agentId: "operations", match: { channel: "telegram", accountId: "OTHER" } },
          { agentId: "operations", match: { channel: "telegram", accountId: "shared" } },
          { agentId: "main", match: { channel: "telegram", accountId: "shared" } },
          {
            agentId: "operations",
            match: {
              channel: "telegram",
              accountId: "peer-only",
              peer: { kind: "direct", id: "123" },
            },
          },
          {
            agentId: "main",
            match: { channel: "telegram", accountId: "other", peer: { kind: "direct", id: "123" } },
          },
          { agentId: "main", match: { channel: "telegram", accountId: "*" } },
        ],
      };
      if (sessionTarget === "current") {
        readSessionEntryInWorker.mockResolvedValue({
          sessionId: LINKED_JOB.sourceConversation.sessionId,
        });
      }
      const occurrence = await admitScheduledOccurrence({
        cfg,
        job: job({ ...(sessionTarget === "current" ? LINKED_JOB : {}), sessionTarget }),
        agentId: "main",
        trigger,
        ingressBoundary: "gateway.hooks.agent",
      });
      const run = await occurrence.mint({ ...RUN, cfg, executionSessionDelivery });
      if (sessionTarget === "current") {
        expect(run.result).toMatchObject({ status: "ready", facts: { placement: "child" } });
      }
      const instance = createOperationalRunInstanceRef(RUN.runId);
      try {
        run.bind(instance, () => {});
        const targets = readScheduledToolTargets({ operationalRunInstance: instance });
        expect(targets).toBeDefined();
        expect(targets?.telegramPostingRestrictions?.map((rule) => rule.accountId)).toEqual(
          blocked,
        );
      } finally {
        run.release();
        occurrence.release();
      }
    },
  );

  it("rechecks a stored Discord requester's owner status for each occurrence", async () => {
    readSessionEntryInWorker.mockResolvedValue({
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
    });
    const stored = job({
      ...LINKED_JOB,
      toolsAllowProvenance: {
        version: 1,
        source: "authenticated-requester",
        channelRequester: {
          version: 1,
          channel: "discord",
          accountId: "default",
          senderId: "100000000000000001",
        },
      },
    });

    for (const [senderId, owner] of [
      ["100000000000000001", true],
      ["100000000000000002", false],
    ] as const) {
      const cfg = { commands: { ownerAllowFrom: [`discord:${senderId}`] } };
      setRuntimeConfigSnapshot(cfg);
      const occurrence = await admitScheduledOccurrence({
        cfg,
        job: stored,
        agentId: "main",
        trigger: "cron",
      });
      try {
        expect((await occurrence.mint({ ...RUN, cfg })).result).toMatchObject({
          status: "ready",
          facts: {
            authority: { owner, basis: "channel-owner" },
            resources: { memory: { source: "parent", owner } },
          },
        });
      } finally {
        occurrence.release();
      }
    }
  });

  it("admits a stored profile requester through its named role", () =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      readSessionEntryInWorker.mockResolvedValue({
        sessionId: "parent-session",
        lifecycleRevision: "rev-1",
      });
      const role = (
        scopes: GatewayOperatorRoleDefinition["scopes"],
        agents: GatewayOperatorRoleDefinition["agents"] = "*",
      ) => ({
        scopes,
        agents,
        sessions: { others: "none" as const },
      });
      const cfg = {
        gateway: {
          roles: {
            default: "member",
            definitions: {
              admin: role(["operator.admin"]),
              "research-admin": role(["operator.admin"], ["research"]),
              member: role(["operator.read", "operator.write"]),
            },
          },
        },
      } satisfies OpenClawConfig;
      setRuntimeConfigSnapshot(cfg);
      const profile = ensureProfileForEmail("scheduled-requester@example.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const stored = job({ ...LINKED_JOB, ownerProfileId: profile.id });
      // An admin role is the owner on every entry its agents allow; a role that does not allow the
      // job's agent refuses the occurrence; a member role and an untiered install keep the answer
      // they had before admission decided it.
      for (const [assigned, roles, expected] of [
        [
          "admin",
          cfg,
          { status: "ready", facts: { authority: { owner: true, basis: "profile-role" } } },
        ],
        ["research-admin", cfg, { status: "fail", error: expect.stringContaining('agent "main"') }],
        [
          "member",
          cfg,
          { status: "ready", facts: { authority: { owner: false, basis: "profile-role" } } },
        ],
        [
          "member",
          {},
          { status: "ready", facts: { authority: { owner: true, basis: "profile-role" } } },
        ],
      ] as const) {
        setUserProfileRole(profile.id, assigned);
        setRuntimeConfigSnapshot(roles);
        const marker = markCronJobActive(stored.id);
        const occurrence = await admitScheduledOccurrence({
          cfg: roles,
          job: stored,
          agentId: "main",
          trigger: "cron",
        });
        try {
          const admitted = occurrence.admitRequester({ agentId: "main" });
          if (expected.status === "fail") {
            await expect(admitted).rejects.toThrow('agent "main"');
          } else {
            await expect(admitted).resolves.toBeUndefined();
            expect(marker?.operatorProfileId).toBe(profile.id);
          }
          expect((await occurrence.mint({ ...RUN, cfg: roles })).result).toMatchObject(expected);
        } finally {
          occurrence.release();
        }
      }
    }));

  it("limits a run to the tools of the owner it is admitted as", () =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      readSessionEntryInWorker.mockResolvedValue({
        sessionId: "parent-session",
        lifecycleRevision: "rev-1",
      });
      const [alice, bob] = ["alice", "bob"].map(
        (name) => ensureProfileForEmail(`${name}@example.test`).id,
      ) as [string, string];
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const role = (scopes: GatewayOperatorRoleDefinition["scopes"]) => ({
        scopes,
        agents: "*" as const,
        sessions: { others: "none" as const },
      });
      const limits = {
        tools: {
          toolsBySender: { [`id:${bob}`]: { deny: ["exec"] }, "*": { deny: ["exec"] } },
        },
      } satisfies OpenClawConfig;
      const withRoles = {
        ...limits,
        gateway: {
          roles: {
            default: "member",
            definitions: {
              admin: role(["operator.admin"]),
              member: role(["operator.read", "operator.write"]),
            },
          },
        },
      } satisfies OpenClawConfig;
      const madeBy = (id: string) => ({
        ownerProfileId: id,
        createdActor: { type: "human", source: "profile", id } as const,
      });
      const cases: [string, OpenClawConfig, "admin" | "member", Partial<CronStoredJob>, boolean][] =
        [
          ["named member", withRoles, "member", madeBy(bob), false],
          ["member under the wildcard", withRoles, "member", madeBy(alice), false],
          ["administrator", withRoles, "admin", madeBy(alice), true],
          [
            "administrator's limited job",
            withRoles,
            "admin",
            { ...madeBy(alice), scopeLimit: ["operator.write"] },
            false,
          ],
          ["Gateway without roles", limits, "member", madeBy(bob), true],
          [
            "limited job on a Gateway without roles",
            limits,
            "member",
            { ...madeBy(bob), scopeLimit: ["operator.write"] },
            false,
          ],
          ["no limits", {}, "member", madeBy(bob), true],
        ];
      for (const [name, cfg, assigned, recorded, allowed] of cases) {
        setUserProfileRole(alice, assigned);
        setRuntimeConfigSnapshot(cfg);
        const stored = job({
          scheduledToolPolicy: { version: 1, mode: "trusted" },
          ...recorded,
          payload: { kind: "agentTurn", message: "work", toolsAllow: ["exec", "read"] },
        });
        const occurrence = await admitScheduledOccurrence({
          cfg,
          job: stored,
          agentId: "main",
          trigger: "cron",
        });
        try {
          const minted = await occurrence.mint({
            ...RUN,
            cfg,
            toolsAllow: ["exec", "read"],
          });
          expect(minted.result.status, name).toBe("ready");
          const profile = resolveConversationCapabilityProfile({
            config: cfg,
            agentId: "main",
            sessionKey: RUN.runSessionKey,
            scheduledToolPolicy: resolveCronJobToolPolicyContext(
              stored,
              ["exec", "read"],
              occurrence.ownerSender?.(),
            ),
          });
          const permitted = ["exec", "read"].filter((tool) =>
            isConversationToolAllowed(profile, tool),
          );
          expect(permitted, name).toEqual(allowed ? ["exec", "read"] : ["read"]);
        } finally {
          occurrence.release();
        }
      }
    }));

  it.each(["id:profile-bob", "channel:telegram:4242"])(
    "limits a job made in a linked chat by the owner's entry %s",
    (entry) => {
      const cfg: OpenClawConfig = {
        tools: { toolsBySender: { [entry]: { deny: ["exec"] }, "*": {} } },
      };
      const stored = job({
        ownerProfileId: "profile-bob",
        scheduledToolPolicy: { version: 1, mode: "trusted" },
        toolsAllowProvenance: {
          version: 1,
          source: "authenticated-requester",
          channelRequester: {
            version: 1,
            channel: "telegram",
            accountId: "default",
            senderId: "4242",
          },
        },
      });
      const profile = resolveConversationCapabilityProfile({
        config: cfg,
        agentId: "main",
        sessionKey: RUN.runSessionKey,
        scheduledToolPolicy: resolveCronJobToolPolicyContext(
          stored,
          ["exec", "read"],
          resolveCronOwnerSender(cfg, stored),
        ),
      });
      expect(["exec", "read"].filter((tool) => isConversationToolAllowed(profile, tool))).toEqual([
        "read",
      ]);
    },
  );

  it("applies linked channel restrictions and preserves configured owners", () =>
    withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      readSessionEntryInWorker.mockResolvedValue({
        sessionId: "parent-session",
        lifecycleRevision: "rev-1",
      });
      const email = "channel-scheduler@example.test";
      const profile = ensureProfileForEmail(email);
      const sender = { channelId: "discord", accountId: "default", senderId: "scheduler" };
      linkUserChannelIdentity(profile.id, sender);
      const channelRequester = {
        version: 1 as const,
        channel: sender.channelId,
        accountId: sender.accountId,
        senderId: sender.senderId,
      };
      const stored = job({
        ...LINKED_JOB,
        payload: { kind: "script", script: "return {};", toolsAllow: ["exec"] },
        toolsAllowProvenance: { version: 1, source: "authenticated-requester", channelRequester },
      });
      const restricted: OpenClawConfig = {
        gateway: { auth: { identityScopes: { [email]: ["operator.read", "operator.cron"] } } },
      };
      const refusal = {
        status: "fail",
        error: expect.stringContaining("Your role on this Gateway does not allow it"),
      };
      const cases: [OpenClawConfig, string[], Record<string, unknown>][] = [
        [restricted, ["exec"], refusal],
        [restricted, ["sessions_history"], { status: "ready" }],
        [
          {
            gateway: {
              roles: {
                default: "blocked",
                definitions: { blocked: { agents: "*", sessions: { others: "none" }, scopes: [] } },
              },
            },
          },
          [],
          refusal,
        ],
        [
          { ...restricted, commands: { ownerAllowFrom: ["discord:scheduler"] } },
          ["exec"],
          { status: "ready", facts: { authority: { owner: true } } },
        ],
        [{}, ["exec"], { status: "ready", facts: { authority: { owner: false } } }],
      ];
      setRuntimeConfigSnapshot({});
      const machineOwned = await mint({ ...stored, ownerProfileId: GATEWAY_OWNER_PROFILE_ID });
      expect(machineOwned.minted.result).toMatchObject({ status: "ready" });
      machineOwned.occurrence.release();
      for (const [cfg, toolsAllow, expected] of cases) {
        setRuntimeConfigSnapshot(cfg);
        const marker = markCronJobActive(stored.id);
        const occurrence = await admitScheduledOccurrence({
          cfg,
          job: stored,
          agentId: "main",
          trigger: "cron",
        });
        try {
          const minted = await occurrence.mint({ ...RUN, cfg, toolsAllow });
          expect(minted.result).toMatchObject(expected);
          if (toolsAllow[0] === "sessions_history") {
            expect(marker?.operatorProfileId).toBe(profile.id);
          }
        } finally {
          occurrence.release();
        }
      }
    }));

  it("binds the context to the admitted run and releases it on close", async () => {
    const { minted } = await mint(job({ scheduledToolPolicy: { version: 1, mode: "trusted" } }));
    expect(minted.result.status).toBe("ready");
    const admission = prepareCronRunAdmission({
      cfg: {},
      agentId: "main",
      runId: "run-1",
      sessionKey: "agent:main:cron:job-1:run:s1",
      jobId: "job-1",
      deliveryAttemptFence: null,
      scheduledExecution: minted,
    });
    const operatorRun = await admission.preparedRunAdmission.admit("embedded");
    expect(readScheduledMemoryParent(operatorRun.operationalRunInstance)).toBeUndefined();
    const context = admission.readScheduledExecution();
    expect(context).toMatchObject({
      jobId: "job-1",
      principal: { kind: "operator", basis: "trusted-policy" },
    });
    expect(() => context?.assertCurrent()).not.toThrow();
    admission.close();
    expect(admission.readScheduledExecution()).toBeUndefined();
  });

  it.each([true, false])(
    "carries job edit targets only under a live admitted owner (owner=%s)",
    async (owner) => {
      readSessionEntryInWorker.mockResolvedValue({
        sessionId: "parent-session",
        lifecycleRevision: "rev-1",
      });
      const stored = job({
        ...(owner
          ? { scheduledToolPolicy: { version: 1 as const, mode: "trusted" as const } }
          : LINKED_JOB),
        messageEditTargets: [
          {
            channel: "telegram",
            accountId: "default",
            target: "-1001:topic:1",
            messageId: "42",
          },
        ],
      });
      const { occurrence, minted } = await mint(stored);
      let current = true;
      const admission = prepareCronRunAdmission({
        cfg: {},
        agentId: "main",
        runId: RUN.runId,
        sessionKey: RUN.runSessionKey,
        jobId: stored.id,
        scheduledExecution: minted,
        toolsAllow: ["message"],
        scheduledToolPolicy: resolveCronJobToolPolicyContext(stored, ["message"]),
        deliveryAttemptFence: {
          beforeAttempt: async () => {},
          assertCurrent: () => {
            if (!current) {
              throw new Error("job revision changed");
            }
          },
        },
      });
      try {
        await admission.preparedRunAdmission.admit("embedded");
        const authority = resolveMessageActionTurnAuthorization({
          token: admission.messageActionTurnCapability,
          agentId: "main",
          runId: RUN.runId,
          sessionKey: RUN.runSessionKey,
        })?.scheduled;
        expect(authority?.messageEdits?.targets).toEqual(stored.messageEditTargets);
        const assertOwner = authority?.messageEdits?.assertOwnerCurrent;
        expect(assertOwner).toBeTypeOf("function");
        if (owner) {
          expect(assertOwner).not.toThrow();
        } else {
          expect(assertOwner).toThrow("requires a current owner-authorized run");
        }
        current = false;
        expect(authority?.assertCurrent).toThrow("job revision changed");
        admission.close();
        expect(authority?.assertCurrent).toThrow("turn capability is no longer active");
      } finally {
        admission.close();
        occurrence.release();
      }
    },
  );

  it("holds the parent generation for a linked job and releases it", async () => {
    readSessionEntryInWorker.mockResolvedValue({
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
    });
    const { occurrence, minted } = await mint(job(LINKED_JOB));
    expect(minted.result).toMatchObject({ status: "ready", facts: { placement: "child" } });
    expect(prepareSessionGenerationFacts).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: PARENT_KEY, sessionId: "parent-session" }),
    );
    minted.release();
    expect(generationRelease).not.toHaveBeenCalled();
    occurrence.release();
    expect(generationRelease).toHaveBeenCalledOnce();
  });

  it("exposes a child's board, media and memory parent for the run", async () => {
    readSessionEntryInWorker.mockResolvedValue({
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
    });
    const { occurrence, minted } = await mint(job(LINKED_JOB));
    const admission = prepareCronRunAdmission({
      cfg: {},
      agentId: "main",
      runId: "run-1",
      sessionKey: "agent:main:cron:job-1:run:s1",
      jobId: "job-1",
      deliveryAttemptFence: null,
      scheduledExecution: minted,
    });
    const admitted = await admission.preparedRunAdmission.admit("embedded");
    const targets = readScheduledToolTargets(admitted);
    expect(targets).toMatchObject({ boardSessionKey: PARENT_KEY, spawnSenderIsOwner: false });
    expect(() => targets?.assertCurrent()).not.toThrow();
    generationAssert.mockImplementationOnce(() => {
      throw new Error("parent reset");
    });
    expect(() => targets?.assertCurrent()).toThrow("parent reset");
    const memoryParent = {
      sessionKey: PARENT_KEY,
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
      senderIsOwner: false,
    };
    expect(readScheduledMemoryParent(admitted.operationalRunInstance)).toEqual(memoryParent);
    expect(resolveScheduledRunMemoryReceipt(minted.result)).toEqual(memoryParent);
    admission.close();
    expect(readScheduledToolTargets(admitted)).toBeUndefined();
    expect(readScheduledMemoryParent(admitted.operationalRunInstance)).toBeUndefined();
    expect(() => targets?.assertCurrent()).toThrow("settled");
    occurrence.release();
  });

  it("records no run-row receipt for an in-session run, which executes on its parent's row", async () => {
    readSessionEntryInWorker.mockResolvedValue({
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
    });
    const { occurrence, minted } = await mint(
      job({ ...LINKED_JOB, sessionTarget: `session:${PARENT_KEY}` }),
    );
    expect(minted.result).toMatchObject({ status: "ready", facts: { placement: "in-session" } });
    expect(resolveScheduledRunMemoryReceipt(minted.result)).toBeUndefined();
    occurrence.release();
  });

  it("reports a removed parent as a pause without throwing", async () => {
    readSessionEntryInWorker.mockResolvedValue(undefined);
    const { minted } = await mint(
      job({ sourceConversation: { sessionKey: PARENT_KEY, sessionId: "parent-session" } }),
    );
    expect(minted.result).toEqual({
      status: "pause",
      reason: "removed",
      parentSessionKey: PARENT_KEY,
    });
    expect(() =>
      prepareCronRunAdmission({
        cfg: {},
        agentId: "main",
        runId: RUN.runId,
        sessionKey: RUN.runSessionKey,
        jobId: "job-1",
        deliveryAttemptFence: null,
        scheduledExecution: minted,
      }),
    ).toThrow(
      "This automation did not run. Its conversation is unavailable. Recreate the automation from a chat that still has access.",
    );
    expect(prepareSessionGenerationFacts).not.toHaveBeenCalled();
  });

  it("turns a failed parent read into a fail result", async () => {
    readSessionEntryInWorker.mockRejectedValue(new Error("worker unavailable"));
    const { occurrence, minted } = await mint(
      job({ sourceConversation: { sessionKey: PARENT_KEY, sessionId: "parent-session" } }),
    );
    expect(minted.result).toEqual({ status: "fail", error: "worker unavailable" });
    expect(() => minted.release()).not.toThrow();
    expect(() => occurrence.release()).not.toThrow();
  });

  it("reads the parent once for every run the occurrence admits", async () => {
    readSessionEntryInWorker.mockResolvedValue({
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
    });
    const occurrence = await admit(job(LINKED_JOB));
    const first = await occurrence.mint(RUN);
    const retry = await occurrence.mint({ ...RUN, runId: "run-2" });
    expect(readSessionEntryInWorker).toHaveBeenCalledOnce();
    expect(prepareSessionGenerationFacts).toHaveBeenCalledOnce();
    expect(first.result).toMatchObject({
      status: "ready",
      facts: { occurrence: { runId: "run-1" } },
    });
    expect(retry.result).toMatchObject({
      status: "ready",
      facts: { occurrence: { runId: "run-2" } },
    });
    occurrence.release();
  });

  it.each([undefined, "recorded-requester"])(
    "keeps invocation-bound authority without serialized source (%s)",
    async (profileId) => {
      const occurrence = await admit(
        job(profileId ? { createdActor: { type: "human", source: "profile", id: profileId } } : {}),
      );
      try {
        for (const scopes of [["operator.admin"], ["operator.cron"]]) {
          const grant = decideTurnGrant(scopes);
          const operatorAuthority = { ...RESTORED_OPERATOR, scopes, grant };
          expect((await occurrence.mint({ ...RUN, operatorAuthority })).result).toMatchObject({
            status: "ready",
            facts: { authority: { owner: grant.owner } },
          });
        }
      } finally {
        occurrence.release();
      }
    },
  );

  it("gives main-session jobs an in-session context on the main session", async () => {
    const { minted } = await mint(
      job({
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "check in" },
        owner: { agentId: "main", sessionKey: "agent:main:main" },
      }),
    );
    expect(readSessionEntryInWorker).not.toHaveBeenCalled();
    expect(minted.result).toMatchObject({
      status: "ready",
      facts: { placement: "in-session", principal: { kind: "unbound-parent" } },
    });
  });

  it("reads a key-only job's conversation for memory without holding its generation", async () => {
    readSessionEntryInWorker.mockResolvedValue({ sessionId: "parent-session" });
    const { occurrence, minted } = await mint(job({ owner: LINKED_JOB.owner }));
    expect(occurrence.pause).toBeUndefined();
    expect(occurrence.childParent).toBeUndefined();
    expect(prepareSessionGenerationFacts).not.toHaveBeenCalled();
    expect(minted.result).toMatchObject({
      status: "ready",
      facts: {
        placement: "detached",
        resources: { memory: { source: "parent", parent: { sessionKey: PARENT_KEY } } },
      },
    });
    occurrence.release();
  });

  it("runs a key-only job with its own memory when the conversation read fails", async () => {
    readSessionEntryInWorker.mockRejectedValue(new Error("worker unavailable"));
    const { occurrence, minted } = await mint(job({ owner: LINKED_JOB.owner }));
    expect(occurrence.pause).toBeUndefined();
    expect(minted.result).toMatchObject({
      status: "ready",
      facts: { resources: { memory: { source: "run-session" } } },
    });
    occurrence.release();
  });
});

describe("occurrence pause", () => {
  const linked = job({
    name: "Nightly ingest",
    sourceConversation: {
      sessionKey: PARENT_KEY,
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
    },
  });

  it("does not read anything for jobs without a parent", async () => {
    expect((await admit(job())).pause).toBeUndefined();
    expect(readSessionEntryInWorker).not.toHaveBeenCalled();
  });

  it.each([
    ["removed", undefined],
    ["archived", { sessionId: "parent-session", lifecycleRevision: "rev-1", archivedAt: 1 }],
  ] as const)("pauses when the parent is %s", async (reason, entry) => {
    readSessionEntryInWorker.mockResolvedValue(entry);
    const occurrence = await admit(linked);
    expect(occurrence.pause).toEqual({ reason, parentSessionKey: PARENT_KEY });
    expect(prepareSessionGenerationFacts).not.toHaveBeenCalled();
  });

  it("binds a run to its parent when the worktree needs restoring", async () => {
    readSessionEntryInWorker.mockResolvedValue({
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
      worktree: true,
      spawnedCwd: "/nonexistent/openclaw-test-worktree",
    });
    const occurrence = await admit(linked);
    expect(occurrence.pause).toBeUndefined();
    expect(occurrence.childParent?.binding).toMatchObject({
      sessionKey: PARENT_KEY,
      entry: { spawnedCwd: "/nonexistent/openclaw-test-worktree" },
    });
    occurrence.release();
  });

  it.each([
    ["edited", { sessionId: "edited-session", lifecycleRevision: "rev-1" }],
    ["reset", { sessionId: "parent-session", lifecycleRevision: "rev-2" }],
  ])("keeps a child bound to its parent after the parent is %s", async (_, row) => {
    const parentEntry = { ...row, sandbox: "required" as const, spawnedCwd: "/work/project" };
    readSessionEntryInWorker.mockResolvedValue(parentEntry);
    const occurrence = await admit(linked);
    expect(occurrence.pause).toBeUndefined();
    expect(occurrence.childParent).toMatchObject({
      binding: { sessionKey: PARENT_KEY, entry: parentEntry },
      sandbox: "required",
    });
    expect(prepareSessionGenerationFacts).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: PARENT_KEY, ...row }),
    );
    expect((await occurrence.mint(RUN)).result).toMatchObject({
      status: "ready",
      facts: {
        principal: { kind: "parent", parent: { sessionKey: PARENT_KEY, ...row } },
        resources: { sandbox: { required: true } },
      },
    });
    occurrence.release();
  });

  it("runs when the parent is current", async () => {
    readSessionEntryInWorker.mockResolvedValue({
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
    });
    const occurrence = await admit(linked);
    expect(occurrence.pause).toBeUndefined();
    occurrence.release();
  });

  it("hands a child run its current parent's bound row, sandbox requirement and live check", async () => {
    const parentEntry = {
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
      sandbox: "required" as const,
      spawnedCwd: "/work/project",
    };
    readSessionEntryInWorker.mockResolvedValue(parentEntry);
    const occurrence = await admit(linked);
    expect(occurrence.childParent).toEqual({
      binding: { sessionKey: PARENT_KEY, entry: parentEntry },
      sandbox: "required",
      assertCurrent: expect.any(Function),
      signal: expect.any(AbortSignal),
    });
    expect(() => occurrence.childParent?.assertCurrent()).not.toThrow();
    generationAssert.mockImplementationOnce(() => {
      throw new Error("parent reset");
    });
    expect(() => occurrence.childParent?.assertCurrent()).toThrow("parent reset");
    occurrence.release();
    expect(() => occurrence.childParent?.assertCurrent()).toThrow("settled");
  });

  it("aborts a bound child's signal once a parent row change ends the parent", async () => {
    readSessionEntryInWorker.mockResolvedValue({
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
      spawnedCwd: "/work/project",
    });
    const occurrence = await admit(linked);
    const signal = occurrence.childParent?.signal;
    const reset = new Error("parent reset");
    generationAssert.mockImplementation(() => {
      throw reset;
    });
    sessionChanges.invalidate({ sessionKey: "agent:main:dashboard:other", storePath: "/s" });
    expect(signal?.aborted).toBe(false);
    sessionChanges.invalidate({ sessionKey: PARENT_KEY, storePath: "/s" });
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBe(reset);
    occurrence.release();
  });

  it("keeps a bound child's signal live while the parent stays current and after settlement", async () => {
    readSessionEntryInWorker.mockResolvedValue({
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
      spawnedCwd: "/work/project",
    });
    const occurrence = await admit(linked);
    const signal = occurrence.childParent?.signal;
    sessionChanges.invalidate({ sessionKey: PARENT_KEY, storePath: "/s" });
    expect(signal?.aborted).toBe(false);
    occurrence.release();
    generationAssert.mockImplementation(() => {
      throw new Error("parent reset");
    });
    sessionChanges.invalidate({ sessionKey: PARENT_KEY, storePath: "/s" });
    expect(signal?.aborted).toBe(false);
  });

  it("hands an unbound parent's child only its sandbox requirement", async () => {
    readSessionEntryInWorker.mockResolvedValue({
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
      sandbox: "required",
    });
    const occurrence = await admit(linked);
    expect(occurrence.childParent).toEqual({
      sandbox: "required",
      assertCurrent: expect.any(Function),
    });
    occurrence.release();
  });

  it("leaves an in-session job's own binding to the session it runs in", async () => {
    readSessionEntryInWorker.mockResolvedValue({
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
    });
    const occurrence = await admit({ ...linked, sessionTarget: `session:${PARENT_KEY}` });
    expect(occurrence.childParent).toBeUndefined();
    occurrence.release();
  });

  it("never pauses on a failed read", async () => {
    readSessionEntryInWorker.mockRejectedValue(new Error("worker unavailable"));
    expect((await admit(linked)).pause).toBeUndefined();
  });

  it("names the parent and the repair in the notice", () => {
    const text = buildScheduledParentPauseNotice({
      job: { id: "job-1", name: `${"a".repeat(119)}📊 tail` },
      pause: { reason: "archived", parentSessionKey: PARENT_KEY },
    });
    expect(text).toContain(`Automation "${"a".repeat(119)}" is paused`);
    expect(text).toContain(`\`${PARENT_KEY}\`, is unavailable: it was archived.`);
    expect(text).toContain("openclaw automations enable job-1");
  });
});
