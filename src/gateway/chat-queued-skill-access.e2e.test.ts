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

const asks = ["RESTARTED_SKILL"];
const chatFor = (ask: string) => `agent:main:dashboard:${ask.toLowerCase().replace("_", "-")}`;

it(
  "saves a queued Control UI skill under its sender and hosts an inline widget after restart",
  { timeout: 240_000 },
  async () => {
    const state = await createOpenClawTestState({
      label: "queued-skill-access",
      prepareProfileCatalog: true,
      env: {
        ...KERNEL_TEST_ENV,
        VITEST: process.env.VITEST,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_SKIP_CANVAS_HOST: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      },
    });
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => state.cleanup());
    const email = (name: string) => `${name}@queued-access.example.test`;
    const profiles = {
      admin: ensureProfileForEmail(email("admin")).id,
      member: ensureProfileForEmail(email("member")).id,
    };
    setUserProfileRole(profiles.admin, "administrator");

    const restarted = createDeferredCore();
    cleanup.defer(() => {
      restarted.resolve();
    });
    const holding = new Set<string>();
    const results = new Map<string, string>();
    const errors: unknown[] = [];
    const provider = productProvider(errors, async (body, response) => {
      const { input = [] } = JSON.parse(body) as { input?: { type?: string; role?: string }[] };
      const markers = [...asks.map((ask) => `HOLD_${ask}`), ...asks];
      const markerAt = input.findLastIndex(
        (entry) =>
          entry.role === "user" && markers.some((name) => JSON.stringify(entry).includes(name)),
      );
      const text = JSON.stringify(input[markerAt] ?? "");
      const marker = markers.find((name) => text.includes(name));
      const outputs = input
        .slice(markerAt + 1)
        .filter(({ type }) => type === "function_call_output");
      const skill = marker === "RESTARTED_SKILL";
      if (marker?.startsWith("HOLD_")) {
        holding.add(marker);
        await restarted.promise;
      } else if (skill && outputs.length === 2) {
        results.set(marker, JSON.stringify(outputs));
      } else if (skill && outputs.length === 1) {
        writeToolCall(response, "show_widget", {
          title: "Weekly report",
          widget_code: "<p>Weekly report</p>",
        });
        return;
      } else if (skill) {
        writeToolCall(response, "skill_library", {
          action: "create",
          target: "personal",
          name: "weekly-report",
          proposal_content:
            "---\nname: weekly-report\ndescription: Write the weekly report\n---\n\nWrite it.\n",
        });
        return;
      }
      if (!response.destroyed) {
        writeOpenAiResponsesText(response, {
          text: "Done.",
          messageId: randomUUID(),
          responseId: randomUUID(),
        });
      }
    });
    cleanup.defer(() => closeProvider(provider));
    const model = buildMockOpenAiResponsesProvider(await listenProvider(provider), "queued-access");
    const { defaults, models } = productModelConfig(state.workspaceDir, model);
    const memberScopes: OperatorScope[] = ["operator.read", "operator.write"];
    const origin = "https://control.example.test";
    const auth: GatewayAuthConfig = {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "x-forwarded-user",
        requiredHeaders: ["x-forwarded-proto"],
        allowUsers: Object.keys(profiles).map(email),
        allowLoopback: true,
        deviceAutoApprove: { enabled: true, scopes: ["operator.admin", ...memberScopes] },
      },
      identityScopes: {
        [email("admin")]: ["operator.admin"],
        [email("member")]: memberScopes,
      },
    };
    const cfg: OpenClawConfig = {
      agents: { defaults: { ...defaults, utilityModel: "" } },
      models,
      plugins: { enabled: false, slots: { memory: "none" } },
      tools: {
        allow: ["skill_library", "show_widget"],
        codeMode: { enabled: false },
        toolSearch: false,
      },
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
            member: { agents: "*", sessions: { others: "write" }, scopes: memberScopes },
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
      const connect = (name: string, scopes: OperatorScope[]) =>
        connectGatewayClient({
          ...connection,
          url: `wss://127.0.0.1:${gateway.port}`,
          scopes,
          edgeAuthHeaders: headers(name),
          deviceIdentity: loadOrCreateDeviceIdentity({
            path: state.path(name, "client", "credentials.sqlite"),
          }),
        });
      let closed = false;
      const close = async () => {
        if (closed) {
          return;
        }
        closed = true;
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close({ reason: "queued access proof" });
      };
      cleanup.defer(close);
      return { admin: gateway.client, connect, close };
    };
    type Client = Awaited<ReturnType<typeof start>>["admin"];
    const send = (client: Client, ask: string, message: string, queueMode = "followup") =>
      client.request("chat.send", {
        sessionKey: chatFor(ask),
        message,
        idempotencyKey: randomUUID(),
        deliver: false,
        queueMode,
      });
    const first = await start();
    const member = await first.connect("member", memberScopes);
    const ask = "RESTARTED_SKILL";
    await first.admin.request("sessions.create", { key: chatFor(ask), agentId: "main" });
    await send(first.admin, ask, `HOLD_${ask}`);
    await expect.poll(() => holding.has(`HOLD_${ask}`), { timeout: 60_000 }).toBe(true);
    await send(member, ask, ask);
    await disconnectGatewayClient(member);
    await first.close();
    rotateAgentEventLifecycleGeneration();
    restarted.resolve();
    const second = await start();
    await expect.poll(() => results.get("RESTARTED_SKILL"), { timeout: 60_000 }).toBeDefined();
    const author = await second.connect("member", memberScopes);
    const library = await author.request<{ entries: { slug: string; ownerProfileId: string }[] }>(
      "skills.library.list",
      {},
    );
    expect(library.entries, results.get("RESTARTED_SKILL")).toEqual([
      expect.objectContaining({ slug: "weekly-report", ownerProfileId: profiles.member }),
    ]);
    expect(results.get(ask)).toContain("Widget hosted at");
    await disconnectGatewayClient(author);
    expect(errors).toEqual([]);
  },
);
