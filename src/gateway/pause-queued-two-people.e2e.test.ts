import { randomUUID, X509Certificate } from "node:crypto";
import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import type { GatewayAuthConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { rotateAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { createDeferredCore } from "../shared/deferred.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  closeProvider,
  listenProvider,
  writeToolCall,
} from "./gateway-provider-fixture.test-support.js";
import type { OperatorScope } from "./operator-scopes.js";
import { productModelConfig, productProvider } from "./server.chat-product.test-support.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

const mixedChat = "agent:main:dashboard:mixed-queue";
const steeredChat = "agent:main:dashboard:unread-steer";
const restartedChat = "agent:main:dashboard:both-waiting";
const chats = [mixedChat, steeredChat, restartedChat];
const annaChat = "agent:main:dashboard:anna";
const waitingMarkers = ["ANNA_WAITS", "BEN_WAITS", "ANNA_STEERS", "ANNA_LATER", "BEN_LATER"];
const runningMarkers = ["KEEP_MIXED", "KEEP_RESTARTED", "KEEP_STEERED"];
const markers = [...runningMarkers, ...waitingMarkers, "BEN_RUNS", "ANNA_TASK"];

it(
  "holds only the messages of the person who pressed Stop, also after a restart",
  { timeout: 240_000 },
  async () => {
    const state = await createOpenClawTestState({
      label: "pause-two-people",
      prepareProfileCatalog: true,
      env: {
        ...KERNEL_TEST_ENV,
        VITEST: process.env.VITEST,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      },
    });
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => state.cleanup());
    const email = (name: string) => `${name}@pause.example.test`;
    setUserProfileRole(ensureProfileForEmail(email("admin")).id, "administrator");
    for (const name of ["anna", "ben"]) {
      ensureProfileForEmail(email(name));
    }

    const release = createDeferredCore();
    cleanup.defer(() => release.resolve());
    const restarted = createDeferredCore();
    cleanup.defer(() => restarted.resolve());
    const asked: string[] = [];
    let steerResult = "";
    const errors: unknown[] = [];
    const provider = productProvider(errors, async (body, response) => {
      const { input = [] } = JSON.parse(body) as { input?: { type?: string; role?: string }[] };
      const marker = input
        .filter(({ role }) => role === "user" || role === "assistant")
        .toReversed()
        .flatMap((entry) => markers.find((name) => JSON.stringify(entry).includes(name)) ?? [])[0];
      if (marker === "ANNA_TASK") {
        if (!input.some(({ type }) => type === "function_call_output")) {
          writeToolCall(response, "sessions_send", {
            sessionKey: steeredChat,
            message: "ANNA_STEERS",
            mode: "steer",
            timeoutSeconds: 0,
          });
          return;
        }
        steerResult = JSON.stringify(input.findLast(({ type }) => type === "function_call_output"));
      } else if (marker) {
        asked.push(marker);
      }
      if (marker?.startsWith("KEEP_")) {
        await release.promise;
      } else if (marker === "BEN_RUNS") {
        await restarted.promise;
      }
      if (!response.destroyed) {
        writeOpenAiResponsesText(response, {
          text: `Answered ${marker ?? "something else"}`,
          messageId: randomUUID(),
          responseId: randomUUID(),
        });
      }
    });
    cleanup.defer(() => closeProvider(provider));
    const model = buildMockOpenAiResponsesProvider(await listenProvider(provider), "pause-fixture");
    const { defaults, models } = productModelConfig(state.workspaceDir, model);
    const scopes: OperatorScope[] = ["operator.read", "operator.write"];
    const origin = "https://control.example.test";
    const auth: GatewayAuthConfig = {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "x-forwarded-user",
        requiredHeaders: ["x-forwarded-proto"],
        allowUsers: ["admin", "anna", "ben"].map(email),
        allowLoopback: true,
        deviceAutoApprove: { enabled: true, scopes },
      },
      identityScopes: { [email("admin")]: ["operator.admin"] },
    };
    const cfg: OpenClawConfig = {
      agents: { defaults: { ...defaults, utilityModel: "" } },
      models,
      plugins: { enabled: false, slots: { memory: "none" } },
      tools: { profile: "coding", toolSearch: false, sessions: { visibility: "all" } },
      gateway: {
        auth,
        trustedProxies: ["127.0.0.1", "::1"],
        controlUi: { allowedOrigins: [origin] },
        tls: {
          enabled: true,
          autoGenerate: false,
          certPath: await state.writeText("tls/cert.pem", TEST_TLS_CERT_PEM),
          keyPath: await state.writeText("tls/key.pem", TEST_TLS_KEY_PEM),
        },
        roles: {
          default: "member",
          definitions: {
            administrator: {
              agents: "*",
              sessions: { others: "write" },
              scopes: ["operator.admin"],
            },
            member: { agents: ["main"], sessions: { others: "write" }, scopes },
          },
        },
      },
    };
    const connection = {
      clientName: "openclaw-control-ui" as const,
      mode: "webchat" as const,
      origin,
      tlsFingerprint: new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256,
    };
    const headers = (name: string) => ({
      "x-forwarded-user": email(name),
      "x-forwarded-proto": "https",
      "x-forwarded-for": "203.0.113.50",
    });
    const start = async () => {
      const gateway = await startGatewayWithClient({
        ...connection,
        cfg,
        configPath: state.configPath,
        auth,
        secure: true,
        scopes: ["operator.admin"],
        edgeAuthHeaders: headers("admin"),
      });
      await gateway.server.startupSettled;
      const member = (name: string) =>
        connectGatewayClient({
          ...connection,
          url: `wss://127.0.0.1:${gateway.port}`,
          scopes,
          edgeAuthHeaders: headers(name),
          deviceIdentity: loadOrCreateDeviceIdentity({
            path: state.path(name, "client", "credentials.sqlite"),
          }),
        });
      const clients = { anna: await member("anna"), ben: await member("ben") };
      let closed = false;
      const close = async () => {
        if (closed) {
          return;
        }
        closed = true;
        for (const client of [clients.anna, clients.ben, gateway.client]) {
          await disconnectGatewayClient(client);
        }
        await gateway.server.close({ reason: "pause proof" });
      };
      cleanup.defer(close);
      return { ...clients, close };
    };
    type Client = Awaited<ReturnType<typeof start>>["anna"];
    const runIds = new Map<string, string>();
    const send = (client: Client, sessionKey: string, message: string, replaces?: string) => {
      const runId = randomUUID();
      runIds.set(message, runId);
      return client.request("chat.send", {
        sessionKey,
        message,
        idempotencyKey: runId,
        deliver: false,
        queueMode: "followup",
        ...(replaces ? { replacesQueued: runIds.get(replaces) } : {}),
      });
    };
    const ran = () => asked.filter((marker) => waitingMarkers.includes(marker)).toSorted();
    const pausedRows = async (client: Client) => {
      const { sessions } = await client.request<{
        sessions: { key: string; queuePausedAt?: number }[];
      }>("sessions.list", {});
      return chats.map((key) => typeof sessions.find((row) => row.key === key)?.queuePausedAt);
    };
    const quiet = () =>
      new Promise((resolve) => {
        setTimeout(resolve, 10_000);
      });

    const first = await start();
    for (const key of chats) {
      await first.ben.request("sessions.create", { key, agentId: "main" });
    }
    await first.anna.request("sessions.create", { key: annaChat, agentId: "main" });
    await send(first.anna, mixedChat, "KEEP_MIXED");
    await send(first.anna, steeredChat, "KEEP_STEERED");
    await send(first.anna, restartedChat, "KEEP_RESTARTED");
    await expect.poll(() => asked.toSorted(), { timeout: 60_000 }).toEqual(runningMarkers);
    await send(first.anna, restartedChat, "ANNA_LATER");
    await send(first.ben, restartedChat, "BEN_RUNS");
    await send(first.ben, restartedChat, "BEN_LATER");
    await send(first.anna, mixedChat, "ANNA_WAITS");
    await send(first.ben, mixedChat, "BEN_WAITS");
    await expect(send(first.anna, mixedChat, "ANNA_EDITS_BEN", "BEN_WAITS")).rejects.toThrow(
      "Only the person who sent this message",
    );
    await send(first.anna, annaChat, "ANNA_TASK");
    await expect.poll(() => steerResult, { timeout: 60_000 }).toContain("steered");
    expect(ran()).toEqual([]);

    const stops = [];
    for (const key of chats) {
      stops.push(
        await first.anna.request<{ status?: string; queuePaused?: boolean }>("sessions.abort", {
          key,
          pauseQueued: true,
        }),
      );
    }
    release.resolve();
    await expect.poll(() => asked, { timeout: 60_000 }).toContain("BEN_RUNS");
    await quiet();
    const afterStop = ran();
    await first.close();
    rotateAgentEventLifecycleGeneration();
    restarted.resolve();
    const second = await start();
    await expect.poll(ran, { timeout: 60_000 }).toContain("BEN_LATER");
    await quiet();
    expect({ afterStop, afterRestart: ran() }).toEqual({
      afterStop: ["BEN_WAITS"],
      afterRestart: ["BEN_LATER", "BEN_WAITS"],
    });
    expect(stops).toMatchObject(chats.map(() => ({ status: "aborted", queuePaused: true })));

    expect(await pausedRows(second.anna)).toEqual(chats.map(() => "number"));

    for (const key of chats) {
      await second.anna.request("sessions.patch", { key, queuePausedAt: null });
    }
    await expect.poll(ran, { timeout: 60_000 }).toEqual(waitingMarkers.toSorted());
    await quiet();
    expect(ran()).toEqual(waitingMarkers.toSorted());
    expect(await pausedRows(second.anna)).toEqual(chats.map(() => "undefined"));
    expect(errors).toEqual([]);
  },
);
