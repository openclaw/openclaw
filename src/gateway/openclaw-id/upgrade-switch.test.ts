import { afterEach, expect, it, vi } from "vitest";
import {
  DISCOVERY_SIGNATURE_HEADER,
  gatewayKeyId,
  issueOwnerKit,
  nativeRecoveryMlDsa87,
  prepareClawBinding,
  verifyClawSuccession,
  verifyClawUnlink,
  verifyDiscoveryRequest,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { ClientTrust, SetupRequest } from "./client-trust.js";
import { linkedClaw } from "./openclaw-id.test-support.js";
import { prepareSwitch, resolveSwitch } from "./upgrade-switch.js";

const audience = "https://discovery.example.test";
const accountId = "owner";
const signal = new AbortController().signal;
const digest = "A".repeat(43);

afterEach(() => vi.restoreAllMocks());

async function setup() {
  const { authority, stateDir, prep } = await linkedClaw();
  const record = (await authority.load())!;
  record.discovery = {
    ...record.discovery,
    owner_account_id: accountId,
    published_binding_seq: prep.binding_seq,
  };
  const clawId = "a".repeat(32);
  const generation = "generation";
  const gatewayKey = "A".repeat(3456);
  const { context, publicKey } = await issueOwnerKit(
    { accountId, clawId, generation },
    await gatewayKeyId(gatewayKey),
    nativeRecoveryMlDsa87,
  );
  const request: SetupRequest = {
    kind: "setup",
    initial: { ...context, hostname: prep.hostname },
    gatewayKey,
    ownerKey: publicKey,
    audience,
    challenge: digest,
    grantDigest: digest,
  };
  const { binding, bindingDigest } = await prepareClawBinding(request);
  const target = {
    checkpoint: {
      bindingDigest,
      membershipRevision: 1,
      grantDigest: digest,
      issuedAtMs: Date.now(),
      publicationDigest: digest,
      projectionDigest: digest,
    },
    route: { bindingDigest, revision: 1, routeDigest: digest },
    serverKey: `iroh:${"ab".repeat(32)}` as const,
  };
  const evidence = { route: "route", projection: "projection", publication: "publication" };
  const successor: ClientTrust = {
    binding: { clawId, generation, rootPin: context.rootPin, bindingDigest },
    publicBinding: binding,
    delivery: { accepted: null, pending: { target, evidence, request, receipt: "receipt" } },
    revision: 1,
    digest,
    subjects: [],
    notices: [],
  };
  const expiresAtMs = Date.now() + 120_000;
  const prepare = () => prepareSwitch(record, successor, "code", expiresAtMs, audience, stateDir);
  const registration = {
    claw_id: record.claw_id,
    owner_account_id: accountId,
    descriptor: {
      v: 1,
      transport: "iroh",
      claw_id: record.claw_id,
      relay_url: "https://relay.example.test/",
      root_pub: record.authority!.anchor.root_pub,
      binding: record.binding,
      published_at: Math.floor(Date.now() / 1000),
    },
  };
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("lost response"));
  return {
    stateDir,
    record,
    prep,
    prepare,
    successor,
    registration,
    target,
    evidence,
    request,
    network,
    expiresAtMs,
  };
}

it("hands the current v1 binding to the exact setup and accepts only its published head", async () => {
  const { stateDir, prepare, prep, target, evidence, request, network } = await setup();
  const change = await prepare();
  expect(network).not.toHaveBeenCalled();
  expect((await verifyClawUnlink(change.unlink, change.binding.body)).ok).toBe(true);
  expect(
    await verifyClawSuccession(change.succession, {
      audience,
      predecessor: {
        hostname: prep.hostname,
        clawId: prep.claw_id,
        gatewayKey: prep.k_gw,
        bindingSeq: prep.binding_seq,
      },
      successorClawId: request.initial.clawId,
      successorBindingDigest: target.checkpoint.bindingDigest,
    }),
  ).toEqual(change.succession);
  expect(change.request).toEqual({
    ...evidence,
    code: "code",
    receipt: "receipt",
    request,
    predecessor: { unlink: change.unlink, succession: change.succession },
  });
  network.mockResolvedValueOnce(Response.json(target, { status: 201 }));
  expect(await resolveSwitch(change, "initial", signal, stateDir)).toBe("retiring");
  expect(network).toHaveBeenCalledExactlyOnceWith(
    new URL("/v2/claws", audience),
    expect.objectContaining({
      method: "POST",
      redirect: "error",
      body: JSON.stringify(change.request),
    }),
  );
});

it("refuses to sign for a different owner, address, binding digest, unpublished key or wrong bound key", async () => {
  const { record, prepare, successor, request, network } = await setup();
  record.discovery.owner_account_id = "other";
  await expect(prepare()).rejects.toThrow();
  record.discovery.owner_account_id = accountId;
  record.hostname = "other.example.test";
  await expect(prepare()).rejects.toThrow();
  record.hostname = request.initial.hostname;
  const { binding } = successor;
  successor.binding = { ...binding, bindingDigest: digest };
  await expect(prepare()).rejects.toThrow();
  successor.binding = binding;
  record.discovery.published_binding_seq--;
  await expect(prepare()).rejects.toThrow();
  record.discovery.published_binding_seq++;
  const other = await linkedClaw();
  await expect(
    prepareSwitch(record, successor, "code", Date.now() + 60_000, audience, other.stateDir),
  ).rejects.toThrow(/key/);
  expect(network).not.toHaveBeenCalled();
});

it("remains closed after a refusal, lost or unrecognized response", async () => {
  const { stateDir, prepare, network } = await setup();
  const change = await prepare();
  network
    .mockResolvedValueOnce(Response.json({ error: { code: "conflict" } }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ checkpoint: {} }, { status: 201 }));
  expect(await resolveSwitch(change, "initial", signal, stateDir)).toBe("switching");
  expect(await resolveSwitch(change, "initial", signal, stateDir)).toBe("switching");
  expect(await resolveSwitch(change, "initial", signal, stateDir)).toBe("switching");
  expect(await resolveSwitch(change, "initial", signal, stateDir)).toBe("switching");
});

it("recovers a lost response from the exact signed tombstone, never from a different handover", async () => {
  const { stateDir, prepare, network } = await setup();
  const change = await prepare();
  expect(await resolveSwitch(change, "initial", signal, stateDir)).toBe("switching");
  const gone = (succession?: unknown) =>
    Response.json(
      { error: { code: "unlinked", unlink: change.unlink, succession } },
      { status: 410 },
    );
  network
    .mockResolvedValueOnce(gone(change.succession))
    .mockResolvedValueOnce(gone())
    .mockResolvedValueOnce(gone({ ...change.succession, signature: "different" }));
  expect(change).not.toHaveProperty("stateDir");
  expect(
    await resolveSwitch(structuredClone(change), "recovery", signal, `${stateDir}/missing`),
  ).toBe("retiring");
  expect(await resolveSwitch(change, "recovery", signal, stateDir)).toBe("failed");
  expect(await resolveSwitch(change, "recovery", signal, stateDir)).toBe("failed");
  expect(network).toHaveBeenCalledTimes(4);
  vi.spyOn(Date, "now").mockReturnValue(change.expiresAtMs + 60_000);
  network.mockResolvedValueOnce(gone(change.succession));
  expect(await resolveSwitch(change, "blocked", signal, stateDir)).toBe("switching");
});

it("signs the registration lookup and resends exactly the saved request only for a live predecessor", async () => {
  const { stateDir, prepare, network, registration, target, expiresAtMs } = await setup();
  const change = await prepare();
  expect(await resolveSwitch(change, "initial", signal, stateDir)).toBe("switching");
  network
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json(registration))
    .mockResolvedValueOnce(Response.json(target));
  vi.spyOn(Date, "now").mockReturnValue(expiresAtMs - 1);
  expect(await resolveSwitch(structuredClone(change), "recovery", signal, stateDir)).toBe(
    "retiring",
  );
  expect(network.mock.calls[1]?.[0]).toEqual(
    new URL(`/v1/claws/${registration.claw_id}/descriptor`, audience),
  );
  expect(network.mock.calls[1]?.[1]?.headers).toBeUndefined();
  const [url, init] = network.mock.calls[2]!;
  const path = `/v1/claws/${registration.claw_id}/registration`;
  expect(url).toEqual(new URL(path, audience));
  const signature = new Headers(init?.headers).get(DISCOVERY_SIGNATURE_HEADER)!;
  expect(
    await verifyDiscoveryRequest(
      { method: "GET", path, body: new Uint8Array() },
      signature,
      Math.floor(Date.now() / 1000),
    ),
  ).toMatchObject({ ok: true, keyid: change.binding.body.k_gw });
  expect(network.mock.calls[3]?.[1]?.body).toBe(network.mock.calls[0]?.[1]?.body);
});

it("requires a live matching registration after the cutoff before allowing v1", async () => {
  const { stateDir, prepare, network, registration, expiresAtMs } = await setup();
  const change = await prepare();
  vi.spyOn(Date, "now").mockReturnValue(expiresAtMs + 60_000);
  network
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ ...registration, owner_account_id: "other" }))
    .mockResolvedValueOnce(
      Response.json({ ...registration, descriptor: { ...registration.descriptor, binding: null } }),
    )
    .mockResolvedValueOnce(Response.json({}, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ descriptor: registration.descriptor }));
  expect(await resolveSwitch(change, "recovery", signal, stateDir)).toBe("switching");
  expect(await resolveSwitch(change, "recovery", signal, stateDir)).toBe("switching");
  expect(await resolveSwitch(change, "recovery", signal, stateDir)).toBe("switching");
  expect(await resolveSwitch(change, "recovery", signal, stateDir)).toBe("available");
  expect(network).toHaveBeenCalledTimes(5);
});

it("does not resume or resend if the live lookup straddles the cutoff", async () => {
  const { stateDir, prepare, network, registration, expiresAtMs } = await setup();
  const change = await prepare();
  const clock = vi.spyOn(Date, "now").mockReturnValue(expiresAtMs + 59_999);
  network.mockImplementationOnce(async () => {
    clock.mockReturnValue(expiresAtMs + 60_000);
    return Response.json({ descriptor: registration.descriptor });
  });
  expect(await resolveSwitch(change, "recovery", signal, stateDir)).toBe("switching");
  expect(network).toHaveBeenCalledTimes(1);
});

it("does not post an expired approval, even on the first attempt", async () => {
  const { stateDir, prepare, network, registration, expiresAtMs } = await setup();
  const change = await prepare();
  vi.spyOn(Date, "now").mockReturnValue(expiresAtMs);
  network.mockImplementation(async () => Response.json(registration));
  for (const attempt of ["initial", "recovery"] as const) {
    expect(await resolveSwitch(change, attempt, signal, stateDir)).toBe("switching");
  }
  expect(network.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
});
