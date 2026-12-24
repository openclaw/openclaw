import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import type { BindOptions, Connection, Endpoint } from "../../crates/openclaw-iroh-node/index.js";
import { parseUnixGatewayUrl } from "../../packages/gateway-client/src/unix-target.js";
import vector from "../../packages/openclaw-id-protocol/fixtures/v2/grant-publication.json" with { type: "json" };
import {
  answerBrowserChannel,
  BROWSER_CHANNEL_ALPN,
  bytesToBase64url,
  encodeHead,
  formatIrohEndpointKey,
  joinCode,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  nodeScopeDigest,
  prepareClawBinding,
  randomBytes,
  signDiscoveryRoute,
  verifyDiscoveryRoute,
  verifyJoin,
  type DiscoveryRouteCheckpoint,
  type JoinProof,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { ed25519PublicKeyHex } from "../gateway/openclaw-id/tunnel-child/keyfile.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { normalizeGatewayConfig } from "./config-shared.js";
import { startNodeTunnelTransport } from "./openclaw-id-transport.js";
import { enrollNodeV2 } from "./openclaw-id-v2-enrollment.js";
import { loadNodeV2Identity } from "./openclaw-id-v2-identity.js";
import { verifyNodeV2Route } from "./openclaw-id-v2-route.js";
import { parseNodeV2Link, type NodeV2Target } from "./openclaw-id-v2-target.js";

const native = vi.hoisted(() => ({ bind: vi.fn<(options: BindOptions) => Promise<Endpoint>>() }));
// mock-isolation: the native iroh addon is replaced by an in-memory endpoint; no real network binding is opened.
vi.mock("../gateway/openclaw-id/tunnel-child/addon.js", () => ({
  loadIrohBinding: () => ({ bind: native.bind }),
}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const { binding, bindingDigest } = await prepareClawBinding({
  ...vector.request,
  kind: "setup",
  initial: { ...vector.request.initial, role: "owner" },
});
const routeSigner = await nativeRecoveryMlDsa87.derive(new Uint8Array(32).fill(1));
const sign = routeSigner.sign.bind(routeSigner);
const description = {
  display_name: "Test node",
  platform: "linux",
  commands: ["system.run"],
  caps: ["system"],
};
const scopeDigest = await nodeScopeDigest(description);
const grantId = "fixture-node-grant";
const requestId = randomUUID();
const secret = bytesToBase64url(randomBytes(32));
const fragment = new URLSearchParams({
  v: "2",
  clawId: binding.clawId,
  generation: binding.generation,
  bindingDigest,
  inviteId: randomUUID(),
  secret,
});
const linkText = `openclaw-node://${binding.hostname}/join#${fragment}`;
const link = parseNodeV2Link(linkText);
async function route(previous: DiscoveryRouteCheckpoint | null = null) {
  const state = { binding, bindingDigest, previous };
  const serverKey = formatIrohEndpointKey(randomBytes(32));
  const routeText = await signDiscoveryRoute(state, serverKey, sign);
  const verified = await verifyDiscoveryRoute(state, routeText, nativeMlDsa87);
  if (!verified) {
    throw new Error("Invalid fixture route");
  }
  return { current: { binding, bindingDigest, route: verified.checkpoint }, routeText, serverKey };
}
const initial = await route();
let claw = initial;
const accepted = { ok: true, scopeDigest, grantId };
let result: unknown;
let submitted: JoinProof;
let stateDir: string;
let server: Awaited<ReturnType<typeof reserveTestPortListener<http.Server>>>;
let discoveryUrl: string;
const relayUrl = "https://relay.example.test/";
const requests: string[] = [];
const logs: string[] = [];
const errors: string[] = [];
beforeAll(async () => {
  server = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      http.createServer((req, res) => {
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.from(chunk));
          }
          const body = Buffer.concat(chunks).toString();
          const url = req.url!;
          const prefix = `/v2/claws/${binding.clawId}`;
          requests.push(`${req.method} ${url}`);
          if (
            req.headers.authorization ||
            req.headers.cookie ||
            req.headers["openclaw-signature"] ||
            body.includes(secret) ||
            url.includes(secret)
          ) {
            throw new Error("Unexpected credential");
          }
          if (req.method === "POST" && url === `${prefix}/join-requests`) {
            submitted = JSON.parse(body);
            if (!(await verifyJoin(submitted, nativeMlDsa87, secret))) {
              throw new Error("Invalid proof");
            }
            res.writeHead(201).end(JSON.stringify({ requestId }));
          } else if (
            req.method === "GET" &&
            [`${prefix}/join-requests/${requestId}`, `${prefix}/node-route/${requestId}`].includes(
              url,
            )
          ) {
            res.end(JSON.stringify({ result, claw: result === accepted ? claw : undefined }));
          } else {
            throw new Error("Unexpected Discovery path");
          }
        })().catch((error: unknown) => {
          errors.push(String(error));
          res.writeHead(400).end("{}");
        });
      }),
  });
  discoveryUrl = `http://127.0.0.1:${server.claim.port}`;
});
afterAll(async () => {
  server.listener.closeAllConnections();
  await server.releaseListener();
  await server.claim.release();
});
beforeEach(() => {
  stateDir = tempDirs.make("node-v2-");
  result = accepted;
  claw = initial;
  requests.length = 0;
  logs.length = 0;
  errors.length = 0;
});
afterEach(() => {
  expect(errors).toEqual([]);
  expect(logs.join(" ")).not.toContain(secret);
  expect(logs.join(" ")).not.toContain(requestId);
});
function enroll(signal?: AbortSignal) {
  return enrollNodeV2({
    link,
    description,
    stateDir,
    discoveryUrl,
    relayUrl,
    signal,
    log: (message) => logs.push(message),
  });
}

test("strict v2 links reject downgrades, duplicate fields and noncanonical secrets", () => {
  for (const text of [
    linkText.replace("v=2", "v=1"),
    linkText + "&v=2",
    linkText.replace("/join#", "/join?x=1#"),
    linkText.replace(secret, "A".repeat(42) + "B"),
    linkText.replace("openclaw-node:", "https:"),
    linkText.replace("/join#", "/#"),
  ]) {
    expect(() => parseNodeV2Link(text)).toThrow("Invalid");
  }
});

test("enrolls a dedicated hybrid identity without account, kit or endpoint signing and refuses key loss", async () => {
  const target = await enroll();
  expect(submitted.request.target).toEqual({ role: "node", description });
  expect(submitted.request.peerKey).toBe(target.peerKey);
  expect(submitted.request.keys.ed25519).not.toBe(
    Buffer.from(target.peerKey.slice(5), "hex").toString("base64url"),
  );
  expect(logs).toEqual([
    `Waiting for approval from ${binding.hostname}… code ${await joinCode(submitted.request)}`,
  ]);
  expect(normalizeGatewayConfig({ kind: "openclaw-id", openclawId: target })?.openclawId).toEqual(
    target,
  );
  expect(JSON.stringify(target)).not.toContain(secret);
  const restored = await loadNodeV2Identity(target, stateDir);
  expect(restored.keys).toEqual(submitted.request.keys);
  await expect(
    restored.sign({
      clawId: binding.clawId,
      generation: binding.generation,
      role: "owner",
      purpose: "channel",
      payload: randomBytes(32),
    }),
  ).rejects.toThrow("context");
  const other = await loadNodeV2Identity({ ...link, inviteId: randomUUID() }, stateDir);
  expect(other.peerKey).not.toBe(target.peerKey);
  expect(other.nodeKeyId).not.toBe(target.nodeKeyId);
  const root = path.join(stateDir, "node-openclaw-id", "v2");
  const dirs = await fs.readdir(root);
  expect(dirs).toHaveLength(2);
  for (const dir of dirs) {
    for (const file of ["ed25519.key", "ml-dsa-87.key", "endpoint.key"]) {
      const key = path.join(root, dir, file);
      if (process.platform !== "win32") {
        expect((await fs.stat(key)).mode & 0o777).toBe(0o600);
      }
      if (file === "ml-dsa-87.key") {
        await fs.rename(key, `${key}.lost`);
      }
    }
  }
  await expect(loadNodeV2Identity(target, stateDir)).rejects.toThrow("re-join");
});

test("refuses denial, wrong scope, binding, route key, signature, fork, rollback or replacement grant", async () => {
  result = { ok: false };
  await expect(enroll()).rejects.toThrow("denied");
  result = { ...accepted, scopeDigest: secret };
  await expect(enroll()).rejects.toThrow("route");
  result = accepted;
  const target = await enroll();
  const next = await route(initial.current.route);
  const fork = await route();
  for (const bad of [
    { ...initial, serverKey: next.serverKey },
    { ...initial, routeText: next.routeText },
    { ...initial, current: { ...initial.current, binding: { ...binding, generation: "reset" } } },
    fork,
  ]) {
    await expect(verifyNodeV2Route({ result, claw: bad }, target)).rejects.toThrow("route");
  }
  await expect(
    verifyNodeV2Route({ result: { ...accepted, grantId: "rejoined" }, claw }, target),
  ).rejects.toThrow("route");
  await expect(
    verifyNodeV2Route({ result, claw }, { ...target, route: next.current.route }),
  ).rejects.toThrow("route");
  await expect(verifyNodeV2Route({ result, claw: next }, target)).resolves.toMatchObject({
    grantId,
    route: { serverKey: next.serverKey },
  });
});

function frame(data: Uint8Array) {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(data.length);
  return Buffer.concat([prefix, data]);
}
function gateway(mode: "good" | "receipt" | "role") {
  const proxy = vi.fn();
  const connect = vi.fn<Endpoint["connect"]>(async () => {
    const bindingBytes = randomBytes(32);
    const current = claw;
    const closed = Promise.withResolvers<Awaited<ReturnType<Connection["closed"]>>>();
    let first = true;
    const conn: Connection = {
      remoteId: () => current.serverKey.slice(5),
      tlsExporterBinding: () => Buffer.from(bindingBytes),
      closed: () => closed.promise,
      close: (code) => closed.resolve({ code, kind: "application", reason: "closed" }),
      pathKind: () => "direct",
      receivedDatagrams: () => 0,
      rttMs: () => 1,
      setMaxConcurrentBiStreams: vi.fn(),
      acceptBi: vi.fn(),
      openBi: async () => {
        const channel = first;
        first = false;
        let response: Buffer | null = null;
        let plan: Awaited<ReturnType<typeof answerBrowserChannel>> | undefined;
        return {
          send: {
            reset: vi.fn(async () => {}),
            finish: async () => {},
            write: async (bytes) => {
              if (!channel) {
                proxy();
                response = frame(encodeHead({ status: 204, headers: [] }));
                return;
              }
              const payload = new Uint8Array(bytes.subarray(4));
              if (!plan) {
                plan = await answerBrowserChannel(
                  {
                    binding,
                    bindingDigest,
                    route: { serverKey: current.serverKey, checkpoint: current.current.route },
                    serverKey: current.serverKey,
                    clientKey: submitted.request.peerKey,
                    channelBinding: bindingBytes,
                    keys: submitted.request.keys,
                    role: mode === "role" ? "member" : "node",
                    scopeDigest,
                    grantId,
                  },
                  payload,
                  sign,
                  nativeMlDsa87,
                );
                response = frame(plan.challenge);
              } else {
                const receipt = await plan.finish(payload, () => true);
                response = frame(mode === "receipt" ? new Uint8Array(receipt.length) : receipt);
              }
            },
          },
          recv: {
            stop: vi.fn(async () => {}),
            read: async () => {
              const next = response;
              response = null;
              return next;
            },
          },
        };
      },
    };
    return conn;
  });
  native.bind.mockImplementation(async ({ secretKey }) => {
    const id = ed25519PublicKeyHex(Buffer.from(secretKey));
    return {
      id: () => id,
      connect,
      boundSockets: () => [],
      online: vi.fn(),
      homeRelayStatus: () => [],
      watchHomeRelay: vi.fn(),
      accept: vi.fn(),
      close: vi.fn(),
    };
  });
  return { proxy, connect };
}

const unixTest = test.skipIf(process.platform === "win32");
unixTest.each(["good", "receipt", "role"] as const)(
  "checks tunnel/2 proof (%s) before proxy traffic on every dial",
  async (mode) => {
    let saved: NodeV2Target = await enroll();
    const { proxy, connect } = gateway(mode);
    const terminal = vi.fn();
    const dial = async () => {
      const tunnel = await startNodeTunnelTransport({
        target: saved,
        readTarget: async () => saved,
        persistTarget: async (next) => {
          if (next.v !== 2) {
            throw new Error("downgrade");
          }
          saved = next;
        },
        stateDir,
        onTerminal: terminal,
        onRefusal: (error) => logs.push(error.message),
      });
      try {
        return await new Promise<number | undefined>((resolve, reject) => {
          http
            .get(
              {
                socketPath: parseUnixGatewayUrl(tunnel.url)!.socketPath,
                path: "/healthz",
                agent: false,
              },
              (res) => {
                res.resume();
                res.once("end", () => resolve(res.statusCode));
              },
            )
            .once("error", reject);
        });
      } finally {
        await tunnel.close();
      }
    };
    expect(await dial()).toBe(mode === "good" ? 204 : 502);
    expect(proxy).toHaveBeenCalledTimes(mode === "good" ? 1 : 0);
    expect(connect).toHaveBeenCalledWith(
      claw.serverKey.slice(5),
      Buffer.from(BROWSER_CHANNEL_ALPN),
      expect.anything(),
    );
    if (mode !== "good") {
      return;
    }
    claw = await route(initial.current.route);
    expect(await dial()).toBe(204);
    expect(saved.route).toEqual(claw.current.route);
    expect(connect).toHaveBeenLastCalledWith(
      claw.serverKey.slice(5),
      Buffer.from(BROWSER_CHANNEL_ALPN),
      expect.anything(),
    );
    claw = initial;
    expect(await dial()).toBe(502);
    result = { ok: false };
    expect(await dial()).toBe(502);
    expect(terminal).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledTimes(2);
    expect(proxy).toHaveBeenCalledTimes(2);
    expect(requests.filter((url) => url.includes("/node-route/"))).toHaveLength(4);
  },
);
