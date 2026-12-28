import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChannelParticipantAdmissionEvidence } from "../../../test/helpers/channel-admission-evidence.js";
import { resolveRequesterConversationToolPolicy } from "../../agents/requester-tool-policy.js";
import * as policy from "../../agents/tool-policy.js";
import * as identity from "../../audit/execution-identity-admission.js";
import * as admission from "../../channels/message-access/admission-evidence.js";
import * as ingress from "../../gateway/local-user-ingress.js";
import { applyRunHydrationSuppression, readPersistedMediaFacts } from "../../media/media-facts.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import { bindCommandOwnerAuthority, getCommandOwnerAuthority } from "../command-owner-authority.js";
import { runActiveReplySteer } from "./agent-runner-steer-adoption.js";
import { createSteerParams } from "./agent-runner-steer-adoption.test-support.js";
import { prepareChannelRunAdmission } from "./channel-run-admission.js";
import { createQueueCase } from "./queue.case.test-support.js";
import type { FollowupRun } from "./queue.js";
import {
  createQueueTestRun,
  installQueueRuntimeErrorSilencer,
  rejectQueuePreparation,
} from "./queue.test-helpers.js";
import { resolveFollowupDeliveryStorageKey } from "./queue/delivery-context.js";
import { clearFollowupQueue } from "./queue/state.js";
import { prepareReplyToolAuthority } from "./reply-tool-authority.js";
const evidenceCleanups = new Set<() => void>();
function trackedQueue(...args: Parameters<typeof createQueueCase>) {
  const q = createQueueCase(...args);
  evidenceCleanups.add(() => clearFollowupQueue(q.key, "reset"));
  return q;
}
const image = (data: string, mimeType: string) => ({ type: "image" as const, data, mimeType });
const skill = (name: string, directory = name) => ({
  name,
  path: `/tmp/skills/${directory}/SKILL.md`,
});
const carrierRun = {
  provider: "openai",
  model: "gpt-route",
  memberRoleIds: ["operator", "member"],
  trustedInternalHandoff: {
    kind: "subagent-completion",
    sourceSessionKey: "agent:child",
    targetSessionKey: "agent:parent",
    targetSessionId: "session-1",
    provider: "openai",
    model: "gpt-route",
  },
  scheduledToolPolicy: { version: 1, mode: "trusted" },
  runtimePluginToolGrant: { pluginId: "workboard", toolNames: ["workboard_complete"] },
} satisfies Partial<FollowupRun["run"]>;
afterEach(() => {
  for (const cleanup of [...evidenceCleanups].toReversed()) {
    cleanup();
  }
  evidenceCleanups.clear();
});
it("drains the complete parked image turn after active steering rejects it", async () => {
  const q = trackedQueue();
  const key = q.key;
  const run = createQueueTestRun({ prompt: "  caption\n", messageId: key });
  Object.assign(run.run, {
    agentId: "main",
    sessionKey: key,
    messageProvider: "telegram",
    senderId: "media-requester",
  });
  run.images = [image("inline-png", "image/png")];
  run.imageOrder = ["offloaded", "inline"];
  run.media = [{ path: "/tmp/stored.png", contentType: "image/png" }, { kind: "image" }];
  const expectedMedia = structuredClone([run.prompt, run.images, run.imageOrder, run.media]);
  const recorder = createUserTurnTranscriptRecorder({
    input: { text: run.prompt, media: run.media },
    target: () => undefined,
  });
  run.userTurnTranscriptRecorder = recorder;
  const operation = createReplyOperation({
    sessionKey: key,
    sessionId: run.run.sessionId,
    resetTriggered: false,
  });
  await operation.bindToolAuthoritySnapshotAsync(prepareReplyToolAuthority(run));
  const toolAuthorityFingerprint = await operation.bindToolAuthorityRouteAsync(run.run);
  const reject = vi
    .fn<() => Promise<never>>()
    .mockRejectedValue(new Error("no active turn to steer"));
  operation.attachBackend({
    kind: "embedded",
    supportsTranscriptCommitWait: true,
    supportsQueueMessageImages: true,
    toolAuthorityFingerprint,
    cancel: vi.fn(),
    messageInjectionV2: {
      version: 2,
      isAvailable: () => true,
      queueMessage: async (_text, _options, assertCurrent) => {
        assertCurrent();
        await reject();
      },
    },
  });
  operation.setPhase("running");
  try {
    await expect(
      runActiveReplySteer(
        createSteerParams(key, run, operation, {
          sourceTurnId: run.messageId,
          runFollowup: q.runFollowup,
        }),
      ),
    ).resolves.toBe("handled");
    expect(reject).toHaveBeenCalledOnce();
    operation.complete();
    await q.done.promise;
    expect(q.calls).toHaveLength(1);
    const fallback = q.calls[0]!;
    expect([fallback.prompt, fallback.images, fallback.imageOrder, fallback.media]).toEqual(
      expectedMedia,
    );
    expect(fallback.userTurnTranscriptRecorder).toBe(recorder);
    expect(recorder.hasPersisted()).toBe(false);
  } finally {
    operation.complete();
  }
});

it("keeps participant evidence out of sender-scoped collect routing", () => {
  const audit = admission.createChannelAdmissionAudit({ enabled: true });
  evidenceCleanups.add(() => audit.close());
  const runs = ["person-1", "person-2"].map((senderId) => {
    const item = createQueueTestRun({
      prompt: `from ${senderId}`,
      originatingChannel: "slack",
      originatingTo: "channel:A",
    });
    item.channelAdmissionEvidence = createChannelParticipantAdmissionEvidence({
      audit,
      channelId: "slack",
      accountId: "default",
      participantId: senderId,
    });
    item.run = {
      ...item.run,
      senderId,
      senderE164: `+1555000${senderId.at(-1)}`,
      senderIsOwner: false,
    };
    return item;
  });

  expect(resolveFollowupDeliveryStorageKey(runs[0]!)).not.toBe(
    resolveFollowupDeliveryStorageKey(runs[1]!),
  );
});

it.each(["same", "mixed", "staged"] as const)("preserves deferred %s media", async (kind) => {
  const mixed = kind === "mixed";
  const staged = kind === "staged";
  const audit = admission.createChannelAdmissionAudit({ enabled: true });
  evidenceCleanups.add(() => audit.close());
  const q = trackedQueue({ mode: "collect", debounceMs: 0 }, 2);
  const turns = [
    ["a", "first", "/tmp/a.png", "image/png"],
    ["b", "second", "/tmp/b.pdf", "application/pdf"],
  ] as const;
  const media = turns.map((turn) => ({ path: turn[2], contentType: turn[3] }));
  const requesterOrigin = {
    sessionKey: "agent:main:test:group:shared",
    messageProvider: "test",
    accountId: "default",
    senderId: "ambiguous-transport-sender",
    senderE164: "+15550000000",
  };
  const owner = {
    channelPrincipal: {
      channelId: "test",
      accountId: "default",
      senderId: requesterOrigin.senderId,
    },
    recoveryReference: { version: 2 as const, id: "11111111-1111-4111-8111-111111111111" },
    isCurrent: () => true,
  };
  for (const [skillName, label, path, contentType] of turns) {
    const mediaNote = `[media attached: ${path} (${contentType})]`;
    const prompt = mediaNote + "\n" + (staged ? "private caption" : label);
    const run = createQueueTestRun({ prompt, mediaNote });
    run.toolsAllow = policy.attachToolAllowlistIntersection(
      ["exec"],
      [["exec"], ["exec", "message"]],
    );
    run.disableTools = true;
    run.run = { ...run.run, ...structuredClone(carrierRun) };
    run.run.requesterOrigin = { ...requesterOrigin };
    bindCommandOwnerAuthority(run.run, owner);
    if (mixed) {
      Object.assign(run, { originatingChannel: "test", originatingTo: "room:shared" });
      Object.assign(run.run, {
        senderId: "ambiguous-transport-sender",
        senderName: "Ambiguous Sender",
        senderUsername: "ambiguous",
        senderE164: "+15550000000",
        senderIsOwner: true,
        traceAuthorized: true,
        ownerNumbers: ["+15550000000"],
      });
    }
    run.images = [image(path, contentType)];
    run.imageOrder = ["inline"];
    run.media = [{ path, contentType }];
    if (staged) {
      const recorder = createUserTurnTranscriptRecorder({
        target: createTestUserTurnTranscriptTarget(),
        input: { text: skillName === "a" ? label : "", media: run.media },
      });
      recorder.getPendingInputMessage = () => recorder.message;
      run.userTurnTranscriptRecorder = recorder;
    }
    run.explicitSkillSelections = [
      skill(skillName),
      skill(`shared-${skillName === "a" ? "first" : "last"}`, "shared"),
    ];
    run.channelAdmissionEvidence = createChannelParticipantAdmissionEvidence({
      audit,
      channelId: "test",
      participantId: mixed ? skillName : "person-1",
    });
    q.add(run);
  }
  q.start(async (run) => {
    q.calls.push(run);
    if (q.calls.length === 1) {
      rejectQueuePreparation(run, new Error("Synthetic pre-admission preparation failure"));
    }
    q.done.resolve();
  });
  await q.done.promise;
  const senderSuffix = mixed ? " (from Ambiguous Sender)" : "";
  const expectedPrompt = [
    "[Queued messages while agent was busy]",
    ...turns.map(
      ([, label, path, type], i) =>
        `---\nQueued #${i + 1}${senderSuffix}\n[media attached: ${path} (${type})]${staged && i === 1 ? "" : `\n${label}`}`,
    ),
  ].join("\n\n");
  expect(q.calls.map((run) => run.prompt)).toEqual([expectedPrompt, expectedPrompt]);
  for (const run of q.calls) {
    expect([run.media, run.images, run.imageOrder, run.toolsAllow, run.disableTools]).toEqual([
      media,
      media.map(({ path, contentType }) => image(path, contentType)),
      ["inline", "inline"],
      ["exec"],
      true,
    ]);
    expect(run.explicitSkillSelections).toEqual([
      skill("a"),
      skill("shared-last", "shared"),
      skill("b"),
    ]);
    expect(
      run.toolsAllow ? policy.readToolAllowlistIntersection(run.toolsAllow) : undefined,
    ).toEqual([["exec"], ["exec", "message"]]);
    expect(run.run).toMatchObject(carrierRun);
    expect(run.run.requesterOrigin).toEqual({
      ...requesterOrigin,
      ...(mixed ? { senderId: undefined, senderE164: undefined } : {}),
    });
    if (mixed) {
      expect(getCommandOwnerAuthority(run.run)).toMatchObject({
        channelPrincipal: undefined,
        recoveryReference: undefined,
      });
      expect(getCommandOwnerAuthority(run.run)?.isCurrent()).toBe(false);
    } else {
      expect(getCommandOwnerAuthority(run.run)).toMatchObject({
        channelPrincipal: owner.channelPrincipal,
        recoveryReference: owner.recoveryReference,
      });
      expect(getCommandOwnerAuthority(run.run)?.isCurrent()).toBe(true);
    }
    if (mixed) {
      expect(run.run).toMatchObject({
        senderId: undefined,
        senderName: undefined,
        senderUsername: undefined,
        senderE164: undefined,
        senderIsOwner: false,
        traceAuthorized: false,
        ownerNumbers: [],
      });
    }
  }
  if (!mixed) {
    expect(
      admission.compareChannelAdmissionParticipants(
        q.calls.map((run) => run.channelAdmissionEvidence),
      ),
    ).toBe("same");
  }
  expect(
    admission.consumeChannelAdmissionEvidence(q.calls[1]?.channelAdmissionEvidence),
  ).toMatchObject(
    !mixed
      ? { ingressState: "present", invoker: { state: "present", kind: "person" } }
      : { ingressState: "unknown", invoker: { state: "unknown" } },
  );
});

it("keeps the last sender's alias tool exception out of a mixed-participant Signal batch", async () => {
  const audit = admission.createChannelAdmissionAudit({ enabled: true });
  evidenceCleanups.add(() => audit.close());
  const q = trackedQueue({ mode: "collect", debounceMs: 0 });
  const config = {
    channels: {
      signal: {
        groups: {
          g1: {
            toolsBySender: { "id:uuid:trusted": { allow: ["exec"] }, "*": { deny: ["exec"] } },
          },
        },
      },
    },
  };
  // Collect batches only one transport sender; distinct verified participants make it mixed.
  const senderId = "+15550001111";
  for (const [participantId, senderAliases] of [
    ["guest", undefined],
    ["trusted", ["uuid:trusted"]],
  ] as const) {
    const run = createQueueTestRun(
      { prompt: `from ${participantId}`, originatingChannel: "signal", originatingTo: "group:g1" },
      {
        senderId,
        senderE164: senderId,
        requesterOrigin: {
          sessionKey: "agent:main:signal:group:g1",
          messageProvider: "signal",
          chatType: "group",
          groupId: "g1",
          senderId,
          senderE164: senderId,
          senderAliases,
        },
      },
    );
    run.channelAdmissionEvidence = createChannelParticipantAdmissionEvidence({
      audit,
      channelId: "signal",
      participantId,
    });
    q.add(run);
  }
  await q.drain();

  expect(q.calls).toHaveLength(1);
  expect(q.calls[0]!.prompt).toContain("from guest");
  expect(q.calls[0]!.prompt).toContain("from trusted");
  const requesterOrigin = q.calls[0]!.run.requesterOrigin;
  expect(requesterOrigin?.senderAliases).toBeUndefined();
  expect(resolveRequesterConversationToolPolicy({ config, requesterOrigin })?.deny).toEqual([
    "exec",
  ]);
});

it.each([
  { name: "trace", first: { traceLevelOverride: "off" }, second: { traceLevelOverride: "raw" } },
  { name: "thinking", first: { thinkLevel: "low" }, second: { thinkLevel: "high" } },
  {
    name: "fast auto duration",
    first: { fastMode: "auto", fastModeAutoOnSeconds: 30, fastModeAutoOnSecondsOverride: true },
    second: { fastMode: "auto", fastModeAutoOnSeconds: 120, fastModeAutoOnSecondsOverride: true },
  },
] as const)("separates conflicting $name turns", async ({ first, second }) => {
  const q = trackedQueue({ cap: 20 }, 3);
  for (const [index, settings] of [first, second, second, first].entries()) {
    q.enqueue(
      { prompt: `task ${index}`, messageId: `choice-${index}` },
      { traceAuthorized: true, ...settings },
    );
  }
  await q.drain();
  expect(q.calls.map((run) => run.run)).toMatchObject([first, second, first]);
  for (const [index, texts] of [["task 0"], ["task 1", "task 2"], ["task 3"]].entries()) {
    for (const text of texts) {
      expect(q.calls[index]?.prompt).toContain(text);
    }
  }
});
it("pairs each collected source's run-only image skip with the transcript facts", async () => {
  const q = trackedQueue();
  const shared = { path: "/tmp/shared.png", contentType: "image/png" };
  for (const [prompt, skipped] of [
    ["one", false],
    ["two", true],
  ] as const) {
    q.add({
      ...createQueueTestRun({ prompt }),
      media: [
        skipped ? { ...shared, hydrationSuppressed: true, unresolvedThisTurn: true } : shared,
      ],
      userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
        input: { text: prompt, media: [shared] },
        target: createTestUserTurnTranscriptTarget(),
        updateMode: "none",
      }),
    });
  }
  await q.drain();
  expect(q.calls).toHaveLength(1);
  const message = await q.calls[0]?.userTurnTranscriptRecorder?.resolveMessage();
  const recorded = message ? readPersistedMediaFacts(message) : undefined;
  expect(
    applyRunHydrationSuppression(recorded ?? [], q.calls[0]?.media).map(
      (fact) => fact.hydrationSuppressed === true,
    ),
  ).toEqual([false, true]);
});
describe("queued Gateway attach evidence", () => {
  installQueueRuntimeErrorSilencer();
  const admissions: identity.ExecutionIdentityAdmissionWork[] = [];
  beforeEach(() => {
    admissions.length = 0;
    evidenceCleanups.add(
      identity.configureExecutionIdentityAdmissionSink((work) => {
        admissions.push(work);
        return true;
      }),
    );
  });
  async function admit(run: FollowupRun) {
    const prepared = prepareChannelRunAdmission({
      cfg: { logging: { audit: { executionIdentity: true } } },
      runId: "queued-attach",
      agentId: "main",
      ingressKind: "channel",
      boundary: "auto-reply.agent-runner",
      evidence: run.channelAdmissionEvidence,
      gatewayLocalUserIngress: run.gatewayLocalUserIngress,
    });
    try {
      await prepared.admit("embedded");
    } finally {
      prepared.close();
    }
  }
  const prepareIngress = (profileId: string) =>
    ingress.prepareGatewayLocalUserIngress({
      authMethod: "token",
      authenticatedUserExpected: true,
      profile: { profileId },
      isLocalClient: false,
    });
  function expectAdmission(profileId?: string) {
    expect(admissions).toMatchObject([
      {
        kind: "capture",
        envelope: {
          ingress: {
            kind: "gateway-client",
            boundary: "gateway.ws.authenticated-connect",
            state: profileId ? "present" : "unknown",
            ...(profileId ? { rawSourceRef: profileId } : {}),
          },
          invoker: profileId
            ? { state: "present", kind: "person", rawPrincipalRef: profileId }
            : { state: "unknown" },
          assurance: profileId
            ? [
                {
                  kind: "durable-profile",
                  rawEvidenceRef: profileId,
                  strength: "boundary-verified",
                },
              ]
            : expect.not.arrayContaining([expect.objectContaining({ kind: "durable-profile" })]),
        },
      },
    ]);
  }
  it.each(["matching", "mixed"] as const)(
    "preserves %s ingress and sender authority",
    async (kind) => {
      const q = trackedQueue({ cap: 20 });
      for (const index of [0, 1]) {
        const run = createQueueTestRun({ prompt: `queued ${index}` });
        run.gatewayLocalUserIngress = prepareIngress(
          kind === "mixed" && index === 1 ? "person-2" : "person-1",
        );
        run.run = { ...run.run, senderId: "transport", senderIsOwner: true };
        q.add(run);
      }
      await q.drain();
      const collected = q.calls[0]!;
      expect(collected.prompt).toContain("queued 0");
      expect(collected.prompt).toContain("queued 1");
      await admit(collected);
      expectAdmission(kind === "matching" ? "person-1" : undefined);
      expect(collected.run).toMatchObject({ senderId: "transport", senderIsOwner: true });
    },
  );

  it("retains the original attach snapshot when overflow delivery retries after profile replacement", async () => {
    const q = trackedQueue({ mode: "collect", debounceMs: 0, cap: 1, dropPolicy: "summarize" }, 1);
    const client = {};
    ingress.attachGatewayLocalUserIngress(client, prepareIngress("original-person"));
    const source = createQueueTestRun({ prompt: "overflow source" });
    source.gatewayLocalUserIngress = ingress.getGatewayLocalUserIngress(client);
    q.add(source);
    q.add(createQueueTestRun({ prompt: "surviving source" }));
    let attempts = 0;
    q.start(async (run) => {
      if (!run.prompt.includes("overflow source")) {
        q.done.resolve();
        return;
      }
      attempts += 1;
      if (attempts === 1) {
        ingress.attachGatewayLocalUserIngress(client, prepareIngress("replacement-person"));
        rejectQueuePreparation(run, new Error("Synthetic pre-admission preparation failure"));
      }
      await admit(run);
    });
    await q.done.promise;
    expect(attempts).toBe(2);
    expectAdmission("original-person");
  });
});
