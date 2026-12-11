import {
  createDecipheriv,
  createECDH,
  createHash,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { SessionEntry } from "../config/sessions.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareExecApprovalPresentation } from "../infra/approval-presentation.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { ensureDeviceToken } from "../infra/device-pairing-tokens.js";
import { getPairedDevice, requestDevicePairing } from "../infra/device-pairing.js";
import type { ExecApprovalRequestPayload } from "../infra/exec-approvals.js";
import {
  broadcastWebPush,
  listWebPushApprovalDeliveryTargets,
  prepareWebPushApprovalDeliveries,
  registerWebPushSubscription,
  resolveVapidKeys,
  withBoundWebPushSubscriptions,
} from "../infra/push-web.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import {
  ensureCanonicalGatewayOwnerProfile,
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { createApprovalWebPushDelivery } from "./approval-web-push.js";
import { resolveGatewayAuth } from "./auth-resolve.js";
import type { ExecApprovalRecord } from "./exec-approval-manager.types.js";
import {
  createExecApprovalRecord,
  prepareExecApprovalRegistration,
} from "./exec-approval-registration.js";
import { withNotificationSessionFacts } from "./notification-authority.js";
import { insertOperatorApproval, resolveOperatorApproval } from "./operator-approval-store.js";
import type { OperatorScope } from "./operator-scopes.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";

const testCaPem = `-----BEGIN CERTIFICATE-----
MIIBnzCCAUagAwIBAgIUJJtyjHr/jMhwxklIQd1TcfpEWEMwCgYIKoZIzj0EAwIw
GzEZMBcGA1UEAwwQV2ViIFB1c2ggdGVzdCBDQTAgFw0yMDAxMDEwMDAwMDBaGA8y
MTIwMDEwMTAwMDAwMFowGzEZMBcGA1UEAwwQV2ViIFB1c2ggdGVzdCBDQTBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABOQso3uIYyWBtqPHdqcMDBwhfWSgHPND8QxV
VBclcDf06kH5Pc0B9JICJljdvDiX9tnkqXagcrhriikPB1/Qc6ujZjBkMB0GA1Ud
DgQWBBTLRNv0v5yoTbMRQ26G0mt6T+t+JjAfBgNVHSMEGDAWgBTLRNv0v5yoTbMR
Q26G0mt6T+t+JjASBgNVHRMBAf8ECDAGAQH/AgEAMA4GA1UdDwEB/wQEAwIBBjAK
BggqhkjOPQQDAgNHADBEAiBW/K/Itle3L4OJsV5oRHei1NaqpXaxS6yVMKbR58zf
ZQIgAM5AkZ2wdnX2INia3aFJOGpgy12XGSVSeFJ3D8mqCSM=
-----END CERTIFICATE-----`;
const testCertPem = `-----BEGIN CERTIFICATE-----
MIIBvDCCAWOgAwIBAgIBKjAKBggqhkjOPQQDAjAbMRkwFwYDVQQDDBBXZWIgUHVz
aCB0ZXN0IENBMCAXDTIwMDEwMTAwMDAwMFoYDzIxMjAwMTAxMDAwMDAwWjAcMRow
GAYDVQQDDBFwdXNoLmV4YW1wbGUudGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEH
A0IABJiuLzwzB7bzmGQIl+m8uFla9/ZlDIe4rWXVv6BWyf9Q2iIcWQ2mPiLF5mdH
kLlmuaYDNh4QN82l6R67n2z6xz+jgZQwgZEwHAYDVR0RBBUwE4IRcHVzaC5leGFt
cGxlLnRlc3QwDAYDVR0TAQH/BAIwADAOBgNVHQ8BAf8EBAMCB4AwEwYDVR0lBAww
CgYIKwYBBQUHAwEwHQYDVR0OBBYEFL6hkICB14mykwZelh54GsiyRk6oMB8GA1Ud
IwQYMBaAFMtE2/S/nKhNsxFDbobSa3pP634mMAoGCCqGSM49BAMCA0cAMEQCIDvS
U0V9udcyoqKM9c1y5F0GrWMiL1nZdUebCjyJlnnQAiBEYN/TLwNu6RA+ZOlMvCkI
+1fWY2INkW+XLIWH+omY4Q==
-----END CERTIFICATE-----`;
const testKeyPem = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg4XiPlsFS5vIU6sEZ
ET97wgg2Ff7hTuMwjqYXhAbfNSihRANCAASYri88Mwe285hkCJfpvLhZWvf2ZQyH
uK1l1b+gVsn/UNoiHFkNpj4ixeZnR5C5ZrmmAzYeEDfNpekeu59s+sc/
-----END PRIVATE KEY-----`;

const host = "push.example.test";
const origin = "https://" + host;
const scopes: OperatorScope[] = ["operator.read", "operator.write", "operator.approvals"];
const runtimeEpoch = "web-push-authority-test";
const requestTtlMs = 60_000;

type ApprovalRecord = ExecApprovalRecord;
type Capture = { path: string; topic: string | undefined; payload: unknown };
type BrowserKeys = { ecdh: ReturnType<typeof createECDH>; publicKey: Buffer; auth: Buffer };

let state: Awaited<ReturnType<typeof createOpenClawTestState>> | undefined;
let reservation: Awaited<ReturnType<typeof reserveTestPortListener>> | undefined;
let agent: https.Agent | undefined;
let vapid: Awaited<ReturnType<typeof resolveVapidKeys>>;
const browsers = new Map<string, BrowserKeys>();
const captures: Capture[] = [];
const receiveErrors: unknown[] = [];

function verifyVapid(authorization: string | undefined) {
  const match = /^vapid t=([\w.-]+),\s*k=([\w-]+)$/u.exec(authorization ?? "");
  if (!match?.[1] || !match[2]) {
    throw new Error("Missing VAPID authorization");
  }
  const [header, claims, signature] = match[1].split(".");
  if (!header || !claims || !signature) {
    throw new Error("Malformed VAPID JWT");
  }
  expect(match[2]).toBe(vapid.publicKey);
  const publicKey = Buffer.from(match[2], "base64url");
  expect(publicKey).toHaveLength(65);
  expect(publicKey[0]).toBe(4);
  expect(JSON.parse(Buffer.from(header, "base64url").toString())).toMatchObject({ alg: "ES256" });
  const decoded = JSON.parse(Buffer.from(claims, "base64url").toString()) as {
    aud: string;
    exp: number;
    sub: string;
  };
  const now = Math.floor(Date.now() / 1000);
  expect(decoded.aud).toBe(origin);
  expect(decoded.sub).toBe(vapid.subject);
  expect(Number.isInteger(decoded.exp)).toBe(true);
  expect(decoded.exp).toBeGreaterThan(now);
  expect(decoded.exp).toBeLessThanOrEqual(now + 24 * 60 * 60);
  const key = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: publicKey.subarray(1, 33).toString("base64url"),
      y: publicKey.subarray(33).toString("base64url"),
    },
  });
  expect(
    verify(
      "sha256",
      Buffer.from(header + "." + claims),
      { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    ),
  ).toBe(true);
}

function decryptPush(body: Buffer, browser: BrowserKeys): unknown {
  const salt = body.subarray(0, 16);
  const recordSize = body.readUInt32BE(16);
  const keyLength = body.readUInt8(20);
  expect(keyLength).toBe(65);
  const serverKey = body.subarray(21, 21 + keyLength);
  const ciphertext = body.subarray(21 + keyLength);
  expect(ciphertext.length).toBeLessThanOrEqual(recordSize);
  expect(ciphertext.length).toBeGreaterThan(16);
  const sharedSecret = browser.ecdh.computeSecret(serverKey);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), browser.publicKey, serverKey]);
  const ikm = hkdfSync("sha256", sharedSecret, browser.auth, info, 32);
  const key = hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16);
  const nonce = hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12);
  const decipher = createDecipheriv("aes-128-gcm", Buffer.from(key), Buffer.from(nonce));
  decipher.setAuthTag(ciphertext.subarray(-16));
  const plaintext = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
  const delimiter = plaintext.findLastIndex((byte) => byte !== 0);
  expect(plaintext[delimiter]).toBe(2);
  return JSON.parse(plaintext.subarray(0, delimiter).toString()) as unknown;
}

async function capturePush(request: IncomingMessage) {
  const path = request.url ?? "";
  const browser = browsers.get(path);
  if (!browser) {
    throw new Error("Unexpected push path " + path);
  }
  expect(request.method).toBe("POST");
  expect(request.headers["content-encoding"]).toBe("aes128gcm");
  verifyVapid(request.headers.authorization);
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const topic = request.headers.topic;
  captures.push({
    path,
    topic: typeof topic === "string" ? topic : undefined,
    payload: decryptPush(Buffer.concat(chunks), browser),
  });
}

beforeEach(async () => {
  captures.length = 0;
  receiveErrors.length = 0;
  browsers.clear();
  state = await createOpenClawTestState({ scenario: "minimal" });
  vi.stubEnv("OPENCLAW_VAPID_PUBLIC_KEY", undefined);
  vi.stubEnv("OPENCLAW_VAPID_PRIVATE_KEY", undefined);
  vi.stubEnv("OPENCLAW_VAPID_SUBJECT", undefined);
  vapid = await resolveVapidKeys();

  const reserved = await reserveTestPortListener({
    offsets: [0],
    host: "127.0.0.1",
    createListener: () =>
      https.createServer({ cert: testCertPem, key: testKeyPem }, (request, response) => {
        void capturePush(request).then(
          () => response.writeHead(201).end(),
          (error: unknown) => {
            receiveErrors.push(error);
            response.writeHead(400).end();
          },
        );
      }),
  });
  reservation = reserved;
  const sinkAgent = new https.Agent({ ca: testCaPem, rejectUnauthorized: true });
  agent = sinkAgent;
  const request = https.request;
  vi.spyOn(https, "request").mockImplementation(
    (
      options: https.RequestOptions | URL | string,
      callback?: https.RequestOptions | ((response: IncomingMessage) => void),
    ) => {
      if (
        typeof options === "string" ||
        options instanceof URL ||
        options.hostname !== host ||
        Number(options.port ?? 443) !== 443
      ) {
        throw new Error("Unexpected HTTPS transport in Web Push test");
      }
      return request(
        {
          ...options,
          hostname: "127.0.0.1",
          port: reserved.claim.port,
          servername: host,
          agent: sinkAgent,
        },
        typeof callback === "function" ? callback : undefined,
      );
    },
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  agent?.destroy();
  agent = undefined;
  const reserved = reservation;
  reservation = undefined;
  try {
    try {
      await reserved?.releaseListener();
    } finally {
      await reserved?.claim.release();
    }
  } finally {
    const testState = state;
    state = undefined;
    try {
      await closeOpenClawAgentDatabasesAsync();
      await closeOpenClawStateDatabaseAsync();
    } finally {
      clearRuntimeConfigSnapshot();
      await testState?.cleanup();
    }
  }
  expect(receiveErrors).toEqual([]);
});

function config(mode: "token" | "trusted-proxy"): OpenClawConfig {
  const cfg: OpenClawConfig = {
    gateway: {
      auth:
        mode === "token"
          ? { mode, token: "real-push-authority-fixture" }
          : { mode, trustedProxy: { userHeader: "x-forwarded-user" } },
      trustedProxies: ["127.0.0.1"],
      roles: {
        default: "guest",
        definitions: {
          guest: { agents: "*", scopes: ["operator.read"], sessions: { others: "none" } },
          approver: { agents: "*", scopes, sessions: { others: "view" } },
        },
      },
    },
  };
  setRuntimeConfigSnapshot(cfg);
  return cfg;
}

async function bindBrowser(deviceId: string, userProfileId: string, cfg?: OpenClawConfig) {
  const pending = await requestDevicePairing({
    deviceId,
    publicKey: "fixture-" + deviceId,
    clientId: "openclaw-control-ui",
    clientMode: "webchat",
    role: "operator",
    scopes,
  });
  const approved = await approveDevicePairing(pending.request.requestId, {
    callerScopes: ["operator.admin"],
  });
  expect(approved?.status).toBe("approved");
  if (cfg) {
    const generation = resolveSharedGatewaySessionGeneration(
      resolveGatewayAuth({ authConfig: cfg.gateway?.auth }),
    );
    if (!generation) {
      throw new Error("Expected a shared gateway generation");
    }
    const issued = await ensureDeviceToken({
      deviceId,
      role: "operator",
      scopes,
      issuer: { kind: "shared-gateway-auth", generation },
    });
    expect(issued?.issuer).toEqual({ kind: "shared-gateway-auth", generation });
  }
  const paired = await getPairedDevice(deviceId);
  expect(paired?.approvedScopes?.toSorted()).toEqual(scopes.toSorted());
  expect(paired?.tokens?.operator?.scopes.toSorted()).toEqual(scopes.toSorted());
  expect(paired?.tokens?.operator?.token).toBeTruthy();
  const ecdh = createECDH("prime256v1");
  const publicKey = ecdh.generateKeys();
  const auth = randomBytes(16);
  browsers.set("/" + deviceId, { ecdh, publicKey, auth });
  return await registerWebPushSubscription({
    endpoint: origin + "/" + deviceId,
    keys: { p256dh: publicKey.toString("base64url"), auth: auth.toString("base64url") },
    binding: { deviceId, userProfileId },
  });
}

async function registerApproval(id: string, reviewerDeviceIds?: string[], sessionKey?: string) {
  const request: ExecApprovalRequestPayload = { command: "echo fixture", sessionKey };
  const record = createExecApprovalRecord(request, requestTtlMs, id);
  record.requestedByDeviceId = null;
  if (reviewerDeviceIds) {
    record.approvalReviewerDeviceIds = reviewerDeviceIds;
  }
  const approval = await prepareExecApprovalRegistration({
    record,
    kind: "exec",
    presentation: prepareExecApprovalPresentation("exec", request, undefined),
    runtimeEpoch,
    resolveAudienceSessionKeys: undefined,
  });
  const result = await insertOperatorApproval({ approval });
  expect(result.outcome).toBe("inserted");
  if (reviewerDeviceIds) {
    expect(result).toMatchObject({ record: { reviewerDeviceIds } });
  }
  if (sessionKey) {
    expect(result).toMatchObject({ record: { source: { sessionKey } } });
  }
  return record;
}

async function resolveApproval(record: ApprovalRecord) {
  const nowMs = Date.now();
  const result = await resolveOperatorApproval({
    id: record.id,
    nowMs,
    decision: "deny",
    resolver: { kind: "runtime", id: "test-reviewer" },
    runtimeEpoch,
    expectedKind: "exec",
  });
  expect(result.outcome).toBe("resolved");
  record.resolvedAtMs = nowMs;
}

function payloadsFor(deviceId: string) {
  return captures.filter(({ path }) => path === "/" + deviceId).map(({ payload }) => payload);
}

function expectPushes(deviceId: string, approvalId: string, titles: string[]) {
  const topic = createHash("sha256")
    .update("openclaw-approval:" + approvalId)
    .digest("base64url")
    .slice(0, 32);
  expect(captures.filter(({ path }) => path === "/" + deviceId)).toEqual(
    titles.map((title) => ({
      path: "/" + deviceId,
      topic,
      payload: expect.objectContaining({ title, tag: "openclaw-approval-" + approvalId }),
    })),
  );
}

async function expectReceipts(record: ApprovalRecord, deviceIds: string[]) {
  const receipts = await listWebPushApprovalDeliveryTargets({ approvalId: record.id });
  expect(receipts.map(({ deviceId }) => deviceId).toSorted()).toEqual(deviceIds.toSorted());
}

async function seedReceipts(record: ApprovalRecord, deviceIds: string[]) {
  const subscriptions = await withBoundWebPushSubscriptions(undefined, (bound) => ({
    start: () => bound.filter(({ deviceId }) => deviceIds.includes(deviceId)),
  }));
  const prepared = await prepareWebPushApprovalDeliveries({
    approvalId: record.id,
    subscriptions: subscriptions ?? [],
    preparedAtMs: Date.now(),
  });
  expect(prepared).toHaveLength(deviceIds.length);
  await expectReceipts(record, deviceIds);
}

it("sends verified encrypted approval pushes only through the named approver role", async () => {
  const cfg = config("trusted-proxy");
  const approver = await ensureCanonicalUserProfileForEmail("approver@example.test");
  const guest = await ensureCanonicalUserProfileForEmail("guest@example.test");
  await setCanonicalUserProfileRole(approver.id, "approver");
  await bindBrowser("approver", approver.id);
  await bindBrowser("guest", guest.id);

  const control = { title: "Transport control", body: "Both browsers can decrypt this push." };
  const results = await broadcastWebPush(control);
  expect(results).toHaveLength(2);
  expect(results.every(({ ok, statusCode }) => ok && statusCode === 201)).toBe(true);
  expect(payloadsFor("approver")).toEqual([control]);
  expect(payloadsFor("guest")).toEqual([control]);
  captures.length = 0;

  const record = await registerApproval("exec:named-role");
  const delivery = createApprovalWebPushDelivery({ getRuntimeConfig: () => cfg });
  await expect(delivery.handleRequested(record)).resolves.toBe(true);
  await expectReceipts(record, ["approver"]);
  await resolveApproval(record);
  await delivery.handleResolved(record);
  expectPushes("approver", record.id, ["Approval requested", "Approval updated"]);
  expect(payloadsFor("guest")).toEqual([]);
});

it.each(["request", "live terminal", "durable terminal"] as const)(
  "enforces explicit reviewer devices during %s delivery",
  async (phase) => {
    const cfg = config("token");
    const owner = await ensureCanonicalGatewayOwnerProfile("Local owner");
    const listed = "listed-reviewer";
    const unlisted = "unlisted-owner";
    const both = [listed, unlisted];
    await bindBrowser(listed, owner.id, cfg);
    await bindBrowser(unlisted, owner.id, cfg);
    const record = await registerApproval(
      "exec:reviewer-bound",
      phase === "live terminal" ? undefined : [listed],
    );
    const delivery = createApprovalWebPushDelivery({ getRuntimeConfig: () => cfg });
    if (phase === "request") {
      await expect(delivery.handleRequested(record)).resolves.toBe(true);
      await expectReceipts(record, [listed]);
      expectPushes(listed, record.id, ["Approval requested"]);
    } else if (phase === "live terminal") {
      await expect(delivery.handleRequested(record)).resolves.toBe(true);
      await expectReceipts(record, both);
      expectPushes(listed, record.id, ["Approval requested"]);
      expectPushes(unlisted, record.id, ["Approval requested"]);
      captures.length = 0;
      record.approvalReviewerDeviceIds = [listed];
      await resolveApproval(record);
      await delivery.handleResolved(record);
      expectPushes(listed, record.id, ["Approval updated"]);
    } else {
      await seedReceipts(record, both);
      await resolveApproval(record);
      await closeOpenClawStateDatabaseAsync();
      const restarted = createApprovalWebPushDelivery({ getRuntimeConfig: () => cfg });
      await restarted.recoverTerminalDeliveries();
      expectPushes(listed, record.id, ["Approval updated"]);
    }
    expect(payloadsFor(unlisted)).toEqual([]);
  },
);

it("checks offline session access on approval requests and replacements", async () => {
  const cfg = config("token");
  const owner = await ensureCanonicalGatewayOwnerProfile("Local owner");
  const other = await ensureCanonicalUserProfileForEmail("other@example.test");
  await bindBrowser("owner", owner.id, cfg);
  const createdBy = (id: string) => ({ type: "human", source: "profile", id }) as const;
  const cases: Array<{
    name: string;
    entry?: Partial<SessionEntry>;
    allowed: boolean;
  }> = [
    { name: "shared", entry: { createdActor: createdBy(other.id) }, allowed: true },
    {
      name: "owner-draft",
      entry: { visibility: "draft", createdActor: createdBy(owner.id) },
      allowed: true,
    },
    { name: "missing", allowed: false },
    { name: "incognito", entry: { incognito: true }, allowed: false },
    {
      name: "foreign-draft",
      entry: { visibility: "draft", createdActor: createdBy(other.id) },
      allowed: false,
    },
    { name: "unattributed-draft", entry: { visibility: "draft" }, allowed: false },
  ];
  for (const { name, entry, allowed } of cases) {
    const sessionKey = "agent:main:offline-" + name;
    if (entry) {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        { sessionId: name, updatedAt: 1, ...entry },
      );
    }
    const authority = { getRuntimeConfig: () => cfg };
    await withNotificationSessionFacts({ ...authority, sessionKeys: [sessionKey] }, (facts) => {
      const target = facts.read(cfg).get(sessionKey)?.target;
      if (entry) {
        expect(target?.entry).toMatchObject({ sessionId: name, ...entry });
      } else {
        expect(target).toBeNull();
      }
      return Promise.resolve();
    });
    const record = await registerApproval("exec:offline-" + name, undefined, sessionKey);
    const delivery = createApprovalWebPushDelivery(authority);
    await expect(delivery.handleRequested(record)).resolves.toBe(allowed);
    expectPushes("owner", record.id, allowed ? ["Approval requested"] : []);
    if (!allowed) {
      await seedReceipts(record, ["owner"]);
    }
    await resolveApproval(record);
    await delivery.handleResolved(record);
    expectPushes("owner", record.id, allowed ? ["Approval requested", "Approval updated"] : []);
    await expectReceipts(record, []);
    captures.length = 0;
  }
});
