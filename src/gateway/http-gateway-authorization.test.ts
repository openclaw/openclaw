import { createServer } from "node:http";
import { expect, it } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveGatewayAuth } from "./auth.js";
import {
  authorizeControlUiReadRequestOrReply,
  authorizeGatewayHttpRequestOrReply,
} from "./http-auth-utils.js";

it.each(["token", "password", "none"] as const)(
  "keeps independent proxy and %s credentials at HTTP admission",
  async (mode) => {
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async (state) => {
        const secret =
          mode === "password"
            ? "synthetic password, with spaces"
            : "synthetic-http-transport-credential";
        const cfg: OpenClawConfig = {
          gateway: { auth: { mode, ...(mode === "none" ? {} : { [mode]: secret }) } },
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        const auth = resolveGatewayAuth({ authConfig: cfg.gateway?.auth });
        const server = createServer((req, res) => {
          const params = { req, res, auth, cfg, getRuntimeConfig: () => cfg };
          const authorization =
            req.url === "/read"
              ? authorizeControlUiReadRequestOrReply(params)
              : authorizeGatewayHttpRequestOrReply(params, true);
          void authorization
            .then((accepted) => {
              if (accepted) {
                res.writeHead(200);
                res.end("admitted");
              }
            })
            .catch((error: unknown) => res.destroy(error instanceof Error ? error : undefined));
        });
        const origin = await listenLoopback(server);
        try {
          for (const path of ["/read", "/write"]) {
            const request = (headers: Record<string, string>) => fetch(origin + path, { headers });
            const ordinary = await request({ Authorization: `Bearer ${secret}` });
            expect(ordinary.status).toBe(200);
            expect(ordinary.headers.get("x-openclaw-gateway-authorization-accepted")).toBeNull();
            expect(ordinary.headers.get("x-openclaw-gateway-authorization-rejected")).toBeNull();
            const dual = await request({
              Authorization: "Basic cHJveHk6cGFzcw==",
              "X-OpenClaw-Gateway-Authorization": `Bearer ${secret}`,
            });
            expect(dual.status).toBe(200);
            expect(dual.headers.get("x-openclaw-gateway-authorization-rejected")).toBeNull();
            expect(dual.headers.get("x-openclaw-gateway-authorization-accepted")).toBe(
              mode === "none" ? null : "v1",
            );
            expect(
              (
                await request({
                  Authorization: `Bearer ${secret}`,
                  "X-OpenClaw-Gateway-Authorization": `Bearer ${secret}`,
                })
              ).status,
            ).toBe(200);
            for (const dedicated of ["Basic other", ""]) {
              expect(
                (
                  await request({
                    Authorization: `Bearer ${secret}`,
                    "X-OpenClaw-Gateway-Authorization": dedicated,
                  })
                ).status,
              ).toBe(400);
            }
            const conflict = await request({
              Authorization: "Bearer different",
              "X-OpenClaw-Gateway-Authorization": `Bearer ${secret}`,
            });
            expect(conflict.status).toBe(400);
            expect((await conflict.json()).error.type).toBe("gateway_http_authorization_conflict");
            if (mode !== "none") {
              const wrong = await request({
                Authorization: "Basic cHJveHk6cGFzcw==",
                "X-OpenClaw-Gateway-Authorization": "Bearer wrong",
              });
              expect(wrong.status).toBe(401);
              expect(wrong.headers.get("x-openclaw-gateway-authorization-accepted")).toBeNull();
              expect(wrong.headers.get("x-openclaw-gateway-authorization-rejected")).toBe("v1");
            }
          }
        } finally {
          await closeHttpServer(server);
        }
      },
    );
  },
);
