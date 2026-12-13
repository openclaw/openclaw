import { describe, expect, it, vi } from "vitest";
import {
  formatIrohEndpointKey,
  type MailboxMessage,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { createOpenClawIdAuthority } from "./authority.js";
import type { OpenClawIdAuthority } from "./authority.js";
import { applyMailboxMessage } from "./mailbox-reader.js";
import {
  linkedClaw,
  memoryStore,
  nowSeconds,
  ownerInvite,
  redemptionMail,
  serviceFor,
  type LinkedClaw,
} from "./openclaw-id.test-support.js";

// Delivers a member's redemption through the mailbox path the Gateway's reader uses.
async function redeem(claw: LinkedClaw, authority: OpenClawIdAuthority, email: string) {
  const invite = await ownerInvite(claw, { email });
  expect(
    await authority.registerInvite(
      { cap: invite.cap, proofKey: invite.proofKey },
      "local_operator",
    ),
  ).toMatchObject({ ok: true });
  const mail = await redemptionMail({
    clawId: claw.clawId,
    inviteId: invite.inviteId,
    proofKey: invite.proofKey,
    accountId: `acct-${email}`,
    email,
  });
  const sink = {
    submit: (statement: unknown) => authority.submit(statement, "mailbox"),
    redeem: (redemption: unknown, sender: Parameters<OpenClawIdAuthority["redeem"]>[1]) =>
      authority.redeem(redemption, sender),
    redeemNode: (redemption: unknown) => authority.redeemNode(redemption),
  };
  await applyMailboxMessage(mail.message, sink);
  // Discovery may deliver the same mail again.
  await applyMailboxMessage(mail.message, sink);
  return invite.inviteId;
}

function browserMail(
  claw: LinkedClaw,
  requestId: string,
  action: "request" | "cancel",
): MailboxMessage {
  const now = nowSeconds();
  return {
    message_id: `browser-${requestId}-${action}`,
    claw_id: claw.clawId,
    to: "gateway",
    from: {
      account_id: "member",
      display_name: "Claimed name",
      email: null,
      device_fp: null,
      reported_by: "openclaw-id",
    },
    received_at: now,
    expires_at: now + 86400,
    location_hint: null,
    payload: {
      kind: "member_browser_request",
      request_id: requestId,
      action,
      member_account_id: "member",
      label: "Safari on iOS",
      expires_at: now + 1800,
    },
  };
}

describe("OpenClaw ID owner alerts", () => {
  it("raises a member browser request once, named by the member's current profile", async () => {
    const store = memoryStore();
    const claw = await linkedClaw(store);
    const alerts = vi.fn();
    const { service } = serviceFor(claw.authority, undefined, undefined, {
      onOwnerAttention: alerts,
    });
    expect(
      await claw.authority.submit(
        await claw.sign({
          op: "add",
          account_id: "member",
          role: "viewer",
          peer_keys: [formatIrohEndpointKey(new Uint8Array(32).fill(7))],
          invite_id: null,
        }),
        "tunnel",
      ),
    ).toMatchObject({ ok: true });
    await store.profiles.save({ accountId: "member", name: "Josh", email: "josh@example.test" });
    await service.linkStatus();

    const request = browserMail(claw, "a".repeat(32), "request");
    await claw.authority.memberBrowserRequest(request);
    await claw.authority.memberBrowserRequest(request);
    await vi.waitFor(() => expect(alerts).toHaveBeenCalledOnce());
    const [item, isCurrent] = alerts.mock.calls[0]!;
    expect(item).toMatchObject({
      kind: "browser-request",
      name: "Josh",
      email: "josh@example.test",
      browser: "Safari on iOS",
    });
    expect(isCurrent()).toBe(true);

    // A cancelled request is no longer worth sending.
    await claw.authority.memberBrowserRequest(browserMail(claw, "a".repeat(32), "cancel"));
    expect(isCurrent()).toBe(false);
    expect(alerts).toHaveBeenCalledOnce();
  });

  it("raises a join request once and not again after a restart", async () => {
    const store = memoryStore();
    const claw = await linkedClaw(store);
    const alerts = vi.fn();
    const { service } = serviceFor(claw.authority, undefined, undefined, {
      onOwnerAttention: alerts,
    });
    await service.linkStatus();
    const first = await redeem(claw, claw.authority, "bob@example.test");
    expect(alerts.mock.calls.map(([item]) => item)).toEqual([
      expect.objectContaining({ kind: "member-join", name: "Bob", email: "bob@example.test" }),
    ]);
    expect(alerts.mock.calls[0]![0].id).toContain(first);

    // The restarted Gateway loads the still-pending request and stays quiet about it.
    const restarted = createOpenClawIdAuthority(store);
    const restartedAlerts = vi.fn();
    const { service: restartedService } = serviceFor(restarted, undefined, claw.stateDir, {
      onOwnerAttention: restartedAlerts,
    });
    await restartedService.linkStatus();
    const second = await redeem(claw, restarted, "carol@example.test");
    expect(restartedAlerts.mock.calls.map(([item]) => item.id)).toEqual([
      expect.stringContaining(second),
    ]);
  });
});
