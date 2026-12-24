import { describe, expect, it, vi } from "vitest";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import type { GatewayRequestHandlerOptions } from "../server-methods/types.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { readStoredClaw } from "./claw-store.js";
import { linkedClaw, serviceFor } from "./openclaw-id.test-support.js";
import { createOpenClawIdService } from "./service.js";

const issuer = vi.hoisted(() => ({ nonce: "", invalidNonce: false }));
vi.mock("./account-sign-in.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./account-sign-in.js")>();
  return {
    ...actual,
    createOpenClawIdSignIn: () =>
      actual.createOpenClawIdSignIn({
        fetchImpl: async (input) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/.well-known/openid-configuration")) {
            return Response.json({
              issuer: "https://issuer.example.test",
              authorization_endpoint: "https://issuer.example.test/authorize",
              token_endpoint: "https://issuer.example.test/token",
            });
          }
          const claims = {
            iss: "https://issuer.example.test",
            aud: "control-ui",
            sub: "acct-owner",
            nonce: issuer.invalidNonce ? "wrong" : issuer.nonce,
            exp: Math.floor(Date.now() / 1000) + 3600,
            email: "verified@example.test",
            name: "Verified owner",
          };
          return Response.json({
            id_token: `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`,
          });
        },
      }),
  };
});

const { openclawIdHandlers } = await import("../server-methods/openclaw-id.js");

describe("verified account profile RPC boundary", () => {
  it.each([
    [false, "none"],
    [true, "none"],
    [false, "fails"],
    [false, "ready"],
  ])(
    "records only a verified profile, and none while setup is ready (invalid nonce=%s, setup=%s)",
    async (invalidNonce, setup) => {
      issuer.invalidNonce = invalidNonce;
      const claw = await linkedClaw();
      await claw.authority.recordDiscovery({ owner_account_id: "acct-owner" });
      const { service } = serviceFor(claw.authority);
      const localSetup = vi.spyOn(service, "localSetup").mockResolvedValue(null);
      if (setup === "fails") {
        localSetup.mockRejectedValue(new Error("endpoint key is damaged"));
      } else if (setup === "ready") {
        localSetup.mockResolvedValue({ signedIn: vi.fn(), run: vi.fn() });
      }
      const call = async (params: Record<string, unknown>) => {
        const respond = vi.fn();
        await openclawIdHandlers["openclawId.authority"]!({
          params,
          client: { internal: { isLocalClient: true } },
          context: {
            openclawIdService: service,
            logGateway: { warn: vi.fn() },
            getRuntimeConfig: () => ({
              gateway: {
                openclawId: {
                  enabled: true,
                  issuerUrl: "https://issuer.example.test",
                  clientId: "control-ui",
                },
              },
            }),
          },
          respond,
        } as unknown as GatewayRequestHandlerOptions);
        return respond;
      };
      try {
        const begin = await call({
          action: "account_begin",
          redirectUri: "http://127.0.0.1:18789/openclaw-id/callback",
        });
        const pending = begin.mock.calls[0]![1] as { authorizationUrl: string; state: string };
        issuer.nonce = new URL(pending.authorizationUrl).searchParams.get("nonce")!;
        const complete = await call({
          action: "account_complete",
          state: pending.state,
          code: "issuer-code",
          account: { sub: "acct-owner", email: "forged@example.test", name: "Forged" },
          accountEmail: "forged@example.test",
          accountName: "Forged",
          idToken: "browser-assertion",
        });
        expect(complete.mock.calls[0]![0]).toBe(!invalidNonce);
        expect((await claw.store.read())?.owner_profile).toEqual(
          invalidNonce || setup === "ready"
            ? undefined
            : {
                sub: "acct-owner",
                email: "verified@example.test",
                name: "Verified owner",
              },
        );
      } finally {
        await service.stop();
      }
    },
  );
});

it.each([undefined, false])(
  "rejects every authority action before touching its service while disabled: %s",
  async (enabled) => {
    const service = {
      publish: vi.fn(),
      submitStatement: vi.fn(),
      registerInvite: vi.fn(),
    };
    for (const action of ["publish", "submit", "register_invite", "account_begin", "device_mail"]) {
      const respond = vi.fn();
      await openclawIdHandlers["openclawId.authority"]!({
        params: { action },
        context: {
          openclawIdService: service,
          getRuntimeConfig: () => ({ gateway: { openclawId: { enabled } } }),
        },
        respond,
      } as unknown as GatewayRequestHandlerOptions);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ code: "UNAVAILABLE" }),
      );
    }
    for (const call of Object.values(service)) {
      expect(call).not.toHaveBeenCalled();
    }
  },
);

const setupTest = stateTest("id-local-sign-in");
setupTest(
  "binds v2 setup to the local connection that completed issuer sign-in",
  async ({ state }) => {
    issuer.invalidNonce = false;
    const settings = {
      enabled: true,
      protocol: "v2" as const,
      issuerUrl: "https://issuer.example.test",
      clientId: "control-ui",
      discoveryUrl: "https://discovery.example.test",
      loaderDomain: "example.test",
      relayUrl: "https://relay.example.test",
    };
    const service = createOpenClawIdService({
      getConfig: () => settings,
      getStateDir: () => state.stateDir,
      getGatewayServer: () => undefined,
      log: { warn: vi.fn(), info: vi.fn() },
    });
    const context = createContext([], () => ({
      gateway: { openclawId: { ...settings, protocol: "v1" } },
    }));
    const local = new AbortController();
    const call = async (
      params: Record<string, unknown>,
      connectionSignal = local.signal,
      tunnel = false,
    ) => {
      const respond = vi.fn();
      const method = "openclawId.authority";
      await openclawIdHandlers[method]!({
        req: { id: "local", type: "req", method, params },
        params,
        client: {
          connect: gatewayConnect(["operator.admin"]),
          connectionSignal,
          internal: {
            isLocalClient: true,
            ...(tunnel ? { openclawIdPeerKey: `iroh:${"a".repeat(64)}` } : {}),
          },
        },
        context: { ...context, openclawIdService: service },
        isWebchatConnect: () => false,
        respond,
      });
      return respond.mock.calls[0]!;
    };
    try {
      const start = { action: "setup_key", hostname: "studio-abcde.example.test" };
      expect((await call(start))[0]).toBe(false);
      const [, pending] = await call({
        action: "account_begin",
        redirectUri: "http://127.0.0.1:18789/openclaw-id/callback",
      });
      issuer.nonce = new URL(pending.authorizationUrl).searchParams.get("nonce")!;
      expect(
        (
          await call({
            action: "account_complete",
            state: pending.state,
            code: "issuer-code",
            account: { sub: "forged" },
          })
        )[0],
      ).toBe(true);
      expect(await readStoredClaw()).toBeUndefined();
      expect((await call(start, new AbortController().signal))[0]).toBe(false);
      expect((await call(start, local.signal, true))[0]).toBe(false);
      expect(await call(start)).toMatchObject([
        true,
        { accountId: "acct-owner", hostname: start.hostname },
      ]);
      const cancel = { action: "setup_cancel" };
      expect((await call(cancel, new AbortController().signal))[0]).toBe(false);
      expect(await call(cancel)).toEqual([true, { cancelled: true }]);
      expect((await call(cancel))[0]).toBe(false);
      local.abort();
      expect((await call(start))[0]).toBe(false);
    } finally {
      await service.stop();
    }
  },
);
