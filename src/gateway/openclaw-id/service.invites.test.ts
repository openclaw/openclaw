import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bytesToBase64url,
  bytesToHex,
  sha256,
  verifyDiscoveryRequest,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
} from "../../../test/helpers/gateway-integration-fixtures.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { loadGatewaySigner } from "./gateway-key.js";
import { applyMailboxMessage } from "./mailbox-reader.js";
import {
  linkedClaw,
  ownerInvite,
  redemptionMail,
  serviceFor,
  type LinkedClaw,
} from "./openclaw-id.test-support.js";
import { createInviteRecipientPublisher } from "./publish-invite-recipients.js";

async function redeem(claw: LinkedClaw, invite: Awaited<ReturnType<typeof ownerInvite>>) {
  const mail = await redemptionMail({
    clawId: claw.clawId,
    inviteId: invite.inviteId,
    proofKey: invite.proofKey,
    accountId: "acct-bob",
    email: "bob@example.com",
  });
  const [result] = await applyMailboxMessage(mail.message, {
    submit: (statement) => claw.authority.submit(statement, "mailbox"),
    redeem: (redemption, sender) => claw.authority.redeem(redemption, sender),
    redeemNode: (redemption) => claw.authority.redeemNode(redemption),
  });
  return { result, peerKey: mail.peerKey };
}

async function invitedClaw() {
  const claw = await linkedClaw();
  const { service, log } = serviceFor(claw.authority);
  const invite = await ownerInvite(claw, { email: "bob@example.com" });
  expect(
    await service.registerInvite("local_operator", { cap: invite.cap, proofKey: invite.proofKey }),
  ).toMatchObject({ ok: false, code: "invite_publication_pending" });
  return { claw, service, invite, log };
}

async function inviteIssuer(claw: LinkedClaw, status: () => number) {
  const first = createDeferredCore<{ body: string; signature: string | null; path: string }>();
  const requests: string[] = [];
  const issuer = createServer((request, response) => {
    void readRequestText(request)
      .then((body) => {
        requests.push(body);
        first.resolve({
          body,
          signature: request.headers["openclaw-signature"]?.toString() ?? null,
          path: request.url ?? "",
        });
        response.writeHead(status()).end();
      })
      .catch((error: unknown) => {
        first.reject(error);
        response.destroy();
      });
  });
  const { service, log } = serviceFor(claw.authority, {
    enabled: true,
    issuerUrl: (await listenLoopback(issuer)) + "/api/auth",
  });
  return { service, log, issuer, requests, first };
}

describe("Gateway invites (spec section 6.3)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("registers an owner-signed invite and lists it as open without the proof key", async () => {
    const { service, invite } = await invitedClaw();
    const link = await service.linkStatus();
    expect(link.invites).toEqual([
      expect.objectContaining({ inviteId: invite.inviteId, status: "open", role: "operator" }),
    ]);
    expect(JSON.stringify(link)).not.toContain(bytesToBase64url(invite.proofKey));
  });

  it("waits for durable issuer acknowledgment of saved and newly committed invitations", async () => {
    const { claw, invite: saved } = await invitedClaw();
    let responseStatus = 202;
    const { service, issuer, requests, first } = await inviteIssuer(claw, () => responseStatus);
    try {
      await service.linkStatus();
      const backfill = await first.promise;
      expect(backfill.path).toBe("/invite-recipients/" + claw.clawId);
      const digest = bytesToHex(await sha256(new TextEncoder().encode(backfill.body)));
      expect(
        await verifyDiscoveryRequest(
          {
            method: "GET",
            path: "/v1/claws/" + claw.clawId + "/registration?invite_recipients=" + digest,
            body: new Uint8Array(),
          },
          backfill.signature,
          Math.floor(Date.now() / 1000),
        ),
      ).toEqual({ ok: true, keyid: claw.prep.k_gw });
      expect(JSON.parse(backfill.body).recipients).toEqual({
        [saved.inviteId + "." + saved.cap.body.secret_hash]: {
          audience: { kind: "email", value: "bob@example.com" },
          expires: saved.cap.body.expires_at,
        },
      });
      const committed = [saved];
      for (const status of [202, 503, 204]) {
        responseStatus = status;
        const invite = await ownerInvite(claw, { email: "person" + status + "@example.com" });
        committed.push(invite);
        expect(
          await service.registerInvite("local_operator", {
            cap: invite.cap,
            proofKey: invite.proofKey,
          }),
        ).toMatchObject(
          status === 204 ? { ok: true } : { ok: false, code: "invite_publication_pending" },
        );
        expect(claw.authority.current()?.authority?.invites[invite.inviteId]?.status).toBe("open");
      }
      expect(Object.keys(JSON.parse(requests.at(-1)!).recipients).toSorted()).toEqual(
        committed.map((invite) => invite.inviteId + "." + invite.cap.body.secret_hash).toSorted(),
      );
      expect((await redeem(claw, saved)).result).toMatchObject({ ok: true });
      const denied = await claw.sign({ op: "deny_invite", invite_id: saved.inviteId });
      expect(await service.submitStatement("tunnel", denied)).toMatchObject({ ok: true });
      await vi.waitFor(() => {
        expect(
          Object.hasOwn(
            JSON.parse(requests.at(-1)!).recipients,
            saved.inviteId + "." + saved.cap.body.secret_hash,
          ),
        ).toBe(false);
      });
    } finally {
      await service.stop();
      await closeHttpServer(issuer);
    }
  });

  it.each(["open", "pending"])("withdraws an idle %s invitation at link expiry", async (status) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const claw = await linkedClaw();
    const invite = await ownerInvite(claw, { email: "bob@example.com", expiresIn: 2 });
    let responseStatus = 204;
    const { service, log, issuer, requests } = await inviteIssuer(claw, () => responseStatus);
    try {
      expect(
        await service.registerInvite("local_operator", {
          cap: invite.cap,
          proofKey: invite.proofKey,
        }),
      ).toMatchObject({ ok: true });
      const saved = requests.length;
      expect(Object.keys(JSON.parse(requests.at(-1)!).recipients)).toEqual([
        invite.inviteId + "." + invite.cap.body.secret_hash,
      ]);
      if (status === "pending") {
        expect((await redeem(claw, invite)).result).toMatchObject({ ok: true, status });
        responseStatus = 503;
      }
      await vi.advanceTimersByTimeAsync(invite.cap.body.expires_at * 1000 - Date.now());
      await vi.waitFor(() => expect(JSON.parse(requests.at(-1)!).recipients).toEqual({}));
      if (status === "pending") {
        await vi.waitFor(() => expect(log.warn).toHaveBeenCalled());
        responseStatus = 204;
        await vi.advanceTimersByTimeAsync(30_000);
        await vi.waitFor(() => expect(requests).toHaveLength(saved + 2));
        expect(JSON.parse(requests.at(-1)!).recipients).toEqual({});
        expect((await service.linkStatus()).invites?.[0]?.status).toBe("pending");
      }
    } finally {
      await service.stop();
      await closeHttpServer(issuer);
    }
  });

  it("retries publication of the same saved invitation without registering it again", async () => {
    const claw = await linkedClaw();
    const invite = await ownerInvite(claw, { email: "bob@example.com" });
    let available = false;
    const send = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(null, { status: available ? 204 : 503 }));
    const { service } = serviceFor(claw.authority, {
      enabled: true,
      issuerUrl: "https://issuer.example.test/api/auth",
    });
    const registration = { cap: invite.cap, proofKey: invite.proofKey };
    const target = {
      clawId: claw.clawId,
      inviteId: invite.inviteId,
      secretHash: invite.cap.body.secret_hash,
    };
    try {
      expect(await service.retryInvitePublication(target, () => true)).toEqual({
        ok: true,
        status: "missing",
      });
      const [saved, retry] = await Promise.all([
        service.registerInvite("local_operator", registration),
        service.retryInvitePublication(target, () => true),
      ]);
      expect(saved).toMatchObject({ ok: false, code: "invite_publication_pending" });
      expect(retry).toEqual({ ok: true, status: "pending" });
      available = true;
      expect(await service.retryInvitePublication(target, () => false)).toMatchObject({
        ok: false,
        code: "not_owner",
      });
      expect(
        await service.retryInvitePublication({ ...target, clawId: "another-claw" }, () => true),
      ).toMatchObject({ ok: false, code: "wrong_claw" });
      expect(
        await service.retryInvitePublication({ ...target, secretHash: "0".repeat(64) }, () => true),
      ).toMatchObject({ ok: false, code: "invite_unknown" });
      expect(await service.retryInvitePublication(target, () => true)).toEqual({
        ok: true,
        status: "ready",
      });
      expect(Object.keys(claw.authority.current()?.authority?.invites ?? {})).toEqual([
        invite.inviteId,
      ]);
      expect(await service.registerInvite("local_operator", registration)).toMatchObject({
        ok: false,
        code: "invite_used",
      });
      expect((await redeem(claw, invite)).result).toMatchObject({ ok: true });
      expect(await service.retryInvitePublication(target, () => true)).toMatchObject({
        ok: false,
        code: "invite_used",
      });
      expect(
        await service.submitStatement(
          "tunnel",
          await claw.sign({ op: "deny_invite", invite_id: invite.inviteId }),
        ),
      ).toMatchObject({ ok: true });
      expect(await service.retryInvitePublication(target, () => true)).toMatchObject({
        ok: false,
        code: "invite_used",
      });
    } finally {
      await service.stop();
      send.mockRestore();
    }
  });

  it("does not offer a new link that expired while the issuer accepted it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const claw = await linkedClaw();
    const invite = await ownerInvite(claw, { email: "bob@example.com", expiresIn: 2 });
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      if (typeof init?.body === "string" && init.body.includes(invite.inviteId)) {
        vi.setSystemTime(invite.cap.body.expires_at * 1000);
      }
      return new Response(null, { status: 204 });
    });
    const { service } = serviceFor(claw.authority, {
      enabled: true,
      issuerUrl: "https://issuer.example.test/api/auth",
    });
    try {
      expect(
        await service.registerInvite("local_operator", {
          cap: invite.cap,
          proofKey: invite.proofKey,
        }),
      ).toMatchObject({ ok: false, code: "expired" });
    } finally {
      await service.stop();
      send.mockRestore();
    }
  });

  it("does not report a saved link ready after its claw is unlinked during publication", async () => {
    const claw = await linkedClaw();
    const invite = await ownerInvite(claw, { email: "bob@example.com" });
    const started = createDeferredCore();
    const release = createDeferredCore();
    let hold = false;
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (!hold) {
        return new Response(null, { status: 503 });
      }
      started.resolve();
      await release.promise;
      return new Response(null, { status: 204 });
    });
    const { service } = serviceFor(claw.authority, {
      enabled: true,
      issuerUrl: "https://issuer.example.test/api/auth",
    });
    try {
      await service.registerInvite("local_operator", {
        cap: invite.cap,
        proofKey: invite.proofKey,
      });
      hold = true;
      const pending = service.retryInvitePublication(
        { clawId: claw.clawId, inviteId: invite.inviteId, secretHash: invite.cap.body.secret_hash },
        () => true,
      );
      await started.promise;
      const gateway = await loadGatewaySigner(claw.stateDir, claw.prep.k_gw);
      expect(
        await claw.authority.commitUnlink(
          "local_operator",
          claw.clawId,
          gateway.signer,
          gateway.pub,
          undefined,
        ),
      ).toMatchObject({ ok: true });
      release.resolve();
      expect(await pending).toMatchObject({ ok: false, code: "wrong_claw" });
    } finally {
      release.resolve();
      await service.stop();
      send.mockRestore();
    }
  });

  it("automatically republishes a withdrawal after an unacknowledged issuer write", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const claw = await linkedClaw();
    const requests: Request[] = [];
    let responseStatus = 204;
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      requests.push(new Request(url, init));
      return new Response(null, { status: responseStatus });
    });
    const lifecycle = new AbortController();
    const publisher = createInviteRecipientPublisher({
      current: () => claw.authority.current(),
      issuer: () => "https://issuer.example.test/api/auth",
      signer: () => loadGatewaySigner(claw.stateDir, claw.prep.k_gw),
      signal: () => lifecycle.signal,
      warn: () => {},
    });
    try {
      expect(await publisher.sync()).toBe(true);
      const invite = await ownerInvite(claw, { email: "bob@example.com" });
      expect(
        await claw.authority.registerInvite(
          { cap: invite.cap, proofKey: invite.proofKey },
          "local_operator",
        ),
      ).toMatchObject({ ok: true });
      responseStatus = 503;
      expect(await publisher.sync()).toBe(false);
      expect(
        Object.hasOwn(
          (await requests.at(-1)!.clone().json()).recipients,
          invite.inviteId + "." + invite.cap.body.secret_hash,
        ),
      ).toBe(true);
      expect((await redeem(claw, invite)).result).toMatchObject({ ok: true });
      const denied = await claw.sign({ op: "deny_invite", invite_id: invite.inviteId });
      expect(await claw.authority.submit(denied, "local_operator")).toMatchObject({ ok: true });
      responseStatus = 204;
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(async () => {
        expect((await requests.at(-1)!.clone().json()).recipients).toEqual({});
      });
    } finally {
      lifecycle.abort();
      publisher.stop();
      send.mockRestore();
    }
  });

  it.each(["mailbox", undefined] as const)(
    "refuses to register an invite over %s",
    async (channel) => {
      const claw = await linkedClaw();
      const { service } = serviceFor(claw.authority);
      const invite = await ownerInvite(claw, { email: "bob@example.com" });
      expect(
        await service.registerInvite(channel, { cap: invite.cap, proofKey: invite.proofKey }),
      ).toMatchObject({ ok: false, code: "not_direct" });
    },
  );

  it("refuses a proof key that does not match the cap", async () => {
    const claw = await linkedClaw();
    const { service } = serviceFor(claw.authority);
    const invite = await ownerInvite(claw, { email: "bob@example.com" });
    expect(
      await service.registerInvite("tunnel", { cap: invite.cap, proofKey: new Uint8Array(32) }),
    ).toMatchObject({ ok: false, code: "bad_proof" });
  });

  it("records a mailbox redemption as pending with the reported sender, admitting nothing", async () => {
    const { claw, service, invite } = await invitedClaw();
    const { result, peerKey } = await redeem(claw, invite);
    expect(result).toMatchObject({ ok: true, status: "pending" });
    expect((await claw.authority.admittedPeerKeys()).admitted).not.toContain(peerKey);
    const [view] = (await service.linkStatus()).invites ?? [];
    expect(view).toMatchObject({
      status: "pending",
      pending: {
        accountId: "acct-bob",
        peerKey,
        reported: { email: "bob@example.com", displayName: "Bob", locationHint: "Lisbon, PT" },
      },
    });
    expect(view?.pending?.decideBy).toBe((view?.pending?.requestedAt ?? 0) + 7 * 86400);
  });

  it("approves a pending redemption sent directly by an owner device and admits the invitee", async () => {
    const { claw, service, invite } = await invitedClaw();
    const { peerKey } = await redeem(claw, invite);
    const approval = await claw.sign({
      op: "add",
      account_id: "acct-bob",
      role: "operator",
      peer_keys: [peerKey],
      invite_id: invite.inviteId,
    });
    expect(await service.submitStatement("tunnel", approval)).toMatchObject({ ok: true });
    expect((await claw.authority.admittedPeerKeys()).admitted).toContain(peerKey);
    const link = await service.linkStatus();
    expect(link.members).toEqual([
      expect.objectContaining({ accountId: "acct-bob", email: "bob@example.com" }),
    ]);
    expect(link.invites?.[0]).toMatchObject({ status: "approved" });
  });

  it("keeps approved member details after their expired invite is swept", async () => {
    const { claw, service, invite } = await invitedClaw();
    const { peerKey } = await redeem(claw, invite);
    const approval = await claw.sign({
      op: "add",
      account_id: "acct-bob",
      role: "operator",
      peer_keys: [peerKey],
      invite_id: invite.inviteId,
    });
    expect(await service.submitStatement("tunnel", approval)).toMatchObject({ ok: true });
    const [before] = (await service.linkStatus()).members ?? [];
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + (7 * 86400 + 301) * 1000);
    const next = await ownerInvite(claw, { email: "carol@example.com" });
    expect(
      await service.registerInvite("local_operator", {
        cap: next.cap,
        proofKey: next.proofKey,
      }),
    ).toMatchObject({ ok: false, code: "invite_publication_pending" });
    expect(claw.authority.current()?.invite_reports?.[invite.inviteId]).toBeUndefined();
    expect((await service.linkStatus()).members).toEqual([
      expect.objectContaining({
        accountId: "acct-bob",
        email: "bob@example.com",
        displayName: "Bob",
        approvedAt: before?.approvedAt,
      }),
    ]);
    expect(await service.connectionIdentity("tunnel", peerKey)).toMatchObject({
      kind: "member",
      email: "bob@example.com",
      displayName: "Bob",
    });
  });

  it("denies a pending redemption: the invite is used up and nobody is admitted", async () => {
    const { claw, service, invite } = await invitedClaw();
    const { peerKey } = await redeem(claw, invite);
    const deny = await claw.sign({ op: "deny_invite", invite_id: invite.inviteId });
    expect(await service.submitStatement("local_operator", deny)).toMatchObject({ ok: true });
    expect((await claw.authority.admittedPeerKeys()).admitted).not.toContain(peerKey);
    expect((await service.linkStatus()).invites?.[0]).toMatchObject({ status: "denied" });
    const again = await redeem(claw, invite);
    expect(again.result).toMatchObject({ ok: false, code: "invite_used" });
  });

  it("expires a pending redemption after seven days and refuses a late approval", async () => {
    const { claw, service, invite } = await invitedClaw();
    const { peerKey } = await redeem(claw, invite);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 7 * 86400 * 1000 + 1000);
    expect((await service.linkStatus()).invites?.[0]).toMatchObject({ status: "expired" });
    const late = await claw.sign({
      op: "add",
      account_id: "acct-bob",
      role: "operator",
      peer_keys: [peerKey],
      invite_id: invite.inviteId,
    });
    expect(await service.submitStatement("tunnel", late)).toMatchObject({
      ok: false,
      code: "invite_not_pending",
    });
    expect((await claw.authority.admittedPeerKeys()).admitted).not.toContain(peerKey);
    expect((await service.linkStatus()).invites?.[0]).toMatchObject({ status: "expired" });
  });

  it("deletes a spent invite and its report on the next write", async () => {
    const { claw, service, invite } = await invitedClaw();
    await redeem(claw, invite);
    const deny = await claw.sign({ op: "deny_invite", invite_id: invite.inviteId });
    expect(await service.submitStatement("local_operator", deny)).toMatchObject({ ok: true });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + (7 * 86400 + 301) * 1000);
    const next = await ownerInvite(claw, { email: "carol@example.com" });
    const proofKey = next.proofKey;
    await expect(
      service.registerInvite("local_operator", { cap: next.cap, proofKey }),
    ).resolves.toMatchObject({ ok: false, code: "invite_publication_pending" });
    const stored = await claw.authority.load();
    expect(Object.keys(stored?.authority?.invites ?? {})).toEqual([next.inviteId]);
    expect(stored?.invite_reports?.[invite.inviteId]).toBeUndefined();
  });

  it("keeps a redemption pending inside the seven-day window", async () => {
    const { claw, service, invite } = await invitedClaw();
    await redeem(claw, invite);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 6 * 86400 * 1000);
    expect((await service.linkStatus()).invites?.[0]).toMatchObject({ status: "pending" });
  });
});
