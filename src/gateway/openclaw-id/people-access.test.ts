import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatEd25519PublicKey,
  formatIrohEndpointKey,
  generateEd25519Signer,
  OWNER_CAPABILITIES,
  randomBytes,
  signStatement,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveCoreOperatorGatewayMethodScope } from "../methods/core-method-policy.js";
import {
  authorizationClient,
  sendAuthorizationRequest,
} from "../server-methods.authorization.test-support.js";
import { openclawIdHandlers } from "../server-methods/openclaw-id.js";
import type { GatewayRequestHandlerOptions } from "../server-methods/types.js";
import {
  acknowledgedInviteIssuer,
  linkedClaw,
  nowSeconds,
  ownerInvite,
  serviceFor,
  type LinkedClaw,
} from "./openclaw-id.test-support.js";
import type { OpenClawIdService } from "./service.js";

type Response = {
  ok: boolean;
  payload?: Record<string, unknown> & { link?: Record<string, unknown> };
  error?: { details?: { code?: string } };
};

const loopback = { internal: { isLocalClient: true } };
const tunnel = (peerKey: string) => ({
  internal: { isLocalClient: true as const, openclawIdPeerKey: peerKey },
});
const lan = { internal: {} };

async function call(
  service: OpenClawIdService,
  method: "openclawId.status" | "openclawId.people",
  client: unknown,
): Promise<Response> {
  let response: Response | undefined;
  await openclawIdHandlers[method]!({
    params: {},
    client,
    respond: (ok: boolean, payload?: Response["payload"], error?: Response["error"]) => {
      response = { ok, payload, error };
    },
    context: { openclawIdService: service, getRuntimeConfig: () => ({}) },
  } as unknown as GatewayRequestHandlerOptions);
  return response!;
}

async function addMember(claw: LinkedClaw, accountId: string, role: "operator" | "viewer") {
  const peerKey = formatIrohEndpointKey(randomBytes(32));
  const add = await claw.sign({
    op: "add",
    account_id: accountId,
    role,
    peer_keys: [peerKey],
    invite_id: null,
  });
  expect(await claw.authority.submit(add, "tunnel")).toMatchObject({ ok: true });
  return peerKey;
}

async function addExpiringOwner(claw: LinkedClaw, seconds: number) {
  const device = await generateEd25519Signer();
  const peerKey = formatIrohEndpointKey(randomBytes(32));
  const cert = await signStatement(
    "OwnerDeviceCert",
    {
      device_pub: formatEd25519PublicKey(device.publicKey),
      peer_keys: [peerKey],
      label: "borrowed laptop",
      scope: "owner",
      caps: [...OWNER_CAPABILITIES],
      issued_at: nowSeconds(),
      expires_at: nowSeconds() + seconds,
      root_epoch: 1,
    },
    claw.device,
  );
  const change = await claw.sign({ op: "add_owner_device", cert });
  expect(await claw.authority.submit(change, "tunnel")).toMatchObject({ ok: true });
  return peerKey;
}

const SUMMARY_KEYS = ["clawId", "hostname", "linked", "rootPub"];

afterEach(() => {
  vi.useRealTimers();
});

describe("OpenClaw ID people access", () => {
  it("needs the admin scope as well as an owner", () => {
    expect(resolveCoreOperatorGatewayMethodScope("openclawId.people")).toBe("operator.admin");
    expect(resolveCoreOperatorGatewayMethodScope("openclawId.status")).toBe("operator.read");
  });

  it("admits a verified viewer status read through the dispatcher without granting owner methods", async () => {
    const claw = await linkedClaw();
    const peerKey = await addMember(claw, "acct-viewer", "viewer");
    await addMember(claw, "acct-other", "operator");
    const { service } = serviceFor(claw.authority);
    const client = authorizationClient("viewer", ["operator.sessions.read"], {
      ...tunnel(peerKey),
      authenticatedUserProfile: {
        profileId: "viewer-profile",
        displayName: null,
        hasAvatar: false,
        updatedAt: 1,
      },
    });
    const context = { openclawIdService: service };
    const status = await sendAuthorizationRequest("openclawId.status", {}, { client, context });
    expect(status).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        owner: false,
        channel: "tunnel",
        connection: expect.objectContaining({ kind: "member", accountId: "acct-viewer" }),
      }),
    );
    const payload = status.mock.calls[0]?.[1];
    expect(Object.keys(payload.link).toSorted()).toEqual(SUMMARY_KEYS);
    expect(payload).not.toHaveProperty("ownerDeviceCount");
    expect(payload).not.toHaveProperty("publication");
    expect(JSON.stringify(payload)).not.toMatch(
      /acct-other|ownerDevices|sessionKey|runId|lastSeenAt/,
    );
    for (const method of ["openclawId.people", "openclawId.authority"]) {
      const response = await sendAuthorizationRequest(method, {}, { client, context });
      expect(response).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ message: "missing scope: operator.admin" }),
      );
    }
    const unverified = authorizationClient(
      "unverified",
      ["operator.sessions.read"],
      tunnel(peerKey),
    );
    const denied = await sendAuthorizationRequest(
      "openclawId.status",
      {},
      { client: unverified, context },
    );
    expect(denied).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: "Session-scoped access requires a verified user profile.",
      }),
    );
  });

  it("gives a viewer and an operator member only the summary and refuses them people", async () => {
    const claw = await linkedClaw();
    const viewer = await addMember(claw, "acct-viewer", "viewer");
    const operator = await addMember(claw, "acct-operator", "operator");
    const { service } = serviceFor(claw.authority);
    for (const [key, self, other] of [
      [viewer, "acct-viewer", "acct-operator"],
      [operator, "acct-operator", "acct-viewer"],
    ] as const) {
      const status = await call(service, "openclawId.status", tunnel(key));
      expect(status.ok).toBe(true);
      expect(status.payload?.owner).toBe(false);
      expect(status.payload).not.toHaveProperty("ownerDeviceCount");
      expect(Object.keys(status.payload!.link!).toSorted()).toEqual(SUMMARY_KEYS);
      expect(status.payload?.connection).toMatchObject({ kind: "member", accountId: self });
      expect(JSON.stringify(status.payload)).not.toMatch(
        new RegExp(`${other}|sessionKey|runId|lastSeenAt`),
      );
      const people = await call(service, "openclawId.people", tunnel(key));
      expect(people).toMatchObject({ ok: false, error: { details: { code: "not_owner" } } });
    }
  });

  it("answers an owner device over the tunnel with members and their activity", async () => {
    const claw = await linkedClaw();
    await addMember(claw, "acct-operator", "operator");
    const { service } = serviceFor(claw.authority);
    const status = await call(service, "openclawId.status", tunnel(claw.w1));
    expect(status.payload?.owner).toBe(true);
    expect(status.payload?.ownerDeviceCount).toBe(1);
    expect(Object.keys(status.payload!.link!).toSorted()).toEqual(SUMMARY_KEYS);
    const people = await call(service, "openclawId.people", tunnel(claw.w1));
    expect(people.ok).toBe(true);
    expect(people.payload?.link).toMatchObject({
      members: [
        {
          accountId: "acct-operator",
          devices: [expect.objectContaining({ runs: [{ runId: "r1", sessionKey: "s1" }] })],
        },
      ],
      ownerDevices: [expect.objectContaining({ label: "phone" })],
    });
  });

  it("tells each connection who it is: loopback, owner device, member, anything else", async () => {
    const claw = await linkedClaw();
    const viewer = await addMember(claw, "acct-viewer", "viewer");
    const { service } = serviceFor(claw.authority);
    expect((await call(service, "openclawId.status", loopback)).payload?.connection).toEqual({
      kind: "local",
      accountEmail: null,
      accountName: null,
    });
    expect((await call(service, "openclawId.status", tunnel(claw.w1))).payload?.connection).toEqual(
      {
        kind: "owner",
        deviceLabel: "phone",
        ownerAccountId: null,
        accountEmail: null,
        accountName: null,
      },
    );
    expect((await call(service, "openclawId.status", tunnel(viewer))).payload?.connection).toEqual({
      kind: "member",
      role: "viewer",
      accountId: "acct-viewer",
      email: null,
      displayName: null,
      invitedBy: null,
    });
    const stranger = formatIrohEndpointKey(randomBytes(32));
    for (const client of [lan, tunnel(stranger)]) {
      expect((await call(service, "openclawId.status", client)).payload?.connection).toEqual({
        kind: "none",
      });
    }
  });

  it("shows the linked owner's verified name/email, and only inviter display details to members", async () => {
    const claw = await linkedClaw();
    await claw.authority.recordDiscovery({ owner_account_id: "acct-owner" });
    await claw.authority.recordVerifiedAccount({
      sub: "acct-owner",
      email: "owner@example.test",
      name: "Owner",
      exp: 2_000_000_000,
    });
    const member = await addMember(claw, "acct-member", "viewer");
    const { service } = serviceFor(claw.authority);
    for (const client of [loopback, tunnel(claw.w1)]) {
      const status = await call(service, "openclawId.status", client);
      expect(status.payload?.connection).toMatchObject({
        accountEmail: "owner@example.test",
        accountName: "Owner",
      });
      expect(status.payload?.ownerDeviceCount).toBe(1);
    }
    const status = await call(service, "openclawId.status", tunnel(member));
    expect(status.payload?.connection).toMatchObject({
      kind: "member",
      invitedBy: { name: "Owner", email: "owner@example.test" },
    });
    expect(status.payload).not.toHaveProperty("ownerDeviceCount");
    expect(status.payload?.connection).not.toHaveProperty("ownerAccountId");
    await service.stop();
  });

  it("answers the direct-loopback operator and refuses a LAN client", async () => {
    const claw = await linkedClaw();
    const { service } = serviceFor(claw.authority);
    expect((await call(service, "openclawId.people", loopback)).ok).toBe(true);
    expect((await call(service, "openclawId.status", lan)).payload?.owner).toBe(false);
    expect(await call(service, "openclawId.people", lan)).toMatchObject({
      ok: false,
      error: { details: { code: "not_owner" } },
    });
  });

  it("refuses an owner device once its certificate has expired", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 9, 31, 12) });
    const claw = await linkedClaw();
    const expiring = await addExpiringOwner(claw, 60);
    const { service } = serviceFor(claw.authority);
    expect((await call(service, "openclawId.people", tunnel(expiring))).ok).toBe(true);
    vi.setSystemTime(Date.UTC(2026, 9, 31, 12, 1));
    expect((await call(service, "openclawId.status", tunnel(expiring))).payload?.owner).toBe(false);
    expect(await call(service, "openclawId.people", tunnel(expiring))).toMatchObject({
      ok: false,
      error: { details: { code: "not_owner" } },
    });
    expect((await call(service, "openclawId.people", tunnel(claw.w1))).ok).toBe(true);
  });

  it("retries a saved invitation only for an owner device", async () => {
    const claw = await linkedClaw();
    const member = await addMember(claw, "member", "operator");
    const invite = await ownerInvite(claw, { email: "bob@example.test" });
    const { service } = serviceFor(claw.authority, acknowledgedInviteIssuer());
    const send = vi.mocked(globalThis.fetch).mockResolvedValue(new Response(null, { status: 503 }));
    expect(
      await service.registerInvite("local_operator", {
        cap: invite.cap,
        proofKey: invite.proofKey,
      }),
    ).toMatchObject({ code: "invite_publication_pending" });
    send.mockClear().mockResolvedValue(new Response(null, { status: 204 }));
    const invoke = async (client: typeof lan, signal?: AbortSignal) => {
      const respond = await sendAuthorizationRequest(
        "openclawId.authority",
        {
          action: "retry_invite_publication",
          clawId: claw.clawId,
          inviteId: invite.inviteId,
          secretHash: invite.cap.body.secret_hash,
        },
        {
          client: authorizationClient("retry", ["operator.admin"], client),
          signal,
          context: {
            openclawIdService: service,
            getRuntimeConfig: () => ({ gateway: { openclawId: { enabled: true } } }),
          },
        },
      );
      return respond.mock.calls[0];
    };
    for (const client of [lan, tunnel(member)]) {
      expect((await invoke(client))?.[2]).toMatchObject({ details: { code: "not_owner" } });
    }
    const release = createDeferredCore();
    const write = claw.store.write;
    vi.spyOn(claw.store, "write").mockImplementationOnce(async (...args) => {
      await release.promise;
      await write(...args);
    });
    const saving = claw.authority.recordDiscovery({ mailbox_cursor: "held" });
    const controller = new AbortController();
    const wait = claw.authority.waitForWrites.bind(claw.authority);
    vi.spyOn(claw.authority, "waitForWrites").mockImplementationOnce(() => {
      const pending = wait();
      controller.abort(new Error("retry cancelled"));
      release.resolve();
      return pending;
    });
    await expect(invoke(tunnel(claw.w1), controller.signal)).rejects.toThrow("retry cancelled");
    await saving;
    expect(send).not.toHaveBeenCalled();
    expect(await invoke(tunnel(claw.w1))).toMatchObject([true, { status: "ready" }]);
    expect(send).toHaveBeenCalled();
    expect(Object.keys(claw.authority.current()?.authority?.invites ?? {})).toEqual([
      invite.inviteId,
    ]);
  });

  it("refuses publication to a non-owner, which would disclose the owner account", async () => {
    const claw = await linkedClaw();
    const { service } = serviceFor(claw.authority);
    const publish = vi.spyOn(service, "publish");
    let response: { ok: boolean; error?: { details?: { code?: string } } } | undefined;
    await openclawIdHandlers["openclawId.authority"]!({
      params: { action: "publish" },
      client: lan,
      respond: (ok: boolean, _payload: unknown, error?: { details?: { code?: string } }) => {
        response = { ok, error };
      },
      context: {
        openclawIdService: service,
        getRuntimeConfig: () => ({ gateway: { openclawId: { enabled: true } } }),
        logGateway: { info: () => {}, warn: () => {} },
      },
    } as unknown as GatewayRequestHandlerOptions);
    expect(response).toMatchObject({ ok: false, error: { details: { code: "not_owner" } } });
    expect(publish).not.toHaveBeenCalled();
  });
});
