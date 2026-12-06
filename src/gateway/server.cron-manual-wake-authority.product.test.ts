import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID, X509Certificate } from "node:crypto";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import type { GatewayAuthConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  closeProvider,
  listenProvider,
  writeToolCall,
} from "./gateway-provider-fixture.test-support.js";
import { productModelConfig, productProvider } from "./server.chat-product.test-support.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it(
  "keeps a proxy operator's deferred wake out of an administrator's scheduled turn",
  { timeout: 90_000 },
  async ({ signal }) => {
    const state = await createOpenClawTestState({
      label: "manual-wake-authority",
      env: {
        ...KERNEL_TEST_ENV,
        VITEST: process.env.VITEST,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        OPENCLAW_SKIP_CRON: undefined,
        NO_PROXY: "127.0.0.1,localhost,::1",
        no_proxy: "127.0.0.1,localhost,::1",
      },
      prepareProfileCatalog: true,
    });
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => state.cleanup());
    const adminProfile = ensureProfileForEmail("admin@wake.example.test");
    const writerProfile = ensureProfileForEmail("writer@wake.example.test");
    const manualTarget = ensureProfileForEmail("manual-target@wake.example.test");
    const scheduledTarget = ensureProfileForEmail("scheduled-target@wake.example.test");
    setUserProfileRole(adminProfile.id, "administrator");
    for (const profile of [writerProfile, manualTarget, scheduledTarget]) {
      setUserProfileRole(profile.id, "writer");
    }
    const errors: unknown[] = [];
    const markers = ["WAKE_IMMEDIATE", "WAKE_DEFERRED", "WAKE_SCHEDULED"] as const;
    const outputs = new Map<string, string>();
    const finished = new Map(markers.map((marker) => [marker, createDeferred()]));
    const provider = productProvider(errors, (raw, response) => {
      const body = JSON.parse(raw) as {
        input: Array<{ type?: string; role?: string; output?: string; call_id?: string }>;
      };
      const markerIndex = body.input.findLastIndex((item) =>
        markers.some((marker) => JSON.stringify(item).includes(marker)),
      );
      const current = body.input.slice(Math.max(0, markerIndex));
      const marker = markers.find((candidate) => JSON.stringify(current[0]).includes(candidate));
      const output = current.findLast((item) => item.type === "function_call_output");
      if (marker && !output) {
        writeToolCall(response, "gateway", {
          action: "users.setRole",
          profileId: marker === "WAKE_SCHEDULED" ? scheduledTarget.id : manualTarget.id,
          role: "reader",
        });
        return;
      }
      if (marker && output) {
        outputs.set(marker, String(output.output));
        finished.get(marker)!.resolve();
      }
      writeOpenAiResponsesText(response, {
        text: "Handled",
        messageId: randomUUID(),
        responseId: randomUUID(),
      });
    });
    cleanup.defer(() => closeProvider(provider));
    const model = buildMockOpenAiResponsesProvider(await listenProvider(provider), "manual-wake");
    const { defaults, models } = productModelConfig(state.workspaceDir, model);
    const origin = "https://control.example.test";
    const auth: GatewayAuthConfig = {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "x-forwarded-user",
        requiredHeaders: ["x-forwarded-proto"],
        allowUsers: ["admin@wake.example.test", "writer@wake.example.test"],
        allowLoopback: true,
        deviceAutoApprove: { enabled: true, scopes: ["operator.write"] },
      },
      identityScopes: {
        "admin@wake.example.test": ["operator.admin"],
        "writer@wake.example.test": ["operator.write"],
      },
    };
    const cfg = {
      agents: { entries: { main: {} }, defaults: { ...defaults, utilityModel: "" } },
      models,
      plugins: { enabled: false, slots: { memory: "none" } },
      tools: {
        profile: "full",
        allow: ["gateway"],
        codeMode: { enabled: false },
        toolSearch: false,
      },
      cron: { enabled: true },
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
          default: "writer",
          definitions: {
            administrator: {
              agents: "*",
              sessions: { others: "write" },
              scopes: ["operator.admin"],
            },
            writer: { agents: "*", sessions: { others: "write" }, scopes: ["operator.write"] },
            reader: { agents: "*", sessions: { others: "none" }, scopes: ["operator.read"] },
          },
        },
      },
    } satisfies OpenClawConfig;
    const connection = {
      clientName: "openclaw-control-ui" as const,
      mode: "webchat" as const,
      origin,
      tlsFingerprint: new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256,
    };
    const headers = (name: string) => ({
      "x-forwarded-user": `${name}@wake.example.test`,
      "x-forwarded-proto": "https",
      "x-forwarded-for": "203.0.113.50",
    });
    const gateway = await startGatewayWithClient({
      ...connection,
      cfg,
      configPath: state.configPath,
      auth,
      secure: true,
      scopes: ["operator.admin"],
      edgeAuthHeaders: headers("admin"),
    });
    cleanup.defer(async () => {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "manual wake proof complete" });
    });
    await gateway.server.startupSettled;
    const admin = gateway.client;
    const writer = await connectGatewayClient({
      ...connection,
      url: `wss://127.0.0.1:${gateway.port}`,
      scopes: ["operator.write"],
      edgeAuthHeaders: headers("writer"),
      deviceIdentity: loadOrCreateDeviceIdentity({
        path: state.statePath("identities", "writer", "client", "credentials.sqlite"),
      }),
    });
    cleanup.defer(() => disconnectGatewayClient(writer));
    expect(await writer.request("users.self", {})).toMatchObject({
      profile: { id: writerProfile.id },
    });
    const job = await admin.request<{ id: string }>("cron.add", {
      name: "Scheduled control",
      agentId: "main",
      schedule: { kind: "every", everyMs: 3_600_000 },
      sessionTarget: "main",
      payload: { kind: "agentTurn", message: "WAKE_SCHEDULED" },
      delivery: { mode: "none" },
    });
    await admin.request(
      "cron.run",
      { id: job.id, mode: "force", waitTimeoutMs: 30_000 },
      { timeoutMs: 35_000 },
    );
    await withinTest(finished.get("WAKE_SCHEDULED")!.promise, signal);
    expect(ensureProfileForEmail("scheduled-target@wake.example.test").role).toBe("reader");
    expect(await writer.request("wake", { mode: "now", text: "WAKE_IMMEDIATE" })).toMatchObject({
      ok: true,
    });
    await withinTest(finished.get("WAKE_IMMEDIATE")!.promise, signal);
    expect(ensureProfileForEmail("manual-target@wake.example.test").role).toBe("writer");
    expect(
      await writer.request("wake", { mode: "next-heartbeat", text: "WAKE_DEFERRED" }),
    ).toMatchObject({ ok: true });
    await disconnectGatewayClient(writer);
    await admin.request("cron.update", {
      id: job.id,
      patch: {
        schedule: { kind: "at", at: new Date(Date.now() + 1_000).toISOString() },
        deleteAfterRun: false,
      },
    });
    await withinTest(finished.get("WAKE_DEFERRED")!.promise, signal);
    expect(ensureProfileForEmail("manual-target@wake.example.test").role).toBe("writer");
    expect(outputs.get("WAKE_IMMEDIATE")).toContain("needs the Gateway owner's authority");
    expect(outputs.get("WAKE_DEFERRED")).toContain("needs the Gateway owner's authority");
    expect(errors).toEqual([]);
  },
);
