import { X509Certificate, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { Agent, fetch } from "undici";
import { expect, test } from "vitest";
import { acquireGatewayTestClient } from "../../test/helpers/gateway-client.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { captureRuntimeConfigAsyncReader } from "../config/io.js";
import { readSessionSubmittedInput } from "../config/sessions/session-accessor.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.sqlite-entry.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { readPersistedMediaFacts } from "../media/media-facts.js";
import { resolveMediaReferenceLocalPath } from "../media/media-reference.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import type { GatewayClient } from "./client.js";
import { startGatewayServer } from "./server.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";
import { startClaimedGateway } from "./test-helpers.listener.js";

test("posts one caption with the original large video after a retried upload", async () => {
  await withOpenClawTestState(
    {
      label: "chat-video-upload",
      env: { ...KERNEL_TEST_ENV, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
    },
    async (state) => {
      const claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
      const token = "synthetic-video-test",
        sessionKey = "agent:main:video-upload",
        sessionId = "video-upload";
      const certPath = state.statePath("tls", "cert.pem"),
        keyPath = state.statePath("tls", "key.pem");
      let server: Awaited<ReturnType<typeof startGatewayServer>> | undefined;
      let client: GatewayClient | undefined, dispatcher: Agent | undefined;
      await runQaGatewayFixture(
        async () => {
          await state.writeConfig({
            agents: { defaults: { workspace: state.workspaceDir } },
            gateway: {
              auth: { mode: "token", token },
              controlUi: { enabled: false, basePath: "/gateway" },
              tls: { enabled: true, certPath, keyPath },
            },
          });
          await captureRuntimeConfigAsyncReader()();
          await replaceSessionEntry(
            { agentId: "main", sessionKey, env: state.env },
            { sessionId, updatedAt: Date.now() },
          );
          server = await startClaimedGateway(claim, () =>
            startGatewayServer(claim.port, {
              bind: "loopback",
              auth: { mode: "token", token },
              controlUiEnabled: false,
              sidecarStartup: "defer",
            }),
          );
          const cert = await readFile(certPath, "utf8");
          dispatcher = new Agent({ connect: { ca: cert, servername: "openclaw-gateway" } });
          const sender = (client = await acquireGatewayTestClient(
            {
              url: "wss://127.0.0.1:" + claim.port,
              token,
              tlsFingerprint: new X509Certificate(cert).fingerprint256,
              clientName: "test",
              mode: "test",
              scopes: ["operator.admin"],
              deviceIdentity: loadOrCreateDeviceIdentity({
                path: state.statePath("test-device", "client", "credentials.sqlite"),
              }),
            },
            {
              timeoutMs: 10000,
              timeoutMessage: "Gateway connect timed out",
              closeMessage: "Gateway closed",
            },
          ));
          const clip = await readFile("ui/src/e2e/fixtures/video-poster.mp4");
          // A valid MP4 free-space box keeps a real playable clip above the legacy frame budget.
          const padding = Buffer.alloc(26_000_000 - clip.length);
          padding.writeUInt32BE(padding.length);
          padding.write("free", 4);
          const bytes = Buffer.concat([clip, padding]);
          const target = { sessionKey, idempotencyKey: "phone-video-retry" };
          const reserve = () =>
            sender.request<{ id: string; ticket?: string }>("chat.videoUpload", {
              ...target,
              size: bytes.length,
              index: 0,
            });
          const upload = (ticket: string, body: Buffer) =>
            fetch("https://127.0.0.1:" + claim.port + "/gateway/api/chat/video-upload", {
              method: "PUT",
              headers: {
                Authorization: "Basic cHJveHk6cGFzcw==",
                "X-OpenClaw-Gateway-Authorization": "Bearer " + ticket,
              },
              body,
              dispatcher,
            });
          const initial = await reserve();
          expect((await upload(token, bytes)).status).toBe(404);
          // Drop a real TLS connection after writing only the first part of the declared file.
          await new Promise<void>((resolve, reject) => {
            const req = httpsRequest({
              host: "127.0.0.1",
              port: claim.port,
              servername: "openclaw-gateway",
              ca: cert,
              method: "PUT",
              path: "/gateway/api/chat/video-upload",
              headers: {
                authorization: "Bearer " + initial.ticket,
                "content-length": bytes.length,
              },
            });
            req.on("error", (error) => {
              if (req.destroyed) {
                resolve();
              } else {
                reject(error);
              }
            });
            req.on("close", resolve);
            req.write(clip, () => req.destroy());
          });
          const send = (id: string) =>
            sender.request("chat.send", {
              ...target,
              message: "Check my clip",
              attachments: [
                { type: "file", mimeType: "video/mp4", fileName: "clip.mp4", videoUploadId: id },
              ],
            });
          await expect(send(initial.id)).rejects.toThrow();
          // A network error may arrive before the server has noticed the interrupted body.
          const retry = await expect
            .poll(async () => {
              try {
                return await reserve();
              } catch {
                return undefined;
              }
            })
            .toBeDefined()
            .then(reserve);
          expect((await upload(retry.ticket!, bytes)).status).toBe(204);
          expect(await reserve()).toEqual({ id: retry.id });
          await expect(
            sender.request("chat.send", {
              ...target,
              idempotencyKey: "different-message",
              message: "Do not post",
              attachments: [{ videoUploadId: retry.id }],
            }),
          ).rejects.toThrow(/no longer available/);
          await send(retry.id);
          await send(retry.id);
          await expect
            .poll(async () => {
              const history = await sender.request<{
                messages: Array<{ role: string; content: unknown; media?: unknown }>;
              }>("chat.history", { sessionKey });
              return history.messages.filter(
                (row) => row.role === "user" && JSON.stringify(row).includes("Check my clip"),
              ).length;
            })
            .toBe(1);
          const accepted = await readSessionSubmittedInput(
            { agentId: "main", sessionKey, sessionId },
            target.idempotencyKey + ":user",
          );
          expect(accepted).toBeDefined();
          const media = readPersistedMediaFacts(accepted!);
          expect(media).toMatchObject([
            { fileName: "clip.mp4", contentType: "video/mp4", sizeBytes: bytes.length },
          ]);
          const original = await readFile(await resolveMediaReferenceLocalPath(media![0]!.url!));
          const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");
          expect(digest(original)).toBe(digest(bytes));
        },
        async () => client?.stopAndWait(),
        async () => dispatcher?.close(),
        async () => server?.close({ reason: "video upload proof" }),
        () => claim.release(),
      );
    },
  );
}, 60000);
