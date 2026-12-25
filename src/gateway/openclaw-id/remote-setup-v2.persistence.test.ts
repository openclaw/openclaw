import { afterAll, afterEach, beforeEach, expect, onTestFinished, vi } from "vitest";
import {
  clientRecoveryPublicKey,
  issueOwnerKit,
  nativeRecoveryMlDsa87,
  prepareClawBinding,
  proveOwnership,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { listDirectoryTreeStrict } from "../../infra/directory-walk.js";
import { notifyGatewayWorkMetricsChanged } from "../../infra/gateway-work-metrics-events.js";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import {
  prepareUserProfileCatalog,
  readResidentUserProfileRevision,
  retainUserProfileMutationPublication,
} from "../../state/user-profile-list.js";
import {
  linkCanonicalOpenClawIdUserProfile,
  readOpenClawIdLinkedProfile,
} from "../../state/user-profile-openclaw-id.js";
import {
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileRole,
} from "../../state/user-profile-writes.js";
import { openclawIdHandlers } from "../server-methods/openclaw-id.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
} from "../server-methods/types.js";
import { GatewayClientRegistry } from "../server/client-registry.js";
import type { GatewayWsClient } from "../server/ws-types.js";
import { readStoredClaw, writeStoredClaw } from "./claw-store.js";
import { linkedClaw } from "./openclaw-id.test-support.js";
import { startOpenClawIdPeopleEvents } from "./people-events.js";
import { createOpenClawIdService } from "./service.js";

const network = vi.hoisted(() => {
  const mock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", mock);
  return mock;
});

vi.mock("./tunnel-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tunnel-runtime.js")>()),
  tunnelTransportProblem: async () => undefined,
}));

const it = stateTest("id-v2-remote-setup");
const issuerUrl = "https://issuer.example.test";
const email = "pat@example.test";
const hostname = "studio-abcde.example.test";
const role = (scopes: string[]) => ({ scopes, agents: "*", sessions: { others: "none" } }) as const;
const config = {
  gateway: {
    openclawId: {
      enabled: true,
      protocol: "v2",
      issuerUrl,
      clientId: "control-ui",
      discoveryUrl: "https://discovery.example.test",
      loaderDomain: "example.test",
      relayUrl: "https://relay.example.test",
    },
    roles: {
      default: "reader",
      definitions: {
        admin: role(["operator.admin", "operator.read", "operator.write"]),
        reader: role(["operator.read"]),
      },
    },
  },
} as const;
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
let onConfirm = async () => {};
let onStopWork = async () => {};
let sub = "account-pat";
let accountEmail = email;
let publishStatus = 201;
let serviceClientId: string | undefined = "control-ui";
let serviceDiscoveryUrl: string = config.gateway.openclawId.discoveryUrl;

beforeEach(() => {
  serviceClientId = "control-ui";
  serviceDiscoveryUrl = config.gateway.openclawId.discoveryUrl;
  vi.stubGlobal("fetch", network);
  network.mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    switch (url.pathname) {
      case "/.well-known/openid-configuration":
        return Response.json({
          issuer: issuerUrl,
          authorization_endpoint: `${issuerUrl}/authorize`,
          token_endpoint: `${issuerUrl}/token`,
          device_authorization_endpoint: `${issuerUrl}/device`,
        });
      case "/device":
        return Response.json({
          device_code: "device",
          user_code: "ABCD-EFGH",
          verification_uri: `${issuerUrl}/approve`,
          expires_in: 600,
          interval: 0.001,
        });
      case "/token": {
        const exp = Math.floor(Date.now() / 1000) + 3600;
        const claims = {
          iss: issuerUrl,
          aud: "control-ui",
          sub,
          exp,
          email: accountEmail,
          email_verified: true,
        };
        return Response.json({ id_token: `${part({ alg: "ES256" })}.${part(claims)}.sig` });
      }
      case "/v1/sessions":
        return Response.json({ session: "session", account_id: sub }, { status: 201 });
      case "/v2/claws/confirm":
        await onConfirm();
        return new Response(null, { status: 204 });
      case "/v2/claws": {
        expect(typeof init?.body).toBe("string");
        const stored = await readStoredClaw();
        const upgrade = stored?.upgrade;
        const switching = upgrade && "change" in upgrade ? upgrade.change.successor : undefined;
        const delivery = (switching ?? stored?.client_trust)?.delivery;
        return Response.json(delivery?.pending?.target, { status: publishStatus });
      }
      default:
        return new Response(null, { status: 503 });
    }
  });
});

async function start(stateDir: string, loaderDomain = "example.test") {
  const profile = await ensureCanonicalUserProfileForEmail(email);
  await setCanonicalUserProfileRole(profile.id, "admin");
  const catalog = await prepareUserProfileCatalog();
  onTestFinished(() => catalog.release());
  const service = createOpenClawIdService({
    getConfig: () => ({
      ...config.gateway.openclawId,
      clientId: serviceClientId,
      discoveryUrl: serviceDiscoveryUrl,
      loaderDomain,
    }),
    resetScheduler: () => ({
      getLoadedJobs: () => [],
      openClawIdResetImpact: () => ({ enabled: 0, disabled: 0 }),
      prepareStoreKey: async () => "store",
      getStoreKey: () => "store",
      suspendOpenClawIdJobs: async () => ({ enabled: 0, disabled: 0, stopRequested: 0 }),
      stopOpenClawIdRuns: async () => ({ stopRequested: 0 }),
    }),
    getGatewayServer: () => undefined,
    getStateDir: () => stateDir,
    log: { warn: vi.fn(), info: vi.fn() },
  });
  service.bindEffects(async () => ({
    captureConnections: () => [],
    closeConnections: () => {},
    removeNodePairings: async () => {},
    reconcileNodePairings: async () => {},
    revokeDeviceTokens: async (tokens) => [...tokens],
    stopPredecessorWork: async () => {
      await onStopWork();
      return { status: "stopped" };
    },
  }));
  const client = {
    connId: "person",
    connect: { role: "operator", scopes: ["operator.admin", "operator.read"] },
    connectionSignal: new AbortController().signal,
    internal: { authenticatedOperator: true } as Record<string, unknown>,
    authenticatedUserProfile: { profileId: profile.id },
    authenticatedUserId: email,
    authPolicy: { authMethod: "tailscale" },
  };
  const call = async (
    params: Record<string, unknown>,
    method = "openclawId.authority",
    caller: object = client,
  ) => {
    const respond = vi.fn();
    await openclawIdHandlers[method]!({
      req: { type: "req", id: "setup", method, params },
      params,
      client: caller,
      respond,
      context: {
        getRuntimeConfig: () => config,
        getClientConnIds: (match: (value: unknown) => boolean) =>
          new Set(match(caller) ? ["person"] : []),
        openclawIdService: service,
        logGateway: { info: vi.fn(), warn: vi.fn() },
      },
    } as unknown as GatewayRequestHandlerOptions);
    const [ok, payload, error] = respond.mock.calls[0]!;
    return { ok, payload, code: error?.details?.code };
  };
  const signIn = async () => {
    const { payload } = await call({ action: "device_begin" }, "openclawId.account");
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    const poll = { action: "device_poll", state: payload.state };
    return (await call(poll, "openclawId.account")).payload.idToken as string;
  };
  const prepare = async (
    idToken: string,
    owner: { ownerAccountId?: string } = {},
    address = hostname,
  ) => {
    const { payload: target } = await call({
      action: "setup_key",
      hostname: address,
      idToken,
      ...owner,
    });
    const issued = await issueOwnerKit(target, target.gatewayKeyId, nativeRecoveryMlDsa87);
    const keys = {
      ownerKey: issued.publicKey,
      rootPin: issued.context.rootPin,
      recoveryKey: await clientRecoveryPublicKey(issued.kit, issued.context, nativeRecoveryMlDsa87),
    };
    const { payload } = await call({ action: "setup_prepare", keys, idToken, ...owner });
    const plan = await prepareClawBinding(payload.request);
    return {
      action: "setup_commit",
      confirmed: true,
      idToken,
      ...owner,
      enrollmentCode: "code",
      ownerProof: await proveOwnership(issued.kit, plan.owner, nativeRecoveryMlDsa87),
      bindingDigest: plan.bindingDigest,
    };
  };
  return { service, profile, client, call, signIn, prepare };
}

afterAll(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  network.mockReset();
  onConfirm = async () => {};
  onStopWork = async () => {};
  sub = "account-pat";
  accountEmail = email;
  publishStatus = 201;
});

it("lets an admin on a personal sign-in set up v2 and links their own profile", async ({
  state,
}) => {
  const { service, profile, call, signIn, prepare } = await start(state.stateDir);
  try {
    expect((await call({}, "openclawId.status")).payload).toMatchObject({
      remoteAccessSetup: "personal_admin",
      protocol: { active: null, offered: "v2" },
    });
    const result = await call(await prepare(await signIn()));
    expect(result).toMatchObject({ ok: true, payload: { published: true, profileLink: "linked" } });
    expect((await readStoredClaw())?.client_trust?.publicBinding?.accountId).toBe(sub);
    expect((await readOpenClawIdLinkedProfile(sub))?.profileId).toBe(profile.id);
  } finally {
    await service.stop();
  }
});

it("needs the admin to confirm an OpenClaw ID it can't match to them", async ({ state }) => {
  accountEmail = "someone@example.test";
  const { service, call, signIn, prepare } = await start(state.stateDir);
  try {
    const idToken = await signIn();
    for (const ownerAccountId of [undefined, "another-account"]) {
      expect(await call({ action: "setup_key", hostname, idToken, ownerAccountId })).toMatchObject({
        ok: false,
        code: "account_unconfirmed",
      });
    }
    const commit = await prepare(idToken, { ownerAccountId: sub });
    const { ownerAccountId: _confirmed, ...unconfirmed } = commit;
    expect(await call(unconfirmed)).toMatchObject({ ok: false, code: "account_unconfirmed" });
    expect(await readStoredClaw()).toBeUndefined();
    expect(await call(commit)).toMatchObject({
      ok: true,
      payload: { published: true, profileLink: "link_approval_required" },
    });
  } finally {
    await service.stop();
  }
});

it("finishes an interrupted setup only with the account that started it", async ({ state }) => {
  publishStatus = 503;
  const { service, profile, call, signIn, prepare } = await start(state.stateDir);
  try {
    const commit = await prepare(await signIn());
    expect((await call(commit)).ok).toBe(false);
    const { pendingSetup } = (await call({}, "openclawId.status")).payload;
    const { bindingDigest } = pendingSetup;
    serviceClientId = undefined;
    expect((await call({}, "openclawId.status")).payload).toMatchObject({
      pendingSetup,
      setupProblem: "OpenClaw ID sign-in isn't set up. Add its web app client ID in Settings.",
    });
    serviceClientId = "control-ui";
    serviceDiscoveryUrl = "https://other-discovery.example.test";
    expect((await call({}, "openclawId.status")).payload.setupProblem).toContain(
      "started with a different Discovery server",
    );
    serviceDiscoveryUrl = config.gateway.openclawId.discoveryUrl;
    const resume = {
      action: "setup_resume",
      bindingDigest,
      enrollmentCode: "code",
      confirmed: true,
    };
    sub = "account-other";
    expect(await call({ ...resume, idToken: await signIn() })).toMatchObject({
      ok: false,
      code: "setup_account_mismatch",
    });
    await linkCanonicalOpenClawIdUserProfile({
      profileId: profile.id,
      accountId: sub,
      email: null,
    });
    sub = "account-pat";
    publishStatus = 201;
    expect(await call({ ...resume, idToken: await signIn() })).toMatchObject({
      ok: true,
      payload: { published: true },
    });
  } finally {
    await service.stop();
  }
});

it("saves nothing when the admin is demoted while Discovery confirms", async ({ state }) => {
  const { service, profile, call, signIn, prepare } = await start(state.stateDir);
  try {
    const commit = await prepare(await signIn());
    onConfirm = async () => {
      await setCanonicalUserProfileRole(profile.id, "reader");
    };
    expect(await call(commit)).toMatchObject({ ok: false, code: "not_admin" });
    expect(await readStoredClaw()).toBeUndefined();
    expect(await readOpenClawIdLinkedProfile(sub)).toBeFalsy();
  } finally {
    await service.stop();
  }
});

it.for(["committed", "pending", "uncertain"] as const)(
  "saves nothing when a %s write may have linked the OpenClaw ID to someone else",
  async (outcome, { state }) => {
    const { service, call, signIn, prepare } = await start(state.stateDir);
    try {
      const commit = await prepare(await signIn());
      const other = await ensureCanonicalUserProfileForEmail("other@example.test");
      onConfirm = async () => {
        if (outcome === "committed") {
          const link = { profileId: other.id, accountId: sub, email: null };
          await linkCanonicalOpenClawIdUserProfile(link);
          return;
        }
        const { identity, databasePath } = captureOpenClawStateWorkerContext().admission;
        const row = readResidentUserProfileRevision(other.id, databasePath);
        const write = retainUserProfileMutationPublication(identity, [[other.id, row]]);
        onTestFinished(write.release);
        if (outcome === "uncertain") {
          write.invalidate();
          write.release();
        }
      };
      expect(await call(commit)).toMatchObject({ ok: false, code: "profile_links_changed" });
      expect(await readStoredClaw()).toBeUndefined();
    } finally {
      await service.stop();
    }
  },
);

it("cancels after the sign-in expired and the admin signed in again", async ({ state }) => {
  const { service, call, signIn } = await start(state.stateDir);
  try {
    const idToken = await signIn();
    expect(await call({ action: "setup_key", hostname, idToken })).toMatchObject({ ok: true });
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now + 2 * 3_600_000);
    const cancel = { action: "setup_cancel" };
    expect(await call({ ...cancel, idToken })).toMatchObject({ ok: false, code: "setup_refused" });
    expect(await call({ ...cancel, idToken: await signIn() })).toMatchObject({
      ok: true,
      payload: { cancelled: true },
    });
  } finally {
    vi.restoreAllMocks();
    await service.stop();
  }
});

it("refuses an OpenClaw ID that isn't this admin's", async ({ state }) => {
  const { service, call, signIn } = await start(state.stateDir);
  try {
    const other = await ensureCanonicalUserProfileForEmail("other@example.test");
    await linkCanonicalOpenClawIdUserProfile({ profileId: other.id, accountId: sub, email: null });
    const key = { action: "setup_key", hostname };
    expect(await call({ ...key, idToken: await signIn() })).toMatchObject({
      ok: false,
      code: "linked_elsewhere",
    });
    expect(await call({ ...key, idToken: "someone-elses" })).toMatchObject({
      ok: false,
      code: "sign_in_not_held",
    });
  } finally {
    await service.stop();
  }
});

function refusedCallers(client: Awaited<ReturnType<typeof start>>["client"]) {
  return [
    [{ ...client, connect: { role: "operator", scopes: ["operator.read"] } }, "not_admin"],
    [
      {
        ...client,
        authenticatedUserId: undefined,
        authenticatedUserProfile: { profileId: "gateway-owner" },
        authPolicy: { authMethod: "token" },
      },
      "not_local_operator",
    ],
    [
      {
        ...client,
        internal: { ...client.internal, openclawIdPeerKey: `iroh:${"ab".repeat(32)}` },
      },
      "not_local_operator",
    ],
  ] as const;
}

it("refuses members, shared credentials and tunnel connections", async ({ state }) => {
  const { service, client, call } = await start(state.stateDir);
  try {
    for (const [caller, code] of refusedCallers(client)) {
      for (const action of ["setup_key", "setup_prepare", "setup_commit", "setup_resume"]) {
        expect(await call({ action, idToken: "x" }, undefined, caller)).toMatchObject({
          ok: false,
          code,
        });
      }
    }
    expect(await call({ action: "setup_forged" })).toMatchObject({ ok: false, code: "malformed" });
    expect(network).not.toHaveBeenCalled();
  } finally {
    await service.stop();
  }
});

async function startUpgrade() {
  const claw = await linkedClaw({ read: readStoredClaw, write: writeStoredClaw });
  await claw.authority.recordDiscovery({
    owner_account_id: "account-pat",
    published_binding_seq: claw.prep.binding_seq,
  });
  const fixture = await start(claw.stateDir, claw.prep.hostname.split(".").slice(1).join("."));
  return { ...fixture, claw, address: claw.prep.hostname };
}

it("upgrades a v1 claw for the admin who owns it, but never approves people that way", async ({
  state: _state,
}) => {
  const { service, client, call, signIn, prepare, address } = await startUpgrade();
  try {
    expect((await call({}, "openclawId.status")).payload).toMatchObject({
      remoteAccessSetup: "personal_admin",
      owner: false,
      upgrade: { state: "available", hostname: address, members: [] },
    });
    expect(await call(await prepare(await signIn(), {}, address))).toMatchObject({
      ok: true,
      payload: { published: true, profileLink: "linked" },
    });
    expect((await readStoredClaw())?.client_trust?.publicBinding).toMatchObject({
      accountId: "account-pat",
      hostname: address,
    });
    expect((await call({}, "openclawId.status")).payload).toMatchObject({
      protocol: { active: "v2" },
      owner: false,
      upgrade: null,
    });
    const people = "openclawId.formerPeople";
    expect(await call({}, people)).toMatchObject({
      ok: true,
      payload: { ownerDevices: [{ label: "phone", state: "waiting" }] },
    });
    for (const method of [
      "openclawId.membership",
      "openclawId.enrollment.pending",
      "openclawId.enrollment.approve",
    ]) {
      expect(await call({ action: "list" }, method)).toMatchObject({
        ok: false,
        code: "not_owner",
      });
    }
    const reader = { ...client, connect: { role: "operator", scopes: ["operator.read"] } };
    expect(await call({}, people, reader)).toMatchObject({ ok: false, code: "not_admin" });
    expect(await call({ dismiss: true }, people)).toMatchObject({
      ok: false,
      code: "not_local_operator",
    });
    expect((await readStoredClaw())?.formerPeople).toBeTruthy();
  } finally {
    await service.stop();
  }
});

it("leaves nothing behind when it refuses an upgrade", async ({ state: _state }) => {
  sub = "account-other";
  const { service, claw, call, signIn, address } = await startUpgrade();
  const files = async () =>
    (await listDirectoryTreeStrict(claw.stateDir)).map((entry) => entry.relativePath);
  try {
    const idToken = await signIn();
    const before = { claw: await readStoredClaw(), files: await files() };
    const code = "upgrade_account_mismatch";
    const binding = { bindingDigest: "x", enrollmentCode: "x" };
    for (const params of [
      { action: "setup_key", hostname: address },
      { action: "setup_prepare", keys: {} },
      { action: "setup_commit", ...binding },
      { action: "setup_resume", ...binding },
    ]) {
      expect(await call({ ...params, idToken })).toMatchObject({ ok: false, code });
    }
    sub = "account-pat";
    const owner = await signIn();
    for (const params of [
      { action: "setup_cancel", idToken },
      { action: "setup_cancel", idToken: owner },
      { action: "setup_resume", ...binding, idToken: owner },
    ]) {
      expect(await call(params)).toMatchObject({ ok: false });
    }
    expect({ claw: await readStoredClaw(), files: await files() }).toEqual(before);
    const key = { action: "setup_key", hostname: address, idToken: owner };
    expect(await call(key)).toMatchObject({ ok: true });
    expect(await files()).not.toEqual(before.files);
  } finally {
    await service.stop();
  }
});

it.for(["someone else's profile", "their profile's other account"] as const)(
  "sends the claw's owner to its computer when the upgrade conflicts with %s",
  async (conflict, { state: _state }) => {
    const { service, profile, call, signIn, address } = await startUpgrade();
    try {
      const other = await ensureCanonicalUserProfileForEmail("other@example.test");
      await linkCanonicalOpenClawIdUserProfile(
        conflict === "someone else's profile"
          ? { profileId: other.id, accountId: sub, email: null }
          : { profileId: profile.id, accountId: "account-other", email: null },
      );
      const before = await readStoredClaw();
      const key = { action: "setup_key", hostname: address };
      expect(await call({ ...key, idToken: await signIn() })).toMatchObject({
        ok: false,
        code: "upgrade_profile_conflict",
      });
      sub = "account-other";
      expect(await call({ ...key, idToken: await signIn() })).toMatchObject({
        ok: false,
        code: "upgrade_account_mismatch",
      });
      expect(await readStoredClaw()).toEqual(before);
    } finally {
      await service.stop();
    }
  },
);

it("tells a remote admin only about list changes they can still read", async ({
  state: _state,
}) => {
  const { service, client } = await startUpgrade();
  const local = { ...client, connId: "local", internal: { isLocalClient: true } };
  let runtime: object = config;
  let changed = () => {};
  vi.spyOn(service, "onPeopleChanged").mockImplementation((listener) => {
    changed = listener;
    return () => {};
  });
  const broadcast = vi.fn();
  const events = startOpenClawIdPeopleEvents({
    clients: new GatewayClientRegistry([client, local] as unknown as GatewayWsClient[]),
    service,
    context: {
      getRuntimeConfig: () => runtime,
      getClientConnIds: (match: (value: unknown) => boolean) =>
        new Set(match(client) ? ["person"] : []),
    } as unknown as GatewayRequestContext,
    broadcastToConnIds: broadcast,
    log: { warn: vi.fn() },
  });
  const recipients = async (notify: () => void) => {
    broadcast.mockClear();
    notify();
    await vi.waitFor(() => expect(broadcast).toHaveBeenCalledOnce());
    return [...broadcast.mock.calls[0]![2]];
  };
  try {
    expect(await recipients(() => changed())).toEqual(["person", "local"]);
    expect(await recipients(notifyGatewayWorkMetricsChanged)).toEqual(["local"]);
    const { roles } = config.gateway;
    runtime = {
      gateway: {
        ...config.gateway,
        roles: { ...roles, definitions: { ...roles.definitions, admin: roles.definitions.reader } },
      },
    };
    expect(await recipients(() => changed())).toEqual(["local"]);
    runtime = { gateway: { ...config.gateway, openclawId: { enabled: false } } };
    expect(await recipients(() => changed())).toEqual(["local"]);
  } finally {
    events.stop();
    await service.stop();
  }
});

it("hides and refuses an upgrade for members, shared credentials and the tunnel", async ({
  state: _state,
}) => {
  const { service, client, call, address } = await startUpgrade();
  try {
    const before = await readStoredClaw();
    for (const [caller, code] of refusedCallers(client)) {
      expect((await call({}, "openclawId.status", caller)).payload.upgrade).toBeNull();
      for (const action of ["setup_key", "setup_prepare", "setup_commit", "setup_cancel"]) {
        const params = { action, hostname: address, idToken: "x" };
        expect(await call(params, undefined, caller)).toMatchObject({ ok: false, code });
      }
    }
    expect(await readStoredClaw()).toEqual(before);
  } finally {
    await service.stop();
  }
});

it.for(["Discovery confirms", "v1 sessions close"] as const)(
  "stays on v1 when the admin is demoted while %s",
  async (moment, { state: _state }) => {
    const { service, profile, call, signIn, prepare, address } = await startUpgrade();
    try {
      const commit = await prepare(await signIn(), {}, address);
      const demote = async () => {
        await setCanonicalUserProfileRole(profile.id, "reader");
      };
      if (moment === "Discovery confirms") {
        onConfirm = demote;
      } else {
        onStopWork = demote;
      }
      expect(await call(commit)).toMatchObject({ ok: false, code: "not_admin" });
      const stored = await readStoredClaw();
      expect(stored?.authority).toBeTruthy();
      expect(stored?.upgrade).toBeUndefined();
      expect(
        network.mock.calls.map(([input]) =>
          input instanceof Request ? input.url : input.toString(),
        ),
      ).not.toContain("https://discovery.example.test/v2/claws");
    } finally {
      await service.stop();
    }
  },
);

it("lets the owner cancel an upgrade from a new connection after the first one drops", async ({
  state: _state,
}) => {
  const { service, client, call, signIn, address } = await startUpgrade();
  try {
    const dropped = new AbortController();
    const first = { ...client, connectionSignal: dropped.signal };
    const key = { action: "setup_key", hostname: address, idToken: await signIn() };
    expect(await call(key, undefined, first)).toMatchObject({ ok: true });
    expect((await call({}, "openclawId.status")).payload.upgrade.state).toBe("preparing");
    dropped.abort();
    await vi.waitFor(async () =>
      expect((await call({}, "openclawId.status")).payload.upgrade.state).toBe("available"),
    );
    expect(await call(key)).toMatchObject({ ok: true });
    expect(await call({ action: "setup_cancel", idToken: key.idToken })).toMatchObject({
      ok: true,
      payload: { cancelled: true },
    });
  } finally {
    await service.stop();
  }
});
