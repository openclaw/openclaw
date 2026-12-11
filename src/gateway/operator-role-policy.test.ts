import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import {
  assertOperatorModelAllowed,
  bindOperatorModelExecution,
} from "../agents/admitted-run-context.js";
import { runWithModelFallback } from "../agents/model-fallback-runner.js";
import { resolveReplyOperatorAuthorityKey } from "../auto-reply/reply/reply-tool-authority.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import {
  closeOpenClawStateDatabaseForTest,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { linkUserChannelIdentity } from "../state/user-channel-identities.js";
import * as userChannelIdentityOperations from "../state/user-channel-identity-operations.js";
import { publishUserProfileAuthorityChange } from "../state/user-profile-events.js";
import {
  prepareUserProfileCatalog,
  publishUserProfilesChange,
} from "../state/user-profile-list.js";
import { linkOpenClawIdUserProfile } from "../state/user-profile-openclaw-id.worker.js";
import {
  linkEmail,
  setDisplayName,
  setUserProfileRole,
  syncGitHubIdentity,
} from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { observeMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveChannelOperatorAdminAuthority } from "./channel-operator-authority.js";
import {
  setOpenClawIdTunnelPrincipalLookup,
  setOpenClawIdMemberAccountLookup,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import {
  hasCurrentGatewayOperatorAccess,
  resolveGatewayOperatorAccessAuthority,
} from "./operator-access-policy.js";
import {
  assertOperatorCloudProfileDispatchAllowed,
  authorizeGatewaySessionCreation,
  authorizeCurrentOperatorRoleScopes,
  invalidateOperatorRolePolicy,
  publishOperatorRoleConfigChange,
  resolveCreatorSandbox,
  prepareCronCreatorSandbox,
  resolveGatewayOperatorRoleActor,
  resolveOperatorRolePolicy,
  resolveOperatorRolePolicyForAssignment,
  resolveOperatorRolePolicyForProfile,
  resolveOperatorRoleSelection,
} from "./operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { retainGatewayOperatorInvocation } from "./operator-run-invocation.js";
import type { GatewayClient } from "./server-methods/shared-types.js";
import { createContext as createGatewayTestContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { gatewayConnect, gatewayProfile } from "./server/client-fixtures.test-support.js";

it("tells a shared-token writer how to request cloud dispatch administrator scope", () => {
  const dispatch = (scope: string) =>
    assertOperatorCloudProfileDispatchAllowed({
      config: {},
      client: { connId: "shared-token", connect: gatewayConnect([scope]) },
      target: { profileId: "aws" },
      createdActor: undefined,
      runSetupScript: false,
    });

  expect(() => dispatch("operator.write")).toThrow(/operator\.admin.*--admin/);
  expect(() => dispatch("operator.admin")).not.toThrow();
});

function modelRef(model: string) {
  return { provider: "fixture", model };
}

const inState = (run: () => Promise<void>) => withOpenClawTestState({ scenario: "minimal" }, run);
const github = (accountId: number, login: string) =>
  syncGitHubIdentity({
    identity: { accountId, login },
    authenticationAlias: { kind: "github-login", login },
  });
type Source = NonNullable<Awaited<ReturnType<typeof prepareGatewayOperatorRunAuthority>>>;
type Authority = Source["authority"];
type CaptureInput = Parameters<typeof prepareGatewayOperatorRunAuthority>[0];
const liveDependency = (controller: AbortController) => ({
  signal: controller.signal,
  assertCurrent: () => controller.signal.throwIfAborted(),
});
async function captureSource(input: CaptureInput) {
  return disposable(
    expectDefined(await prepareGatewayOperatorRunAuthority(input), "operator source"),
  );
}
function disposable<T extends { release(): void }>(resource: T) {
  return Object.assign(resource, { [Symbol.dispose]: () => resource.release() });
}
function expectCurrent(authority: Pick<Authority, "signal">, error?: string) {
  expect(authority.signal?.aborted ?? false).toBe(Boolean(error));
}
function expectModel(authority: Authority, model: string, allowed: boolean) {
  const assertion = expect(() => assertOperatorModelAllowed(authority, modelRef(model)));
  if (allowed) {
    assertion.not.toThrow();
  } else {
    assertion.toThrow("operator role cannot use this model");
  }
}
const guestDefinition = (cfg: OpenClawConfig) =>
  expectDefined(cfg.gateway?.roles?.definitions.guest, "guest role");
function modelDefaults(primary: string, fallbacks?: string[]) {
  return { defaults: { model: fallbacks ? { primary, fallbacks } : primary } };
}
function narrowClient(client: GatewayClient, authority: Authority): GatewayClient {
  return {
    ...client,
    connect: { ...client.connect, scopes: [] },
    internal: { operatorRunAuthority: authority },
  };
}

const guestRole = {
  sessions: { others: "view" },
  agents: ["guest-agent"],
  scopes: ["operator.read", "operator.write"],
} satisfies GatewayOperatorRoleDefinition;

function roleConfig(defaultRole = true): OpenClawConfig {
  return {
    gateway: {
      roles: {
        ...(defaultRole ? { default: "guest" } : {}),
        definitions: {
          guest: structuredClone(guestRole),
          maintainer: {
            sessions: { others: "write" },
            agents: "*",
            scopes: ["operator.admin"],
          },
        },
      },
    },
  };
}

function roleFixture() {
  const profile = ensureProfileForEmail("operator@example.test");
  const cfg = roleConfig();
  const client = identifiedClient(profile.id);
  const context = { getRuntimeConfig: () => cfg };
  return { profile, cfg, client, context, capture: (id = profile.id) => captureRole(id, context) };
}

function identifiedClient(profileId: string): GatewayClient {
  return {
    connect: gatewayConnect(["operator.read"]),
    authenticatedUserProfile: gatewayProfile(profileId),
  };
}

async function captureRole(profileId: string, context: CaptureInput["context"]) {
  return captureSource({ client: identifiedClient(profileId), context });
}

function expectRole(
  profileId: string,
  cfg: OpenClawConfig,
  expected: ReturnType<typeof resolveOperatorRolePolicyForProfile>,
) {
  expect(resolveOperatorRolePolicyForProfile(profileId, cfg)).toEqual(expected);
}

afterEach(() => closeOpenClawStateDatabaseForTest());

describe("operator role policy", () => {
  it("indexes frozen login assignments and rescans mutable maps for live guest restrictions", () => {
    const cfg = roleConfig();
    const roles = cfg.gateway!.roles!;
    roles.default = "maintainer";
    const assignments = { " Mixed-Case ": "guest", " MIXED-CASE ": "maintainer" };
    roles.assignments = { byGithubLogin: freezeJsonSnapshot(assignments) };
    const keys = vi.spyOn(Object, "keys");
    try {
      for (let i = 0; i < 3; i++) {
        expect(resolveOperatorRoleSelection("person", null, cfg, "mixed-case")).toEqual({
          effectiveRole: "guest",
          roleSource: "githubLogin",
        });
        expect(resolveOperatorRoleSelection("person", null, cfg, "missing")).toEqual({
          effectiveRole: "maintainer",
          roleSource: "default",
        });
      }
      expect(keys.mock.calls.filter(([value]) => value === assignments)).toHaveLength(1);
      const mutable: Record<string, string> = {};
      roles.assignments.byGithubLogin = mutable;
      setRuntimeConfigSnapshot(cfg);
      expect(resolveOperatorRolePolicyForAssignment("person", null, cfg, "mixed-case")).toEqual(
        roles.definitions.maintainer,
      );
      mutable[" Mixed-Case "] = "guest";
      expect(resolveOperatorRolePolicyForAssignment("person", null, cfg, "mixed-case")).toEqual(
        guestRole,
      );
      delete mutable[" Mixed-Case "];
      expect(resolveOperatorRoleSelection("person", null, cfg, "mixed-case").effectiveRole).toBe(
        "maintainer",
      );
    } finally {
      keys.mockRestore();
      clearRuntimeConfigSnapshot();
    }
  });

  it("resolves verified GitHub login assignments with explicit precedence and live config", () =>
    inState(async () => {
      const person = github(42, "Release-Operator");
      const unverified = ensureProfileForEmail("release-operator@example.test");
      const catalog = await prepareUserProfileCatalog();
      const cfg = roleConfig();
      const roles = expectDefined(cfg.gateway?.roles, "roles");
      roles.assignments = { byGithubLogin: { " release-OPERATOR ": "maintainer" } };
      using _ = { [Symbol.dispose]: catalog.release };

      expectRole(person.id, cfg, roles.definitions.maintainer);
      expectRole(unverified.id, cfg, guestRole);
      setUserProfileRole(person.id, "guest");
      invalidateOperatorRolePolicy(person.id);
      expectRole(person.id, cfg, guestRole);
      setUserProfileRole(person.id, "retired");
      invalidateOperatorRolePolicy(person.id);
      expectRole(person.id, cfg, roles.definitions.maintainer);
      expectRole(person.id, roleConfig(false), undefined);
      roles.assignments.byGithubLogin = {};
      publishOperatorRoleConfigChange({});
      expectRole(person.id, cfg, guestRole);
      let enumerations = 0;
      roles.assignments.byGithubLogin = new Proxy(
        {
          ...Object.fromEntries(
            Array.from({ length: 2_000 }, (_value, i) => [`person-${i}`, "guest"]),
          ),
          "release-operator": "maintainer",
        },
        {
          ownKeys(target) {
            enumerations += 1;
            return Reflect.ownKeys(target);
          },
        },
      );
      publishOperatorRoleConfigChange({});
      expectRole(person.id, cfg, roles.definitions.maintainer);
      roles.assignments.byGithubLogin["release-operator"] = "guest";
      expectRole(person.id, cfg, guestRole);
      roles.assignments.byGithubLogin["release-operator"] = "maintainer";
      expect(enumerations).toBe(0);
      const access = resolveGatewayOperatorAccessAuthority(person.id, cfg);
      expect(access?.gatewayAccessGrant).toBeNull();
      expect(hasCurrentGatewayOperatorAccess(access)).toBe(true);
      setDisplayName(person.id, "Release Operator");
      expect(hasCurrentGatewayOperatorAccess(access)).toBe(true);
      github(42, "Renamed-Operator");
      expectRole(person.id, cfg, guestRole);
      expect(hasCurrentGatewayOperatorAccess(access)).toBe(false);
      expect(access?.signal.aborted).toBe(true);
    }));

  it.each([
    { route: "Gateway", roleSource: "assigned" },
    { route: "Gateway", roleSource: "empty mapping" },
    { route: "CLI", roleSource: "assigned" },
    { route: "CLI", roleSource: "empty mapping" },
  ] as const)(
    "preserves $route $roleSource authority when an irrelevant GitHub login changes",
    ({ route, roleSource }) =>
      inState(async () => {
        const login = route === "Gateway" ? "Explicit-Operator" : "Cli-Operator";
        const person = github(43, login);
        if (roleSource === "assigned") {
          setUserProfileRole(person.id, "maintainer");
        }
        const cfg = roleConfig();
        const roles = expectDefined(cfg.gateway?.roles, "roles");
        roles.default = "maintainer";
        roles.assignments = {
          byGithubLogin: roleSource === "assigned" ? { [login.toLowerCase()]: "guest" } : {},
        };
        using cleanup = new DisposableStack();
        let assertCurrent: () => void;
        if (route === "Gateway") {
          cleanup.defer((await prepareUserProfileCatalog()).release);
          const context = createGatewayTestContext();
          context.getRuntimeConfig = () => cfg;
          const source = cleanup.use(
            await captureSource({
              client: identifiedClient(person.id),
              context,
              sourceAuthority: resolveGatewayOperatorAccessAuthority(person.id, cfg),
            }),
          );
          assertCurrent = () => {
            expectCurrent(source.authority);
            expectRole(person.id, cfg, roles.definitions.maintainer);
          };
        } else {
          const identity = { channelId: "slack", accountId: "default", senderId: "cli-operator" };
          linkUserChannelIdentity(person.id, identity);
          const authority = expectDefined(
            resolveChannelOperatorAdminAuthority(cfg, identity),
            "CLI authority",
          );
          assertCurrent = () => expect(authority.isCurrent(cfg)).toBe(true);
        }
        const renamedLogin = route === "Gateway" ? "Renamed-Explicit-Operator" : "CLI-Operator";
        github(43, renamedLogin);
        assertCurrent();
      }),
  );

  it.each(["invocation", "access", "gateway resolver"] as const)(
    "keeps independent %s dependencies separate while retaining inherited authority",
    (dependencyKind) =>
      inState(async () => {
        const { cfg, client, context: runtimeContext } = roleFixture();
        cfg.agents = modelDefaults("fixture/a");
        guestDefinition(cfg).modelPolicy = { allow: ["fixture/*"] };
        const context = { ...createGatewayTestContext(), ...runtimeContext };
        const controllers = [new AbortController(), new AbortController()];
        using captures = new DisposableStack();
        const capture = async (params: CaptureInput) =>
          captures.use(await captureSource(params)).authority;
        const [first, second] = await Promise.all(
          controllers.map(liveDependency).map((dependency) =>
            capture({
              client,
              context:
                dependencyKind === "gateway resolver"
                  ? {
                      getRuntimeConfig: context.getRuntimeConfig,
                      resolveGatewayContext: () =>
                        dependency.signal.aborted ? undefined : context,
                    }
                  : context,
              ...(dependencyKind === "invocation"
                ? { invocationAuthority: dependency }
                : dependencyKind === "access"
                  ? { sourceAuthority: dependency }
                  : {}),
            }),
          ),
        );
        const original = expectDefined(first, "first source");
        const independent = expectDefined(second, "independent source");
        if (dependencyKind === "invocation") {
          expect(independent.source).toBe(original.source);
          const transport = await capture({ client, context });
          expect(transport.source).toBe(original.source);
          expect(resolveReplyOperatorAuthorityKey(transport)).not.toBe(
            resolveReplyOperatorAuthorityKey(original),
          );
        }
        const originalKey = resolveReplyOperatorAuthorityKey(original);
        expect(resolveReplyOperatorAuthorityKey(independent)).not.toBe(originalKey);
        const narrowed = await capture({ client: narrowClient(client, original), context });
        const narrowedIndependent = await capture({
          client: narrowClient(client, independent),
          context,
        });
        expect(resolveReplyOperatorAuthorityKey(narrowedIndependent)).not.toBe(
          resolveReplyOperatorAuthorityKey(narrowed),
        );
        expect(narrowed.source).toBe(original.source);
        expect(narrowed.scopes).toEqual([]);
        expect(resolveReplyOperatorAuthorityKey(narrowed)).not.toBe(originalKey);
        expectModel(narrowed, "b", true);
        expectDefined(controllers[0], "first dependency").abort(new Error("dependency ended"));
        if (dependencyKind === "invocation") {
          expect(original.signal?.aborted).toBe(true);
          expect(narrowed.signal?.aborted).toBe(true);
        } else {
          expectCurrent(original);
          expectCurrent(narrowed);
        }
        expectCurrent(independent);
      }),
  );

  it.each([
    { ended: "request", independent: false },
    { ended: "access", independent: false },
    { ended: "access", independent: true },
  ] as const)(
    "keeps admitted access but honors request cancellation when $ended ends (independent: $independent)",
    ({ ended, independent }) =>
      inState(async () => {
        const { client, context } = roleFixture();
        const request = new AbortController();
        const access = new AbortController();
        const grant = { pluginId: "visitor-access", grantId: "synthetic-grant" };
        client.internal = {
          operatorAccessAuthority: {
            gatewayAccessGrant: grant,
            ...liveDependency(access),
          },
        };
        using captured = await captureSource({
          client,
          context,
          ...(independent ? { sourceAuthority: null } : {}),
          invocationAuthority: liveDependency(request),
        });
        expect(captured.authority.gatewayAccessGrant).toEqual(independent ? null : grant);
        const endedSource = ended === "request" ? request : access;
        const otherSource = ended === "request" ? access : request;
        endedSource.abort(new Error(`${ended} source ended`));
        expect(otherSource.signal.aborted).toBe(false);
        expectCurrent(captured.authority, ended === "request" ? "source ended" : undefined);
      }),
  );

  it.each(["admission", "invocation"] as const)(
    "retains started work on the %s owner's fence, never its start check",
    (owner) =>
      inState(async () => {
        const { client, context } = roleFixture();
        const facts = { startCheckPasses: true, fenceHolds: true };
        const invocation = {
          assertCurrent: () => {
            if (!facts.startCheckPasses) {
              throw new Error("role changed");
            }
          },
          assertFenceCurrent: () => {
            if (!facts.fenceHolds) {
              throw new Error("session changed");
            }
          },
        };
        using captured = await captureSource({
          client,
          context,
          ...(owner === "admission" ? { invocationAuthority: invocation } : {}),
        });
        const { authority } =
          owner === "admission"
            ? captured
            : retainGatewayOperatorInvocation(
                { authority: captured.authority, release() {} },
                invocation,
              );
        facts.startCheckPasses = false;
        authority.retain!()();
        facts.fenceHolds = false;
        expect(() => authority.retain!()).toThrow("session changed");
      }),
  );

  it("keeps admitted sources on a profile merge while new captures use the surviving profile", () =>
    inState(async () => {
      const source = ensureProfileForEmail("source-role@example.test");
      const target = ensureProfileForEmail("target-role@example.test");
      const unrelated = ensureProfileForEmail("unrelated-role@example.test");
      const cfg = roleConfig();
      const capture = (profileId: string) =>
        captureRole(profileId, { getRuntimeConfig: () => cfg });
      using original = await capture(source.id);
      using unaffected = await capture(unrelated.id);
      linkEmail("source-role@example.test", target.id);
      expectCurrent(original.authority);
      await expect(capture(source.id)).rejects.toThrow();
      expectCurrent(unaffected.authority);
      using fresh = await capture(target.id);
      expectCurrent(fresh.authority);
      expectCurrent(original.authority);
    }));
  it("keeps admitted authority on profile reassignment and refuses new admin requests", () =>
    inState(async () => {
      const { profile, cfg, client: reader, context } = roleFixture();
      setUserProfileRole(profile.id, "maintainer");
      const admin = identifiedClient(profile.id);
      admin.connect.scopes = ["operator.admin"];
      using source = await captureSource({ client: admin, context });
      expect(authorizeCurrentOperatorRoleScopes(admin, cfg)).toBeUndefined();

      setUserProfileRole(profile.id, "guest");
      invalidateOperatorRolePolicy(profile.id);
      expect(authorizeCurrentOperatorRoleScopes(admin, cfg)).toMatchObject({ code: "FORBIDDEN" });
      expect(authorizeCurrentOperatorRoleScopes(reader, cfg)).toBeUndefined();
      expectCurrent(source.authority);
      await expect(captureSource({ client: admin, context })).rejects.toThrow(
        "Your operator role changed",
      );
      const reconnected = identifiedClient(profile.id);
      reconnected.connect.scopes = ["operator.write"];
      expect(authorizeCurrentOperatorRoleScopes(reconnected, cfg)).toBeUndefined();
    }));
  it.each(["agents", "sessions", "sandbox"] as const)(
    "keeps admitted role policy after a committed %s change",
    (restriction) =>
      inState(async () => {
        const profile = ensureProfileForEmail("committed-role-source@example.test");
        const otherProfile = ensureProfileForEmail("committed-role-unaffected@example.test");
        setUserProfileRole(otherProfile.id, "maintainer");
        const initial = roleConfig();
        let committedConfig = initial;
        const context = {
          getRuntimeConfig: () => initial,
          getCommittedRuntimeConfig: () => committedConfig,
        };
        const capture = (profileId: string) => captureRole(profileId, context);
        using original = await capture(profile.id);
        using unaffected = await capture(otherProfile.id);
        using _ = {
          [Symbol.dispose]: expectDefined(original.authority.retain, "source retention")(),
        };
        original.release();
        const candidate = structuredClone(initial);
        const changedRole = guestDefinition(candidate);
        if (restriction === "agents") {
          changedRole.agents = [];
        } else if (restriction === "sessions") {
          changedRole.sessions.others = "none";
        } else {
          changedRole.sandbox = "required";
        }
        expect(
          authorizeCurrentOperatorRoleScopes(identifiedClient(profile.id), candidate),
        ).toBeUndefined();
        expect(original.authority.signal?.aborted).not.toBe(true);

        committedConfig = { ...initial, logging: { level: "debug" } };
        publishOperatorRoleConfigChange(context);
        expect(original.authority.signal?.aborted).not.toBe(true);
        committedConfig = candidate;
        publishOperatorRoleConfigChange({});
        expect(original.authority.signal?.aborted).not.toBe(true);
        publishOperatorRoleConfigChange(context);
        expectCurrent(original.authority);
        expect(original.authority.readCurrentRoleFacts?.().policy).toEqual(
          guestDefinition(initial),
        );
        using fresh = await capture(profile.id);
        expect(fresh.authority.readCurrentRoleFacts?.().policy).toEqual(changedRole);
        expectCurrent(unaffected.authority);
      }),
  );

  it("keeps captured model choices and applies changed choices to fresh requests", () =>
    inState(async () => {
      const guest = ensureProfileForEmail("model-guest@example.test");
      const staff = ensureProfileForEmail("model-staff@example.test");
      setUserProfileRole(staff.id, "maintainer");
      let cfg = roleConfig();
      cfg.agents = modelDefaults("fixture/primary", ["fixture/fallback"]);
      guestDefinition(cfg).modelPolicy = { deny: ["fixture/restricted-*"] };
      const context = { getRuntimeConfig: () => cfg };
      const capture = (profileId: string) => captureRole(profileId, context);
      using original = await capture(guest.id);
      using unaffected = await capture(staff.id);
      using primaryExecution = disposable(
        bindOperatorModelExecution(original.authority, modelRef("primary"))!,
      );
      using fallbackExecution = disposable(
        bindOperatorModelExecution(original.authority, modelRef("fallback"))!,
      );
      using _ = { [Symbol.dispose]: original.authority.retain!() };
      original.release();
      assertOperatorModelAllowed(original.authority, modelRef("primary"));
      cfg = { ...cfg, logging: { level: "debug" } };
      publishOperatorRoleConfigChange(context);
      expect(original.authority.signal?.aborted).not.toBe(true);
      const result = await runWithModelFallback({
        cfg,
        provider: "fixture",
        model: "primary",
        operatorAuthority: original.authority,
        manifestPlugins: [],
        skipAuthProfileRuntime: true,
        prepareCandidateChain: () => {
          cfg = {
            ...cfg,
            agents: modelDefaults("fixture/next", ["fixture/fallback", "fixture/restricted-new"]),
          };
          publishOperatorRoleConfigChange(context);
        },
        run: async (_provider, model) => model,
      });
      expect(result.result).toBe("primary");
      expectCurrent(primaryExecution);
      expectCurrent(fallbackExecution);
      expectCurrent(original.authority);
      expectModel(original.authority, "primary", true);
      expectModel(original.authority, "fallback", true);
      expectModel(original.authority, "next", false);
      expectModel(unaffected.authority, "restricted-new", true);
      using fresh = await capture(guest.id);
      expect(fresh.authority.modelPolicy?.models).toEqual([modelRef("next"), modelRef("fallback")]);
      expectModel(fresh.authority, "restricted-new", false);

      using narrowed = await captureSource({
        client: narrowClient(identifiedClient(staff.id), unaffected.authority),
        context,
      });
      cfg = structuredClone(cfg);
      expectDefined(cfg.gateway?.roles?.definitions.maintainer, "maintainer role").modelPolicy = {
        allow: ["fixture/b", "fixture/c"],
      };
      publishOperatorRoleConfigChange(context);
      expectCurrent(unaffected.authority);
      expect(narrowed.authority.scopes).toEqual([]);
      expectModel(narrowed.authority, "primary", true);
      expectModel(narrowed.authority, "b", true);
      expectModel(narrowed.authority, "c", true);
      fallbackExecution.release();
      expect(fallbackExecution.assertCurrent).toThrow("no longer active");
    }));

  it("reads committed role changes and deletion without a role cache or main-thread SQL", () =>
    inState(async () => {
      const { profile, cfg } = roleFixture();
      setUserProfileRole(profile.id, "maintainer");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const sql = observeMainThreadSql();
      try {
        expectRole(profile.id, cfg, cfg.gateway?.roles?.definitions.maintainer);
        sql.expectIdle();

        setUserProfileRole(profile.id, "guest");
        sql.clear();
        expectRole(profile.id, cfg, guestRole);
        expect(
          authorizeGatewaySessionCreation({ cfg, profileId: profile.id, agentId: "private-agent" }),
        ).toMatchObject({ code: "FORBIDDEN" });
        sql.expectIdle();

        // Model a committed owner deletion, including the same publication used by profile writers.
        runOpenClawStateWriteTransaction(({ db }) => {
          db.prepare("DELETE FROM user_profiles WHERE id = ?").run(profile.id);
          publishUserProfileAuthorityChange(db, profile.id);
          publishUserProfilesChange(db, profile.id);
        });
        sql.clear();
        expect(() => resolveOperatorRolePolicyForProfile(profile.id, cfg)).toThrow(
          "user profile not found",
        );
        sql.expectIdle();
      } finally {
        sql.restore();
      }
    }));

  it("checks recorded channel attribution only when role enforcement is enabled", () =>
    inState(async () => {
      const { profile, cfg } = roleFixture();
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      guestDefinition(cfg).sandbox = "required";
      setUserProfileRole(profile.id, "maintainer");
      const identity = {
        channelId: "discord",
        accountId: "team-bot",
        senderId: "channel-creator",
      };
      const actor = {
        type: "human",
        source: "channel",
        id: identity.senderId,
        delegatedBy: { type: "human", source: "profile", id: profile.id },
      } as const;
      const requester = { version: 1 as const, channel: "discord", ...identity };

      const linked = {
        identity,
        profileId: profile.id,
        displayName: null,
        role: null,
        emails: [],
        loginIdentities: [],
      };
      let current = true;
      const authorityBinding = Object.assign(() => current, { transferable: {} as never });
      const authority = vi
        .spyOn(userChannelIdentityOperations, "prepareUserChannelIdentityAuthority")
        .mockResolvedValue({
          linked,
          isCurrent: authorityBinding,
        });
      try {
        const prepared = await prepareCronCreatorSandbox(cfg, {
          actor,
          channelRequester: requester,
        });
        expect(prepared.sandbox).toBeUndefined();
        current = false;
        expect(prepared.assertCurrent).toThrow(
          expect.objectContaining({ refusal: "requester-access-ended" }),
        );

        authority.mockClear();
        await expect(
          prepareCronCreatorSandbox(cfg, {
            actor,
            channelRequester: { ...requester, senderId: "different-sender" },
          }),
        ).rejects.toMatchObject({ refusal: "automation-channel-owner-unrecorded" });
        expect(authority).not.toHaveBeenCalled();

        current = true;
        for (const resolved of [
          undefined,
          { linked: { ...linked, profileId: "another-profile" }, isCurrent: authorityBinding },
        ]) {
          authority.mockResolvedValueOnce(resolved);
          await expect(
            prepareCronCreatorSandbox(cfg, { actor, channelRequester: requester }),
          ).rejects.toMatchObject({ refusal: "requester-access-ended" });
        }
        authority.mockClear();
        const legacyActor = { type: "human", source: "channel", id: identity.senderId } as const;
        const noDefault = structuredClone(cfg);
        delete noDefault.gateway?.roles?.default;
        for (const config of [cfg, noDefault]) {
          await expect(
            prepareCronCreatorSandbox(config, { actor: legacyActor, channelRequester: requester }),
          ).rejects.toMatchObject({
            refusal: "automation-channel-owner-unrecorded",
            message: expect.stringContaining(
              "select an owner on the Automations page, or recreate the automation from a linked chat",
            ),
          });
        }
        await expect(prepareCronCreatorSandbox({}, { actor: legacyActor })).resolves.toEqual({
          sandbox: undefined,
        });
        expect(authority).not.toHaveBeenCalled();
      } finally {
        authority.mockRestore();
      }
    }));

  it("keeps human-derived sandbox restrictions separate from profile provenance", () =>
    inState(async () => {
      const { profile, cfg } = roleFixture();
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      guestDefinition(cfg).sandbox = "required";
      const sandbox = (
        actor: NonNullable<Parameters<typeof resolveCreatorSandbox>[1]>["actor"],
        config = cfg,
      ) => resolveCreatorSandbox(config, { actor });
      const human = { type: "human", source: "profile", id: profile.id } as const;
      for (const source of ["profile", "channel", "unknown"] as const) {
        expect(sandbox({ ...human, source })).toBe("required");
      }
      expect(sandbox({ ...human, id: GATEWAY_OWNER_PROFILE_ID })).toBeUndefined();
      expect(sandbox({ type: "agent", id: profile.id })).toBeUndefined();
      expect(sandbox({ type: "system", id: profile.id })).toBeUndefined();
      expect(sandbox({ type: "human", source: "unknown" })).toBeUndefined();
      expect(sandbox(human, {})).toBeUndefined();
      setUserProfileRole(profile.id, "maintainer");
      invalidateOperatorRolePolicy(profile.id);
      expect(sandbox(human)).toBeUndefined();
    }));

  it("authorizes only configured agents and rejects unidentified operators", () =>
    inState(async () => {
      const { profile, cfg } = roleFixture();
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const denied = { sessions: { others: "none" }, agents: [], scopes: [] };
      expect(resolveOperatorRolePolicyForProfile("unread-profile", {})).toBeUndefined();
      expect(resolveOperatorRolePolicyForProfile(undefined, cfg)).toEqual(denied);
      expect(resolveOperatorRolePolicy(null, cfg)).toEqual(denied);
      type WithoutConfig<T> = T extends unknown ? Omit<T, "cfg"> : never;
      const create = (
        input: WithoutConfig<Parameters<typeof authorizeGatewaySessionCreation>[0]>,
      ) => authorizeGatewaySessionCreation({ cfg, ...input });
      expect(create({ profileId: profile.id, agentId: "guest-agent" })).toBeUndefined();
      expect(create({ profileId: profile.id, agentId: "private-agent" })).toMatchObject({
        code: "FORBIDDEN",
        message: expect.stringContaining("private-agent"),
      });
      expect(create({ profileId: undefined, agentId: "private-agent" })).toMatchObject({
        code: "FORBIDDEN",
      });
      expect(create({ actor: { kind: "system" }, agentId: "private-agent" })).toBeUndefined();
      const trackedOperator = identifiedClient(profile.id);
      const identity = trackedOperator.authenticatedUserProfile!;
      identity.displayName = "profile-other";
      const actor = () => resolveGatewayOperatorRoleActor(trackedOperator);
      expect(actor()).toEqual({ kind: "operator", profileId: profile.id });
      identity.profileId = "profile-next";
      expect(actor()).toEqual({ kind: "operator", profileId: "profile-next" });
      trackedOperator.internal = {
        syntheticClient: true,
        operatorRoleActor: { kind: "operator", profileId: profile.id },
      };
      expect(actor()).toEqual({ kind: "operator", profileId: profile.id });
      delete trackedOperator.authenticatedUserProfile;
      expect(create({ client: trackedOperator, agentId: "private-agent" })).toMatchObject({
        code: "FORBIDDEN",
      });
      expect(resolveOperatorRolePolicy(trackedOperator, cfg)).toEqual(guestRole);
      trackedOperator.internal.operatorRoleActor = { kind: "system" };
      expect(actor()).toEqual({ kind: "system" });
      expect(create({ client: trackedOperator, agentId: "private-agent" })).toBeUndefined();
      expect(resolveOperatorRolePolicy(trackedOperator, cfg)).toBeUndefined();
      trackedOperator.internal = undefined;
      trackedOperator.authenticatedUserId = "profile-unverified";
      expect(actor()).toBeUndefined();
      expect(resolveGatewayOperatorRoleActor(null)).toBeUndefined();
      expect(resolveGatewayOperatorRoleActor(undefined)).toBeUndefined();
      const ownerId = GATEWAY_OWNER_PROFILE_ID;
      expect(resolveGatewayOperatorRoleActor(identifiedClient(ownerId))).toBeUndefined();
      expect(resolveOperatorRolePolicy(identifiedClient(ownerId), cfg)).toBeUndefined();
      expect(resolveOperatorRolePolicyForProfile(ownerId, cfg)).toBeUndefined();
      expect(resolveOperatorRolePolicyForAssignment(ownerId, "guest", cfg, null)).toBeUndefined();
    }));
});

it("leaves nonmembers unchanged with an assigned role but no default", () =>
  inState(async () => {
    const cfg = roleConfig(false);
    const profile = ensureProfileForEmail("catalog@example.test");
    const catalog = await prepareUserProfileCatalog();
    try {
      expect(resolveOperatorRolePolicyForProfile(profile.id, cfg)).toBeUndefined();
      expect(
        resolveOperatorRolePolicyForAssignment(profile.id, "guest", cfg, null),
      ).toBeUndefined();
      expect(resolveOperatorRoleSelection(profile.id, "guest", cfg, null)).toEqual({
        roleSource: "default",
      });
      expect(resolveOperatorRolePolicyForAssignment(undefined, "guest", cfg, null)).toBeUndefined();
      expect(
        authorizeGatewaySessionCreation({ cfg, profileId: undefined, agentId: "private" }),
      ).toBeUndefined();
    } finally {
      catalog.release();
    }
  }));

it("uses the profile role for members and leaves owner devices uncapped", () =>
  inState(async () => {
    const cfg = roleConfig(false);
    const profile = ensureProfileForEmail("member@example.test");
    cfg.gateway!.openclawId = { enabled: true };
    linkOpenClawIdUserProfile({ profileId: profile.id, accountId: "member", email: null }, {});
    setOpenClawIdMemberAccountLookup((accountId) => accountId === "member");
    setUserProfileRole(profile.id, "guest");
    const catalog = await prepareUserProfileCatalog();
    try {
      for (const principal of [
        { kind: "owner", peerKey: "iroh:owner" },
        { kind: "member", peerKey: "iroh:member", accountId: "member", role: "unrelated-label" },
      ] satisfies OpenClawIdTunnelPrincipal[]) {
        setOpenClawIdTunnelPrincipalLookup(() => principal);
        const client = identifiedClient(profile.id);
        client.internal = { openclawIdPrincipal: principal };
        expect(resolveOperatorRolePolicy(client, cfg)).toEqual(
          principal.kind === "owner" ? undefined : guestRole,
        );
      }
    } finally {
      catalog.release();
      setOpenClawIdTunnelPrincipalLookup(undefined);
      setOpenClawIdMemberAccountLookup(undefined);
    }
  }));

it("fails closed for members without a catalog without changing independent local authority", () =>
  inState(async () => {
    const cfg: OpenClawConfig = { gateway: { openclawId: { enabled: true } } };
    const profile = ensureProfileForEmail("catalog-missing@example.test");
    const catalog = await prepareUserProfileCatalog();
    try {
      const client = identifiedClient(profile.id);
      client.internal = {
        openclawIdPrincipal: {
          kind: "member",
          peerKey: "iroh:member",
          accountId: "member",
          role: "operator",
        },
      };
      setOpenClawIdTunnelPrincipalLookup(() => client.internal?.openclawIdPrincipal);
      expect(resolveOperatorRolePolicy(client, cfg)?.scopes).toEqual([]);
      expect(resolveOperatorRolePolicyForAssignment(profile.id, null, cfg, null)).toBeUndefined();
      expect(
        resolveOperatorRolePolicyForAssignment(GATEWAY_OWNER_PROFILE_ID, null, cfg, null),
      ).toBeUndefined();
    } finally {
      catalog.release();
      setOpenClawIdTunnelPrincipalLookup(undefined);
      setOpenClawIdMemberAccountLookup(undefined);
    }
  }));
