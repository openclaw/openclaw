import { getGatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/gateway-runtime";
import { expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawPluginApi } from "../api.js";
import { registerVisitorAdmin } from "./admin.js";
import { VisitorAccessError, visitorErrorText } from "./errors.js";
import { visitorRuntimeStore, type VisitorRuntime } from "./runtime.js";
import {
  DAY_MS,
  NOW,
  useVisitorFixtures,
  visitorFixture,
  visitorGrant,
} from "./visitors.test-support.js";

vi.mock("openclaw/plugin-sdk/gateway-request-authority", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/gateway-request-authority")>()),
  getGatewayRequestAuthorityV1: vi.fn(),
}));
useVisitorFixtures();

function setup(fixtureOptions: Parameters<typeof visitorFixture>[0] = {}) {
  const fixture = visitorFixture({
    githubProfiles: [{ accountId: 42, profileId: "river" }],
    ...fixtureOptions,
  });
  const methods = new Map<string, Parameters<OpenClawPluginApi["registerGatewayMethod"]>>();
  const readInviter = vi.fn<VisitorRuntime["readInviter"]>(async () => ({
    profileId: "sender",
    label: "Taylor",
  }));
  const runtime = {
    service: fixture.service,
    readInviter,
    readSignInUrl: () => "https://example.test",
    errorText: (error: unknown) => visitorErrorText(error, "secret-token"),
  };
  visitorRuntimeStore.setRuntime(runtime);
  onTestFinished(() => {
    visitorRuntimeStore.clearRuntime();
    vi.mocked(getGatewayRequestAuthorityV1).mockReset();
  });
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
  return { fixture, scopes, call, readInviter };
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

it.each([
  {
    caller: "named administrator",
    invitedBy: { profileId: "morgan", label: "Morgan" },
    label: "Morgan",
  },
  { caller: "unnamed profile", invitedBy: { profileId: "morgan" }, label: undefined },
  { caller: "Gateway owner", invitedBy: undefined, label: undefined },
])(
  "pairs retained and replacement notes with their author for $caller",
  async ({ invitedBy, label }) => {
    const { fixture, call, readInviter } = setup();
    const alex = { profileId: "alex", label: "Alex" };
    const email = "guest@example.test";
    readInviter.mockResolvedValue(alex);
    expect((await call("invite", { email, days: 7, note: "Alex's note" }))[0]).toBe(true);
    const original = fixture.grants.get(email)!;
    readInviter.mockResolvedValue(invitedBy);
    for (const [action, params] of [
      ["renew", { grantId: original.grantId, selectedRecipient: { email }, days: 21 }],
      ["invite", { email, days: 21 }],
    ] as const) {
      expect(await call(action, params)).toMatchObject([
        true,
        {
          invitationText: expect.stringContaining("Note from Alex:\nAlex's note"),
          noteStored: true,
        },
      ]);
      expect(fixture.grants.get(email)).toMatchObject({
        invitedBy: alex,
        note: "Alex's note",
        onboarding: original.onboarding,
      });
    }
    for (const [action, params] of [
      [
        "renew",
        {
          grantId: original.grantId,
          selectedRecipient: { email },
          days: 21,
          note: "Replacement note",
        },
      ],
      ["invite", { email, days: 21, note: "Replacement note" }],
    ] as const) {
      expect(await call(action, params)).toMatchObject([
        true,
        {
          invitationText: expect.stringContaining(
            "Note from " + (label ?? "your inviter") + ":\nReplacement note",
          ),
        },
      ]);
      const stored = fixture.grants.get(email)!;
      expect(stored.invitedBy).toEqual(invitedBy);
      expect(stored).toMatchObject({ note: "Replacement note", onboarding: original.onboarding });
      if (!invitedBy) {
        expect(stored).not.toHaveProperty("invitedBy");
      }
    }
    expect(
      await call("renew", {
        grantId: original.grantId,
        selectedRecipient: { email },
        days: 21,
        note: "",
      }),
    ).toMatchObject([
      true,
      { noteStored: false, invitationText: expect.not.stringContaining("Note from") },
    ]);
    expect(fixture.grants.get(email)?.note).toBe("");
    expect(fixture.grants.get(email)?.invitedBy).toEqual(invitedBy);
    expect(
      await call("invite", { email: "new@example.test", days: 7, note: "New note" }),
    ).toMatchObject([
      true,
      {
        invitationText: expect.stringContaining(label ? label + " invited you" : "You're invited"),
      },
    ]);
    expect(fixture.grants.get("new@example.test")?.invitedBy).toEqual(invitedBy);
    await fixture.service.invite(
      { email, days: 7 },
      { assertCurrent: fixture.authority.assertCurrent, invitedBy: alex },
    );
    await fixture.service.invite(
      { email, days: 7, note: "Tool replacement" },
      { assertCurrent: fixture.authority.assertCurrent },
    );
    expect(fixture.grants.get(email)).toMatchObject({ invitedBy: alex, note: "Tool replacement" });
  },
);

it("rejects ambiguous grant selections before effects and renews only a unique target", async () => {
  const grantId = "808851c2-3699-44a8-868a-858846c17da6";
  const unique = "20a8296d-4771-4c81-aa92-12245e6038a4";
  const grants = [
    visitorGrant("first@example.test", { grantId }),
    visitorGrant(42, { grantId }),
    visitorGrant("control@example.test", { grantId: unique }),
  ];
  const { fixture, call } = setup({
    grants,
    emails: ["first@example.test", "control@example.test"],
    githubAccountIds: [42],
  });
  await fixture.service.initialize();
  const stored = structuredClone([...fixture.grants]);
  const register = vi.spyOn(fixture.store, "register");
  const remove = vi.spyOn(fixture.store, "delete");
  fixture.fetcher.mockClear();
  for (const operation of ["renew", "revoke"]) {
    const result = await call(operation, {
      grantId,
      selectedRecipient: { email: "first@example.test" },
      ...(operation === "renew" ? { days: 21 } : {}),
    });
    expect(result).toMatchObject([
      false,
      undefined,
      {
        code: "INVALID_REQUEST",
        message: expect.stringContaining("Multiple invitations have that grantId."),
      },
    ]);
    expect(result[2]?.details).toEqual({ mutationAccepted: false, reason: "ambiguous_grant" });
    expect(result[2]?.message).toContain("No changes were made.");
    expect(result[2]?.message).toContain(
      operation === "renew" ? "Invite visitor" : "unique invitation ID",
    );
    if (operation === "revoke") {
      expect(result[2]?.message).toContain("explicit email");
      expect(result[2]?.message).toContain("linked GitHub login");
      expect(result[2]?.message).toContain("stop");
    }
  }
  expect(
    await call("renew", {
      grantId: "44c676d8-f01f-4329-a1b6-86fe167b6091",
      selectedRecipient: { email: "missing@example.test" },
      days: 21,
    }),
  ).toMatchObject([
    false,
    undefined,
    {
      code: "INVALID_REQUEST",
      message: expect.stringContaining("no longer matches"),
      details: { mutationAccepted: false },
    },
  ]);
  expect([...fixture.grants]).toEqual(stored);
  expect(register).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(fixture.terminateGrant).not.toHaveBeenCalled();
  expect(fixture.fetcher).not.toHaveBeenCalled();

  expect(
    await call("renew", {
      grantId: unique,
      selectedRecipient: { email: "control@example.test" },
      days: 21,
    }),
  ).toMatchObject([
    true,
    {
      grantId: unique,
      email: "control@example.test",
      expiresAt: new Date(NOW + 21 * DAY_MS).toISOString(),
    },
  ]);
  expect(fixture.grants.get("first@example.test")).toEqual(grants[0]);
  expect(fixture.grants.get("github:42")).toEqual(grants[1]);
  expect(register).toHaveBeenCalledTimes(1);
  expect(remove).not.toHaveBeenCalled();
});

it.each([
  { operation: "renew", selected: "email" },
  { operation: "revoke", selected: "email" },
  { operation: "renew", selected: "github" },
  { operation: "revoke", selected: "github" },
] as const)(
  "keeps $operation bound when the selected $selected invitation disappears",
  async ({ operation, selected }) => {
    const grantId = "808851c2-3699-44a8-868a-858846c17da6";
    const replacementId = "20a8296d-4771-4c81-aa92-12245e6038a4";
    const email = "selected@example.test";
    const selectedRecipient = selected === "email" ? { email } : { githubAccountId: 42 };
    const remainingRecipient = selected === "email" ? { githubAccountId: 42 } : { email };
    const selectedKey = selected === "email" ? email : "github:42";
    const remainingKey = selected === "email" ? "github:42" : email;
    const grants = [
      visitorGrant(email, { grantId, expiresAt: NOW + (selected === "email" ? 1 : 7) * DAY_MS }),
      visitorGrant(42, { grantId, expiresAt: NOW + (selected === "github" ? 1 : 7) * DAY_MS }),
      visitorGrant("independent@example.test", { expiresAt: NOW + 7 * DAY_MS }),
    ];
    const { fixture, call } = setup({
      grants,
      emails: [email, "independent@example.test"],
      githubAccountIds: [42],
    });
    await fixture.service.initialize();
    expect(await call("list")).toMatchObject([
      true,
      {
        grants: expect.arrayContaining([
          expect.objectContaining({ grantId, ...selectedRecipient }),
          expect.objectContaining({ grantId, ...remainingRecipient }),
        ]),
      },
    ]);
    vi.setSystemTime(NOW + 2 * DAY_MS);
    await fixture.service.sweep();
    expect(fixture.grants.has(selectedKey)).toBe(false);
    const afterSweep = structuredClone([...fixture.grants]);
    const register = vi.spyOn(fixture.store, "register");
    const remove = vi.spyOn(fixture.store, "delete");
    fixture.fetcher.mockClear();
    fixture.terminateGrant.mockClear();
    const options =
      operation === "renew" ? { days: 21, note: "Do not carry to another invitation" } : {};
    for (const binding of [{}, { selectedRecipient }]) {
      expect(await call(operation, { grantId, ...options, ...binding })).toMatchObject([
        false,
        undefined,
        { code: "INVALID_REQUEST", details: { mutationAccepted: false } },
      ]);
      expect([...fixture.grants]).toEqual(afterSweep);
    }
    const replacementFields = {
      grantId: replacementId,
      expiresAt: NOW + 7 * DAY_MS,
      note: "Replacement note",
    };
    const replacement =
      selected === "email"
        ? visitorGrant(email, replacementFields)
        : visitorGrant(42, replacementFields);
    fixture.grants.set(selectedKey, replacement);
    expect(await call(operation, { grantId, selectedRecipient, ...options })).toMatchObject([
      false,
      undefined,
      { details: { mutationAccepted: false } },
    ]);
    expect(fixture.grants.get(selectedKey)).toEqual(replacement);
    expect(fixture.grants.get(remainingKey)).toEqual(grants[selected === "email" ? 1 : 0]);
    expect(register).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(fixture.fetcher).not.toHaveBeenCalled();
    expect(fixture.terminateGrant).not.toHaveBeenCalled();
    expect(
      await call(operation, { grantId, selectedRecipient: remainingRecipient, ...options }),
    ).toMatchObject([true, { outcome: operation === "renew" ? "renewed" : "revoked" }]);
    expect(fixture.grants.get(selectedKey)).toEqual(replacement);
    expect(fixture.grants.get("independent@example.test")).toEqual(grants[2]);
    if (operation === "renew") {
      expect(fixture.grants.get(remainingKey)?.expiresAt).toBe(NOW + 23 * DAY_MS);
    } else {
      expect(fixture.grants.has(remainingKey)).toBe(false);
    }
  },
);

it.each([
  { recovery: false, at: "before confirmation" },
  { recovery: true, at: "before confirmation" },
  { recovery: false, at: "seat read" },
  { recovery: true, at: "policy read" },
])("refuses retained expiry in $at, recovery=$recovery", async ({ recovery, at }) => {
  const email = "expired@example.test";
  const grant = visitorGrant(email, {
    expiresAt: NOW + 1000,
    note: "Original note",
    invitedBy: { profileId: "alex", label: "Alex" },
    onboarding: { state: "ready", welcomeSessionKey: "agent:main:example-welcome", updatedAt: NOW },
  });
  const { fixture, call, readInviter } = setup({ grants: [grant], emails: [email] });
  const morgan = { profileId: "morgan", label: "Morgan" };
  readInviter.mockResolvedValue(morgan);
  await fixture.service.initialize();
  const register = vi.spyOn(fixture.store, "register");
  const fetch = fixture.fetcher.getMockImplementation()!;
  fixture.fetcher.mockClear();
  if (at === "before confirmation") {
    vi.setSystemTime(NOW + 1000);
  } else {
    fixture.fetcher.mockImplementation(async (input, init) => {
      const response = await fetch(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (at === "seat read" ? url.endsWith("/entitlements") : url.includes("/policies")) {
        vi.setSystemTime(NOW + 1000);
      }
      return response;
    });
  }
  expect(
    await call("renew", {
      grantId: grant.grantId,
      selectedRecipient: { email },
      ...(recovery ? { email } : {}),
      days: 21,
    }),
  ).toMatchObject([
    false,
    undefined,
    {
      code: "INVALID_REQUEST",
      details: { mutationAccepted: false, reason: "stale_grant" },
    },
  ]);
  expect(fixture.grants.get(email)).toEqual(grant);
  expect(register).not.toHaveBeenCalled();
  expect(fixture.fetcher.mock.calls.filter(([, init]) => init?.method !== "GET")).toHaveLength(0);
  if (at === "before confirmation") {
    expect(fixture.fetcher).not.toHaveBeenCalled();
  }
  fixture.fetcher.mockImplementation(fetch);
  expect(await call("invite", { email, days: 3 })).toMatchObject([
    true,
    {
      email,
      outcome: "invited",
      noteStored: false,
      invitationText: expect.stringContaining("Morgan invited you to OpenClaw."),
    },
  ]);
  expect(fixture.grants.get(email)?.invitedBy).toEqual(morgan);
  expect(fixture.grants.get(email)?.note).toBeUndefined();
  expect(fixture.grants.get(email)?.grantId).not.toBe(grant.grantId);
  expect(fixture.grants.get(email)?.onboarding?.state).toBe("pending");
});

it("does not reset an exact lifetime when expiry follows a provider effect", async () => {
  const email = "expired@example.test";
  const grant = visitorGrant(email, {
    expiresAt: NOW + 1000,
    onboarding: { state: "ready", welcomeSessionKey: "agent:main:example-welcome", updatedAt: NOW },
  });
  const { fixture, call } = setup({ grants: [grant] });
  await fixture.service.initialize();
  const register = vi.spyOn(fixture.store, "register");
  fixture.cloudflare.afterWrite = () => vi.setSystemTime(NOW + 1000);
  const result = await call("renew", {
    grantId: grant.grantId,
    selectedRecipient: { email },
    days: 21,
  });
  expect(result[0]).toBe(false);
  expect(result[2]).not.toHaveProperty("details");
  expect(fixture.targets()).toEqual([email]);
  expect(fixture.grants.get(email)).toEqual(grant);
  expect(register).not.toHaveBeenCalled();
});

it("binds renewal recovery to the selected recipient and original grant", async () => {
  const grantId = "808851c2-3699-44a8-868a-858846c17da6";
  const otherId = "20a8296d-4771-4c81-aa92-12245e6038a4";
  const grants = [
    visitorGrant(42, { grantId, githubLogin: "invitation-login", note: "Original GitHub note" }),
    visitorGrant("selected@example.test", { grantId, note: "Original email note" }),
    visitorGrant(43, { grantId: otherId, note: "Other account note" }),
    visitorGrant("other@example.test", { grantId: otherId, note: "Other email note" }),
  ];
  const { fixture, call } = setup({
    grants,
    emails: ["selected@example.test", "other@example.test"],
    githubAccountIds: [42, 43],
  });
  await fixture.service.initialize();
  fixture.resolveGitHubAccount.mockImplementation(async ({ login }) => ({
    accountId: login === "wrong-user" ? 43 : 42,
    login,
  }));
  const original = structuredClone([...fixture.grants]);
  const register = vi.spyOn(fixture.store, "register");
  fixture.fetcher.mockClear();
  for (const input of [
    { selectedRecipient: { githubAccountId: 42 }, github: "wrong-user" },
    { selectedRecipient: { githubAccountId: 42 }, email: "selected@example.test" },
    { selectedRecipient: { email: "selected@example.test" }, email: "other@example.test" },
    { selectedRecipient: { email: "selected@example.test" }, github: "renamed-user" },
    { selectedRecipient: { githubAccountId: 43 }, github: "wrong-user" },
    { selectedRecipient: { email: "missing@example.test" }, email: "missing@example.test" },
    {
      selectedRecipient: { email: "selected@example.test", githubAccountId: 42 },
      email: "selected@example.test",
    },
    { github: "renamed-user" },
  ]) {
    expect(
      await call("renew", { grantId, ...input, days: 21, note: "Carried draft" }),
    ).toMatchObject([
      false,
      undefined,
      { code: "INVALID_REQUEST", details: { mutationAccepted: false } },
    ]);
    expect([...fixture.grants]).toEqual(original);
  }
  expect(register).not.toHaveBeenCalled();
  expect(fixture.fetcher).not.toHaveBeenCalled();
  expect(fixture.terminateGrant).not.toHaveBeenCalled();
  expect(
    await call("renew", {
      grantId,
      selectedRecipient: { githubAccountId: 42 },
      github: "current-user",
      days: 21,
    }),
  ).toMatchObject([true, { outcome: "renewed", grantId, githubAccountId: 42 }]);
  expect(
    await call("renew", {
      grantId,
      selectedRecipient: { githubAccountId: 42 },
      github: "renamed-user",
      days: 21,
      note: "Selected account note",
    }),
  ).toMatchObject([
    true,
    {
      outcome: "renewed",
      grantId,
      githubAccountId: 42,
      invitationText: expect.stringContaining("@renamed-user"),
    },
  ]);
  expect(fixture.grants.get("github:42")).toMatchObject({
    githubLogin: "invitation-login",
    note: "Selected account note",
    expiresAt: NOW + 21 * DAY_MS,
  });
  expect(fixture.grants.get("github:43")).toEqual(grants[2]);
  expect(fixture.grants.get("other@example.test")).toEqual(grants[3]);
  expect(
    await call("renew", {
      grantId,
      selectedRecipient: { email: " SELECTED@Example.test " },
      email: " selected@EXAMPLE.test ",
      days: 21,
      note: "Selected email note",
    }),
  ).toMatchObject([true, { outcome: "renewed", email: "selected@example.test", grantId }]);
  expect(fixture.grants.get("selected@example.test")?.note).toBe("Selected email note");
  expect(fixture.grants.get("github:43")).toEqual(grants[2]);
  expect(fixture.grants.get("other@example.test")).toEqual(grants[3]);
  expect(
    await call("invite", { github: "wrong-user", days: 7, note: "Intentional new recipient" }),
  ).toMatchObject([true, { githubAccountId: 43 }]);
  expect(fixture.grants.get("github:43")?.note).toBe("Intentional new recipient");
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

it("certifies revocation refusal only before effects", async () => {
  const grant = visitorGrant("guest@example.test");
  const { fixture, call } = setup({ grants: [grant], emails: [grant.email] });
  await fixture.service.initialize();
  fixture.fetcher.mockClear();
  vi.spyOn(fixture.store, "entries").mockRejectedValueOnce(new Error("Inventory unavailable"));
  expect(
    await call("revoke", { grantId: grant.grantId, selectedRecipient: { email: grant.email } }),
  ).toMatchObject([
    false,
    undefined,
    { code: "UNAVAILABLE", details: { mutationAccepted: false } },
  ]);
  expect(await call("revoke", { grantId: "invalid" })).toMatchObject([
    false,
    undefined,
    { code: "INVALID_REQUEST", details: { mutationAccepted: false } },
  ]);
  expect(fixture.grants.get(grant.email)).toEqual(grant);
  expect(fixture.fetcher).not.toHaveBeenCalled();
  fixture.cloudflare.loseWriteResponse = true;
  const result = await call("revoke", {
    grantId: grant.grantId,
    selectedRecipient: { email: grant.email },
  });
  expect(result[0]).toBe(false);
  expect(result[2]).not.toHaveProperty("details");
  expect(fixture.grants.get(grant.email)?.expiresAt).toBe(NOW);
  expect(fixture.targets()).toEqual([]);
});

it("projects expiry independently of drift only for administrator inventory", async () => {
  const states = [
    {
      email: "a-active-policy@example.test",
      expiresAt: NOW + DAY_MS,
      expired: false,
      state: "managed",
    },
    { email: "b-expired-policy@example.test", expiresAt: NOW, expired: true, state: "expired" },
    { email: "c-forever-policy@example.test", expiresAt: null, expired: false, state: "managed" },
    {
      email: "d-active-missing@example.test",
      expiresAt: NOW + DAY_MS,
      expired: false,
      state: "missing_from_policy",
    },
    {
      email: "e-expired-missing@example.test",
      expiresAt: NOW,
      expired: true,
      state: "missing_from_policy",
    },
    {
      email: "f-forever-missing@example.test",
      expiresAt: null,
      expired: false,
      state: "missing_from_policy",
    },
  ];
  const grants = states.map(({ email, expiresAt }) => visitorGrant(email, { expiresAt }));
  const { fixture, call } = setup({ grants, emails: states.slice(0, 3).map(({ email }) => email) });
  await fixture.service.initialize();
  expect(await call("list")).toMatchObject([
    true,
    {
      grants: states.map(({ email, expired, state }) => ({ email, expired, state })),
    },
  ]);
  const pages = [];
  let cursor: string | undefined;
  do {
    const result = await fixture.service.list(
      fixture.authority.assertCurrent,
      { limit: 2, ...(cursor ? { cursor } : {}) },
      { forControlUi: true },
    );
    pages.push(...result.details.grants);
    cursor = result.details.nextCursor ?? undefined;
  } while (cursor);
  expect(pages).toMatchObject(
    states.map(({ email, expired, state }) => ({ email, expired, state })),
  );
  const legacy = await fixture.list();
  expect(legacy.details.grants.every((grant) => !Object.hasOwn(grant, "expired"))).toBe(true);
  expect(legacy.details.grants).toMatchObject(states.map(({ email, state }) => ({ email, state })));
  expect(
    await call("renew", {
      grantId: grants[3]!.grantId,
      selectedRecipient: { email: states[3]!.email },
      days: 7,
    }),
  ).toMatchObject([true, { outcome: "renewed", grantId: grants[3]!.grantId }]);
  expect(fixture.emails()).toContain(states[3]!.email);
  expect(fixture.grants.get(states[4]!.email)).toEqual(grants[4]);
  expect(
    await call("revoke", {
      grantId: grants[4]!.grantId,
      selectedRecipient: { email: states[4]!.email },
    }),
  ).toMatchObject([true, { outcome: "revoked" }]);
  expect(fixture.grants.has(states[4]!.email)).toBe(false);
  expect(fixture.grants.get(states[2]!.email)).toEqual(grants[2]);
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
  expect(
    await call("renew", { grantId, selectedRecipient: { githubAccountId: 42 }, days: 7 }),
  ).toMatchObject([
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
  expect(
    await call("renew", { grantId, selectedRecipient: { githubAccountId: 42 }, days: 8 }),
  ).toMatchObject([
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
  expect(await call("revoke", { grantId, selectedRecipient: { githubAccountId: 42 } })).toEqual([
    true,
    {
      outcome: "revoked",
      stop: "unconfirmed",
      recovery: expect.stringMatching(/worker-a.*worker placement.*Stop or reclaim/),
    },
  ]);
  expect(
    await call("renew", { grantId, selectedRecipient: { githubAccountId: 42 }, forever: true }),
  ).toMatchObject([false, undefined, { message: expect.stringContaining("no longer matches") }]);
  expect(fixture.targets()).toEqual([]);
});
