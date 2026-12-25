import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { GATEWAY_CLIENT_CAPS } from "../../../../packages/gateway-protocol/src/client-info.js";
import type {
  HelloOk,
  NegotiatedModelsSnapshotEvent,
} from "../../../../packages/gateway-protocol/src/index.js";
import { PROTOCOL_VERSION } from "../../../../packages/gateway-protocol/src/version.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import { resolveClientCredentialStorePath } from "../../../infra/client-credential-paths.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { pairOperatorDeviceFixture } from "../../paired-device.test-support.js";
import { createSignedDevice, gatewayRequest } from "../../request-frame.test-support.js";
import { GatewayConnectionWork } from "../../server-connection-work.js";
import { MAX_PREAUTH_PAYLOAD_BYTES } from "../../server-constants.js";
import type { GatewayRequestContext } from "../../server-methods/types.js";
import { GatewayClientRegistry } from "../client-registry.js";
import { gatewayTestTextTransport } from "../connection-transport.test-support.js";
import { createGatewaySnapshotFixture } from "../health-state.test-support.js";
import { createGatewayWsTestLogger as createLogger } from "../ws-connection.test-helpers.js";
import type { GatewayWsClient } from "../ws-types.js";
import { attachGatewayWsMessageHandler } from "./message-handler.js";
import { GatewayNodeLifecycleDispatchTracker } from "./node-lifecycle-dispatch.js";

const GATEWAY_CONFIG = {
  gateway: {
    auth: {
      mode: "token" as const,
      token: "test-token",
    },
    controlUi: {
      allowedOrigins: ["http://127.0.0.1:19001"],
    },
  },
};

vi.mock("../../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../config/config.js")>();
  return {
    ...actual,
    getRuntimeConfig: () => GATEWAY_CONFIG,
    loadConfig: () => GATEWAY_CONFIG,
  };
});

vi.mock("../../../config/io.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../config/io.js")>();
  return {
    ...actual,
    getRuntimeConfig: () => GATEWAY_CONFIG,
    loadConfig: () => GATEWAY_CONFIG,
  };
});

vi.mock("../../../config/runtime-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../config/runtime-snapshot.js")>()),
  readRuntimeConfig: () => GATEWAY_CONFIG,
}));

// mock-isolation: Importing system presence registers the host in the process-wide presence map.
vi.mock("../../../infra/system-presence.js", () => ({
  commitPresence: vi.fn(),
  upsertPresence: vi.fn(),
  listSystemPresence: vi.fn(() => []),
}));

vi.mock("../health-state.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../health-state.js")>();
  return {
    ...actual,
    buildGatewaySnapshot: vi.fn(() => createGatewaySnapshotFixture()),
    getHealthCache: vi.fn(() => null),
    getHealthVersion: vi.fn(() => 1),
  };
});

describe("combined connect catalog handshake", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
    clearRuntimeConfigSnapshot();
  });

  it("negotiates hello features and model catalog independently without leaking offers onto the stored client", async () => {
    setRuntimeConfigSnapshot(GATEWAY_CONFIG);
    await withOpenClawTestState(
      { prefix: "openclaw-combined-catalog-handshake-", prepareProfileCatalog: true },
      async () => {
        const featureCap = GATEWAY_CLIENT_CAPS.HELLO_FEATURE_CATALOG;
        const ordinaryCaps = [
          GATEWAY_CLIENT_CAPS.MODEL_CATALOG_SNAPSHOT,
          GATEWAY_CLIENT_CAPS.TOOL_EVENTS,
        ];
        const target = { agentId: "main", sessionKey: "agent:main:combined-handshake" };
        const catalog = {
          models: [{ id: "fixed", name: "Fixed Model", provider: "fixture", available: true }],
        };
        const gatewayMethods = ["agent", "models.list"];
        const events = ["chat", "models.snapshot"];
        const identityPath = resolveClientCredentialStorePath(process.env);
        const { issued } = await pairOperatorDeviceFixture({
          identityPath,
          scopes: ["operator.read"],
          tokenScopes: ["operator.read"],
          clientId: "openclaw-control-ui",
          clientMode: "ui",
          callerScopes: ["operator.admin", "operator.pairing", "operator.read"],
        });
        if (!issued.ok) {
          throw new Error("expected paired operator device token");
        }
        const deviceToken = issued.entry.token;
        let nextConn = 0;

        const connectOnce = async ({
          featureOffer,
          modelOffer,
        }: {
          featureOffer?: string;
          modelOffer?: string;
        } = {}) => {
          const connId = `combined-${++nextConn}`;
          const connectNonce = `nonce-${connId}`;
          const connectionWork = new GatewayConnectionWork();
          let closed = false;
          let client: GatewayWsClient | null = null;
          const frames: Array<Record<string, unknown>> = [];
          const attached = createDeferred();
          const snapshotSent = createDeferred();
          void attached.promise.catch(() => {});
          void snapshotSent.promise.catch(() => {});
          let onMessage: ((data: Buffer) => void) | undefined;

          const socket = Object.assign(new EventEmitter(), {
            readyState: 1,
            _receiver: { _maxPayload: MAX_PREAUTH_PAYLOAD_BYTES, _allowSynchronousEvents: false },
            send: vi.fn((payload: string, cb?: (err?: Error) => void) => {
              frames.push(JSON.parse(payload) as Record<string, unknown>);
              cb?.();
            }),
            on: vi.fn((event: string, handler: (data: Buffer) => void) => {
              if (event === "message") {
                onMessage = handler;
              }
              return EventEmitter.prototype.on.call(socket, event, handler);
            }),
          }) as unknown as WebSocket;

          const closeSocket = (code?: number, reason?: string) => {
            closed = true;
            const err = new Error(
              `socket closed (${code ?? 1000}): ${reason ?? ""} frames=${JSON.stringify(frames)}`,
            );
            attached.reject(err);
            snapshotSent.reject(err);
            socket.emit("close", code ?? 1000, Buffer.from(reason ?? ""));
          };

          cleanups.push(async () => {
            closed = true;
            socket.emit("close", 1000, Buffer.from("cleanup"));
            connectionWork.beginClose();
            await connectionWork.drain();
          });

          const send = vi.fn((frame: unknown) => {
            const wire = JSON.stringify(frame);
            const record = JSON.parse(wire) as Record<string, unknown>;
            frames.push(record);
            if (record.type === "res" && record.id === `connect-${connId}` && record.ok === false) {
              const err = new Error(`connect rejected: ${JSON.stringify(record)}`);
              attached.reject(err);
              snapshotSent.reject(err);
            }
            if (
              (record.type === "event" && record.event === "models.snapshot") ||
              (record.type === "res" && record.id === `catalog:${connId}`)
            ) {
              snapshotSent.resolve();
            }
            return { kind: "sent" } as const;
          });

          attachGatewayWsMessageHandler({
            clients: new GatewayClientRegistry(),
            socket: gatewayTestTextTransport(socket),
            prepareAuthenticatedReceive: () => ({
              ok: true,
              value: () => attached.resolve(),
            }),
            connectionWork,
            bootId: "combined-handshake-test-boot",
            upgradeReq: {
              headers: {
                host: "127.0.0.1:19001",
                origin: "http://127.0.0.1:19001",
              },
              socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" },
            } as unknown as IncomingMessage,
            ingressAttribution: {
              kind: "direct-local",
              clientIp: "127.0.0.1",
              rateLimit: { subject: { key: "127.0.0.1" }, resetOnSuccess: true },
            },
            connId,
            remoteAddr: "127.0.0.1",
            localAddr: "127.0.0.1",
            requestHost: "127.0.0.1:19001",
            requestOrigin: "http://127.0.0.1:19001",
            connectNonce,
            getResolvedAuth: () => ({
              mode: "token",
              token: "test-token",
              allowTailscale: false,
            }),
            gatewayMethods,
            events,
            extraHandlers: {
              "models.list": ({ respond }) => {
                respond(true, catalog);
              },
            },
            buildRequestContext: () =>
              ({
                broadcast: vi.fn(),
                publishPresence: vi.fn(),
                getRuntimeConfig: () => GATEWAY_CONFIG,
              }) as unknown as GatewayRequestContext,
            nodeLifecycleDispatch: new GatewayNodeLifecycleDispatchTracker(),
            refreshHealthSnapshot: vi.fn(async () => ({}) as never),
            send,
            close: closeSocket,
            isClosed: () => closed,
            clearHandshakeTimer: vi.fn(),
            getClient: () => client,
            setClient: (next) => {
              if (closed) {
                return false;
              }
              client = next;
              return true;
            },
            setHandshakeState: vi.fn(),
            advanceHandshakePhase: vi.fn(),
            setCloseCause: vi.fn(),
            setLastFrameMeta: vi.fn(),
            originCheckMetrics: { hostHeaderFallbackAccepted: 0 },
            logGateway: createLogger() as never,
            logHealth: createLogger() as never,
            logWsControl: createLogger() as never,
          });

          const { device } = await createSignedDevice({
            identityPath,
            token: deviceToken,
            scopes: ["operator.read"],
            clientId: "openclaw-control-ui",
            clientMode: "ui",
            nonce: connectNonce,
          });
          const caps = [
            ...ordinaryCaps,
            ...(featureOffer !== undefined
              ? [featureCap, ...(featureOffer ? [`${featureCap}:${featureOffer}`] : [])]
              : []),
          ];
          onMessage?.(
            Buffer.from(
              JSON.stringify(
                gatewayRequest(`connect-${connId}`, "connect", {
                  minProtocol: PROTOCOL_VERSION,
                  maxProtocol: PROTOCOL_VERSION,
                  client: {
                    id: "openclaw-control-ui",
                    version: "dev",
                    platform: "test",
                    mode: "ui",
                  },
                  role: "operator",
                  scopes: ["operator.read"],
                  auth: { deviceToken },
                  device,
                  caps,
                  modelCatalog: target,
                  ...(modelOffer !== undefined ? { knownModelCatalogRevision: modelOffer } : {}),
                }),
              ),
            ),
          );

          await attached.promise;
          await snapshotSent.promise;
          await connectionWork.runWhenIdle(() => {});

          const helloFrame = frames.find(
            (frame) => frame.type === "res" && frame.id === `connect-${connId}`,
          ) as { ok: boolean; payload: HelloOk } | undefined;
          const snapshotFrame = frames.find(
            (frame) => frame.type === "event" && frame.event === "models.snapshot",
          ) as { payload: NegotiatedModelsSnapshotEvent } | undefined;

          expect(helloFrame?.ok, JSON.stringify(frames)).toBe(true);
          expect(snapshotFrame, JSON.stringify(frames)).toBeDefined();
          if (!client || !helloFrame || !snapshotFrame) {
            throw new Error(`connect ${connId} did not complete`);
          }
          const storedClient: GatewayWsClient = client;
          expect(storedClient.connect.caps).toEqual(ordinaryCaps);
          expect("knownModelCatalogRevision" in storedClient.connect).toBe(false);
          expect(storedClient.connect.knownModelCatalogRevision).toBeUndefined();
          expect(
            storedClient.connect.caps?.some(
              (cap) => cap === featureCap || cap.startsWith(`${featureCap}:`),
            ),
          ).toBe(false);

          return {
            hello: helloFrame.payload,
            snapshot: snapshotFrame.payload,
          };
        };

        // Initial opt-in connect: full features + full model catalog with revisions.
        const initial = await connectOnce({ featureOffer: "", modelOffer: "" });
        const featureRevision = initial.hello.features.catalogRevision;
        const modelRevision = initial.snapshot.revision;
        expect(initial.hello.features.methods).toEqual(gatewayMethods);
        expect(initial.hello.features.events).toEqual(events);
        expect(initial.hello.features.catalogUnchanged).toBeUndefined();
        expect(featureRevision).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(initial.snapshot).toEqual({
          target,
          scope: target,
          catalog,
          revision: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        });
        if (!featureRevision || !modelRevision) {
          throw new Error("expected initial revisions for both catalogs");
        }

        // (a) Matching revisions for both catalogs yield compact replies for both.
        const bothCompact = await connectOnce({
          featureOffer: featureRevision,
          modelOffer: modelRevision,
        });
        expect(bothCompact.hello.features).toEqual({
          methods: [],
          events: [],
          catalogRevision: featureRevision,
          catalogUnchanged: true,
        });
        expect(bothCompact.snapshot).toEqual({
          target,
          scope: target,
          revision: modelRevision,
          unchanged: true,
        });

        // (e) One stale revision returns full for that catalog and compact for the other.
        const staleFeature = await connectOnce({
          featureOffer: "f".repeat(43),
          modelOffer: modelRevision,
        });
        expect(staleFeature.hello.features.methods).toEqual(gatewayMethods);
        expect(staleFeature.hello.features.events).toEqual(events);
        expect(staleFeature.hello.features.catalogRevision).toBe(featureRevision);
        expect(staleFeature.hello.features.catalogUnchanged).toBeUndefined();
        expect(staleFeature.snapshot).toEqual({
          target,
          scope: target,
          revision: modelRevision,
          unchanged: true,
        });

        const staleModel = await connectOnce({
          featureOffer: featureRevision,
          modelOffer: "m".repeat(43),
        });
        expect(staleModel.hello.features).toEqual({
          methods: [],
          events: [],
          catalogRevision: featureRevision,
          catalogUnchanged: true,
        });
        expect(staleModel.snapshot).toEqual({
          target,
          scope: target,
          catalog,
          revision: modelRevision,
        });

        // (f) Legacy client offering neither negotiation gets both catalogs in full, unchanged.
        const legacy = await connectOnce();
        expect(legacy.hello.features.methods).toEqual(gatewayMethods);
        expect(legacy.hello.features.events).toEqual(events);
        expect(legacy.hello.features.catalogRevision).toBeUndefined();
        expect(legacy.hello.features.catalogUnchanged).toBeUndefined();
        expect(legacy.snapshot).toEqual({
          target,
          scope: target,
          catalog,
        });
      },
    );
  });
});
