import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, test, vi } from "vitest";
import type { WebSocket } from "ws";
import type { HelloOk } from "../../packages/gateway-protocol/src/schema/frames.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { getRuntimeConfig } from "../config/config.js";
import type { GatewayAuthConfig } from "../config/types.gateway.js";
import { resolveScheduledRequester } from "../cron/execution-context.js";
import { loadCronJobsStore, resolveCronJobsStorePathAsync } from "../cron/store.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { gitHubPublicApi } from "./github-public-api.js";
import { admitScheduledRequesterGrant } from "./operator-admission.js";
import type { OperatorScope } from "./operator-scopes.js";
import {
  BROWSER_ORIGIN,
  browserProxyAuth,
  configureBrowserAuth,
  CONTROL_UI_CLIENT,
  connectReq,
  installGatewayTestHooks,
  openTailscaleWs,
  openWs,
  rpcReq,
  testTailscaleWhois,
  TRUSTED_BROWSER_HEADERS,
  withGatewayServer,
} from "./server.auth.test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ADMIN: OperatorScope[] = ["operator.admin"];
const READ: OperatorScope[] = ["operator.read"];
const CLI_CLIENT = {
  id: GATEWAY_CLIENT_NAMES.CLI,
  version: "1.0.0",
  platform: "test",
  mode: GATEWAY_CLIENT_MODES.CLI,
};
const OTHERS_ENTRY = { "someone-else@example.test": READ };
const DELEGATED_USER = `oce:v1:${"a".repeat(64)}`;

type SignIn = {
  name: string;
  via: "proxy" | "tailscale" | "direct" | "delegated";
  user?: string;
  auth?: Partial<GatewayAuthConfig>;
  entry?: Record<string, OperatorScope[]>;
  client?: typeof CLI_CLIENT;
  device?: OperatorScope[] | "auto" | "none";
  secret?: { token?: string; password?: string };
};

const SIGN_INS: SignIn[] = [
  { name: "trusted proxy, approved browser", via: "proxy", device: ADMIN },
  {
    name: "trusted proxy, auto-approved browser",
    via: "proxy",
    device: "auto",
    auth: {
      trustedProxy: {
        ...browserProxyAuth().trustedProxy!,
        deviceAutoApprove: { enabled: true, scopes: ADMIN },
      },
    },
  },
  {
    name: "trusted proxy, browser without a device",
    via: "proxy",
    device: "none",
    entry: { "person@example.test": ADMIN },
  },
  {
    name: "trusted proxy, plain username",
    via: "proxy",
    user: "OctoDev",
    device: READ,
    entry: { OctoDev: ADMIN },
  },
  {
    name: "trusted proxy, command line",
    via: "proxy",
    client: CLI_CLIENT,
    device: ADMIN,
  },
  {
    name: "trusted proxy, command line limited to its device",
    via: "proxy",
    client: CLI_CLIENT,
    device: ADMIN,
    auth: {
      trustedProxy: { ...browserProxyAuth().trustedProxy!, narrowToDeviceGrant: true },
    },
  },
  { name: "Tailscale, approved browser", via: "tailscale", device: ADMIN },
  {
    name: "Tailscale, provider login",
    via: "tailscale",
    user: "peter@passkey",
    device: READ,
    entry: { "peter@passkey": ADMIN },
  },
  {
    name: "Tailscale, GitHub login",
    via: "tailscale",
    user: "octo@github",
    device: READ,
    entry: { "octo@github": ADMIN },
  },
  {
    name: "Tailscale, command line",
    via: "tailscale",
    client: CLI_CLIENT,
    device: ADMIN,
  },
  {
    name: "shared token, approved browser",
    via: "direct",
    auth: { mode: "token", token: "secret" },
    secret: { token: "secret" },
    device: ADMIN,
  },
  {
    name: "shared password, approved browser",
    via: "direct",
    auth: { mode: "password", password: "secret" },
    secret: { password: "secret" },
    device: ADMIN,
  },
  {
    name: "local command line",
    via: "direct",
    client: CLI_CLIENT,
    auth: { mode: "token", token: "secret" },
    secret: { token: "secret" },
    device: "none",
  },
  {
    name: "delegated browser",
    via: "delegated",
    user: DELEGATED_USER,
    device: "none",
  },
];

function stubGitHub() {
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", undefined);
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", path.resolve("extensions"));
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.origin === gitHubPublicApi.GITHUB_API_ORIGIN
      ? Response.json({ id: 4242, login: "octo", type: "User" })
      : await realFetch(input, init);
  });
}

const AUTOMATION = {
  name: "Garden check",
  schedule: { kind: "every", everyMs: 3_600_000 },
  sessionTarget: "isolated",
  wakeMode: "now",
  payload: { kind: "agentTurn", message: "Check the garden." },
  delivery: { mode: "none" },
};

async function saveAutomation(ws: WebSocket): Promise<string> {
  const added = await rpcReq<{ id: string }>(ws, "cron.add", AUTOMATION);
  expect(added, JSON.stringify(added.error)).toMatchObject({ ok: true });
  expect(added.payload).not.toHaveProperty("scopeLimit");
  return expectDefined(added.payload, "automation").id;
}

async function savedRequester(id: string) {
  const { jobs } = await loadCronJobsStore(await resolveCronJobsStorePathAsync());
  const requester = resolveScheduledRequester(
    expectDefined(
      jobs.find((job) => job.id === id),
      "saved automation",
    ),
  );
  if (requester.kind !== "profile") {
    throw new Error(`unexpected requester ${requester.kind}`);
  }
  return requester;
}

test.each(SIGN_INS)("runs an automation saved through $name", async (signIn) => {
  const user = signIn.user ?? "person@example.test";
  const identityScopes = signIn.entry ?? OTHERS_ENTRY;
  const credentialFile = path.join(tempDirs.make("scheduled-sign-in-"), "key");
  const key = randomBytes(32).toString("hex");
  if (user.endsWith("@github")) {
    stubGitHub();
  }
  if (signIn.via === "delegated") {
    writeFileSync(credentialFile, key, { mode: 0o600 });
    await configureBrowserAuth({
      mode: "trusted-proxy",
      identityScopes,
      trustedProxy: {
        userHeader: "x-occ-identity",
        allowLoopback: true,
        delegation: { credentialFile },
      },
    });
  } else if (signIn.via === "tailscale") {
    testTailscaleWhois.value = { login: user, name: "Person" };
    await configureBrowserAuth(
      { mode: "token", token: "secret", allowTailscale: true, identityScopes },
      { tailscale: { mode: "serve" } },
    );
  } else {
    await configureBrowserAuth({ ...browserProxyAuth({ identityScopes }), ...signIn.auth });
  }
  const identityPath = path.join(
    tempDirs.make("scheduled-device-"),
    "client",
    "credentials.sqlite",
  );
  const client = signIn.client ?? CONTROL_UI_CLIENT;
  const origin = signIn.client ? undefined : BROWSER_ORIGIN;
  const { origin: _origin, ...proxyHeaders } = TRUSTED_BROWSER_HEADERS as Record<string, string>;
  await withGatewayServer(async ({ port, server }) => {
    const open = () => {
      if (signIn.via === "tailscale") {
        return openTailscaleWs(expectDefined(server.getTailscaleIngressEndpoint(), "endpoint"), {
          ...(origin ? { origin } : {}),
          "tailscale-user-login": user,
        });
      }
      if (signIn.via === "direct") {
        return openWs(port, origin ? { origin } : undefined);
      }
      return openWs(port, {
        ...proxyHeaders,
        ...(origin ? { origin } : {}),
        ...(signIn.via === "delegated"
          ? {
              "x-occ-identity": user,
              "x-occ-browser-key": key,
              "x-openclaw-scopes": "operator.admin",
            }
          : { "x-forwarded-user": user }),
      });
    };
    const ws = await open();
    const connected = await connectReq(ws, {
      skipDefaultAuth: true,
      client,
      ...(origin ? { browserOrigin: origin } : {}),
      ...signIn.secret,
      scopes: Array.isArray(signIn.device) ? signIn.device : ADMIN,
      ...(signIn.device === "none"
        ? { device: null }
        : { prePairDevice: signIn.device !== "auto", deviceIdentityPath: identityPath }),
    });
    expect(connected.ok, JSON.stringify(connected.error)).toBe(true);
    expect((connected.payload as HelloOk).auth?.scopes).toContain("operator.admin");
    const id = await saveAutomation(ws);
    ws.close();
    const admitted = await admitScheduledRequesterGrant(
      getRuntimeConfig(),
      "main",
      await savedRequester(id),
    );
    expect(admitted?.grant.owner).toBe(true);
  });
});

test("keeps each automation at the access of the sign-in that saved it", async () => {
  await configureBrowserAuth(
    browserProxyAuth({ identityScopes: { "capped@example.test": ADMIN } }),
  );
  const { origin: _origin, ...proxyHeaders } = TRUSTED_BROWSER_HEADERS as Record<string, string>;
  await withGatewayServer(async ({ port }) => {
    const signIn = async (user: string, scopes: OperatorScope[], cap?: string) => {
      const ws = await openWs(port, {
        ...proxyHeaders,
        origin: BROWSER_ORIGIN,
        "x-forwarded-user": user,
        ...(cap ? { "x-openclaw-scopes": cap } : {}),
      });
      const connected = await connectReq(ws, {
        skipDefaultAuth: true,
        client: CONTROL_UI_CLIENT,
        browserOrigin: BROWSER_ORIGIN,
        scopes,
        prePairDevice: true,
        deviceIdentityPath: path.join(
          tempDirs.make("scheduled-device-"),
          "client",
          "credentials.sqlite",
        ),
      });
      expect(connected.ok, JSON.stringify(connected.error)).toBe(true);
      return { ws, scopes: (connected.payload as HelloOk).auth?.scopes ?? [] };
    };
    const capped = await signIn("capped@example.test", READ, "operator.read");
    const phone = await signIn("person@example.test", READ);
    const laptop = await signIn("person@example.test", ADMIN);
    const requester = await savedRequester(await saveAutomation(laptop.ws));
    const admit = (scopeLimit?: string[]) =>
      admitScheduledRequesterGrant(getRuntimeConfig(), "main", { ...requester, scopeLimit });
    const unlimited = await admit(requester.scopeLimit?.slice());
    expect(unlimited?.grant.owner).toBe(true);
    expect(unlimited?.ceiling).toBeUndefined();
    const scheduler = await admit(["operator.cron"]);
    expect(scheduler?.grant).toMatchObject({ owner: false, automations: "self", commands: "none" });
    expect(scheduler?.ceiling).toMatchObject({
      profileId: requester.profileId,
      scopes: ["operator.cron"],
    });
    for (const limited of [capped, phone]) {
      expect(limited.scopes).toEqual(READ);
      expect(await rpcReq(limited.ws, "cron.add", AUTOMATION)).toMatchObject({
        ok: false,
        error: { details: { missingScope: "operator.admin" } },
      });
      const admitted = await admit(limited.scopes);
      expect(admitted?.grant.owner).toBe(false);
      expect(admitted?.ceiling?.scopes).toEqual(READ);
    }
  });
});
