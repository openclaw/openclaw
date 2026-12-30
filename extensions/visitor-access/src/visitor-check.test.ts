import { Value } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import { visitorErrorText } from "./errors.js";
import { resolveVisitorSignInUrl } from "./invite-result.js";
import { resolveVisitorRole } from "./roles.js";
import { visitorRuntimeStore } from "./runtime.js";
import { createVisitorTools } from "./tools.js";
import { assertGithubSignIn } from "./visitor-check.js";
import {
  githubProvider,
  guestRole,
  useVisitorFixtures,
  visitorConfig,
  visitorFixture,
  visitorGrant,
} from "./visitors.test-support.js";

describe("visitor_check", () => {
  useVisitorFixtures();
  afterEach(() => visitorRuntimeStore.clearRuntime());

  const gateway = {
    roles: { default: "guest", definitions: { guest: guestRole } },
    publicOrigin: "https://gateway.example.test",
    controlUi: { basePath: "/team" },
  };
  const trustedProxy = {
    userHeader: "cf-access-authenticated-user-email",
    requiredHeaders: ["x-forwarded-proto", "CF-Access-JWT-Assertion"],
    cloudflareAccessOidc: githubProvider,
  };

  function setup(options: Parameters<typeof visitorFixture>[0] = {}, senderIsOwner = true) {
    const config: NonNullable<typeof options.gatewayConfig> = options.gatewayConfig ?? { gateway };
    const fixture = visitorFixture({ ...options, gatewayConfig: config });
    visitorRuntimeStore.setRuntime({
      service: fixture.service,
      readInviter: async () => undefined,
      assertGithubSignIn: () => assertGithubSignIn(config.gateway?.auth),
      readVisitorRole: () => resolveVisitorRole(config),
      readSignInUrl: () => resolveVisitorSignInUrl(config),
      errorText: (error) => visitorErrorText(error, visitorConfig.apiToken),
    });
    const tool = createVisitorTools({
      senderIsOwner,
      assertInvocationCurrent: fixture.authority.assertCurrent,
    }).find((entry) => entry.name === "visitor_check")!;
    return { ...fixture, tool, check: () => tool.execute("check", {}) };
  }

  it("rejects target-specific arguments before reading setup", async () => {
    const fixture = setup();
    const result = await fixture.tool.execute("check", { email: "guest@example.test" });
    expect(result).toMatchObject({
      isError: true,
      details: { error: true },
      content: [{ text: expect.stringContaining("{}") }],
    });
    expect(fixture.fetcher).not.toHaveBeenCalled();
    expect(fixture.gatewayRequest).not.toHaveBeenCalled();
  });

  it("inspects email setup without a GitHub mapping or a first policy write", async () => {
    const fixture = setup();
    const result = await fixture.check();
    expect(Value.Check(fixture.tool.outputSchema!, result.details)).toBe(true);
    expect(result.details).toMatchObject({
      role: "guest",
      policy: "missing",
      email: "configured",
      github: "blocked",
      githubMappingError: expect.stringContaining("GitHub account-ID claim"),
      usedVisitors: 0,
      maxVisitors: 50,
      defaultTtlDays: 14,
      accountSeats: { status: "unknown", remaining: null },
      signInUrl: "https://gateway.example.test/team",
      sandbox: "unverified",
    });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("first invite") });
    expect(fixture.grants.size).toBe(0);
    expect(fixture.mutations()).toEqual([]);
    expect(fixture.gatewayRequest).not.toHaveBeenCalled();
    expect(fixture.resolveGitHubAccount).not.toHaveBeenCalled();
  });

  it.each<[string, "trusted-proxy" | "token", typeof trustedProxy]>([
    [
      "cf-access-jwt-assertion",
      "trusted-proxy",
      { ...trustedProxy, requiredHeaders: ["x-forwarded-proto"] },
    ],
    [
      "cf-access-authenticated-user-email",
      "trusted-proxy",
      { ...trustedProxy, userHeader: "x-user" },
    ],
    ["trusted-proxy", "token", trustedProxy],
  ])("blocks only GitHub when sign-in requires %s", async (prerequisite, mode, proxy) => {
    const fixture = setup({
      gatewayConfig: { gateway: { ...gateway, auth: { mode, trustedProxy: proxy } } },
    });
    const result = await fixture.check();
    expect(result.details).toMatchObject({
      email: "configured",
      github: "blocked",
      githubMappingError: expect.stringContaining(prerequisite),
    });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining(prerequisite) });
    expect(fixture.mutations()).toEqual([]);
    expect(fixture.grants.size).toBe(0);
  });

  it.each([
    ["https://other.cloudflareaccess.com", "blocked"],
    ["https://example.cloudflareaccess.com", "configured"],
  ])("reports GitHub setup for the configured Access JWT issuer %s", async (issuer, github) => {
    const fixture = setup({
      gatewayConfig: {
        gateway: {
          ...gateway,
          auth: {
            mode: "trusted-proxy",
            trustedProxy: { ...trustedProxy, cloudflareAccessJwt: { issuer, audience: "test" } },
          },
        },
      },
    });
    const result = await fixture.check();
    expect(result.details).toMatchObject({ email: "configured", github });
    if (github === "blocked") {
      expect(result.details).toMatchObject({
        githubMappingError: expect.stringContaining("issuer"),
      });
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining("issuer") });
    }
    expect(fixture.mutations()).toEqual([]);
  });

  it.each<[string, Partial<typeof guestRole>, string]>([
    [
      "sandbox is inherited",
      { sandbox: "inherit" },
      'Correct the existing guest role in place. Missing guest role requirements: Set sandbox to "required".',
    ],
    [
      "no agent is allowed",
      { agents: [] },
      "Correct the existing guest role in place. Missing guest role requirements: Allow at least one agent in the role’s agents list.",
    ],
  ])(
    "reports only the missing role requirement when %s",
    async (_reason, invalidRole, expected) => {
      const config = {
        gateway: {
          ...gateway,
          roles: { default: "guest", definitions: { guest: { ...guestRole, ...invalidRole } } },
          auth: { mode: "trusted-proxy" as const, trustedProxy },
        },
      };
      const fixture = setup({ gatewayConfig: config });
      const before = await fixture.store.entries();
      const result = await fixture.check();
      expect(result.details).toMatchObject({
        email: "blocked",
        github: "blocked",
        roleError: expected,
        sandbox: "unverified",
      });
      expect(result.details).not.toHaveProperty("role");
      expect(result.details).not.toHaveProperty("githubMappingError");
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining(expected) });
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining("Sandbox runtime unverified."),
      });

      config.gateway.roles.definitions.guest = { ...guestRole };
      const recovered = await fixture.check();
      expect(recovered.details).toMatchObject({
        email: "configured",
        github: "configured",
        role: "guest",
        sandbox: "unverified",
      });
      expect(recovered.details).not.toHaveProperty("roleError");
      expect(await fixture.store.entries()).toEqual(before);
      expect(fixture.mutations()).toEqual([]);
    },
  );

  it("counts distinct recorded and policy targets without exposing or changing them", async () => {
    const grant = visitorGrant("existing@example.test");
    const fixture = setup({
      config: { maxVisitors: 3, defaultTtlDays: null },
      grants: [grant, visitorGrant("missing@example.test")],
      emails: [grant.email],
      githubAccountIds: [42],
      gatewayConfig: {
        gateway: {
          ...gateway,
          auth: { mode: "trusted-proxy", trustedProxy },
        },
      },
    });
    const before = await fixture.store.entries();
    const result = await fixture.check();
    expect(result.details).toMatchObject({
      policy: "present",
      usedVisitors: 3,
      maxVisitors: 3,
      defaultTtlDays: null,
      email: "blocked",
      github: "blocked",
    });
    expect(JSON.stringify(result)).not.toContain(grant.email);
    fixture.cloudflare.policy = undefined;
    fixture.cloudflare.usersStatus = 200;
    expect((await fixture.check()).details).toMatchObject({
      usedVisitors: 2,
      email: "configured",
      github: "configured",
      accountSeats: { status: "unknown", occupied: 0, capacity: null },
    });
    expect(await fixture.store.entries()).toEqual(before);
    expect(fixture.mutations()).toEqual([]);
  });

  it("reports independent role and policy errors and recovers on a new read", async () => {
    const fixture = setup({ gatewayConfig: {} });
    fixture.fetcher.mockRejectedValueOnce(new Error(visitorConfig.apiToken));
    const result = await fixture.check();
    expect(result.details).toMatchObject({
      roleError: expect.stringContaining("gateway.roles.default"),
      policy: "unavailable",
      policyError: expect.stringContaining("Cloudflare"),
      usedVisitors: null,
      accountSeats: { status: "unknown" },
    });
    expect(result.details).not.toHaveProperty("signInUrl");
    expect(JSON.stringify(result)).not.toContain(visitorConfig.apiToken);
    expect((await fixture.check()).details).toMatchObject({ policy: "missing", usedVisitors: 0 });
    expect(fixture.mutations()).toEqual([]);
  });

  it("does not return partial diagnostics after authority is withdrawn during a policy read", async () => {
    const fixture = setup();
    fixture.fetcher.mockImplementationOnce(async () => {
      fixture.revokeAuthority();
      return new Response(null, { status: 403 });
    });
    expect(await fixture.check()).toMatchObject({ isError: true, details: { error: true } });
    expect(fixture.fetcher).toHaveBeenCalledTimes(1);
  });

  it("refuses non-owners before any provider read", async () => {
    const fixture = setup({}, false);
    expect(await fixture.check()).toMatchObject({ isError: true, details: { error: true } });
    expect(fixture.fetcher).not.toHaveBeenCalled();
  });
});
