import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { prepareSystemAgentRunAdmission } from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createAgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import type { ExecApprovalRecord } from "../exec-approval-manager.js";
import {
  guardBrowserChannel,
  type OpenClawIdTunnelPrincipal,
} from "../openclaw-id/tunnel-principal.js";
import { canAccessOperatorApproval } from "../operator-approval-authorization.js";
import { listRemoteApprovalsOf } from "../operator-approval-requester-access.js";
import {
  acceptRemoteApprovalRequester,
  bindRemoteApprovalRequester,
} from "../operator-approval-requester.js";
import { createOperatorApprovalSessionEventRuntime } from "../operator-approval-session-events.js";
import {
  createPendingRecord,
  createTerminalRecord,
} from "../operator-approval-session-events.test-support.js";
import { gatewayWithRole } from "../operator-role.test-support.js";
import { createSessionMessageSubscriberRegistry } from "../server-chat-state.js";
import { createSessionRowProjectionFixture } from "../session-row-projection.test-support.js";
import { prepareSessionSharing } from "../session-sharing-read.js";
import type { SessionSharingTarget } from "../session-sharing-target.types.js";
import {
  canAccessApprovalSession,
  isApprovalRecordVisibleToClient,
  readOperatorApprovalRequestSource,
} from "./approval-record-lookup.js";
import { bindApprovalRequesterMetadata } from "./approval-shared.js";
import { createClient } from "./approval.handlers.test-support.js";
import type { GatewayClient } from "./types.js";

const sessionKey = "agent:main:approval-profile";
const target: SessionSharingTarget = {
  agentId: "main",
  canonicalKey: sessionKey,
  storeKey: sessionKey,
  storeKeys: [sessionKey],
  storePath: "",
  entry: {
    sessionId: "profile-test",
    updatedAt: 1,
    createdActor: { type: "human", source: "profile", id: "creator" },
  },
};
function client(profileId: string, scopes = ["operator.approvals"]) {
  return {
    ...createClient({ connId: profileId, deviceId: profileId, scopes }),
    preparedSessionProfile: { profileId, aliases: new Set([profileId]), role: null },
    authenticatedUserProfile: { profileId, displayName: null, hasAvatar: false, updatedAt: 0 },
  } as GatewayClient;
}
function roleConfig(cap: "invited" | "view" | "suggest" | "write" = "invited"): OpenClawConfig {
  return {
    agents: { entries: { main: {} } },
    gateway: gatewayWithRole("member", {
      agents: "*",
      scopes: ["operator.read", "operator.approvals"],
      sessions: { others: cap },
    }),
  };
}
afterEach(() => clearRuntimeConfigSnapshot());

describe("approval profile ownership", () => {
  it.each(["invited", "view", "suggest", "write"] as const)(
    "applies requester filtering only to sessions.others=%s invitation access",
    (cap) => {
      const reviewer = client("member");
      const cfg = roleConfig(cap);
      const prepared = {
        sharing: prepareSessionSharing(
          { cfg, client: reviewer },
          {
            aliases: new Set(["member"]),
            sessionCap: cap,
            isMember: () => true,
          },
        ),
        target: () => target,
      };
      const access = (requestedByProfileId?: string) =>
        canAccessApprovalSession({
          client: reviewer,
          cfg,
          sessionKey,
          requestedByProfileId,
          prepared,
        });
      expect(access("other")).toBe(cap !== "invited");
      expect(access()).toBe(cap !== "invited");
      expect(access("member")).toBe(true);
      expect(
        canAccessApprovalSession({
          client: reviewer,
          cfg,
          sessionKey,
          requestedByProfileId: "member",
        }),
      ).toBe(cap !== "invited");
    },
  );

  it("preserves the profiled gateway owner's main approval visibility", () => {
    const owner = client("gateway-owner");
    const prepared = {
      sharing: prepareSessionSharing({ cfg: {}, client: owner }),
      target: () => target,
    };
    const access = (requestedByProfileId?: string, current = target) =>
      canAccessApprovalSession({
        client: owner,
        cfg: {},
        sessionKey,
        requestedByProfileId,
        prepared: { ...prepared, target: () => current },
      });
    expect(access("gateway-owner")).toBe(true);
    expect(access("other")).toBe(true);
    expect(access()).toBe(true);
    expect(
      access(undefined, {
        ...target,
        entry: {
          ...target.entry,
          createdActor: { type: "human", source: "profile", id: "gateway-owner" },
        },
      }),
    ).toBe(true);
  });

  it("allows creators and admins, but not human device matches, for unattributed approvals", () => {
    const cfg = roleConfig();
    const prepared = {
      sharing: prepareSessionSharing(
        { cfg, client: client("creator") },
        { aliases: new Set(["creator"]), sessionCap: "invited", isMember: () => true },
      ),
      target: () => target,
    };
    for (const reviewer of [client("creator"), client("admin", ["operator.admin"])]) {
      expect(canAccessApprovalSession({ client: reviewer, cfg, sessionKey, prepared })).toBe(true);
    }
    const record: ExecApprovalRecord = {
      id: "missing-raiser",
      request: { command: "secret", sessionKey },
      createdAtMs: 1,
      expiresAtMs: 2,
      requestedByConnId: "member",
      requestedByDeviceId: "member",
    };
    expect(
      isApprovalRecordVisibleToClient({
        client: client("member"),
        record,
        cfg,
        prepared: {
          ...prepared,
          sharing: prepareSessionSharing(
            { cfg, client: client("member") },
            { aliases: new Set(["member"]), sessionCap: "invited", isMember: () => true },
          ),
        },
      }),
    ).toBe(false);
  });

  describe("handing an approval over to the same person's other devices", () => {
    const grant = { v: 2 as const, clawId: "claw", generation: "1", grantId: "grant" };
    const principalOf = (authority: OpenClawIdTunnelPrincipal["authority"]) => ({
      kind: "owner" as const,
      peerKey: `iroh:${"cd".repeat(32)}`,
      authority,
    });
    const raise = (
      id: string,
      authority?: OpenClawIdTunnelPrincipal["authority"],
      { reviewers = ["old-laptop"], accepted = true } = {},
    ) => {
      const record: ExecApprovalRecord = {
        id,
        request: { command: "ok", sessionKey },
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
        approvalReviewerDeviceIds: reviewers,
      };
      const requester = client("person");
      requester.connect.device!.id = "old-laptop";
      requester.internal = {
        operatorRunAuthority: createTestOperatorAuthority({
          profileId: "person",
          scopes: ["operator.approvals"],
          openclawIdDeviceId: "old-laptop",
          ...(authority ? { openclawIdPrincipal: principalOf(authority) } : {}),
        }),
      };
      bindApprovalRequesterMetadata({ record, client: requester });
      if (accepted) {
        acceptRemoteApprovalRequester(record);
      }
      return record;
    };
    const phone = (
      options: {
        profileId?: string;
        scopes?: string[];
        listed?: boolean;
        authority?: OpenClawIdTunnelPrincipal["authority"] | null;
        push?: boolean;
      } = {},
    ) => {
      const other = client(options.profileId ?? "person", options.scopes);
      other.connId = "phone";
      other.connect.device!.id = "phone";
      other.connect.role = "operator";
      if (options.authority === null) {
        other.internal = { ...other.internal, authenticatedOperator: true };
        return other;
      }
      const principal = principalOf(options.authority ?? grant);
      guardBrowserChannel(principal, () => options.listed ?? true);
      other.internal = options.push
        ? { openclawIdPrincipal: principal, verifiedPushRecipient: true }
        : { ...other.internal, authenticatedOperator: true, openclawIdPrincipal: principal };
      return other;
    };
    const canAnswer = (record: ExecApprovalRecord, reviewer: GatewayClient) => {
      const answers = [
        isApprovalRecordVisibleToClient({ record, client: reviewer }),
        isApprovalRecordVisibleToClient({ record, client: reviewer, resolving: true }),
        canAccessOperatorApproval({
          client: reviewer,
          binding: { id: record.id, reviewerDeviceIds: record.approvalReviewerDeviceIds },
        }),
        listRemoteApprovalsOf(reviewer).includes(record.id),
      ];
      if (reviewer.connect.scopes?.includes("operator.approvals")) {
        expect(new Set(answers).size).toBe(1);
      }
      return answers.slice(0, 3).includes(true);
    };

    it("allows it for work the person started through the same OpenClaw ID grant", () => {
      const record = raise("remote", grant);
      expect(canAnswer(record, phone())).toBe(true);
      expect(canAnswer(record, phone({ push: true }))).toBe(true);
    });

    it.each<[string, NonNullable<Parameters<typeof phone>[0]>]>([
      ["another person", { profileId: "someone-else" }],
      ["no approval rights", { scopes: ["operator.read"] }],
      ["a removed device", { listed: false }],
      ["another grant of the same person", { authority: { ...grant, grantId: "other" } }],
      ["the claw before a reset", { authority: { ...grant, generation: "0" } }],
      ["a v1 device", { authority: { clawId: "claw", rootPub: "root", listedSeq: 1 } }],
      ["a browser on the claw's computer", { authority: null }],
    ])("refuses %s", (_name, options) => {
      const record = raise("remote", grant);
      expect(canAnswer(record, phone(options))).toBe(false);
      if (options.authority !== null) {
        expect(canAnswer(record, phone({ ...options, push: true }))).toBe(false);
      }
    });

    it.each([
      ["another device", ["studio"]],
      ["several devices", ["old-laptop", "studio"]],
      ["no device", []],
    ])("keeps an approval addressed to %s where it is", (_name, reviewers) => {
      const record = raise("addressed-elsewhere", grant, { reviewers });
      expect(listRemoteApprovalsOf(phone())).not.toContain(record.id);
    });

    it("never matches a missing grant or profile, even when both sides lack it", () => {
      const withoutGrant = raise("no-grant");
      expect(canAnswer(withoutGrant, phone({ authority: null }))).toBe(false);
      const nobody = phone();
      delete nobody.authenticatedUserProfile;
      const nobodyByPush = phone({ push: true });
      delete nobodyByPush.authenticatedUserProfile;
      const record = raise("no-profile", grant, { accepted: false });
      bindRemoteApprovalRequester(record, {
        // @ts-expect-error A run always has a profile; this checks that a missing one can't match.
        profileId: undefined,
        openclawIdPrincipal: principalOf(grant),
        openclawIdDeviceId: "old-laptop",
      });
      acceptRemoteApprovalRequester(record);
      for (const reviewer of [nobody, nobodyByPush, phone()]) {
        expect(listRemoteApprovalsOf(reviewer)).not.toContain(record.id);
      }
    });

    it("lets a request that isn't accepted change nothing", () => {
      raise("same-id", { ...grant, grantId: "other" }, { accepted: false });
      expect(listRemoteApprovalsOf(phone())).not.toContain("same-id");
      const accepted = raise("same-id", grant);
      raise("same-id", { ...grant, grantId: "other" }, { accepted: false });
      expect(canAnswer(accepted, phone())).toBe(true);
    });

    it("keeps an approval from the claw's own computer or v1 on the device it is meant for", () => {
      for (const record of [
        raise("local"),
        raise("v1", { clawId: "claw", rootPub: "root", listedSeq: 1 }),
      ]) {
        expect(canAnswer(record, phone())).toBe(false);
        expect(canAnswer(record, phone({ push: true }))).toBe(false);
      }
    });

    it("keeps an approval that a client addressed to one device on that device", () => {
      const record: ExecApprovalRecord = {
        ...raise("addressed", grant, { accepted: false }),
        requestedByProfileId: undefined,
      };
      const requester = client("person");
      requester.internal = { openclawIdPrincipal: principalOf(grant) };
      bindApprovalRequesterMetadata({ record, client: requester });
      acceptRemoteApprovalRequester(record);
      expect(record.requestedByProfileId).toBe("person");
      expect(canAnswer(record, phone())).toBe(false);
    });
  });

  it("binds the actual authority rather than payload, UI-routing, or synthetic client claims", () => {
    const record: ExecApprovalRecord = {
      id: "bound",
      request: { command: "ok", sessionKey },
      createdAtMs: 1,
      expiresAtMs: 2,
    };
    Object.assign(record.request, { requestedByProfileId: "spoofed" });
    const requester = client("synthetic");
    requester.internal = {
      operatorRunAuthority: createTestOperatorAuthority({
        profileId: "actual-turn",
        scopes: ["operator.approvals"],
      }),
    };
    bindApprovalRequesterMetadata({ record, client: requester });
    expect(record.requestedByProfileId).toBe("actual-turn");
    bindApprovalRequesterMetadata({ record });
    expect(record.requestedByProfileId).toBeNull();
    const durable = createPendingRecord();
    durable.requester.profileId = "actual-turn";
    expect(readOperatorApprovalRequestSource(durable).requestedByProfileId).toBe("actual-turn");
  });

  it("derives signed runtime provenance from the admitted turn, not caller-supplied IDs", async () => {
    const prepared = prepareSystemAgentRunAdmission(
      {},
      "approval-profile-run",
      "main",
      "test",
      undefined,
      createTestOperatorAuthority({
        profileId: "admitted-profile",
        scopes: ["operator.approvals"],
      }),
    );
    try {
      const admitted = await prepared.admit("embedded");
      const input = {
        agentId: "main",
        sessionKey,
        operationalRunInstance: admitted.operationalRunInstance,
        approvalRequesterProfileId: "spoofed",
        gatewayUiCommandTarget: { connId: "ui", profileId: "routing-only" },
      };
      expect(await createAgentRuntimeIdentity(input)).toMatchObject({
        approvalRequesterProfileId: "admitted-profile",
      });
    } finally {
      prepared.close();
    }
  });

  it("filters requested and resolved session events by source creator or raiser", () => {
    const cfg = roleConfig();
    setRuntimeConfigSnapshot(cfg);
    const projection = createSessionRowProjectionFixture({
      cfg,
      store: { [sessionKey]: target.entry },
    });
    Object.assign(
      expectDefined(
        projection.describe({ agentId: "main", key: sessionKey }),
        "materialized session",
      ),
      {
        membership: new Set(["raiser", "unrelated"]),
      },
    );
    const clients = [
      client("creator"),
      client("raiser"),
      client("unrelated"),
      client("admin", ["operator.admin"]),
    ];
    const subscribers = createSessionMessageSubscriberRegistry();
    for (const reviewer of clients) {
      subscribers.subscribe(reviewer.connId!, sessionKey, { includeApprovals: true });
    }
    const audiences: Set<string>[] = [];
    const runtime = createOperatorApprovalSessionEventRuntime({
      clients: new Set(clients),
      sessionMessageSubscribers: subscribers,
      getSessionRowProjection: () => projection,
      broadcastToConnIds: (_event, _payload, ids) => {
        audiences.push(new Set(ids));
      },
    });
    const record = createPendingRecord({
      sourceSessionKey: sessionKey,
      audienceSessionKeys: [sessionKey],
      reviewerDeviceIds: [],
    });
    record.requester.profileId = "raiser";
    runtime.publish({ phase: "pending", record });
    runtime.publish({ phase: "terminal", record: createTerminalRecord(record) });
    expect(audiences).toEqual([
      new Set(["creator", "raiser", "admin"]),
      new Set(["creator", "raiser", "admin"]),
    ]);
    delete record.requester.profileId;
    runtime.publish({ phase: "pending", record: { ...record, id: "unattributed" } });
    expect(audiences.at(-1)).toEqual(new Set(["creator", "admin"]));
    projection.dispose();
  });
});
