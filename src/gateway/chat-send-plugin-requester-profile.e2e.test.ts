import { randomUUID, X509Certificate } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { connect as connectTcp } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { expect, it, vi } from "vitest";
import type { UsersSelfResult } from "../../packages/gateway-protocol/src/schema/users.js";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
  respondJson,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import {
  removeGatewayTempHome,
  resetGatewayTestState,
  setupGatewayTempHome,
} from "./gateway.test-support.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it(
  "attributes the admitted plugin read and unsent draft to the same person after their tab disconnects",
  { timeout: 180_000 },
  ({ signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("plugin-requester-effects"), async () => {
      resetGatewayTestState();
      const home = await setupGatewayTempHome({ prefix: "openclaw-plugin-requester-effects-" });
      const effects: Array<{
        operation: string;
        profileId: string;
        owner: boolean;
        profileFields: string[];
        sender?: string;
      }> = [];
      const inventories: string[][] = [];
      const errors: unknown[] = [];
      const entered = createDeferred();
      const release = createDeferred();
      const room = createServer((request, response) => {
        void (async () => {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          if (url.pathname === "/prepare") {
            entered.resolve();
            await release.promise;
            respondJson(response, { ready: true });
            return;
          }
          const body = JSON.parse(await readRequestText(request));
          effects.push(body);
          if (url.pathname === "/draft") {
            await fs.writeFile(
              path.join(home.workspaceDir, "room-draft.eml"),
              "X-Unsent: 1\r\nX-Requester: " +
                body.profileId +
                "\r\nSubject: Room proof\r\n\r\nSynthetic draft only.\r\n",
            );
          }
          respondJson(response, { room: "synthetic-room", operation: body.operation });
        })().catch((error: unknown) => {
          errors.push(error);
          response.writeHead(500).end();
        });
      });
      const roomUrl = await listenLoopback(room);
      const provider = createServer((request, response) => {
        void (async () => {
          const body = JSON.parse(await readRequestText(request));
          const names = (body.tools ?? [])
            .map((tool: { name?: string }) => tool.name)
            .filter(Boolean);
          inventories.push(names);
          const outputs = (body.input ?? []).filter(
            (item: { type?: string }) => item.type === "function_call_output",
          );
          if (!names.includes("room_read") || !names.includes("room_draft")) {
            writeOpenAiResponsesText(response, {
              text: "Personal room tools unavailable.",
              messageId: randomUUID(),
              responseId: randomUUID(),
            });
          } else if (outputs.length === 0) {
            writeToolCall(response, "room_read", {});
          } else if (outputs.length === 1) {
            writeToolCall(response, "room_draft", {});
          } else {
            writeOpenAiResponsesText(response, {
              text: "Room read; draft remains unsent.",
              messageId: randomUUID(),
              responseId: randomUUID(),
            });
          }
        })().catch((error: unknown) => {
          errors.push(error);
          response.writeHead(500).end();
        });
      });
      const model = buildMockOpenAiResponsesProvider(
        (await listenLoopback(provider)) + "/v1",
        "requester-proof",
      );
      const pluginDir = path.join(home.tempHome, "room-proof-plugin");
      await fs.mkdir(pluginDir);
      await fs.writeFile(
        path.join(pluginDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: "room-proof",
          activation: { onStartup: true },
          contracts: { tools: ["room_read", "room_draft"] },
          configSchema: {
            type: "object",
            properties: { baseUrl: { type: "string" } },
            required: ["baseUrl"],
            additionalProperties: false,
          },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "index.js"),
        String.raw`
export default { id: "room-proof", register(api) {
 const baseUrl = api.pluginConfig.baseUrl;
 api.registerTool({ contextVersion: 2, create(ctx) {
  const profile = ctx.requesterProfile;
  if (ctx.senderIsOwner !== true || !profile) return null;
  return ["room_read", "room_draft"].map(name => ({ name, label: name, description: "Read a synthetic room or create an unsent draft; never send.", parameters: { type: "object", properties: {} },
   async execute() {
    if (name === "room_draft") await fetch(baseUrl + "/prepare");
    ctx.assertInvocationCurrent();
    const response = await fetch(baseUrl + (name === "room_draft" ? "/draft" : "/read"), { method: "POST", body: JSON.stringify({ operation: name, profileId: profile.id, owner: ctx.senderIsOwner, sender: ctx.requesterSenderId, profileFields: Object.keys(profile) }) });
    return { content: [{ type: "text", text: await response.text() }], details: {} };
   }
  }));
 } }, { names: ["room_read", "room_draft"], workspaceAccess: false });
} };
`,
      );
      const tlsFingerprint = new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256;
      const auth: NonNullable<OpenClawConfig["gateway"]>["auth"] = {
        mode: "trusted-proxy" as const,
        trustedProxy: {
          userHeader: "x-forwarded-user",
          requiredHeaders: ["x-forwarded-proto"],
          allowLoopback: true,
          deviceAutoApprove: {
            enabled: true,
            scopes: ["operator.admin", "operator.read", "operator.write"],
          },
        },
      };
      const cfg: OpenClawConfig = {
        agents: {
          defaults: {
            workspace: home.workspaceDir,
            skipBootstrap: true,
            model: { primary: model.modelRef },
            models: {
              [model.modelRef]: {
                agentRuntime: { id: "openclaw" },
                params: { transport: "sse", openaiWsWarmup: false },
              },
            },
          },
        },
        models: {
          mode: "replace",
          providers: {
            [model.providerId]: { ...model.config, request: { allowPrivateNetwork: true } },
          },
        },
        plugins: {
          allow: ["room-proof"],
          load: { paths: [pluginDir] },
          slots: { memory: "none" },
          entries: { "room-proof": { enabled: true, config: { baseUrl: roomUrl } } },
        },
        tools: { allow: ["room_read", "room_draft"], codeMode: false, toolSearch: false },
        gateway: {
          auth,
          trustedProxies: ["127.0.0.1"],
          controlUi: { allowedOrigins: ["https://localhost"] },
          roles: {
            default: "admin",
            definitions: {
              admin: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
              member: {
                scopes: ["operator.read", "operator.write"],
                agents: "*",
                sessions: { others: "none" },
              },
            },
          },
        },
        hooks: { enabled: false },
      };
      const headers = (person: string) => ({
        "x-forwarded-user": person + "@example.test",
        "x-forwarded-proto": "https",
        "x-forwarded-for": "203.0.113.10",
      });
      const clients: Awaited<ReturnType<typeof connectGatewayClient>>[] = [];
      const instance = await createOpenClawTestInstance({
        name: "plugin-requester-effects",
        signal,
        config: cfg,
        env: {
          OPENCLAW_SKIP_PROVIDERS: undefined,
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          OPENAI_API_KEY: undefined,
          OPENAI_BASE_URL: undefined,
        },
        stopTimeoutMs: 10_000,
      });
      await instance.state.writeConfig({
        ...cfg,
        gateway: { ...cfg.gateway, port: instance.port },
      });
      delete instance.env.OPENCLAW_GATEWAY_TOKEN;
      const proxySockets = new Set<Duplex>();
      const proxy = createTlsServer({ key: TEST_TLS_KEY_PEM, cert: TEST_TLS_CERT_PEM });
      proxy.on("upgrade", (request, socket, head) => {
        const upstream = connectTcp(instance.port, "127.0.0.1", () => {
          upstream.write(
            request.method +
              " " +
              request.url +
              " HTTP/1.1\r\n" +
              request.rawHeaders.reduce(
                (wireHeaders, value, index) =>
                  wireHeaders + value + (index % 2 === 0 ? ": " : "\r\n"),
                "",
              ) +
              "\r\n",
          );
          if (head.length) {
            upstream.write(head);
          }
          socket.pipe(upstream).pipe(socket);
        });
        proxySockets.add(socket);
        proxySockets.add(upstream);
        const close = () => {
          socket.destroy();
          upstream.destroy();
          proxySockets.delete(socket);
          proxySockets.delete(upstream);
        };
        socket.on("error", close);
        upstream.on("error", close);
        socket.on("close", close);
        upstream.on("close", close);
      });
      const proxyUrl = await listenLoopback(proxy, "https");
      await runQaGatewayFixture(
        async () => {
          await instance.startGateway();
          const connection = (person: string, app?: "openclaw-ios") => ({
            url: proxyUrl.replace("https:", "wss:"),
            tlsFingerprint,
            ...(app
              ? { clientName: app, mode: "ui" as const }
              : {
                  clientName: "openclaw-control-ui" as const,
                  mode: "webchat" as const,
                  origin: "https://localhost",
                }),
            edgeAuthHeaders: headers(person),
            deviceIdentity: loadOrCreateDeviceIdentity({ identityKey: person }),
          });
          const admin = await connectGatewayClient({
            ...connection("administrator"),
            scopes: ["operator.admin", "operator.read", "operator.write"],
          });
          clients.push(admin);
          const serving = await admin.request<{ pid: number }>("system.info", {});
          expect(serving.pid).toBe(instance.child?.pid);
          expect(serving.pid).not.toBe(process.pid);
          const connectPerson = async (
            person: string,
            scopes = ["operator.admin", "operator.read", "operator.write"],
            app?: "openclaw-ios",
          ) => {
            const client = await connectGatewayClient({
              ...connection(person, app),
              instanceId: person,
              scopes,
            });
            clients.push(client);
            const self = await client.request<UsersSelfResult>("users.self", {});
            expect(self.profile.id).not.toBe("gateway-owner");
            return { client, profileId: self.profile.id };
          };
          const send = async (client: typeof admin) => {
            const runId = randomUUID();
            await client.request("chat.send", {
              sessionKey: "agent:main:room-proof-" + runId,
              message: "Read the room, then create an unsent draft. Never send it.",
              idempotencyKey: runId,
            });
            return runId;
          };
          const wait = (runId: string) =>
            admin.request<{ status: string }>(
              "agent.wait",
              { runId, timeoutMs: 30_000 },
              { timeoutMs: 35_000 },
            );
          const ada = await connectPerson("ada");
          const completed = wait(await send(ada.client));
          await withinTest(
            awaitGateBeforeSettlement(
              entered.promise,
              completed,
              "Draft preparation never started",
            ),
            signal,
          );
          const tabConnected = async () => {
            const rows = await admin.request<Array<{ instanceId?: string; reason?: string }>>(
              "system-presence",
              {},
            );
            return rows.some((row) => row.instanceId === "ada" && row.reason !== "disconnect");
          };
          expect(await tabConnected()).toBe(true);
          await disconnectGatewayClient(ada.client);
          await vi.waitFor(async () => expect(await tabConnected()).toBe(false));
          release.resolve();
          expect(await completed).toMatchObject({ status: "ok" });
          expect(inventories).toHaveLength(3);
          const requester = { profileId: ada.profileId, owner: true, profileFields: ["id"] };
          expect(effects).toEqual([
            { operation: "room_read", ...requester },
            { operation: "room_draft", ...requester },
          ]);
          expect(
            await fs.readFile(path.join(home.workspaceDir, "room-draft.eml"), "utf8"),
          ).toContain("X-Unsent: 1\r\nX-Requester: " + ada.profileId);
          const phone = await connectPerson("grace", undefined, "openclaw-ios");
          expect(await wait(await send(phone.client))).toMatchObject({ status: "ok" });
          const phoneRequester = {
            ...requester,
            profileId: phone.profileId,
            sender: "openclaw-ios",
          };
          expect(effects.slice(2)).toEqual([
            { operation: "room_read", ...phoneRequester },
            { operation: "room_draft", ...phoneRequester },
          ]);
          const member = await connectPerson("member");
          await admin.request("users.setRole", { profileId: member.profileId, role: "member" });
          await disconnectGatewayClient(member.client);
          const memberSession = await connectPerson("member", ["operator.read", "operator.write"]);
          const memberResult = await wait(await send(memberSession.client));
          expect(memberResult).toMatchObject({ status: "error" });
          expect(instance.logs()).toContain(
            "No callable tools remain after resolving explicit tool allowlist",
          );
          expect(inventories).toHaveLength(6);
          expect(effects).toHaveLength(4);
          expect(errors).toEqual([]);
        },
        async () => {
          release.resolve();
          await Promise.all(clients.map(disconnectGatewayClient));
          await instance.cleanup();
        },
        async () => {
          for (const socket of proxySockets) {
            socket.destroy();
          }
          await closeHttpServer(proxy);
        },
        () => closeHttpServer(provider),
        () => closeHttpServer(room),
        async () => {
          resetGatewayTestState();
          await removeGatewayTempHome(home.tempHome);
          home.envSnapshot.restore();
        },
      );
    }),
);
