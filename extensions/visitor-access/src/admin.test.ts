import { getGatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/gateway-runtime";
import { expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawPluginApi } from "../api.js";
import { registerVisitorAdmin } from "./admin.js";
import { VisitorAccessError, visitorErrorText } from "./errors.js";
import { visitorRuntimeStore } from "./runtime.js";
import { DAY_MS, NOW, useVisitorFixtures, visitorFixture } from "./visitors.test-support.js";

vi.mock("openclaw/plugin-sdk/gateway-request-authority", () => ({
  getGatewayRequestAuthorityV1: vi.fn(),
}));
useVisitorFixtures();

function setup() {
  const fixture = visitorFixture({ githubProfiles: [{ accountId: 42, profileId: "river" }] });
  const methods = new Map<string, Parameters<OpenClawPluginApi["registerGatewayMethod"]>>();
  const runtime = {
    service: fixture.service,
    readInviter: async () => ({ profileId: "sender", label: "Taylor" }),
    readSignInUrl: () => "https://example.test",
    errorText: (error: unknown) => visitorErrorText(error, "secret-token"),
  };
  visitorRuntimeStore.setRuntime(runtime);
  onTestFinished(() => visitorRuntimeStore.clearRuntime());
  registerVisitorAdmin(
    { registerGatewayMethod: (...args) => void methods.set(args[0], args) },
    runtime,
    () => ({ maxVisitors: 50, defaultTtlDays: 14 }),
  );
  const scopes = ["operator.admin"];
  vi.mocked(getGatewayRequestAuthorityV1).mockReturnValue({
    scopes,
    assertCurrent: fixture.authority.assertCurrent,
    revalidate: async () => {},
  });
  async function call(action: string, params: Record<string, unknown> = {}) {
    const [, handler, options] = methods.get("visitor-access.admin." + action)!;
    expect(options).toEqual({ scope: "operator.admin" });
    const respond = vi.fn<GatewayRequestHandlerOptions["respond"]>();
    const request: Pick<GatewayRequestHandlerOptions, "params" | "respond"> = { params, respond };
    await handler(request as GatewayRequestHandlerOptions);
    expect(respond).toHaveBeenCalledTimes(1);
    return respond.mock.calls[0]!;
  }
  return { fixture, scopes, call };
}

it("keeps management behind live admin authority and refuses broader selectors", async () => {
  const { fixture, scopes, call } = setup();
  scopes[0] = "operator.read";
  for (const action of ["list", "invite", "renew", "revoke"]) {
    expect(await call(action)).toEqual([
      false,
      undefined,
      expect.objectContaining({ code: "FORBIDDEN" }),
    ]);
  }
  scopes[0] = "operator.admin";
  for (const [action, params] of [
    ["list", { cursor: "bad" }],
    ["invite", { github: "sample", email: "a@example.test" }],
    ["revoke", { profileId: "sender" }],
    ["renew", { github: "sample" }],
  ] as const) {
    expect(await call(action, params)).toEqual([
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    ]);
  }
  expect(fixture.fetcher).not.toHaveBeenCalled();
  await fixture.service.initialize();
  fixture.cloudflare.beforeWrite = async () => {
    fixture.revokeAuthority();
  };
  expect(await call("invite", { email: "a@example.test" })).toMatchObject([
    false,
    undefined,
    { code: "UNAVAILABLE" },
  ]);
  expect(fixture.authorize(["a@example.test"])).toBeUndefined();
});

it("certifies rejection only before any invitation effect", async () => {
  const { fixture, call } = setup();
  fixture.resolveGitHubAccount.mockResolvedValueOnce({
    error: { statusCode: 404, message: "Not found", credentialConfigured: false },
  });
  const rejected = await call("invite", { github: "missing", days: 7, note: "Keep this note" });
  expect(rejected).toMatchObject([
    false,
    undefined,
    {
      code: "INVALID_REQUEST",
      message: expect.stringContaining("was not found"),
      details: { mutationAccepted: false },
    },
  ]);
  expect(fixture.grants.size).toBe(0);
  expect(fixture.fetcher).not.toHaveBeenCalled();
  fixture.resolveGitHubAccount.mockRejectedValueOnce(new Error("Internal lookup detail"));
  expect(await call("invite", { github: "sample", days: 7 })).toEqual([
    false,
    undefined,
    {
      code: "UNAVAILABLE",
      message:
        "Visitor access operation failed. Check gateway health and retry; use visitor_list to inspect drift.",
      details: { mutationAccepted: false },
    },
  ]);
  expect(fixture.grants.size).toBe(0);
  expect(fixture.fetcher).not.toHaveBeenCalled();
  fixture.cloudflare.beforeWrite = async () => {
    throw new VisitorAccessError("GitHub login missing was not found. Check the login and retry.");
  };
  const partial = await call("invite", { github: "sample", days: 7 });
  expect(partial).toEqual([
    false,
    undefined,
    {
      code: "INVALID_REQUEST",
      message:
        "Cloudflare request failed; check connectivity and retry. Policy state may need reconciliation.",
    },
  ]);
  expect(fixture.grants.has("github:42")).toBe(true);
});

it("preserves the existing access description for visitor tools", async () => {
  const fixture = visitorFixture();
  expect((await fixture.invite({ github: "sample", days: 7 })).details.gatewayAccess).toContain(
    "first sign-in pending",
  );
  expect((await fixture.list()).details.grants[0]?.gatewayAccess).toContain(
    "first sign-in pending",
  );
});

it("renews and revokes exactly the listed GitHub grant without resolving a login again", async () => {
  const { fixture, call } = setup();
  const [ok, result] = await call("invite", { github: "sample", days: 2, note: "Welcome" });
  expect(ok).toBe(true);
  expect(result).toMatchObject({
    githubAccountId: 42,
    gatewayAccess: 'Gateway access: restricted guest (default role "guest")',
    invitationText: expect.stringContaining("Welcome"),
  });
  const grantId = fixture.grants.get("github:42")?.grantId;
  expect(grantId).toBeDefined();
  expect(await call("list")).toMatchObject([
    true,
    {
      maxVisitors: 50,
      defaultTtlDays: 14,
      grants: [
        {
          grantId,
          githubAccountId: 42,
          invitedGithubLogin: "sample",
          gatewayAccess: 'Gateway access: restricted guest (default role "guest")',
          welcome: { state: "pending" },
        },
      ],
    },
  ]);
  expect(await call("renew", { grantId, days: 7 })).toMatchObject([
    true,
    {
      outcome: "renewed",
      grantId,
      expiresAt: new Date(NOW + 7 * DAY_MS).toISOString(),
      noteStored: true,
      gatewayAccess: 'Gateway access: restricted guest (default role "guest")',
      invitationText: expect.stringContaining("GitHub account with ID 42"),
    },
  ]);
  fixture.setProfiles([{ id: "river", emails: [], githubIdentity: { login: "river-new" } }]);
  expect(await call("renew", { grantId, days: 8 })).toMatchObject([
    true,
    {
      grantId,
      githubLogin: "river-new",
      invitationText: expect.stringContaining("GitHub account @river-new"),
    },
  ]);
  expect(await call("list")).toMatchObject([
    true,
    { grants: [{ grantId, invitedGithubLogin: "sample", githubLogin: "river-new" }] },
  ]);
  expect(fixture.resolveGitHubAccount).toHaveBeenCalledTimes(1);
  fixture.terminateGrant.mockResolvedValue({ status: "unconfirmed", workerIds: ["worker-a"] });
  expect(await call("revoke", { grantId })).toEqual([
    true,
    {
      outcome: "revoked",
      stop: "unconfirmed",
      recovery: expect.stringMatching(/worker-a.*worker placement.*Stop or reclaim/),
    },
  ]);
  expect(await call("renew", { grantId, forever: true })).toMatchObject([
    false,
    undefined,
    { message: expect.stringContaining("no longer exists") },
  ]);
  expect(fixture.targets()).toEqual([]);
});
