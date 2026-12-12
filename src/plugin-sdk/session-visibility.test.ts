import { afterEach, describe, expect, it } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { GatewayCredentialsRequiredError } from "../gateway/call.js";
import { GatewayClientRequestError } from "../gateway/client.js";
import { classifyLookupFailure, lookupFailedDenialSuffix } from "./session-visibility-internal.js";
import {
  createAgentToAgentPolicy,
  createSessionVisibilityChecker,
  createSessionVisibilityGuard,
  createSessionVisibilityRowChecker,
} from "./session-visibility.js";

const defaults = {
  action: "history",
  requesterSessionKey: "agent:main:main",
  visibility: "self",
  a2aPolicy: createAgentToAgentPolicy({}),
} as const;
const denied = (error: string) => ({ allowed: false, status: "forbidden", error });
const historyRestricted =
  "Session history visibility is restricted. Set tools.sessions.visibility=all to allow cross-agent access; use tools.agentToAgent to restrict permitted agent pairs.";
const workAgent = {
  requesterAgentId: "work",
  visibility: "agent",
  defaultAgentId: "main",
} as const;
const grantFor = (expectedSessionId: string) => ({ expectedSessionId });
const { resolveScopedAccess: resolveScoped, resolveScopedAccessAsync: resolveScopedAsync } =
  createSessionVisibilityChecker;
function direct(options: Partial<Parameters<typeof createSessionVisibilityChecker>[0]>) {
  return createSessionVisibilityChecker({ ...defaults, spawnedKeys: null, ...options });
}
function rowChecker(options: Partial<Parameters<typeof createSessionVisibilityRowChecker>[0]>) {
  return createSessionVisibilityRowChecker({ ...defaults, ...options });
}
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
});
function registerProvider(
  ...args: Parameters<typeof createSessionVisibilityChecker.registerScopedAccessProvider>
) {
  const unregister = createSessionVisibilityChecker.registerScopedAccessProvider(...args);
  cleanups.push(unregister);
  return unregister;
}

describe("scoped session access providers", () => {
  const scopedRequest = {
    action: "history",
    requesterSessionKey: "agent:main:requester",
    targetSessionKey: "agent:main:target",
  } as const;

  it("requires known active archive status for scoped row grants", async () => {
    registerProvider(() => undefined, {
      resolveAsync: async ({ targetSessionKey }) =>
        targetSessionKey === scopedRequest.targetSessionKey ? grantFor("shared") : undefined,
    });
    const guard = await createSessionVisibilityGuard({ ...defaults, ...scopedRequest });
    const row = { key: scopedRequest.targetSessionKey, sessionId: "shared" };
    const forbidden = denied("Session is outside the granted transcript scope.");
    await expect.soft(guard.checkRow(row)).resolves.toEqual(forbidden);
    await expect
      .soft(guard.checkRow({ ...row, archived: false }))
      .resolves.toEqual({ allowed: true });
    await expect.soft(guard.checkRow({ ...row, archived: true })).resolves.toEqual(forbidden);
    await expect
      .soft(guard.checkRow({ ...row, sessionId: "replacement", archived: false }))
      .resolves.toEqual(forbidden);
    expect
      .soft(guard.check(row.key))
      .toEqual(
        denied(
          "Session history visibility is restricted to the current session (tools.sessions.visibility=self).",
        ),
      );
    const own = { key: scopedRequest.requesterSessionKey, sessionId: "ordinary" };
    await expect.soft(guard.checkRow(own)).resolves.toEqual({ allowed: true });
    await expect
      .soft(guard.checkRow({ ...own, archived: true }))
      .resolves.toEqual({ allowed: true });
  });

  it("keeps synchronous checks fresh while the async companion reads current state", async () => {
    let expectedSessionId = "first-incarnation";
    const provider = () => grantFor(expectedSessionId);
    registerProvider(provider, {
      resolveAsync: async () => grantFor(`async-${expectedSessionId}`),
    });
    const params = { ...defaults, ...scopedRequest };
    const checker = direct(params);
    const guard = await createSessionVisibilityGuard(params);
    for (const incarnation of ["first-incarnation", "second-incarnation"]) {
      expectedSessionId = incarnation;
      const grant = { allowed: true, expectedSessionId };
      expect(checker.check(scopedRequest.targetSessionKey)).toEqual(grant);
      expect(guard.check(scopedRequest.targetSessionKey)).toEqual(grant);
      expect(resolveScoped(scopedRequest)).toEqual(grantFor(expectedSessionId));
      await expect(resolveScopedAsync(scopedRequest)).resolves.toEqual(
        grantFor(`async-${incarnation}`),
      );
      await expect(
        guard.checkRow({
          key: scopedRequest.targetSessionKey,
          sessionId: `async-${incarnation}`,
          archived: false,
        }),
      ).resolves.toEqual({ allowed: true });
      await expect(
        guard.checkRow({
          key: scopedRequest.targetSessionKey,
          sessionId: incarnation,
          archived: false,
        }),
      ).resolves.toEqual(denied("Session is outside the granted transcript scope."));
    }
  });

  it("resolves row grants without changing the direct-key contract", async () => {
    registerProvider(() => grantFor("shared-incarnation"));
    const guard = await createSessionVisibilityGuard({ ...defaults, ...scopedRequest });
    expect(guard.check(scopedRequest.targetSessionKey)).toEqual({
      allowed: true,
      expectedSessionId: "shared-incarnation",
    });
    expect(
      await guard.checkRow({
        key: scopedRequest.targetSessionKey,
        sessionId: "shared-incarnation",
        archived: false,
      }),
    ).toEqual({ allowed: true });
    expect(
      await guard.checkRow({
        key: scopedRequest.targetSessionKey,
        sessionId: "replacement-incarnation",
        archived: false,
      }),
    ).toEqual(denied("Session is outside the granted transcript scope."));
  });

  it("checks archive eligibility and physical ownership without rewriting provider keys", async () => {
    const key = "legacy-shared";
    registerProvider(() => undefined, {
      resolveAsync: async (request) =>
        request.targetSessionKey === key ? grantFor("shared") : undefined,
    });
    const guard = await createSessionVisibilityGuard({ ...defaults, ...scopedRequest });
    await expect(
      guard.checkRow({ key, sessionId: "shared", agentId: "other", archived: false }),
    ).resolves.toEqual({
      allowed: true,
    });
    await expect(
      guard.checkRow({ key, sessionId: "shared", agentId: "other", archived: true }),
    ).resolves.toEqual(denied("Session is outside the granted transcript scope."));
    await expect(
      guard.checkRow({ key, sessionId: "replacement", agentId: "other", archived: false }),
    ).resolves.toEqual(denied("Session is outside the granted transcript scope."));
    const ordinary = await createSessionVisibilityGuard({
      ...defaults,
      ...scopedRequest,
      visibility: "agent",
      requesterAgentId: "main",
      defaultAgentId: "main",
    });
    expect(
      (await ordinary.checkRow({ key: "unshared", sessionId: "ordinary", agentId: "other" }))
        .allowed,
    ).toBe(false);
    await expect(
      ordinary.checkRow({
        key: "unshared",
        sessionId: "ordinary",
        agentId: "main",
        archived: true,
      }),
    ).resolves.toEqual({ allowed: true });
  });

  it("keeps the first scoped provider authoritative for row reads", async () => {
    registerProvider(() => grantFor("first-incarnation"));
    registerProvider(() => grantFor("second-incarnation"));
    const guard = await createSessionVisibilityGuard({
      ...defaults,
      ...scopedRequest,
      visibility: "agent",
    });
    expect(
      await guard.checkRow({
        key: scopedRequest.targetSessionKey,
        sessionId: "first-incarnation",
        archived: false,
      }),
    ).toEqual({ allowed: true });
    expect(
      await guard.checkRow({
        key: scopedRequest.targetSessionKey,
        sessionId: "second-incarnation",
        archived: false,
      }),
    ).toEqual(denied("Session is outside the granted transcript scope."));
  });

  it("treats selected current rows as literal keys while retaining direct aliases", async () => {
    const requesterSessionKey = "agent:main:requester";
    const params = { ...defaults, defaultAgentId: "main", requesterSessionKey };
    const row = { key: "current", sessionId: "current-instance", agentId: "main", archived: false };
    const guard = await createSessionVisibilityGuard(params);
    expect.soft(guard.check("current")).toEqual({ allowed: true });
    await expect.soft(guard.checkRow(row)).resolves.toMatchObject({ allowed: false });
    expect
      .soft(createSessionVisibilityRowChecker(params).check(row))
      .toMatchObject({ allowed: false });
    const listing = await createSessionVisibilityGuard({ ...params, action: "list" });
    await expect.soft(listing.checkRow(row)).resolves.toMatchObject({ allowed: false });
    const exact = await createSessionVisibilityGuard({ ...params, requesterSessionKey: "current" });
    await expect.soft(exact.checkRow(row)).resolves.toEqual({ allowed: true });
    const agent = await createSessionVisibilityGuard({ ...params, visibility: "agent" });
    await expect.soft(agent.checkRow(row)).resolves.toEqual({ allowed: true });
    registerProvider(() => undefined, {
      resolveAsync: async ({ targetSessionKey }) =>
        targetSessionKey === row.key ? grantFor(row.sessionId) : undefined,
    });
    await expect.soft(guard.checkRow(row)).resolves.toEqual({ allowed: true });
    await expect
      .soft(guard.checkRow({ ...row, sessionId: "replacement" }))
      .resolves.toMatchObject({ allowed: false });
    await expect
      .soft(guard.checkRow({ ...row, archived: true }))
      .resolves.toMatchObject({ allowed: false });
  });

  it("uses canonical child ownership for row-based list checks", async () => {
    const requester = "agent:main:requester";
    const params = {
      ...defaults,
      action: "list",
      visibility: "tree",
      requesterSessionKey: requester,
    } as const;
    const guard = await createSessionVisibilityGuard(params);
    const child = {
      key: "agent:main:subagent:child",
      sessionId: "child-instance",
      agentId: "main",
      childOwnerSessionKeys: [requester],
    };
    await expect.soft(guard.checkRow(child)).resolves.toEqual({ allowed: true });
    expect.soft(guard.check(child.key).allowed).toBe(false);
    await expect
      .soft(guard.checkRow({ ...child, childOwnerSessionKeys: [], spawnedBy: requester }))
      .resolves.toMatchObject({ allowed: false });
    await expect
      .soft(guard.checkRow({ ...child, childOwnerSessionKeys: ["agent:main:other"] }))
      .resolves.toMatchObject({ allowed: false });
    const incognito = { ...child, key: "agent:main:dashboard:incognito-private" };
    await expect.soft(guard.checkRow(incognito)).resolves.toMatchObject({ allowed: false });
  });

  it("preserves ordinary, list, and incognito decisions for row reads", async () => {
    const guard = await createSessionVisibilityGuard({ ...defaults, ...scopedRequest });
    expect(
      await guard.checkRow({
        key: scopedRequest.requesterSessionKey,
        sessionId: "own-incarnation",
      }),
    ).toEqual({ allowed: true });
    expect(
      await guard.checkRow({
        key: scopedRequest.targetSessionKey,
        sessionId: "private-incarnation",
      }),
    ).toEqual(guard.check(scopedRequest.targetSessionKey));
    registerProvider(() => grantFor("shared-incarnation"));
    const listing = await createSessionVisibilityGuard({
      ...defaults,
      ...scopedRequest,
      action: "list",
    });
    expect(
      await listing.checkRow({
        key: scopedRequest.targetSessionKey,
        sessionId: "shared-incarnation",
        archived: false,
      }),
    ).toEqual(listing.check(scopedRequest.targetSessionKey));
    expect(listing.check(scopedRequest.targetSessionKey).allowed).toBe(false);
    const hidden = "agent:main:dashboard:incognito-private";
    expect(
      await guard.checkRow({ key: hidden, sessionId: "shared-incarnation", archived: false }),
    ).toEqual(denied(`Session not visible from session tools: ${hidden}`));
  });

  it("discards an awaited grant after unregister-and-replace of the same callback", async () => {
    const pending = createDeferred<{ expectedSessionId: string }>();
    const provider = () => grantFor("sync-incarnation");
    const unregister = registerProvider(provider, {
      resolveAsync: () => pending.promise,
    });
    const resolving = resolveScopedAsync(scopedRequest);
    unregister();
    registerProvider(provider, {
      resolveAsync: async () => grantFor("replacement-incarnation"),
    });
    pending.resolve(grantFor("retired-incarnation"));
    await expect(resolving).resolves.toBeUndefined();
    unregister();
    await expect(resolveScopedAsync(scopedRequest)).resolves.toEqual(
      grantFor("replacement-incarnation"),
    );
  });

  it("preserves provider order and skips registrations retired while an earlier provider awaits", async () => {
    const pending = createDeferred<undefined>();
    registerProvider(() => undefined, {
      resolveAsync: () => pending.promise,
    });
    const unregisterSecond = registerProvider(() => grantFor("retired-second"));
    registerProvider(() => grantFor("third"));
    const resolving = resolveScopedAsync(scopedRequest);
    unregisterSecond();
    pending.resolve(undefined);
    await expect(resolving).resolves.toEqual(grantFor("third"));
  });

  it.each([
    ["configured default", "main", "agent", historyRestricted],
    [
      "missing owner",
      undefined,
      "all",
      "Session history denied because target agent ownership is unavailable.",
    ],
  ] as const)("denies unscoped rows with %s", (_name, defaultAgentId, visibility, error) => {
    const checker = direct({
      requesterAgentId: "work",
      requesterSessionKey: "agent:work:main",
      defaultAgentId,
      visibility,
    });
    expect(checker.check("main")).toEqual(denied(error));
  });

  it("accepts a legacy Set spawnedKeys input on the exported checker", () => {
    const checker = direct({
      visibility: "tree",
      spawnedKeys: new Set(["agent:main:subagent:child-1"]),
    });

    expect(checker.check("agent:main:subagent:child-1")).toEqual({ allowed: true });
    expect(checker.check("agent:main:subagent:unrelated")).toEqual(
      denied(
        "Session history visibility is restricted to the current session tree (tools.sessions.visibility=tree).",
      ),
    );
  });

  it("gives the canonical main session agent-wide access under tree visibility", () => {
    const checker = rowChecker({
      requesterSessionKey: "agent:main:work",
      mainSessionKey: "agent:main:work",
      visibility: "tree",
    });

    expect(checker.check({ key: "agent:main:telegram:group:unspawned" })).toEqual({
      allowed: true,
    });
  });

  it("keeps exact and current self aliases available without a configured default", () => {
    const checker = direct({
      requesterAgentId: "work",
      requesterSessionKey: "main",
    });

    expect(checker.check("main")).toEqual({ allowed: true });
    expect(checker.check("current")).toEqual({ allowed: true });
  });

  it.each([
    ["explicit row ownership", "history", "main", historyRestricted],
    [
      "configured default without row metadata",
      "send",
      undefined,
      "Session send visibility is restricted. Configure agents.entries.<id>.tools.agentToAgent.send for explicit send-only destinations, or tools.sessions.visibility=all for shared access. Global agent-to-agent and sandbox limits still apply.",
    ],
  ] as const)("honors %s for bare requester aliases", (_name, action, agentId, error) => {
    const checker = rowChecker({ ...workAgent, action, requesterSessionKey: "main" });
    expect(checker.check({ key: "main", agentId })).toEqual(denied(error));
  });

  it("grants only the exact requester, target, and action supplied by a provider", () => {
    const makeChecker = (action: "history" | "send") =>
      direct({
        action,
        requesterAgentId: "main",
        requesterSessionKey: "agent:main:clickclack:channel:discussion",
        visibility: "tree",
        spawnedKeys: new Set(),
      });
    const history = makeChecker("history");
    const send = makeChecker("send");
    const target = "agent:main:main";

    expect(history.check(target).allowed).toBe(false);
    const unregister = registerProvider((request) =>
      request.action === "history" &&
      request.requesterSessionKey === "agent:main:clickclack:channel:discussion" &&
      request.targetSessionKey === target
        ? grantFor("main-incarnation")
        : undefined,
    );
    expect(history.check(target)).toEqual({
      allowed: true,
      expectedSessionId: "main-incarnation",
    });
    expect(send.check(target).allowed).toBe(false);
    expect(history.check("agent:main:other").allowed).toBe(false);
    unregister();
    expect(history.check(target).allowed).toBe(false);
  });

  it("keeps incognito sessions hidden from scoped and ownership grants", () => {
    const requesterSessionKey = "agent:main:main";
    const targetSessionKey = "agent:main:dashboard:incognito-private";
    const expected = denied(`Session not visible from session tools: ${targetSessionKey}`);
    registerProvider(() => grantFor("incognito-incarnation"));
    const checker = direct({
      requesterSessionKey,
      mainSessionKey: requesterSessionKey,
      visibility: "tree",
      spawnedKeys: new Set([targetSessionKey]),
    });
    const row = rowChecker({
      requesterSessionKey,
      mainSessionKey: requesterSessionKey,
      visibility: "tree",
    });

    expect(checker.check(targetSessionKey)).toEqual(expected);
    expect(row.check({ key: targetSessionKey, spawnedBy: requesterSessionKey })).toEqual(expected);
  });

  it("fails closed when a provider throws", () => {
    registerProvider(() => {
      throw new Error("provider failure");
    });
    const checker = direct({
      action: "status",
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:requester",
    });
    expect(checker.check("agent:main:target").allowed).toBe(false);
  });
});

it("requires both requester and target to match a configured allow entry", () => {
  const policy = createAgentToAgentPolicy({
    tools: { agentToAgent: { enabled: true, allow: ["main"] } },
  });
  expect(policy.isAllowed("main", "ops")).toBe(false);
  expect(policy.isAllowed("ops", "main")).toBe(false);
  expect(policy.isAllowed("main", "main")).toBe(true);
});

it.each([
  [[" "], false],
  [["ops-*"], true],
  [["*"], true],
] as const)("matches only explicit send destinations: %s", (destinations, allowed) => {
  const send = [...destinations];
  const a2aPolicy = createAgentToAgentPolicy({
    agents: { entries: { ReSeArCh: { tools: { agentToAgent: { send } } } } },
  });
  expect(a2aPolicy.isAllowed("research", "ops-west")).toBe(true);
  for (const visibility of ["agent", "all"] as const) {
    const checker = rowChecker({
      action: "send",
      requesterSessionKey: "agent:research:main",
      visibility,
      a2aPolicy,
    });
    expect(checker.check({ key: "agent:ops-west:main" }).allowed).toBe(allowed);
  }
});

describe("classifyLookupFailure", () => {
  const transportError = (code: number) =>
    Object.assign(new Error("gateway transport failed"), {
      name: "GatewayTransportError",
      kind: "closed",
      connectionDetails: {},
      code,
    });
  it.each([
    [
      "retryable request",
      new GatewayClientRequestError({
        code: "UNAVAILABLE",
        message: "transport timeout",
        retryable: true,
      }),
      "transient",
    ],
    ["transport 1013", transportError(1013), "transient"],
    ["transport 1008", transportError(1008), "unknown"],
    [
      "pre-connect auth",
      new GatewayCredentialsRequiredError({
        method: "sessions.list",
        configPath: "/tmp/openclaw.json",
      }),
      "credentials",
    ],
  ] as const)("classifies %s", (_name, error, expected) => {
    expect(classifyLookupFailure(error)).toBe(expected);
  });

  it("renders cause-appropriate denial suffixes", () => {
    expect(lookupFailedDenialSuffix("transient")).toMatch(/transient\); retry/i);
    expect(lookupFailedDenialSuffix("credentials")).toMatch(
      /check gateway configuration and credentials/i,
    );
    expect(lookupFailedDenialSuffix("unknown")).toMatch(/inspect OpenClaw logs/i);
    expect(lookupFailedDenialSuffix("unknown")).not.toMatch(/credentials|retry/i);
  });
});
