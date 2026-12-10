// Source-owned S26 witness. This runs only inside the separately admitted first-proof guest.
import assert from "node:assert/strict";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
} from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Connection } from "../crates/openclaw-iroh-node/index.js";
import { buildDeviceAuthPayloadV3 } from "../packages/gateway-client/src/device-auth.js";
import {
  GATEWAY_CLIENT_NAMES,
  GATEWAY_CLIENT_MODES,
} from "../packages/gateway-protocol/src/client-info.js";
import { PROTOCOL_VERSION, type HelloOk } from "../packages/gateway-protocol/src/index.js";
import {
  decodeWsMessage,
  encodeHead,
  encodeWsMessage,
  parseResponseHead,
  TUNNEL_ALPN,
  CONNECTION_CLOSE,
  ed25519SignerFromSeed,
  formatIrohEndpointKey,
  signStatement,
  type StatementSigner,
  type MembershipTarget,
} from "../packages/openclaw-id-protocol/src/index.js";
import { loadIrohBinding } from "../src/gateway/openclaw-id/tunnel-child/addon.js";
import { FrameReader, writeFrame } from "../src/gateway/openclaw-id/tunnel-child/frames.js";
import { signDevicePayload, publicKeyRawBase64UrlFromPem } from "../src/infra/device-identity.js";

type Options = {
  baseline: { clawId: string; kSrv: string };
  outputRoot: string;
  root: StatementSigner;
  primaryDevicePub: string;
  gatewayRequest: <T>(method: string, input: Record<string, unknown>) => Promise<T>;
  authority: <T>(action: string, input?: Record<string, unknown>) => Promise<T>;
  writeWitness: (observations: Record<string, unknown>) => Promise<void>;
};

export async function runBridge87AccessLoss(options: Options) {
  const admission = JSON.parse(await fs.readFile("/inputs/runtime-admission.json", "utf8"));
  assert.equal(admission.complete_delivery.access_loss_fixture_authorized, true);
  const fixtureAdmission = (
    await fs.readFile("/work/state/synthetic/fixture-admission", "utf8")
  ).trim();
  assert.equal(fixtureAdmission, admission.baseline_plan.synthetic_identity_setup_receipt_sha256);
  const response = await fetch("http://127.0.0.1:19801/__pqc/fixture", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20000),
    headers: {
      "content-type": "application/json",
      authorization:
        "Bearer " + (await fs.readFile("/work/state/synthetic/fixture-secret", "utf8")).trim(),
    },
    body: JSON.stringify({
      admission: fixtureAdmission,
      email: "access-loss@pqc-u04.invalid",
      password: randomBytes(48).toString("base64url"),
    }),
  });
  assert.equal(response.status, 200);
  const fixture = (await response.json()) as { accountId: string };
  assert.equal(typeof fixture.accountId, "string");
  assert(fixture.accountId);
  const native = loadIrohBinding();
  // The maintained addon exports this exact marker to distinguish native from fallback loading.
  // eslint-disable-next-line no-underscore-dangle
  assert.equal(native.__napiBindingTarget, "native");
  const endpoint = await native.bind({
    secretKey: randomBytes(32),
    relayUrl: "http://127.0.0.1:3340/",
    ipTransports: false,
  });
  const peer = formatIrohEndpointKey(Buffer.from(endpoint.id(), "hex"));
  const seed = randomBytes(32);
  const signer = await ed25519SignerFromSeed(seed);
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
    type: "pkcs8",
    format: "der",
  });
  const identity = {
    deviceId: createHash("sha256").update(signer.publicKey).digest("hex"),
    privateKeyPem: key.export({ type: "pkcs8", format: "pem" }),
    publicKeyPem: createPublicKey(key).export({ type: "spki", format: "pem" }),
  };
  const change = async (target: MembershipTarget) => {
    const current = await options.authority<{ seq: number }>("identity_upgrade_status", {
      devicePub: options.primaryDevicePub,
    });
    const statement = await signStatement(
      "MembershipChange",
      {
        claw_id: options.baseline.clawId,
        seq: current.seq + 1,
        issued_at: Math.floor(Date.now() / 1000),
        target,
      },
      options.root,
    );
    return options.authority<{
      status: string;
      removal: null | { devices: number; connectionsClosed: number; runsCancelled: number };
    }>("submit", { statement });
  };
  let connection: Connection | undefined;
  const connectMember = async (expectOpen = true) => {
    const connected = await bounded(
      endpoint.connect(options.baseline.kSrv.slice(5), new TextEncoder().encode(TUNNEL_ALPN), {
        relayUrl: "http://127.0.0.1:3340/",
      }),
      30000,
      "authenticated member connection",
    );
    assert.equal(connected.remoteId(), options.baseline.kSrv.slice(5));
    if (expectOpen) {
      assert.equal(connected.pathKind(), "relay");
    } else {
      assert.notEqual(connected.pathKind(), "direct");
    }
    return connected;
  };
  const admitMember = async (connected: Connection, deviceToken?: string) => {
    const ws = await openRpc(connected);
    const challenge = await ws.event("connect.challenge");
    const nonce = (challenge.payload as { nonce: string }).nonce;
    assert(nonce);
    const signedAtMs = Date.now();
    const role = "operator";
    const scopes = ["operator.admin"];
    const platform = process.platform;
    const payload = buildDeviceAuthPayloadV3({
      deviceId: identity.deviceId,
      clientId: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
      clientMode: GATEWAY_CLIENT_MODES.BACKEND,
      role,
      scopes,
      signedAtMs,
      token: deviceToken ?? null,
      nonce,
      platform,
    });
    const hello = await ws.request<HelloOk>("connect", {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: {
        id: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
        mode: GATEWAY_CLIENT_MODES.BACKEND,
        version: "pqc-u04",
        platform,
      },
      role,
      scopes,
      ...(deviceToken ? { auth: { deviceToken } } : {}),
      device: {
        id: identity.deviceId,
        publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
        signature: signDevicePayload(identity.privateKeyPem, payload),
        signedAt: signedAtMs,
        nonce,
      },
    });
    assert(hello.auth.deviceToken, "member must receive the actual Gateway-owned device token");
    return { ws, hello };
  };
  let removed = false;
  const files = Object.fromEntries(
    ["started", "release", "effect", "pid"].map((name) => [
      name,
      path.join(options.outputRoot, "access-loss-" + name),
    ]),
  );
  await fs.writeFile(files.release!, "", { mode: 0o600, flag: "wx" });
  try {
    assert.equal(
      (
        await change({
          op: "add",
          account_id: fixture.accountId,
          role: "admin",
          peer_keys: [peer],
          invite_id: null,
        })
      ).status,
      "applied",
    );
    await bounded(endpoint.online(), 30000, "member relay readiness");
    connection = await connectMember();
    const { ws, hello } = await admitMember(connection);
    const deviceToken = hello.auth.deviceToken;
    assert(deviceToken, "before control requires the actual issued device token");
    // Establish that this exact peer/relay/ALPN and real token can freshly enter before removal.
    const beforeConnection = await connectMember();
    let beforeAdmission;
    try {
      const before = await admitMember(beforeConnection, deviceToken);
      assert.equal(before.hello.auth.role, hello.auth.role);
      assert.deepEqual(before.hello.auth.scopes, hello.auth.scopes);
      beforeAdmission = {
        remoteId: beforeConnection.remoteId(),
        path: beforeConnection.pathKind(),
        role: before.hello.auth.role,
        scopes: before.hello.auth.scopes,
        helloOk: true,
      };
    } finally {
      beforeConnection.close(CONNECTION_CLOSE.shutdown, "before-removal control complete");
      await bounded(beforeConnection.closed(), 10000, "before-removal connection close");
    }
    const program = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(files.pid)},String(process.pid));const w=fs.watch(${JSON.stringify(files.release)});w.once('change',()=>{w.close();fs.writeFileSync(${JSON.stringify(files.effect)},'unexpected effect')});fs.writeFileSync(${JSON.stringify(files.started)},'started');`;
    const job = await ws.request<{ id: string }>("cron.add", {
      name: "PQC U04 access-loss process",
      enabled: true,
      schedule: { kind: "every", everyMs: 3600000 },
      sessionTarget: "isolated",
      wakeMode: "next-heartbeat",
      payload: { kind: "command", argv: [process.execPath, "-e", program], timeoutSeconds: 120 },
      delivery: { mode: "none" },
    });
    assert(job.id);
    const run = await ws.request<{ enqueued?: boolean; runId?: string }>("cron.run", {
      id: job.id,
      mode: "force",
    });
    assert.equal(run.enqueued, true);
    assert(run.runId);
    await until(
      async () => {
        try {
          return (await fs.readFile(files.started!, "utf8")) === "started";
        } catch {
          return false;
        }
      },
      30000,
      "actual admitted command start",
    );
    const processId = Number(await fs.readFile(files.pid!, "utf8"));
    assert(Number.isSafeInteger(processId) && processId > 1);
    process.kill(processId, 0);
    const result = await change({ op: "remove", account_id: fixture.accountId });
    removed = true;
    assert.equal(result.status, "applied");
    assert(result.removal);
    assert(result.removal.connectionsClosed >= 1);
    assert(result.removal.devices >= 1);
    await bounded(ws.closed, 10000, "actual member connection close");
    await until(
      async () => {
        try {
          process.kill(processId, 0);
          return false;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === "ESRCH";
        }
      },
      10000,
      "existing Stop terminates selected process",
    );
    await fs.writeFile(files.release!, "go");
    assert.equal(await exists(files.effect!), false);
    const paired = await options.gatewayRequest<{
      paired: Array<{ deviceId: string; tokens?: Array<{ role: string; revokedAtMs?: number }> }>;
    }>("device.pair.list", {});
    const tokenState = paired.paired
      .find((row) => row.deviceId === identity.deviceId)
      ?.tokens?.find((row) => row.role === hello.auth.role);
    assert(tokenState?.revokedAtMs, "actual owning pairing store must retain token revocation");
    const fresh = await connectMember(false);
    let refusal;
    try {
      // The real tunnel owner refuses removed authenticated peers before accepting any stream.
      refusal = await bounded(fresh.closed(), 30000, "fresh removed-member admission");
      assert.equal(refusal.kind, "application", "transport failure does not prove removal");
      assert.equal(refusal.code, CONNECTION_CLOSE.not_a_member);
    } finally {
      fresh.close(CONNECTION_CLOSE.shutdown, "after-removal control complete");
    }
    await options.writeWitness({
      "real removal/token/connection effects": {
        accountId: fixture.accountId,
        peer,
        deviceId: identity.deviceId,
        tokenSha256: createHash("sha256").update(deviceToken).digest("hex"),
        tokenState,
        removal: result.removal,
        jobId: job.id,
        runId: run.runId,
        processId,
        processAbsent: true,
        effectAbsent: true,
      },
      "fresh admissions refuse": { peer, alpn: TUNNEL_ALPN, beforeAdmission, refusal },
      "no new mid-turn checker": {
        source: "existing member removal and Stop",
        selectedProcessTerminated: true,
      },
    });
  } finally {
    if (!removed) {
      try {
        await change({ op: "remove", account_id: fixture.accountId });
      } catch {
        /* Preserve the first actual refusal. */
      }
    }
    connection?.close(0, "PQC U04 access-loss witness ended");
    await endpoint.close();
  }
}

async function exists(p: string) {
  try {
    await fs.stat(p);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}
async function bounded<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, no) => {
        timer = setTimeout(() => no(new Error(label + " timeout")), ms);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
async function until(predicate: () => Promise<boolean>, ms: number, label: string) {
  const end = Date.now() + ms;
  while (!(await predicate())) {
    assert(Date.now() < end, label + " timeout");
    await delay(20);
  }
}

type Frame = {
  type: string;
  id?: string;
  event?: string;
  payload?: unknown;
  ok?: boolean;
  error?: unknown;
};
async function openRpc(connection: Connection) {
  const { send, recv } = await connection.openBi();
  await writeFrame(send, encodeHead({ kind: "ws", path: "/", headers: [], protocols: [] }));
  const reader = new FrameReader(recv);
  const head = await reader.next();
  assert(head);
  assert.equal(parseResponseHead(head).status, 101);
  const waiting = new Map<string, { yes: (frame: Frame) => void; no: (error: unknown) => void }>();
  const events = new Map<string, Frame>();
  let end!: () => void;
  const closed = new Promise<void>((yes) => {
    end = yes;
  });
  const loop = (async () => {
    try {
      for (let raw = await reader.next(); raw; raw = await reader.next()) {
        const message = decodeWsMessage(raw);
        if (message.op === "close") {
          break;
        }
        if (message.op !== "text") {
          continue;
        }
        const frame = JSON.parse(Buffer.from(message.data).toString("utf8")) as Frame;
        const key = frame.type === "res" ? frame.id : frame.event;
        if (!key) {
          continue;
        }
        const pending = waiting.get(key);
        if (pending) {
          waiting.delete(key);
          pending.yes(frame);
        } else if (frame.type === "event") {
          events.set(key, frame);
        }
      }
    } finally {
      for (const item of waiting.values()) {
        item.no(new Error("member tunnel closed"));
      }
      waiting.clear();
      end();
    }
  })();
  void loop.catch(() => {});
  const wait = (key: string) =>
    bounded(
      new Promise<Frame>((yes, no) => {
        const ready = events.get(key);
        if (ready) {
          events.delete(key);
          yes(ready);
        } else {
          waiting.set(key, { yes, no });
        }
      }),
      30000,
      "member RPC " + key,
    );
  return {
    closed,
    event: wait,
    async request<T>(method: string, params: unknown): Promise<T> {
      const id = randomUUID();
      const response = wait(id);
      await writeFrame(
        send,
        encodeWsMessage({
          op: "text",
          data: Buffer.from(JSON.stringify({ type: "req", id, method, params })),
        }),
      );
      const frame = await response;
      assert.equal(frame.ok, true, JSON.stringify(frame.error));
      return frame.payload as T;
    },
  };
}
