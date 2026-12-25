import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, vi } from "vitest";
import {
  clientRecoveryPublicKey,
  issueOwnerKit,
  nativeRecoveryMlDsa87,
  prepareClawBinding,
  proveOwnership,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { openclawIdHandlers } from "../server-methods/openclaw-id.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { readStoredClaw } from "./claw-store.js";
import { checkDeviceTokenPeer } from "./device-token-binding.js";
import { createMemberRolePresetActivation } from "./member-role-presets.js";
import { createOpenClawIdService } from "./service.js";
import { ed25519PublicKeyHex, loadKeyFile } from "./tunnel-child/keyfile.js";
import { isOpenClawIdScheduledPrincipalCurrent } from "./tunnel-principal.js";
import { tunnelKeyPath, tunnelTransportProblem } from "./tunnel-runtime.js";

vi.mock("./tunnel-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tunnel-runtime.js")>()),
  tunnelTransportProblem: vi.fn(async () => undefined),
}));

const it = stateTest("id-production");
const discoveryUrl = "https://discovery.example.test/";
const config = {
  enabled: true,
  issuerUrl: "https://issuer.example.test/api/auth",
  clientId: "control-ui",
  discoveryUrl,
  loaderDomain: "example.test",
  relayUrl: "https://relay.example.test/",
};
const v2 = { ...config, protocol: "v2" } as const;
function service(
  stateDir: string,
  settings: GatewayOpenClawIdConfig,
  memberRolePresets?: ReturnType<typeof createMemberRolePresetActivation>,
) {
  return createOpenClawIdService({
    getConfig: () => settings,
    memberRolePresets,
    getGatewayServer: () => undefined,
    getStateDir: () => stateDir,
    log: { warn: vi.fn(), info: vi.fn() },
  });
}

async function requestStatus(
  owner: ReturnType<typeof service>,
  settings: GatewayOpenClawIdConfig,
  openclawIdPeerKey?: string,
  admin = false,
  isLocalClient = true,
) {
  const method = "openclawId.status";
  const context = createContext([], () => ({ gateway: { openclawId: settings } }));
  const respond = vi.fn();
  await openclawIdHandlers[method]!({
    req: { type: "req", id: "status", method, params: {} },
    params: {},
    client: {
      connect: gatewayConnect([admin ? "operator.admin" : "operator.read"]),
      internal: { ...(isLocalClient ? { isLocalClient: true as const } : {}), openclawIdPeerKey },
    },
    context: { ...context, openclawIdService: owner },
    isWebchatConnect: () => false,
    respond,
  });
  expect(respond).toHaveBeenCalledWith(true, expect.any(Object));
  return respond.mock.calls[0]![1];
}

async function expectUnavailableStatus(
  owner: ReturnType<typeof service>,
  settings: GatewayOpenClawIdConfig,
  status: { state: "unconfigured"; missing: string[] } | { state: "failed"; reason: string },
) {
  for (const peer of [undefined, `iroh:${"ab".repeat(32)}`]) {
    const payload = await requestStatus(owner, settings, peer);
    expect(payload).toMatchObject({
      status,
      link: { version: 2, linked: false },
      remoteAccessSetup: null,
      accountSignIn: settings.clientId && !peer ? "popup" : null,
      owner: false,
      connection: { kind: "none" },
    });
    expect(payload).not.toHaveProperty("ownerDeviceCount");
  }
}

afterEach(() => vi.restoreAllMocks());

it("keeps the original unversioned v1 response and does not initialize v2 keys", async ({
  state,
}) => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network"));
  for (const settings of [
    { ...config, protocol: "v1" as const },
    { ...v2, enabled: false },
  ]) {
    const owner = service(state.stateDir, settings);
    try {
      await owner.loadTokenBindings();
      expect(await owner.liveAuthority()).toBeNull();
      expect(await owner.localSetup()).toBeNull();
      expect(JSON.stringify(await owner.linkSummary())).toBe('{"linked":false}');
      if (!settings.enabled) {
        await owner.reconcileRuntimePolicy();
        expect(owner.status()).toStrictEqual({ state: "off" });
      }
    } finally {
      await owner.stop();
    }
  }
  expect(fetch).not.toHaveBeenCalled();
  await expect(fs.stat(path.join(state.stateDir, "openclaw-id"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

const incomplete = { protocol: "v2", enabled: true } as const;
const unconfigured = {
  state: "unconfigured" as const,
  missing: ["issuerUrl", "discoveryUrl", "loaderDomain", "relayUrl"],
};

it("reports failed v2 initialization to a concurrent status request", async ({ state }) => {
  const owner = service(state.stateDir, incomplete);
  try {
    await Promise.all([
      owner.loadTokenBindings(),
      expectUnavailableStatus(owner, incomplete, unconfigured),
    ]);
  } finally {
    await owner.stop();
  }
});

it("sets up a new claw on v2 when no protocol is configured", async ({ state }) => {
  const settings: GatewayOpenClawIdConfig = { ...config, enabled: false };
  const owner = service(state.stateDir, settings);
  const network = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 401 }));
  try {
    await owner.loadTokenBindings();
    settings.enabled = true;
    await owner.reconcileRuntimePolicy();
    const ready = await requestStatus(owner, settings);
    expect(ready).toMatchObject({
      protocol: { active: null, offered: "v2" },
      link: { version: 2, linked: false },
      remoteAccessSetup: "local",
    });
    expect(ready).not.toHaveProperty("setupProblem");
    expect(await owner.localSetup()).not.toBeNull();
    network.mockResolvedValue(new Response(null, { status: 404 }));
    expect((await requestStatus(owner, settings)).setupProblem).toBe(
      "Your Discovery server doesn't support OpenClaw ID v2 yet. Update it or turn on v2 there to continue.",
    );
  } finally {
    await owner.stop();
  }
});

it("shows a verified name without an email on an unlinked v1 claw", async ({ state }) => {
  const settings = { ...config, protocol: "v1" as const };
  const owner = service(state.stateDir, settings);
  try {
    await owner.recordVerifiedAccount({
      sub: "owner",
      exp: Date.now() / 1000 + 600,
      name: "Pat",
      email: null,
    });
    expect((await requestStatus(owner, settings)).connection).toMatchObject({
      kind: "local",
      accountName: "Pat",
    });
  } finally {
    await owner.stop();
  }
});

it("never reports who signed in on an unlinked v2 claw", async ({ state }) => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
  for (const settings of [
    config,
    { enabled: true, issuerUrl: config.issuerUrl, clientId: config.clientId },
  ]) {
    const owner = service(state.stateDir, settings);
    try {
      await owner.recordVerifiedAccount({
        sub: "owner",
        exp: Date.now() / 1000 + 600,
        name: "Private Pat",
        email: "private-pat@example.test",
      });
      expect(JSON.stringify(await requestStatus(owner, settings))).not.toMatch(/private.pat/i);
    } finally {
      await owner.stop();
    }
  }
});

it("keeps local account sign-in when remote access services are missing", async ({ state }) => {
  const settings = { enabled: true, issuerUrl: config.issuerUrl, clientId: config.clientId };
  const owner = service(state.stateDir, settings);
  try {
    expect(await requestStatus(owner, settings)).toMatchObject({
      status: { state: "unconfigured", missing: ["discoveryUrl", "loaderDomain", "relayUrl"] },
      accountSignIn: "popup",
    });
    expect(await owner.localSetup()).toBeNull();
    await owner.recordVerifiedAccount({
      sub: "owner",
      exp: Date.now() / 1000 + 600,
      name: null,
      email: null,
    });
  } finally {
    await owner.stop();
  }
});

it.for([
  { contents: "damaged", mode: 0o600, reason: "is damaged" },
  ...(process.platform === "win32"
    ? []
    : [{ contents: "k".repeat(32), mode: 0o640, reason: "Other users on the Gateway computer" }]),
])("keeps account sign-in and hides local paths when the key $reason", async (key, { state }) => {
  const file = tunnelKeyPath(state.stateDir);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, key.contents, { mode: key.mode });
  await fs.chmod(file, key.mode);
  const owner = service(state.stateDir, config);
  try {
    const status = await requestStatus(owner, config);
    expect(status).toMatchObject({
      status: { state: "failed", reason: expect.stringContaining(key.reason) },
      accountSignIn: "popup",
    });
    expect(JSON.stringify(status)).not.toContain(state.stateDir);
    expect(await owner.localSetup()).toBeNull();
    await owner.recordVerifiedAccount({
      sub: "owner",
      exp: Date.now() / 1000 + 600,
      name: null,
      email: null,
    });
    await owner.reconcileRuntimePolicy();
    expect(JSON.stringify(owner.status())).not.toContain(state.stateDir);
  } finally {
    await owner.stop();
  }
});

it("reports a missing sign-in client before setup", async ({ state }) => {
  const settings = { ...config, clientId: undefined };
  const network = vi.spyOn(globalThis, "fetch");
  const owner = service(state.stateDir, settings);
  try {
    expect((await requestStatus(owner, settings)).setupProblem).toContain(
      "Add its web app client ID in Settings",
    );
    expect(network).not.toHaveBeenCalled();
  } finally {
    await owner.stop();
  }
});

it("reports a missing native transport before setup", async ({ state }) => {
  vi.mocked(tunnelTransportProblem).mockResolvedValueOnce("Transport missing");
  const network = vi.spyOn(globalThis, "fetch");
  const owner = service(state.stateDir, config);
  try {
    expect((await requestStatus(owner, config)).setupProblem).toBe("Transport missing");
    expect(network).not.toHaveBeenCalled();
  } finally {
    await owner.stop();
  }
});

it("keeps local setup available when concurrent v2 initialization succeeds", async ({ state }) => {
  const owner = service(state.stateDir, v2);
  try {
    const [, payload] = await Promise.all([owner.loadTokenBindings(), requestStatus(owner, v2)]);
    expect(payload).toMatchObject({
      link: { version: 2, linked: false },
      remoteAccessSetup: "local",
      accountSignIn: "popup",
    });
  } finally {
    await owner.stop();
  }
});

it.for(["registration", "role presets"] as const)(
  "reopens v2 after a failed %s teardown",
  async (step, { state }) => {
    const settings = { ...v2 };
    const memberRolePresets = createMemberRolePresetActivation({ warn: vi.fn() });
    const owner = service(state.stateDir, settings, memberRolePresets);
    try {
      const live = (await owner.liveAuthority())!;
      const failure = new Error(step);
      const retire = live.registration.stop.bind(live.registration);
      const stop = vi.spyOn(live.registration, "stop");
      if (step === "registration") {
        stop.mockImplementationOnce(async () => {
          await retire();
          throw failure;
        });
      } else {
        vi.spyOn(memberRolePresets, "reconcile").mockRejectedValueOnce(failure);
      }
      settings.enabled = false;
      const disabling = owner.reconcileRuntimePolicy();
      settings.enabled = true;
      const enabling = owner.reconcileRuntimePolicy();
      await expect(disabling).rejects.toBe(failure);
      await enabling;
      expect(stop).toHaveBeenCalledOnce();
      const next = await owner.liveAuthority();
      expect(next).not.toBeNull();
      expect(next).not.toBe(live);
    } finally {
      await owner.stop();
    }
  },
);

it("does not fall back to v1 when v2 settings are incomplete", async ({ state }) => {
  const owner = service(state.stateDir, incomplete);
  try {
    await owner.loadTokenBindings();
    await expectUnavailableStatus(owner, incomplete, unconfigured);
    await owner.resumeResetSuspension();
    expect(
      await checkDeviceTokenPeer({ deviceId: "local", role: "operator", peerKey: undefined }),
    ).toEqual({ ok: true });
    await owner.reconcileRuntimePolicy();
    await expectUnavailableStatus(owner, incomplete, unconfigured);
    expect(await owner.prepareLink("local_operator", {})).toMatchObject({ code: "not_available" });
  } finally {
    await owner.stop();
  }
});

it("requires local sign-in and account confirmation for the exact binding before publishing, then pins both keys", async ({
  state,
}) => {
  const connection = new AbortController();
  const other = new AbortController();
  const account = { sub: "owner", exp: Date.now() / 1000 + 600, name: null, email: null };
  const hostname = "studio-abcde.example.test";
  const begin = { action: "setup_key", hostname };
  const guard = vi.fn();
  let approved = false;
  let submitted = false;
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(init?.redirect).toBe("error");
    const target = new URL(url instanceof Request ? url.url : url);
    if (target.pathname.endsWith("/lease-challenge")) {
      return new Response(null, { status: 503 });
    }
    expect(target.origin).toBe("https://discovery.example.test");
    if (target.pathname === "/v1/sessions") {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-identity");
      return Response.json({ session: "test-session", account_id: account.sub }, { status: 201 });
    }
    if (target.pathname === "/v2/claws/confirm") {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-session");
      return new Response(null, { status: approved ? 204 : 403 });
    }
    if (target.pathname === "/v2/claws") {
      const pending = (await readStoredClaw())?.client_trust?.delivery?.pending;
      if (typeof init?.body !== "string") {
        throw new Error("missing setup publication");
      }
      expect(JSON.parse(init.body)).toEqual({
        code: "test-code",
        request: pending?.request,
        receipt: pending?.receipt,
        ...pending?.evidence,
      });
      submitted = true;
      return Response.json(pending?.target, { status: 201 });
    }
    throw new Error("No active registration");
  });
  let owner = service(state.stateDir, v2);
  try {
    const storedOwner = {
      kind: "owner",
      peerKey: `iroh:${"ab".repeat(32)}`,
      authority: { v: 2, clawId: "studio", generation: "g1", grantId: "owner" },
    } as const;
    expect(isOpenClawIdScheduledPrincipalCurrent(storedOwner)).toBeNull();
    expect(await owner.linkSummary()).toStrictEqual({ version: 2, linked: false });
    expect(isOpenClawIdScheduledPrincipalCurrent(storedOwner)).toBe(false);
    const setup = (await owner.localSetup())!;
    const run = (params: unknown) => setup.run(connection.signal, params, guard);
    expect(await run(begin)).toBeNull();
    setup.signedIn(connection.signal, account);
    expect(await run({ ...begin, hostname: "studio.unrelated.test" })).toBeNull();
    const context = await run(begin);
    if (!context || !("gatewayKeyId" in context)) {
      throw new Error("missing setup target");
    }
    expect(context).toMatchObject({
      accountId: account.sub,
      hostname,
      audience: "https://discovery.example.test",
    });
    const issued = await issueOwnerKit(context, context.gatewayKeyId, nativeRecoveryMlDsa87);
    const keys = {
      ownerKey: issued.publicKey,
      rootPin: issued.context.rootPin,
      recoveryKey: await clientRecoveryPublicKey(issued.kit, issued.context, nativeRecoveryMlDsa87),
    };
    const approval = await run({ action: "setup_prepare", keys });
    if (!approval || !("request" in approval)) {
      throw new Error("missing approval");
    }
    const plan = await prepareClawBinding(approval.request);
    const commit = {
      action: "setup_commit",
      confirmed: true,
      idToken: "test-identity",
      enrollmentCode: "test-code",
      ownerProof: await proveOwnership(issued.kit, plan.owner, nativeRecoveryMlDsa87),
      bindingDigest: plan.bindingDigest,
    };
    setup.signedIn(other.signal, account);
    expect(await setup.run(other.signal, commit, guard)).toBeNull();
    expect(await run({ ...commit, confirmed: false })).toBeNull();
    expect(await run({ ...commit, reinvite: { members: [] } })).toBeNull();
    expect(await run({ ...commit, bindingDigest: "x".repeat(43) })).toBeNull();
    expect(network).not.toHaveBeenCalled();
    await expect(run(commit)).rejects.toMatchObject({
      step: "discovery_confirm",
      httpStatus: 403,
    });
    expect(await readStoredClaw()).toBeUndefined();
    approved = true;
    expect(await run(commit)).toEqual({ published: true, clawId: context.clawId });
    expect(submitted).toBe(true);
    const saved = await readStoredClaw();
    expect(JSON.stringify(saved)).not.toContain("test-identity");
    expect(JSON.stringify(saved)).not.toContain("test-code");
    const endpoint = tunnelKeyPath(state.stateDir);
    const key = (await loadKeyFile(endpoint))!;
    expect(saved?.client_trust?.delivery?.accepted?.serverKey).toBe(
      `iroh:${ed25519PublicKeyHex(key)}`,
    );
    key.fill(0);
    expect(saved?.client_trust?.publicBinding?.gatewayKey).toBe(context.gatewayKey);
    await owner.stop();
    const settings = { ...config, protocol: "v1" as const };
    owner = service(state.stateDir, settings);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(await owner.linkSummary()).toMatchObject({ version: 2, linked: true, hostname });
      const registration = (await owner.liveAuthority())!.registration;
      const leasePath = `/v2/claws/${context.clawId}/lease-challenge`;
      await vi.advanceTimersByTimeAsync(0);
      expect(network).toHaveBeenLastCalledWith(
        `https://discovery.example.test${leasePath}`,
        expect.anything(),
      );
      settings.enabled = false;
      await owner.reconcileRuntimePolicy();
      expect(registration.status()).toEqual({ state: "stopped" });
      settings.discoveryUrl = "https://next.example.test";
      await owner.reconcileRuntimePolicy();
      settings.enabled = true;
      await owner.reconcileRuntimePolicy();
      await vi.advanceTimersByTimeAsync(0);
      expect(network).toHaveBeenLastCalledWith(
        `https://next.example.test${leasePath}`,
        expect.anything(),
      );
      const previous = (await owner.liveAuthority())!.registration;
      const enabling = owner.reconcileRuntimePolicy();
      settings.enabled = false;
      const disabling = owner.reconcileRuntimePolicy();
      settings.discoveryUrl = "https://latest.example.test";
      settings.enabled = true;
      await Promise.all([enabling, disabling, owner.reconcileRuntimePolicy()]);
      expect(previous.status()).toEqual({ state: "stopped" });
      await vi.advanceTimersByTimeAsync(0);
      expect(network).toHaveBeenLastCalledWith(
        `https://latest.example.test${leasePath}`,
        expect.anything(),
      );
    } finally {
      await owner.stop();
      vi.useRealTimers();
    }
    await fs.rename(endpoint, `${endpoint}.backup`);
    owner = service(state.stateDir, v2);
    await owner.loadTokenBindings();
    const failed = {
      state: "failed" as const,
      reason: "OpenClaw ID v2 endpoint key refused: keys_missing",
    };
    await expectUnavailableStatus(owner, v2, failed);
    await owner.resumeResetSuspension();
    expect(
      await checkDeviceTokenPeer({ deviceId: "local", role: "operator", peerKey: undefined }),
    ).toEqual({ ok: true });
    await owner.reconcileRuntimePolicy();
    await expectUnavailableStatus(owner, v2, failed);
    await expect(owner.liveAuthority()).rejects.toThrow("keys_missing");
    await expect(fs.stat(endpoint)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await owner.stop();
  }
});

const interruptions = ["restart", "confirmation", "publication", "resume"];
it.for(interruptions)("handles interrupted v2 setup: %s", async (interruption, { state }) => {
  const hostname = "studio-abcde.example.test";
  const account = { sub: "owner", exp: Date.now() / 1000 + 600, name: null, email: null };
  const guard = () => {};
  const settings = { ...v2, enabled: true };
  let owner = service(state.stateDir, settings);
  const gate = createEnteredGate();
  const toggle = async () => {
    await gate.entered;
    settings.enabled = false;
    await owner.reconcileRuntimePolicy();
    settings.enabled = true;
    await owner.reconcileRuntimePolicy();
    gate.release();
  };
  let resumed = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const pathname = new URL(input instanceof Request ? input.url : input).pathname;
    const code = resumed ? "fresh-code" : "first-code";
    if (pathname === "/v1/sessions") {
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Bearer ${resumed ? "fresh-id" : "first-id"}`,
      );
      return Response.json({ account_id: account.sub, session: "session" }, { status: 201 });
    }
    if (pathname === "/v2/claws/confirm") {
      expect(JSON.parse(typeof init?.body === "string" ? init.body : "")).toMatchObject({ code });
      if (interruption === (resumed ? "resume" : "confirmation")) {
        await gate.hold();
      }
      return new Response(null, { status: 204 });
    }
    if (pathname === "/v2/claws") {
      expect(JSON.parse(typeof init?.body === "string" ? init.body : "")).toMatchObject({ code });
      if (!resumed) {
        if (interruption !== "publication") {
          throw new Error("publication interrupted");
        }
        await gate.hold();
      }
      return Response.json((await readStoredClaw())?.client_trust?.delivery?.pending?.target, {
        status: 201,
      });
    }
    throw new Error("No registration lease in fixture");
  });
  try {
    const first = new AbortController();
    const setup = (await owner.localSetup())!;
    setup.signedIn(first.signal, account);
    const context = await setup.run(first.signal, { action: "setup_key", hostname }, guard);
    if (!context || !("gatewayKeyId" in context)) {
      throw new Error("missing setup key");
    }
    const issued = await issueOwnerKit(context, context.gatewayKeyId, nativeRecoveryMlDsa87);
    const approval = await setup.run(
      first.signal,
      {
        action: "setup_prepare",
        keys: {
          ownerKey: issued.publicKey,
          rootPin: issued.context.rootPin,
          recoveryKey: await clientRecoveryPublicKey(
            issued.kit,
            issued.context,
            nativeRecoveryMlDsa87,
          ),
        },
      },
      guard,
    );
    if (!approval || !("request" in approval)) {
      throw new Error("missing approval");
    }
    const plan = await prepareClawBinding(approval.request);
    const committing = setup.run(
      first.signal,
      {
        action: "setup_commit",
        confirmed: true,
        bindingDigest: plan.bindingDigest,
        ownerProof: await proveOwnership(issued.kit, plan.owner, nativeRecoveryMlDsa87),
        idToken: "first-id",
        enrollmentCode: "first-code",
      },
      guard,
    );
    if (interruption === "confirmation" || interruption === "publication") {
      await toggle();
      await expect(committing).rejects.toMatchObject({ name: "AbortError" });
      if (interruption === "confirmation") {
        expect(await readStoredClaw()).toBeUndefined();
        expect(await owner.linkSummary()).toEqual({ version: 2, linked: false });
        return;
      }
      expect((await readStoredClaw())?.client_trust?.delivery?.accepted).toBeNull();
    } else {
      await expect(committing).rejects.toThrow("publication interrupted");
      await owner.stop();
      owner = service(state.stateDir, settings);
    }
    first.abort();
    const status = await requestStatus(owner, v2, undefined, true);
    expect(status).toMatchObject({
      protocol: { active: "v2" },
      link: { version: 2, linked: false },
      upgrade: null,
      pendingSetup: { hostname, bindingDigest: plan.bindingDigest },
    });
    for (const restricted of [
      await requestStatus(owner, v2),
      await requestStatus(owner, v2, `iroh:${"ab".repeat(32)}`, true),
      await requestStatus(owner, v2, undefined, true, false),
    ]) {
      expect(restricted).toMatchObject({ pendingSetup: null, link: { linked: false } });
      expect(JSON.stringify(restricted)).not.toContain(plan.bindingDigest);
    }
    const next = new AbortController();
    let fresh = (await owner.localSetup())!;
    const resume = {
      action: "setup_resume",
      confirmed: true,
      bindingDigest: status.pendingSetup.bindingDigest,
      idToken: "fresh-id",
      enrollmentCode: "fresh-code",
    };
    expect(await fresh.run(next.signal, resume, guard)).toBeNull();
    fresh.signedIn(next.signal, account);
    resumed = true;
    if (interruption === "resume") {
      const resuming = fresh.run(next.signal, resume, guard);
      await toggle();
      await expect(resuming).rejects.toMatchObject({ name: "AbortError" });
      expect((await readStoredClaw())?.client_trust?.delivery?.accepted).toBeNull();
      expect(owner.pendingSetup()).toEqual(status.pendingSetup);
      fresh = (await owner.localSetup())!;
      fresh.signedIn(next.signal, account);
    }
    expect(await fresh.run(next.signal, resume, guard)).toEqual({
      published: true,
      clawId: context.clawId,
    });
    expect(await requestStatus(owner, v2, undefined, true)).toMatchObject({
      pendingSetup: null,
      link: { linked: true, hostname },
    });
  } finally {
    await owner.stop();
  }
});
