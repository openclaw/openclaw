import { afterAll, beforeAll, expect, onTestFinished, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import {
  bytesToBase64url,
  formatEd25519PublicKey,
  formatIrohEndpointKey,
  generateEd25519Signer,
  randomBytes,
  signStatement,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import {
  readOpenClawIdLinkedProfile,
  readOpenClawIdLinksOfProfile,
} from "../../state/user-profile-openclaw-id.js";
import { ensureCanonicalUserProfileForEmail } from "../../state/user-profile-writes.js";
import { preparePersonalProfileAction } from "../server-methods/personal-profile-authorization.js";
import type { GatewayRequestHandlerOptions } from "../server-methods/types.js";
import { readStoredClaw, writeStoredClaw } from "./claw-store.js";
import { linkedClaw, ownerInvite, redemptionMail, serviceFor } from "./openclaw-id.test-support.js";

const ISSUER = "https://issuer.example.test/api/auth";
const PROFILE_EMAIL = "person@example.test";

vi.mock("../server-methods/personal-profile-authorization.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../server-methods/personal-profile-authorization.js")>()),
  preparePersonalProfileAction: vi.fn(
    async (opts: { client: { authenticatedUserProfile: { profileId: string } } }) => ({
      owner: opts.client.authenticatedUserProfile.profileId,
      signal: new AbortController().signal,
      assertCurrent: () => {},
    }),
  ),
}));

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const issue = vi.fn(async () => Response.json({ token: "sealed-invitation" }));
let approver = "ocid-other";
let claims: Record<string, unknown> = {};
let handlers: typeof import("../server-methods/openclaw-id.js").openclawIdHandlers;

beforeAll(async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/invite-token")) {
        return issue();
      }
      if (url.endsWith("/.well-known/openid-configuration")) {
        const endpoint = (path: string) => `${ISSUER}/oauth2/${path}`;
        return Response.json({
          issuer: ISSUER,
          authorization_endpoint: endpoint("authorize"),
          token_endpoint: endpoint("token"),
          device_authorization_endpoint: endpoint("device-authorization"),
        });
      }
      if (url.endsWith("/oauth2/device-authorization")) {
        const verification_uri = "https://issuer.example.test/device";
        return Response.json({
          device_code: "dc",
          user_code: "WDJB-MJHT",
          verification_uri,
          expires_in: 600,
          interval: 0.001,
        });
      }
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const token = { iss: ISSUER, aud: "control-ui", sub: approver, exp, email: PROFILE_EMAIL };
      return Response.json({
        id_token: `${part({ alg: "RS256" })}.${part({ ...token, ...claims })}.sig`,
      });
    }),
  );
  ({ openclawIdHandlers: handlers } = await import("../server-methods/openclaw-id.js"));
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const config = {
  gateway: { openclawId: { enabled: true, issuerUrl: ISSUER, clientId: "control-ui" } },
};
type Method = "openclawId.account" | "openclawId.authority" | "openclawId.people";
type Client = { connId: string };

async function call(
  client: Client,
  params: Record<string, unknown>,
  method: Method = "openclawId.account",
  service?: unknown,
) {
  let reply: { ok: boolean; payload?: unknown; code?: string } | undefined;
  await handlers[method]!({
    params,
    client,
    respond: (ok: boolean, payload?: unknown, error?: { details?: { code?: string } }) => {
      reply = { ok, payload, code: error?.details?.code };
    },
    context: {
      openclawIdService: service,
      getRuntimeConfig: () => config,
      getClientConnIds: (match: (candidate: unknown) => boolean) =>
        new Set([client].filter(match).map((current) => current.connId)),
    },
  } as unknown as GatewayRequestHandlerOptions);
  return reply!;
}

const personal = (profileId: string, ownEmail?: string, connId = "conn-person") => ({
  connId,
  connect: { role: "operator", scopes: ["operator.read"] },
  internal: { authenticatedOperator: true },
  authenticatedUserProfile: { profileId },
  ...(ownEmail === undefined ? {} : { authenticatedUserId: ownEmail }),
});

async function signIn(client: Client, sub: string, link: boolean, tokenClaims = {}) {
  approver = sub;
  claims = tokenClaims;
  const { state } = (await call(client, { action: "device_begin" })).payload as { state: string };
  await new Promise((resolve) => {
    setTimeout(resolve, 5);
  });
  const polled = await call(client, { action: "device_poll", state, link });
  return { polled, held: (polled.payload as { idToken: string }).idToken };
}

const it = stateTest("openclaw-id-account-link-persistence");

it("checks the signing device's invite permission before contacting OpenClaw ID", async ({
  state,
}) => {
  state.applyEnv();
  const claw = await linkedClaw();
  const device = await generateEd25519Signer();
  const peer = formatIrohEndpointKey(randomBytes(32));
  const cert = await signStatement(
    "OwnerDeviceCert",
    {
      ...claw.cert.body,
      device_pub: formatEd25519PublicKey(device.publicKey),
      peer_keys: [peer],
      caps: ["approve_device"],
    },
    claw.root,
  );
  const grant = await claw.sign({ op: "add_owner_device", cert }, claw.root);
  expect(await claw.authority.submit(grant, "local_operator")).toMatchObject({ ok: true });
  const { service } = serviceFor(claw.authority);
  const caller = { connId: "limited-owner", internal: { openclawIdPeerKey: peer } };
  const invite = await ownerInvite({ ...claw, device }, { email: PROFILE_EMAIL });
  issue.mockClear();
  const response = await call(
    caller,
    {
      action: "register_invite",
      cap: invite.cap,
      proofKey: bytesToBase64url(invite.proofKey),
      returning: "invite_token",
    },
    "openclawId.authority",
    service,
  );
  expect(response).toMatchObject({ ok: false, code: "missing_capability" });
  expect(issue).not.toHaveBeenCalled();
});

it("links an admin's profile to the claw owner account through the owner browser's invite", async ({
  state,
}) => {
  state.applyEnv();
  const profile = await ensureCanonicalUserProfileForEmail(PROFILE_EMAIL);
  const setup = personal(profile.id);
  const owner = { connId: "conn-owner", internal: { isLocalClient: true } };
  const claw = await linkedClaw({ read: readStoredClaw, write: writeStoredClaw });
  await claw.authority.recordDiscovery({ owner_account_id: "acct-owner" });
  const { service } = serviceFor(claw.authority);
  const as = (
    client: Client,
    params: Record<string, unknown>,
    method: Method = "openclawId.authority",
  ) => call(client, params, method, service);
  try {
    const { polled, held } = await signIn(setup, "acct-owner", true);
    expect(polled).toMatchObject({ payload: { link: "link_approval_required" } });
    const invite = await ownerInvite(claw, { email: PROFILE_EMAIL });
    const register = {
      action: "register_invite",
      cap: invite.cap,
      proofKey: bytesToBase64url(invite.proofKey),
      existingProfileId: profile.id,
      returning: "invite_token",
    };
    expect(await as(setup, {}, "openclawId.people")).toMatchObject({
      ok: false,
      code: "not_owner",
    });
    expect(await as(setup, register)).toMatchObject({ ok: false, code: "not_direct" });
    expect(await as(owner, {}, "openclawId.people")).toMatchObject({
      payload: { link: { existingProfiles: [{ id: profile.id }] } },
    });
    issue.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await as(owner, register)).toMatchObject({
      ok: false,
      code: "invite_signin_unavailable",
    });
    expect(await as(owner, register)).toMatchObject({
      ok: true,
      payload: { token: "sealed-invitation" },
    });
    const mail = await redemptionMail({
      clawId: claw.clawId,
      ...invite,
      accountId: "acct-owner",
      email: PROFILE_EMAIL,
    });
    expect(
      await claw.authority.redeem(mail.message.payload.redemption, mail.message.from),
    ).toMatchObject({ ok: true });
    const add = {
      op: "add" as const,
      account_id: "acct-owner",
      role: "operator",
      peer_keys: [mail.peerKey],
      invite_id: invite.inviteId,
    };
    const approval = { action: "submit", statement: await claw.sign(add) };
    expect(await as(setup, approval)).toMatchObject({ ok: false, code: "not_direct" });
    expect(await readOpenClawIdLinkedProfile("acct-owner")).toBeNull();
    expect(await as(owner, approval)).toMatchObject({ ok: true });
    expect(await readOpenClawIdLinksOfProfile(profile.id)).toEqual([
      { accountId: "acct-owner", email: PROFILE_EMAIL },
    ]);
    expect(await call(setup, { action: "link_held", idToken: held })).toMatchObject({
      payload: { link: "linked" },
    });
    expect(await claw.authority.resolvePeer(claw.w1)).toMatchObject({ kind: "owner" });
  } finally {
    await service.stop();
  }
});

const OTHER_LOGIN = "other-login@example.test";
const ME = PROFILE_EMAIL;
const verified = (email?: string) => ({ ...(email ? { email } : {}), email_verified: true });
const cases: Array<[string, string | undefined, Record<string, unknown>, boolean]> = [
  ["same verified email", ME, verified(), true],
  ["case and spacing that normalize equal", ME, verified("  Person@EXAMPLE.test "), true],
  ["unverified email", ME, { email_verified: false }, false],
  ["missing email_verified", ME, {}, false],
  ["string email_verified", ME, { email_verified: "true" }, false],
  ["different verified email", ME, verified("someone@example.test"), false],
  ["the profile's alias while this sign-in's email differs", OTHER_LOGIN, verified("alias"), false],
  ["a sign-in without an email", undefined, verified(), false],
  ["a provider login", "person@github", verified("person@github"), false],
  ["look-alike exampIe", ME, verified("person@exampIe.test"), false],
  ["look-alike inner space", ME, verified("per son@example.test"), false],
  ["look-alike plus tag", ME, verified("person+1@example.test"), false],
  ["look-alike trailing dot", ME, verified("person@example.test."), false],
  ["look-alike Cyrillic letter", ME, verified("p\u0435rson@example.test"), false],
];

it.for(cases)("first link for %s", async ([, own, tokenClaims, linked], { state }) => {
  state.applyEnv();
  const alias = `alias-${PROFILE_EMAIL}`;
  const profile = await ensureCanonicalUserProfileForEmail(alias);
  const reported = tokenClaims.email === "alias" ? { ...tokenClaims, email: alias } : tokenClaims;
  const { polled } = await signIn(personal(profile.id, own), "ocid-case", true, reported);
  expect(polled).toMatchObject({
    ok: true,
    payload: { link: linked ? "linked" : "link_approval_required" },
  });
  expect(await readOpenClawIdLinksOfProfile(profile.id)).toHaveLength(linked ? 1 : 0);
});

it("applies the same rule to a held sign-in, then recognizes the link and refuses a second account", async ({
  state,
}) => {
  state.applyEnv();
  const profile = await ensureCanonicalUserProfileForEmail(PROFILE_EMAIL);
  const steps = [
    [OTHER_LOGIN, "ocid-held", "link_approval_required", 0],
    [PROFILE_EMAIL, "ocid-held", "linked", 1],
    [PROFILE_EMAIL, "ocid-held", "linked", 1],
    [PROFILE_EMAIL, "ocid-other", "profile_linked", 1],
  ] as const;
  for (const [own, sub, link, rows] of steps) {
    const connection = personal(profile.id, own, `conn-${own}`);
    const { held } = await signIn(connection, sub, false, verified());
    expect(await call(connection, { action: "link_held", idToken: held })).toMatchObject({
      payload: { link },
    });
    expect(await readOpenClawIdLinksOfProfile(profile.id)).toHaveLength(rows);
  }
  expect(await readOpenClawIdLinkedProfile("ocid-other")).toBeNull();
});

it("shows a linked profile's account over the tunnel without allowing link changes", async ({
  state,
}) => {
  state.applyEnv();
  const actual = await vi.importActual<
    typeof import("../server-methods/personal-profile-authorization.js")
  >("../server-methods/personal-profile-authorization.js");
  const profile = await ensureCanonicalUserProfileForEmail(PROFILE_EMAIL);
  const { polled } = await signIn(personal(profile.id, ME), "ocid-person", true, verified());
  expect(polled).toMatchObject({ payload: { link: "linked" } });
  const catalog = await prepareUserProfileCatalog();
  const mocked = vi.mocked(preparePersonalProfileAction);
  const stand = mocked.getMockImplementation();
  mocked.mockImplementation(actual.preparePersonalProfileAction);
  onTestFinished(() => {
    mocked.mockImplementation(stand!);
    catalog.release();
  });
  const peerKey = `iroh:${"ab".repeat(32)}`;
  const tunnel = (profileId: string) => ({
    connId: "conn-tunnel",
    connect: { role: "operator", scopes: ["operator.read"] },
    internal: {
      authenticatedOperator: true,
      openclawIdPeerKey: peerKey,
      openclawIdPrincipal: { kind: "member", peerKey, accountId: "ocid-person", role: "operator" },
    },
    authenticatedUserProfile: { profileId },
  });
  expect(await call(tunnel(profile.id), { action: "link_status" })).toEqual({
    ok: true,
    payload: { linked: [{ email: PROFILE_EMAIL, owner: false }] },
    code: undefined,
  });
  for (const action of ["device_begin", "device_poll", "link_held", "unlink"]) {
    expect(await call(tunnel(profile.id), { action })).toMatchObject({
      ok: false,
      code: "not_personal_connection",
    });
  }
  expect(await call(tunnel(GATEWAY_OWNER_PROFILE_ID), { action: "link_status" })).toMatchObject({
    ok: false,
    code: "not_personal_connection",
  });
  expect(await readOpenClawIdLinksOfProfile(profile.id)).toEqual([
    { accountId: "ocid-person", email: PROFILE_EMAIL },
  ]);
});
