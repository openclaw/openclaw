import { X509Certificate } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import { parseReplyDirectives } from "../auto-reply/reply/reply-directives.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { createManagedOutgoingMediaBlocks } from "./managed-image-attachments.js";
import type { OperatorScope } from "./operator-scopes.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";
import { createAuthorityGatewayTestEnv } from "./test-helpers.env.js";

// Real Gateway, identity admission, session ownership, download tickets and HTTP bytes.
// Only the assistant's already-generated file/link is a fixture; no model is invoked.
it(
  "downloads a linked ZIP for its authenticated guest without exposing another session",
  {
    timeout: 90_000,
  },
  () =>
    withOpenClawTestState(
      {
        label: "guest-linked-zip",
        env: createAuthorityGatewayTestEnv(),
      },
      async (state) => {
        const scopes: OperatorScope[] = ["operator.read", "operator.write"];
        const origin = "https://control.example.test";
        const headers = (user: string) => ({
          "x-forwarded-for": "203.0.113.81",
          "x-forwarded-proto": "https",
          "x-forwarded-user": user + "@attachment.example.test",
        });
        for (const user of ["first", "second"]) {
          setUserProfileRole(ensureProfileForEmail(user + "@attachment.example.test").id, "guest");
        }
        const cfg: OpenClawConfig = {
          agents: {
            ownership: "explicit",
            entries: { main: {} },
            defaults: { workspace: state.workspaceDir, skipBootstrap: true },
          },
          gateway: {
            auth: {
              mode: "trusted-proxy",
              trustedProxy: {
                userHeader: "x-forwarded-user",
                requiredHeaders: ["x-forwarded-proto"],
                allowLoopback: true,
                allowUsers: ["first", "second"].map((user) => user + "@attachment.example.test"),
                deviceAutoApprove: { enabled: true, scopes },
              },
            },
            trustedProxies: ["127.0.0.1"],
            controlUi: { allowedOrigins: [origin] },
            tls: {
              enabled: true,
              autoGenerate: false,
              certPath: await state.writeText("tls/cert.pem", TEST_TLS_CERT_PEM),
              keyPath: await state.writeText("tls/key.pem", TEST_TLS_KEY_PEM),
            },
            roles: {
              default: "guest",
              definitions: {
                guest: {
                  agents: ["main"],
                  sessions: { others: "none" },
                  scopes,
                  sandbox: "required",
                },
              },
            },
          },
          plugins: { enabled: false, slots: { memory: "none" } },
          cron: { enabled: false },
          update: { checkOnStart: false },
        };
        let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
        const clients: Array<Awaited<ReturnType<typeof connectGatewayClient>>> = [];
        await runQaGatewayFixture(
          async () => {
            const connection = {
              tlsFingerprint: new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256,
              clientName: GATEWAY_CLIENT_NAMES.CONTROL_UI,
              mode: GATEWAY_CLIENT_MODES.WEBCHAT,
              origin,
              scopes,
            };
            gateway = await startGatewayWithClient({
              ...connection,
              cfg,
              configPath: state.configPath,
              auth: cfg.gateway?.auth,
              secure: true,
              edgeAuthHeaders: headers("first"),
            });
            clients.push(gateway.client);
            await gateway.server.startupSettled;
            const second = await connectGatewayClient({
              ...connection,
              url: "wss://127.0.0.1:" + gateway.port,
              edgeAuthHeaders: headers("second"),
              deviceIdentity: loadOrCreateDeviceIdentity({
                path: state.path("second", "client", "credentials.sqlite"),
              }),
            });
            clients.push(second);
            const bytes = Buffer.from("504b0506000000000000000000000000000000000000", "hex");
            const source = path.join(state.workspaceDir, "final.zip");
            await fs.mkdir(state.workspaceDir, { recursive: true });
            await fs.writeFile(source, bytes);
            const artifacts: Array<{
              sessionKey: string;
              artifactId: string;
              runId: string;
              url: string;
            }> = [];
            for (const [index, client] of clients.entries()) {
              const sessionKey = "agent:main:dashboard:guest-zip-" + index;
              await client.request("sessions.create", { key: sessionKey, agentId: "main" });
              const entry = loadSessionEntry({ agentId: "main", sessionKey });
              expect(entry?.sandbox).toBe("required");
              expect(entry?.sessionId).toBeTruthy();
              const messageId = "linked-zip-" + index;
              const runId = "linked-zip-run-" + index;
              const parsed = parseReplyDirectives(
                "[Download ZIP](" + pathToFileURL(source).href + ")",
              );
              expect(parsed.mediaUrls).toEqual([source]);
              const blocks = await createManagedOutgoingMediaBlocks({
                sessionKey,
                messageId,
                stateDir: state.stateDir,
                localRoots: [state.workspaceDir],
                items: parsed.mediaUrls!.map((url) => ({ url, trustedLocal: true })),
              });
              const attachment = blocks.find((block) => block.type === "attachment")?.attachment;
              expect(attachment).toMatchObject({
                mimeType: "application/zip",
                sizeBytes: bytes.length,
              });
              const item = attachment as { artifactId: string; url: string };
              await replaceTranscriptEvents(
                { agentId: "main", sessionKey, sessionId: entry!.sessionId },
                [
                  { type: "session", version: 3, id: entry!.sessionId },
                  {
                    type: "message",
                    id: messageId,
                    message: {
                      role: "assistant",
                      content: blocks,
                      __openclaw: { id: messageId, runId },
                    },
                  },
                ],
              );
              artifacts.push({ sessionKey, artifactId: item.artifactId, runId, url: item.url });
            }
            await fs.unlink(source);
            const own = artifacts[0]!;
            const foreign = artifacts[1]!;
            const ticketed = await gateway.client.request<{ url: string }>("artifacts.download", {
              sessionKey: own.sessionKey,
              artifactId: own.artifactId,
              runId: own.runId,
              messageRole: "assistant",
            });
            // Ticket URLs are bearer capabilities; do not print them in failure diagnostics.
            const { request } = await import("node:https");
            const fetchBytes = (url: string) =>
              new Promise<{ status: number; type?: string; bytes: Buffer }>((resolve, reject) => {
                request(url, { rejectUnauthorized: false }, (response) => {
                  const chunks: Buffer[] = [];
                  response.on("data", (chunk: Buffer) => chunks.push(chunk));
                  response.on("end", () =>
                    resolve({
                      status: response.statusCode ?? 0,
                      type: response.headers["content-type"],
                      bytes: Buffer.concat(chunks),
                    }),
                  );
                  response.on("error", reject);
                })
                  .on("error", reject)
                  .end();
              });
            const url = new URL(ticketed.url, "https://127.0.0.1:" + gateway.port);
            const downloaded = await fetchBytes(url.href);
            expect(downloaded.status).toBe(200);
            expect(downloaded.type).toBe("application/zip");
            expect(downloaded.bytes).toEqual(bytes);
            expect((await fetchBytes(new URL(own.url, url).href)).status).toBe(401);
            await expect(
              gateway.client.request("artifacts.download", {
                sessionKey: foreign.sessionKey,
                artifactId: foreign.artifactId,
                runId: foreign.runId,
                messageRole: "assistant",
              }),
            ).rejects.toThrow();
            const wrongScope = new URL(foreign.url, url);
            wrongScope.search = url.search;
            expect((await fetchBytes(wrongScope.href)).status).toBe(404);
          },
          async () => {
            await Promise.all(clients.map(disconnectGatewayClient));
          },
          () => gateway?.server.close({ reason: "guest linked ZIP proof complete" }),
        );
      },
    ),
);
