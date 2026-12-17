import fs from "node:fs/promises";
import { IncomingMessage, request } from "node:http";
import { Socket } from "node:net";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTestPluginApi } from "../plugin-sdk/plugin-test-api.js";
import type { OpenClawPluginDefinition } from "../plugins/types.js";
import {
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveGatewayAuth } from "./auth.js";
import { loadGatewayConfigRevisionProjector } from "./config-revision-token.js";
import { checkGatewayHttpRequestAuth } from "./http-auth-utils.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { createGatewayHttpServer } from "./server-http.js";
import { createRequestGatewayMethodRegistry } from "./server-methods.js";
import { createGatewayTestRegistry } from "./server/__tests__/test-utils.js";
import {
  createGatewayPluginRequestHandler,
  shouldEnforceGatewayAuthForPluginPath,
} from "./server/plugins-http.js";

const { default: adminHttpRpc } = await loadBundledPluginFacade<{
  default: OpenClawPluginDefinition;
}>({ pluginId: "admin-http-rpc", artifactBasename: "index.js" });

it("preserves an admitted proxy request and rejects fresh requests after trust removal", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const email = "issuance-proxy@example.test";
    const person = await ensureCanonicalUserProfileForEmail(email);
    await setCanonicalUserProfileRole(person.id, "admin");
    let current: OpenClawConfig = {
      gateway: {
        trustedProxies: ["127.0.0.1"],
        allowRealIpFallback: true,
        auth: {
          mode: "trusted-proxy",
          trustedProxy: { userHeader: "x-synthetic-user", allowLoopback: true },
        },
      },
    };
    setRuntimeConfigSnapshot(current);
    const req = new IncomingMessage(new Socket());
    Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1" });
    req.headers = {
      "x-synthetic-user": email,
      "x-forwarded-for": "198.51.100.9",
      "x-forwarded-proto": "https",
    };
    const params = () => ({
      req,
      cfg: current,
      auth: resolveGatewayAuth({ authConfig: current.gateway?.auth }),
      getRuntimeConfig: () => current,
      getResolvedAuth: () => resolveGatewayAuth({ authConfig: current.gateway?.auth }),
      trustedProxies: current.gateway?.trustedProxies,
      allowRealIpFallback: current.gateway?.allowRealIpFallback,
    });
    const admitted = await checkGatewayHttpRequestAuth(params(), true);
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) {
      throw new Error("Synthetic proxy request was not admitted");
    }
    current = { gateway: { ...current.gateway, trustedProxies: [], allowRealIpFallback: false } };
    setRuntimeConfigSnapshot(current);
    expect(admitted.requestAuth.hasCurrentClientAuthority?.()).toBe(true);
    expect((await checkGatewayHttpRequestAuth(params(), true)).ok).toBe(false);
  });
});

it.each(["token", "password"] as const)(
  "preserves admitted credential writes and ticket issuance after %s rotation",
  async (mode) => {
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async (state) => {
        const credential = (name: string) => `synthetic-${mode}-${name}-209767`;
        const config = (name: string): OpenClawConfig => ({
          agents: { entries: { main: {} } },
          plugins: { enabled: false },
          gateway: { reload: { mode: "off" }, auth: { mode, [mode]: credential(name) } },
        });
        let current = config("A");
        await state.writeConfig(current);
        setRuntimeConfigSnapshot(current);
        const auth = () => resolveGatewayAuth({ authConfig: current.gateway?.auth });
        const methods = createRequestGatewayMethodRegistry();
        const context = createDirectChatContext({
          getRuntimeConfig: () => current,
          getCommittedRuntimeConfig: () => current,
          getGatewayMethodRegistry: () => methods,
          configRevisionProjector: await loadGatewayConfigRevisionProjector(),
          enforceSharedGatewayAuthGenerationForConfigWrite: (next) => {
            current = next;
            setRuntimeConfigSnapshot(current);
          },
        });
        const entered = new Map<string, ReturnType<typeof createDeferred<void>>>();
        const routes: Array<
          Parameters<ReturnType<typeof createTestPluginApi>["registerHttpRoute"]>[0]
        > = [];
        adminHttpRpc.register?.(
          createTestPluginApi({ registerHttpRoute: (route) => routes.push(route) }),
        );
        const adminRoute = expectDefined(
          routes.find((route) => route.path === "/api/v1/admin/rpc"),
          "registered Admin HTTP RPC route",
        );
        const registry = createGatewayTestRegistry({
          httpRoutes: [
            {
              ...adminRoute,
              pluginId: "admin-http-rpc",
              source: "credential-issuance-test",
              path: "/admin-rpc",
              match: "exact",
              auth: "gateway",
              gatewayRuntimeScopeSurface: "trusted-operator",
              gatewayMethodDispatchAllowed: true,
              handler: (req, res) => {
                entered.get(String(req.headers["x-test-request"]))?.resolve();
                return adminRoute.handler(req, res);
              },
            },
          ],
        });
        const server = createGatewayHttpServer({
          clients: new Set(),
          controlUiEnabled: true,
          controlUiBasePath: "",
          handleHooksRequest: async () => false,
          resolvedAuth: auth(),
          getResolvedAuth: auth,
          getRuntimeConfig: () => current,
          getGatewayRequestContext: () => context,
          httpRequestLifetime: context,
          handlePluginRequest: createGatewayPluginRequestHandler({
            registry,
            log: createSubsystemLogger("test/credential-issuance"),
            getGatewayRequestContext: () => context,
          }),
          shouldEnforcePluginGatewayAuth: (pathContext) =>
            shouldEnforceGatewayAuthForPluginPath(registry, pathContext),
        });
        const url = await listenLoopback(server);
        const rpc = async (secret: string, method: string, params?: unknown) => {
          const response = await fetch(`${url}/admin-rpc`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${credential(secret)}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ method, params }),
          });
          return {
            status: response.status,
            body: (await response.json()) as {
              ok: boolean;
              payload?: { hash: string; config: OpenClawConfig };
              error?: unknown;
            },
          };
        };
        const held = async (name: string) => {
          const admitted = createDeferred();
          entered.set(name, admitted);
          const response = createDeferred<{
            status: number;
            body: { ok: boolean; payload?: { hash: string } };
          }>();
          void response.promise.catch(() => undefined);
          const req = request(
            `${url}/admin-rpc`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${credential("A")}`,
                "content-type": "application/json",
                "x-test-request": name,
              },
            },
            (res) => {
              let body = "";
              res.setEncoding("utf8");
              res.on("data", (chunk) => {
                body += chunk;
              });
              res.on("end", () =>
                response.resolve({ status: res.statusCode!, body: JSON.parse(body) }),
              );
              res.on("error", response.reject);
            },
          );
          req.on("error", response.reject);
          req.write("{");
          await awaitGateBeforeSettlement(
            admitted.promise,
            response.promise,
            "Admin HTTP request settled before body admission",
          );
          return {
            finish: (method: string, params?: unknown) => {
              req.end(JSON.stringify({ method, params }).slice(1));
              return response.promise;
            },
            close: () => req.destroy(),
          };
        };
        let heldRead: Awaited<ReturnType<typeof held>> | undefined;
        let heldWrite: Awaited<ReturnType<typeof held>> | undefined;
        let heldPolicy: Awaited<ReturnType<typeof held>> | undefined;
        const mediaGate = createDeferred();
        try {
          const original = await rpc("A", "config.get");
          expect(original.body.ok).toBe(true);
          const media = path.join(state.stateDir, "media", "issuance.txt");
          await fs.mkdir(path.dirname(media), { recursive: true });
          await fs.writeFile(media, "issuance marker");
          const mediaUrl = (args: Record<string, string>) =>
            `${url}/__openclaw__/assistant-media?${new URLSearchParams({ source: media, ...args })}`;
          const before = await fetch(mediaUrl({ meta: "1" }), {
            headers: { Authorization: `Bearer ${credential("A")}` },
          });
          const ticket = ((await before.json()) as { mediaTicket: string }).mediaTicket;
          expect(ticket).toMatch(/^v1\./);
          heldRead = await held("read");
          heldWrite = await held("write");
          heldPolicy = await held("policy");
          const opened = createDeferred();
          const open = fs.open;
          let heldOpen = false;
          using openSpy = vi.spyOn(fs, "open").mockImplementation(async (name, flags, perms) => {
            const file = await open(name, flags, perms);
            if (name === media && !heldOpen) {
              heldOpen = true;
              opened.resolve();
              await mediaGate.promise;
            }
            return file;
          });
          const pendingMedia = fetch(mediaUrl({ meta: "1" }), {
            headers: { Authorization: `Bearer ${credential("A")}` },
          });
          await awaitGateBeforeSettlement(
            opened.promise,
            pendingMedia,
            "Media response settled before file open",
          );
          expect(openSpy).toHaveBeenCalled();
          const rotate = await rpc("A", "config.set", {
            baseHash: original.body.payload!.hash,
            raw: JSON.stringify(config("B")),
          });
          expect(rotate.body.ok, JSON.stringify(rotate.body.error)).toBe(true);
          expect((await rpc("A", "config.get")).status).toBe(401);
          mediaGate.resolve();
          const late = await pendingMedia;
          const lateTicket = ((await late.json()) as { mediaTicket: string }).mediaTicket;
          expect(lateTicket).toMatch(/^v1\./);
          expect(await (await fetch(mediaUrl({ mediaTicket: lateTicket }))).text()).toBe(
            "issuance marker",
          );
          expect(await (await fetch(mediaUrl({ mediaTicket: ticket }))).text()).toBe(
            "issuance marker",
          );
          const admittedRead = await heldRead.finish("config.get");
          expect(admittedRead.body.ok).toBe(true);
          const replacement = await heldWrite.finish("config.set", {
            baseHash: admittedRead.body.payload!.hash,
            raw: JSON.stringify(config("C")),
          });
          expect(replacement.body.ok).toBe(true);
          expect((await rpc("B", "config.get")).status).toBe(401);
          const freshC = await rpc("C", "config.get");
          expect(freshC.body.ok).toBe(true);
          const policyOnly = config("C");
          policyOnly.gateway!.auth!.trustedProxy = { userHeader: "x-synthetic-user" };
          const policyResult = await heldPolicy.finish("config.set", {
            baseHash: freshC.body.payload!.hash,
            raw: JSON.stringify(policyOnly),
          });
          expect(policyResult.body.ok).toBe(true);
          expect(
            (
              await rpc("C", "config.set", {
                baseHash: original.body.payload!.hash,
                raw: JSON.stringify(config("C")),
              })
            ).body.ok,
          ).toBe(false);
          const fresh = await rpc("C", "config.get");
          expect(
            (
              await rpc("C", "config.set", {
                baseHash: fresh.body.payload!.hash,
                raw: JSON.stringify(config("C")),
              })
            ).body.ok,
          ).toBe(true);
          expect((await rpc("C", "config.get")).body.ok).toBe(true);
        } finally {
          mediaGate.resolve();
          heldRead?.close();
          heldWrite?.close();
          heldPolicy?.close();
          await closeHttpServer(server);
        }
      },
    );
  },
  60_000,
);

import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { ensureDeviceToken, revokeDeviceToken } from "../infra/device-pairing-tokens.js";
import { requestDevicePairing } from "../infra/device-pairing.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";
it.each(["operator.admin", "operator.read"])(
  "preserves admitted paired %s media issuance and refuses fresh revoked requests",
  async (scope) => {
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async (state) => {
        const current: OpenClawConfig = {
          agents: { entries: { main: {} } },
          plugins: { enabled: false },
          gateway: {
            reload: { mode: "off" },
            auth: { mode: "token", token: "synthetic-shared-A" },
          },
        };
        await state.writeConfig(current);
        setRuntimeConfigSnapshot(current);
        const auth = resolveGatewayAuth({ authConfig: current.gateway?.auth });
        const identity = { deviceId: "paired-issuance-browser", role: "operator", scopes: [scope] };
        const requested = await requestDevicePairing({
          ...identity,
          publicKey: "fixture-key",
          clientId: "openclaw-control-ui",
          clientMode: "webchat",
        });
        await approveDevicePairing(requested.request.requestId, { callerScopes: [scope] });
        const credential = (await ensureDeviceToken({
          ...identity,
          issuer: {
            kind: "shared-gateway-auth",
            generation: resolveSharedGatewaySessionGeneration(auth, [])!,
          },
        }))!.token;
        const context = createDirectChatContext({
          getRuntimeConfig: () => current,
          getCommittedRuntimeConfig: () => current,
          getGatewayMethodRegistry: () => createRequestGatewayMethodRegistry(),
        });
        const server = createGatewayHttpServer({
          clients: new Set(),
          controlUiEnabled: true,
          controlUiBasePath: "",
          handleHooksRequest: async () => false,
          resolvedAuth: auth,
          getResolvedAuth: () => auth,
          getRuntimeConfig: () => current,
          getGatewayRequestContext: () => context,
          httpRequestLifetime: context,
        });
        const url = await listenLoopback(server);
        const file = path.join(state.stateDir, "media", "paired-issuance.txt");
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, "paired ticket marker");
        const media = (args: Record<string, string>) =>
          `${url}/__openclaw__/assistant-media?${new URLSearchParams({ source: file, ...args })}`;
        const headers = { Authorization: `Bearer ${credential}` };
        const gate = createDeferred();
        try {
          const initial = await fetch(media({ meta: "1" }), { headers });
          const ticket = ((await initial.json()) as { mediaTicket: string }).mediaTicket;
          expect(ticket).toMatch(/^v1\./);
          expect(await (await fetch(media({ mediaTicket: ticket }))).text()).toBe(
            "paired ticket marker",
          );
          const opened = createDeferred();
          const open = fs.open;
          let held = false;
          using openSpy = vi.spyOn(fs, "open");
          openSpy.mockImplementation(async (name, flags, perms) => {
            const handle = await open(name, flags, perms);
            if (name === file && !held) {
              held = true;
              opened.resolve();
              await gate.promise;
            }
            return handle;
          });
          const pending = fetch(media({ meta: "1" }), { headers });
          await awaitGateBeforeSettlement(
            opened.promise,
            pending,
            "media settled before source gate",
          );
          await revokeDeviceToken({ deviceId: identity.deviceId, role: "operator" });
          gate.resolve();
          const lateTicket = ((await (await pending).json()) as { mediaTicket: string })
            .mediaTicket;
          expect(lateTicket).toMatch(/^v1\./);
          expect((await fetch(media({ mediaTicket: lateTicket }))).status).toBe(404);
          expect((await fetch(media({ meta: "1" }), { headers })).status).toBe(401);
          expect((await fetch(media({ mediaTicket: ticket }))).status).toBe(404);
        } finally {
          gate.resolve();
          await closeHttpServer(server);
        }
      },
    );
  },
);
