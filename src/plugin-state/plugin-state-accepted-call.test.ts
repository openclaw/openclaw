import { expect, it as approvalTest } from "vitest";
import { createPreparedTestApprovalManager } from "../gateway/exec-approval-manager.test-support.js";
import { getOperatorApprovalDetailed } from "../gateway/operator-approval-store.js";
import type { ExecApprovalPreparedConsumption } from "../gateway/operator-approval-store.types.js";
import {
  ACCEPTED_CALL_CORE_OWNER,
  acceptedCallKey,
  acceptedCallNamespace,
  decodeAcceptedCallRecord,
  type AcceptedCallRecord,
} from "../plugins/service-session-work.accepted-call-record.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { stateTest } from "./plugin-state-fixtures.test-support.js";
import { seedPluginStateEntriesForTests } from "./plugin-state-store.test-helpers.js";
import {
  acceptPluginServiceCallInWorker,
  lookupPluginStateInWorker,
  settlePluginServiceCallInWorker,
} from "./plugin-state-worker-client.js";

const it = stateTest("plugin-state-accepted-call");
const scope = {
  pluginId: ACCEPTED_CALL_CORE_OWNER,
  namespace: acceptedCallNamespace("voice-call", "voicecall"),
};

function record(callId: string, overrides: Partial<AcceptedCallRecord> = {}): AcceptedCallRecord {
  return decodeAcceptedCallRecord({
    version: 1,
    pluginId: "voice-call",
    serviceId: "voicecall",
    identity: { callId, placementOperationId: `placement:${callId}` },
    physicalStateIdentity: "replaced-by-canonical-writer",
    target: { agentId: "main", sessionKey: "agent:main:voice", sessionId: "voice-session" },
    admission: {
      kind: "independent-provider",
      providerId: "twilio",
      verifiedRequestKey: `verified:${callId}`,
      providerCallId: `provider:${callId}`,
      toolConstraints: [["voice_call"]],
    },
    acceptedAt: 1,
    acceptedChildren: [],
    obligations: [{ id: `placement:${callId}`, kind: "placement", outcome: "pending" }],
    ...overrides,
  });
}

function owner(options: Parameters<typeof openOpenClawStateDatabase>[0] = {}) {
  const database = openOpenClawStateDatabase(options);
  const context = captureOpenClawStateWorkerContext({ ...options, path: database.path });
  const read = (value: AcceptedCallRecord) =>
    lookupPluginStateInWorker({ ...scope, key: acceptedCallKey(value.identity), context });
  const accept = (value: AcceptedCallRecord, approval?: ExecApprovalPreparedConsumption) =>
    acceptPluginServiceCallInWorker({
      ...scope,
      key: acceptedCallKey(value.identity),
      valueJson: JSON.stringify(value),
      context,
      ...(approval ? { approval } : {}),
    });
  const settle = (
    value: AcceptedCallRecord,
    outcome: "completed" | "failed" | "uncertain",
    confirmedNotRetained = false,
  ) =>
    settlePluginServiceCallInWorker({
      ...scope,
      key: acceptedCallKey(value.identity),
      identity: value.identity,
      change: { obligationId: value.identity.placementOperationId, outcome },
      confirmedNotRetained,
      context,
    });
  return { database, read, accept, settle };
}

it("publishes one exact receipt, refuses changed admission, and reuses the canonical provider call", async ({
  state: _state,
}) => {
  const db = owner();
  const first = record("one", { provider: { id: "twilio", callId: "CA-one" } });
  await expect(db.accept(first)).resolves.toMatchObject({
    status: "accepted",
    record: { identity: first.identity },
  });
  const acceptedBeforeChangedAdmission = await db.read(first);
  let changedAdmissionDispatched = false;
  const changedAdmission = db
    .accept({ ...first, target: { ...first.target, sessionId: "changed" } })
    .then(() => {
      changedAdmissionDispatched = true;
    });
  await expect(changedAdmission).rejects.toThrow("Failed to accept service call.");
  expect(changedAdmissionDispatched).toBe(false);
  expect(await db.read(first)).toEqual(acceptedBeforeChangedAdmission);
  await expect(db.accept(record("duplicate", { provider: first.provider }))).resolves.toMatchObject(
    { status: "existing", record: { identity: first.identity } },
  );
  expect(await db.read(record("duplicate"))).toBeUndefined();
  const withoutProvider = record("two");
  await db.accept(withoutProvider);
  await expect(
    db.accept({ ...withoutProvider, target: { ...withoutProvider.target, sessionId: "other" } }),
  ).rejects.toThrow();
  expect(await db.read(withoutProvider)).toMatchObject({ target: withoutProvider.target });
});

approvalTest("rolls approval consumption back with a failed receipt effect", async (test) => {
  const fixture = await createPreparedTestApprovalManager(test);
  await fixture.run(async () => {
    const db = owner(fixture.databaseOptions);
    const approval = fixture.manager.create(
      { command: "echo accepted-call" },
      60_000,
      "call-approval",
    );
    const registered = await fixture.manager.register(approval, 60_000);
    await fixture.manager.resolveDetailed(approval.id, "allow-once", {
      kind: "device",
      id: "reviewer",
    });
    await registered.decision;
    const consume = fixture.manager.prepareConsumeAllowOnce(approval.id, "actual-call-operation");
    expect(consume).not.toBeNull();
    if (!consume) {
      throw new Error("The real approval owner did not prepare consumption");
    }
    const missingParent = record("missing-parent");
    const child = record("child", { predecessor: missingParent.identity });
    await expect(db.accept(child, consume)).rejects.toThrow();
    expect(await db.read(child)).toBeUndefined();
    await expect(
      getOperatorApprovalDetailed({ id: approval.id, databaseOptions: fixture.databaseOptions }),
    ).resolves.toMatchObject({
      outcome: "found",
      record: { consumedAtMs: null, consumedBy: null },
    });
    await db.accept(missingParent);
    await expect(db.accept(child, consume)).resolves.toMatchObject({
      status: "accepted",
      consumedApproval: { consumedBy: "actual-call-operation" },
    });
    expect(approval.consumedBy).toBe("actual-call-operation");
    await expect(db.accept(child)).resolves.toMatchObject({ status: "existing" });
  });
});

it("retains uncertain effects and serializes child completion before parent eligibility", async ({
  state: _state,
}) => {
  const db = owner();
  const parent = record("parent");
  const child = record("child", { predecessor: parent.identity });
  await db.accept(parent);
  await db.accept(child);
  await expect(db.settle(parent, "completed", true)).resolves.toMatchObject({
    status: "retained",
    remaining: [{ kind: "accepted-child" }],
  });
  await expect(db.settle(child, "uncertain", true)).resolves.toMatchObject({
    status: "retained",
    remaining: [{ kind: "placement" }],
  });
  await expect(db.settle(child, "completed", true)).resolves.toMatchObject({
    status: "eligible",
    identity: child.identity,
  });
  await expect(db.settle(parent, "completed", true)).resolves.toMatchObject({
    status: "eligible",
    identity: parent.identity,
  });
  expect(await db.read(parent)).toMatchObject({ acceptedChildren: [] });
  expect(await db.read(child)).toMatchObject({ identity: child.identity });
});

it("preserves an unknown private record instead of overwriting it or guessing its authority", async ({
  state: _state,
}) => {
  const db = owner();
  const known = record("future", { provider: { id: "twilio", callId: "CA-future" } });
  await db.accept(known);
  const future = {
    ...decodeAcceptedCallRecord(await db.read(known)),
    version: 2,
    futureCustody: { opaque: true },
  };
  seedPluginStateEntriesForTests([
    { ...scope, key: acceptedCallKey(known.identity), value: future },
  ]);
  await expect(db.accept(known)).rejects.toThrow();
  const replacement = record("replacement", { provider: known.provider });
  await expect(db.accept(replacement)).rejects.toThrow();
  expect(await db.read(replacement)).toBeUndefined();
  const unrelated = record("unrelated", { provider: { id: "twilio", callId: "CA-other" } });
  await expect(db.accept(unrelated)).resolves.toMatchObject({ status: "accepted" });
  expect(await db.read(known)).toEqual(future);
  const { provider: _provider, ...ambiguous } = future;
  seedPluginStateEntriesForTests([
    { ...scope, key: acceptedCallKey(known.identity), value: ambiguous },
  ]);
  const uncertain = record("uncertain", { provider: { id: "twilio", callId: "CA-uncertain" } });
  await expect(db.accept(uncertain)).rejects.toThrow();
  expect(await db.read(uncertain)).toBeUndefined();
  expect(await db.read(known)).toEqual(ambiguous);
});
