import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PENDING_REDEMPTION_TTL_SECONDS,
  type IrohEndpointKey,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { emptyRecord, type StoredClaw } from "./claw-store.js";
import { fullClaw, id, NOW } from "./claw-store.test-support.js";
import { createOwnerAttentionAlerts, ownerAttentionBaseline } from "./owner-attention.js";

const NODE_PEER: IrohEndpointKey = `iroh:${"9".repeat(64)}`;

function claw(): StoredClaw {
  const full = fullClaw("x");
  const [memberId] = Object.keys(full.authority!.members);
  const invite = full.authority!.invites[id(0)]!;
  return {
    ...full,
    authority: {
      ...full.authority!,
      members: { [memberId!]: full.authority!.members[memberId!]! },
      invites: { [id(0)]: invite },
      node_invites: {
        [id(9)]: {
          cap: {
            claw_id: invite.cap.claw_id,
            invite_id: id(9),
            label: "Studio Mac",
            created_at: invite.cap.created_at,
            expires_at: invite.cap.expires_at,
            secret_hash: invite.cap.secret_hash,
          },
          proof_key: invite.proof_key,
          status: "pending",
          pending: {
            peer_key: NODE_PEER,
            requested_at: NOW,
            description: { display_name: "Studio", platform: "macos", commands: [], caps: [] },
          },
          created_by: "root",
        },
      },
    },
    invite_reports: {
      [id(0)]: { ...full.invite_reports![id(0)]!, display_name: "Bob", email: "bob@example.test" },
    },
    member_browser_requests: {
      [memberId!]: {
        ...full.member_browser_requests![memberId!]!,
        notice: { ...full.member_browser_requests![memberId!]!.notice!, label: "Safari on iOS" },
      },
    },
  };
}

function withRecoveryUse(record: StoredClaw, seq: number): StoredClaw {
  return {
    ...record,
    member_recovery_uses: [
      ...(record.member_recovery_uses ?? []),
      {
        seq,
        accountId: "member",
        memberName: "Josh",
        deviceLabel: "Firefox on Linux",
        peerKey: `iroh:${String(seq).repeat(64).slice(0, 64)}`,
        peerFp: "fp:" + "0".repeat(64),
        usedAt: NOW,
      },
    ],
  };
}

describe("OpenClaw ID owner attention", () => {
  function alertsOver(initial: StoredClaw | undefined) {
    const state = { record: initial, enabled: true };
    const onAttention = vi.fn();
    const attention = createOwnerAttentionAlerts({
      onAttention,
      enabled: () => state.enabled,
      record: () => state.record,
      memberProfiles: async (ids) =>
        Object.fromEntries(
          ids.map((accountId) => [accountId, { displayName: "Josh", email: null }]),
        ),
      warn: () => {},
    });
    return { state, onAttention, attention };
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW * 1000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("raises the owner Inbox's request and recovery rows only while they are pending", () => {
    const record = withRecoveryUse(claw(), 7);
    const raisedAt = (seconds: number) => {
      vi.setSystemTime(seconds * 1000);
      const { state, onAttention, attention } = alertsOver(undefined);
      attention.baseline();
      state.record = record;
      attention.observe();
      return onAttention.mock.calls.map(([item]) => [item.kind, item.name ?? item.browser]);
    };
    expect(raisedAt(NOW + 1800)).toEqual([
      ["member-join", "Bob"],
      ["node-join", "Studio Mac"],
      ["recovery-use", undefined],
    ]);
    expect(raisedAt(NOW + PENDING_REDEMPTION_TTL_SECONDS)).toEqual([["recovery-use", undefined]]);
  });

  it("raises each new row once and never the rows present at load, across a restart", () => {
    const { state, onAttention, attention } = alertsOver(claw());
    attention.observe();
    attention.baseline();
    attention.observe();
    expect(onAttention).not.toHaveBeenCalled();

    const used = withRecoveryUse(state.record!, 2);
    state.record = used;
    attention.observe();
    attention.observe();
    state.record = undefined;
    attention.observe();
    state.record = used;
    attention.observe();
    expect(onAttention.mock.calls.map(([item]) => item)).toEqual([
      expect.objectContaining({
        kind: "recovery-use",
        memberName: "Josh",
        deviceLabel: "Firefox on Linux",
      }),
    ]);

    const restarted = alertsOver(used);
    restarted.attention.baseline();
    restarted.attention.observe();
    expect(restarted.onAttention).not.toHaveBeenCalled();
    restarted.state.record = withRecoveryUse(used, 3);
    restarted.attention.observe();
    expect(restarted.onAttention).toHaveBeenCalledOnce();
  });

  it("resumes only requests new since preparation after a restart", async () => {
    const record = claw();
    const attention = ownerAttentionBaseline(record);
    const invites = record.authority!.invites;
    invites[id(1)] = { ...invites[id(0)]! };
    const resumed = alertsOver({ ...record, upgrade: { state: "confirmed", attention } });
    resumed.attention.baseline();
    resumed.state.record = record;
    resumed.attention.observe();
    resumed.attention.observe();
    await Promise.resolve();
    expect(resumed.onAttention.mock.calls.map(([item]) => item.id)).toEqual([
      `member:${id(1)}:${NOW}`,
    ]);
  });

  it.each(["preparing", "confirmed"] as const)(
    "pauses predecessor alerts while %s without losing requests on cancellation",
    async (stage) => {
      const { state, onAttention, attention } = alertsOver(undefined);
      attention.baseline();
      const record = withRecoveryUse(claw(), 2);
      state.record = { ...record, upgrade: { state: stage } };
      attention.observe();
      const refused = { state: "keys_refused", key: "gateway", reason: "key_mismatch" } as const;
      attention.observeStatus(refused);
      await Promise.resolve();
      expect(onAttention).not.toHaveBeenCalled();
      state.record = record;
      attention.observe();
      await Promise.resolve();
      expect(
        onAttention.mock.calls.map(([item]) => item.kind).toSorted((a, b) => a.localeCompare(b)),
      ).toEqual(["browser-request", "keys", "member-join", "node-join", "recovery-use"]);
    },
  );

  it("invalidates queued requests and key alerts when switching and clears deduplication on activation", async () => {
    const { state, onAttention, attention } = alertsOver(undefined);
    attention.baseline();
    const record = claw();
    state.record = record;
    attention.observe();
    attention.observePublication({
      state: "failed",
      code: "binding_superseded",
      message: "newer keys",
      retryable: false,
    });
    const checks = onAttention.mock.calls.map(([, current]) => current);
    expect(checks).toHaveLength(3);
    expect(checks.every((current) => current())).toBe(true);
    state.record = { ...record, upgrade: { state: "confirmed" } };
    expect(checks.some((current) => current())).toBe(false);
    await Promise.resolve();
    expect(onAttention).toHaveBeenCalledTimes(3);
    state.record = { ...record, claw_id: "successor" };
    attention.observe();
    await Promise.resolve();
    expect(onAttention).toHaveBeenCalledTimes(6);
    expect(checks.some((current) => current())).toBe(false);
  });

  it("does not replay resolved warnings or cancelled requests when v1 resumes", () => {
    const { state, onAttention, attention } = alertsOver(undefined);
    attention.baseline();
    const record = claw();
    state.record = { ...record, upgrade: { state: "preparing" } };
    attention.observe();
    attention.observeStatus({ state: "keys_refused", key: "gateway", reason: "key_mismatch" });
    attention.observeStatus({ state: "off" });
    state.record = emptyRecord(record.claw_id);
    attention.observe();
    expect(onAttention).not.toHaveBeenCalled();
  });

  it("raises a new v2 recovery alert without replaying deferred predecessor alerts", () => {
    const { state, onAttention, attention } = alertsOver(undefined);
    attention.baseline();
    state.record = { ...withRecoveryUse(claw(), 1), upgrade: { state: "confirmed" } };
    attention.observe();
    attention.observeStatus({ state: "keys_refused", key: "gateway", reason: "keys_missing" });
    state.record = withRecoveryUse(
      {
        ...emptyRecord("successor"),
        upgradedEndpoint: true,
        client_trust: {
          binding: {
            clawId: "successor",
            generation: "g",
            bindingDigest: "digest",
            rootPin: "root",
          },
          subjects: [],
          revision: 1,
          digest: "digest",
          notices: [],
          publicBinding: null,
        },
      },
      1,
    );
    attention.observe();
    expect(onAttention).toHaveBeenCalledOnce();
    expect(onAttention.mock.calls[0]![0].id).toContain("recovery:successor:");
    expect(onAttention.mock.calls[0]![1]()).toBe(true);
  });

  it("raises a key row once per reason, for refused keys and superseded bindings", () => {
    const { onAttention, attention } = alertsOver(claw());
    const refused = { state: "keys_refused", key: "gateway", reason: "key_mismatch" } as const;
    attention.observeStatus(refused);
    attention.observeStatus(refused);
    attention.observeStatus({ state: "off" });
    const superseded = {
      state: "failed",
      code: "binding_superseded",
      message: "newer keys",
      retryable: false,
    } as const;
    attention.observePublication(superseded);
    attention.observePublication(superseded);
    expect(onAttention.mock.calls.map(([item]) => item.reason)).toEqual([
      "key_mismatch",
      "binding_superseded",
    ]);
    const [, isCurrent] = onAttention.mock.calls[0]!;
    expect(isCurrent()).toBe(true);
  });

  it("stops being current once its row is no longer listed or OpenClaw ID is off", async () => {
    const { state, onAttention, attention } = alertsOver(undefined);
    attention.baseline();
    state.record = claw();
    attention.observe();
    await vi.waitFor(() => expect(onAttention).toHaveBeenCalledTimes(3));
    const browser = onAttention.mock.calls.find(([item]) => item.kind === "browser-request")!;
    expect(browser[0]).toMatchObject({ name: "Josh", email: null, browser: "Safari on iOS" });
    expect(browser[1]()).toBe(true);
    vi.setSystemTime((NOW + 1800) * 1000);
    expect(browser[1]()).toBe(false);
    vi.setSystemTime(NOW * 1000);
    state.enabled = false;
    expect(browser[1]()).toBe(false);
  });
});
