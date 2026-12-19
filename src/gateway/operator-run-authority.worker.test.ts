import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import { classifySqliteMutation } from "../infra/sqlite-schema-mutation.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { ensureSkillLibrarySchema } from "../skills/library/store.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { getOpenClawStateFeatureSchemaSql } from "../state/openclaw-state-feature-schema.js";
import * as profileReader from "../state/user-profile-list.js";
import { setCanonicalUserProfileRole } from "../state/user-profile-writes.js";
import { linkEmail, setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureAgentTurnPrincipal } from "./agent-turn/principal.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import {
  authorizeWsControlUiGatewayConnect,
  authorizeControlUiReadHttpGatewayConnect,
} from "./auth.js";
import { markGatewayIngressTransport } from "./ingress-attribution.js";
import { MEMBER_ROLE_PRESETS } from "./openclaw-id/member-role-presets.test-support.js";
import { createTunnelChannelOwner } from "./openclaw-id/tunnel-channel-owner.js";
import {
  isOpenClawIdTunnelPrincipalCurrent,
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import { prepareOperatorAdmission, decideOperatorAdmission } from "./operator-admission.js";
import {
  invalidateOperatorRolePolicy,
  publishOperatorRoleConfigChange,
  resolveOperatorRolePolicy,
} from "./operator-role-policy.js";
import {
  captureChannelOperatorRunAuthority,
  prepareGatewayOperatorRunAuthority,
} from "./operator-run-authority.js";
import {
  registerIngressPrincipalRecovery,
  restoreIngressPrincipalRecovery,
} from "./remote-ingress-principal-recovery.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import {
  dispatchGatewayMethodInProcess,
  withOperatorToolGatewayAuthority,
} from "./server-plugin-in-process-dispatch.js";
import {
  createContext,
  createOperatorClient,
} from "./server-plugin-in-process-dispatch.test-support.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
  requestFrame,
} from "./server/ws-connection/authenticated-request-dispatch.test-support.js";

function modelRef(model: string) {
  return { provider: "fixture", model };
}

function expectModels(
  authority: Awaited<ReturnType<typeof capture>>["authority"],
  expected: boolean[],
) {
  expect(["a", "b", "c"].map((model) => authority.modelPolicy?.allows(modelRef(model)))).toEqual(
    expected,
  );
}
async function capture(options: Parameters<typeof prepareGatewayOperatorRunAuthority>[0]) {
  return expectDefined(await prepareGatewayOperatorRunAuthority(options), "operator authority");
}
function abortAuthority(controller: AbortController) {
  return { signal: controller.signal, assertCurrent: () => controller.signal.throwIfAborted() };
}

type OperatorFixture = ReturnType<typeof operatorFixture>;
function operatorFixture(scopes: GatewayOperatorRoleDefinition["scopes"] = ["operator.read"]) {
  const profile = ensureProfileForEmail("operator@example.test");
  return {
    profile,
    client: createOperatorClient({ profileId: profile.id, scopes }),
    context: createContext(),
  };
}
function withOperator(
  run: (fixture: OperatorFixture) => Promise<void>,
  scopes?: GatewayOperatorRoleDefinition["scopes"],
) {
  return withOpenClawTestState({ scenario: "minimal" }, () => run(operatorFixture(scopes)));
}
function readerConfig(scopes: GatewayOperatorRoleDefinition["scopes"], withDenied = false) {
  const reader: GatewayOperatorRoleDefinition = {
    sessions: { others: "none" },
    agents: [],
    scopes,
    modelPolicy: { allow: ["fixture/a", "fixture/b"] },
  };
  const denied: GatewayOperatorRoleDefinition = {
    agents: [],
    scopes: [],
    sessions: { others: "none" },
  };
  return {
    agents: { defaults: { model: "fixture/a" } },
    gateway: {
      roles: { default: "reader", definitions: { reader, ...(withDenied ? { denied } : {}) } },
    },
  } satisfies OpenClawConfig;
}
function registerProof(
  context: OperatorFixture["context"],
  name: string,
  scope: "operator.read" | "operator.write",
  handler: (options: GatewayRequestHandlerOptions) => void,
) {
  context.getGatewayMethodRegistry = createContext([
    [name, scope, "proof", handler],
  ]).getGatewayMethodRegistry;
}
function scoped<T>({ client, context }: OperatorFixture, run: () => T) {
  return withPluginRuntimeGatewayRequestScope(
    { client, context, isWebchatConnect: () => false },
    run,
  );
}
function dispatch(name: string) {
  return dispatchGatewayMethodInProcess(
    name,
    {},
    { disableSyntheticClient: true, requireScopedClient: true },
  );
}
function toolAuthority() {
  return expectDefined(
    getPluginRuntimeGatewayRequestScope()?.client?.internal?.operatorRunAuthority,
    "operator tool authority",
  );
}

it.each(["unprofiled backend", "synthetic owner"] as const)(
  "does not mint durable operator authority for an authenticated %s",
  async (source) => {
    const client = createOperatorClient({
      profileId: GATEWAY_OWNER_PROFILE_ID,
      scopes: ["operator.admin"],
    });
    client.authenticatedUserId = undefined;
    client.internal = {
      authenticatedOperator: true,
      operatorRoleActor: { kind: "system" },
      ...(source === "synthetic owner" ? { syntheticClient: true } : {}),
    };
    if (source === "unprofiled backend") {
      client.authenticatedUserProfile = undefined;
      client.connect.client.id = GATEWAY_CLIENT_IDS.GATEWAY_CLIENT;
      client.connect.client.mode = GATEWAY_CLIENT_MODES.BACKEND;
    }
    await expect(
      prepareGatewayOperatorRunAuthority({
        client,
        context: { getRuntimeConfig: () => ({}) },
      }),
    ).resolves.toBeUndefined();
  },
);

it("keeps admitted work when its ingress owner changes and refuses new admission as unavailable", () =>
  withOperator(async ({ profile, client, context }) => {
    const source = new AbortController();
    const owner = {
      signal: source.signal,
      assertCurrent: () => source.signal.throwIfAborted(),
      resume: async (audienceId: string) => ({
        audienceId,
        recoveryId: "accepted-consent",
        principal: { kind: "person" as const, profileId: profile.id },
        operatorScopeCeiling: ["operator.read"],
        signal: source.signal,
        assertCurrent: () => source.signal.throwIfAborted(),
      }),
    };
    registerIngressPrincipalRecovery(context, "queued-app", owner);
    const restored = await restoreIngressPrincipalRecovery(
      context,
      { pluginId: "queued-app", audienceId: "queued-person", recoveryId: "accepted-consent" },
      profile.id,
      ["operator.read"],
    );
    const captured = await capture({ client, context, sourceAuthority: restored });
    try {
      registerIngressPrincipalRecovery(context, "queued-app", { ...owner });
      const next = capture({ client, context, sourceAuthority: restored });
      await expect(next).rejects.toBeInstanceOf(GatewayDispatchUnavailableError);
      await expect(next).rejects.toMatchObject({
        retryable: true,
        message: expect.stringContaining("owner changed"),
      });
      expect(restored.signal.aborted).toBe(false);
      expect(captured.authority.signal?.aborted).not.toBe(true);
      source.abort(new Error("ingress grant retired"));
      expect(captured.authority.signal?.aborted).not.toBe(true);
    } finally {
      captured.release();
      restored.release();
      source.abort();
    }
  }));

it("prepares a warm skill library without DDL after the tool caller's initiating request closes", () =>
  withOperator(
    async ({ profile, client, context }) => {
      const database = openOpenClawStateDatabase();
      database.db.exec(getOpenClawStateFeatureSchemaSql("skill_library_entries"));
      const request = await capture({ client, context });
      const releaseTool = expectDefined(request.authority.retain, "tool retention")();
      client.internal = { operatorRunAuthority: request.authority };
      registerProof(context, "libraryProof.prepare", "operator.write", ({ respond }) => {
        ensureSkillLibrarySchema({ database }, () => request.authority.signal?.throwIfAborted());
        respond(true, { profileId: request.authority.profileId });
      });
      const schemaMutations: string[] = [];
      const observation = observeHostDataSql((sql, db) => {
        if (db === database.db && classifySqliteMutation(sql, "batch").mainSchemaChange) {
          schemaMutations.push(sql);
        }
      });
      try {
        request.release();
        await expect(
          scoped({ profile, client, context }, () => dispatch("libraryProof.prepare")),
        ).resolves.toEqual({ profileId: profile.id });
        expect(schemaMutations).toEqual([]);
      } finally {
        observation.restore();
        releaseTool();
        request.release();
      }
    },
    ["operator.write"],
  ));

it("keeps gateway and channel role facts immutable while honoring explicit lifecycle cancellation", () =>
  withOperator(async ({ profile, client, context }) => {
    const principal = expectDefined(captureAgentTurnPrincipal(client), "captured principal");
    const source = new AbortController();
    const sourceAuthority = abortAuthority(source);
    const captured = await capture({
      client: principal,
      context,
      invocationAuthority: sourceAuthority,
    });
    using _ = { [Symbol.dispose]: captured.release };
    const channel = captureChannelOperatorRunAuthority({
      profileId: profile.id,
      canonicalIdentity: null,
      assignedRole: null,
      scopes: ["operator.read"],
      gatewayAccessGrant: null,
      getRuntimeConfig: context.getRuntimeConfig,
      ...sourceAuthority,
    });
    const authorities = [captured.authority, channel];
    const readers = authorities.map((authority) =>
      expectDefined(authority.readCurrentRoleFacts, "role reader"),
    );
    for (const read of readers) {
      const facts = read();
      expect(facts.assignedRole).toBeNull();
      expect(facts.githubLogin ?? null).toBeNull();
      Object.assign(facts, { assignedRole: "owner", githubLogin: "changed" });
      expect(read()).toMatchObject({ assignedRole: null, githubLogin: null });
    }
    source.abort(new Error("Stop requested"));
    for (const authority of authorities) {
      expect(authority.signal?.aborted).toBe(true);
    }
  }));

it("admits channel role and model policy once while retaining explicit cancellation", () =>
  withOperator(async ({ profile, context }) => {
    const config = readerConfig(["operator.read"]);
    context.getRuntimeConfig = () => config;
    const lifecycle = new AbortController();
    const input = {
      profileId: profile.id,
      canonicalIdentity: null,
      assignedRole: "reader",
      scopes: ["operator.read"],
      gatewayAccessGrant: null,
      getRuntimeConfig: context.getRuntimeConfig,
      signal: lifecycle.signal,
    };
    const admitted = captureChannelOperatorRunAuthority(input);
    Object.assign(config.gateway.roles.definitions.reader, {
      modelPolicy: { allow: ["fixture/b", "fixture/c"] },
      sandbox: "required",
      agents: ["restricted"],
    });
    publishOperatorRoleConfigChange(context);
    expectModels(admitted, [true, true, false]);
    expect(admitted.rolePolicy).toMatchObject({ sandboxRequired: false, agents: [] });
    expect(admitted.readCurrentRoleFacts?.().policy?.modelPolicy).toEqual({
      allow: ["fixture/a", "fixture/b"],
    });
    const next = captureChannelOperatorRunAuthority(input);
    expectModels(next, [false, true, true]);
    expect(next.rolePolicy).toMatchObject({ sandboxRequired: true, agents: ["restricted"] });
    lifecycle.abort(new Error("channel work cancelled"));
    expect(admitted.signal?.aborted).toBe(true);
    expect(next.signal?.aborted).toBe(true);
  }));

it("keeps admitted role authority after access revocation and refuses the next request", () =>
  withOperator(async ({ profile, client, context }) => {
    setUserProfileRole(profile.id, "reader");
    const config = readerConfig(["operator.read"]);
    context.getRuntimeConfig = () => config;
    const source = new AbortController();
    const sourceAuthority = abortAuthority(source);
    client.internal = { ...client.internal, operatorAccessAuthority: sourceAuthority };
    const captured = await capture({ client, context });
    using _ = { [Symbol.dispose]: captured.release };
    const retained = {
      ...client,
      internal: { ...client.internal, operatorRunAuthority: captured.authority },
    };
    expect(resolveOperatorRolePolicy(retained, config)).toEqual(
      config.gateway.roles.definitions.reader,
    );
    source.abort(new Error("access grant ended"));
    expect(captured.authority.signal?.aborted).not.toBe(true);
    expect(resolveOperatorRolePolicy(retained, config)).toEqual(
      config.gateway.roles.definitions.reader,
    );
    await expect(capture({ client, context })).rejects.toThrow("access grant ended");
  }));

it("keeps captured role grants when current grants change and refuses a fresh capture", () =>
  withOperator(async ({ profile, client, context }) => {
    setUserProfileRole(profile.id, "reader");
    const config = readerConfig([
      "operator.read",
      "operator.talk",
      "operator.pairing",
      "operator.approvals",
      "operator.questions",
      "operator.sessions.read",
    ]);
    context.getRuntimeConfig = () => config;
    client.connect.scopes = [" operator.read ", " \t"];
    const captured = await capture({ client, context });
    using _ = { [Symbol.dispose]: captured.release };
    const role = config.gateway.roles.definitions.reader;
    const grants = role.scopes;
    grants[0] = "operator.sessions.read";
    await expect(capture({ client, context })).rejects.toThrow("Your operator role changed");
  }));

it("keeps an admitted role-free policy when named roles are enabled", () =>
  withOperator(async ({ client, context }) => {
    let config: OpenClawConfig = {};
    context.getRuntimeConfig = () => config;
    const captured = await capture({ client, context });
    using _ = { [Symbol.dispose]: captured.release };
    const retained = { ...client, internal: { operatorRunAuthority: captured.authority } };
    config = readerConfig([]);
    expect(resolveOperatorRolePolicy(retained, config)).toBeUndefined();
    await expect(capture({ client, context })).rejects.toThrow("Your operator role changed");
  }));

it.each(["capture", "operator tool"])(
  "prepares %s profile authority without parent data SQL",
  (entry) =>
    withOperator(async ({ profile, context }) => {
      setUserProfileRole(profile.id, "reader");
      const sourceScopes: GatewayOperatorRoleDefinition["scopes"] =
        entry === "operator tool" ? ["operator.read", "operator.write"] : ["operator.read"];
      const client = createOperatorClient({ profileId: profile.id, scopes: sourceScopes });
      let cfg: OpenClawConfig = readerConfig(sourceScopes);
      context.getRuntimeConfig = () => cfg;
      registerProof(
        context,
        "profileProof.current",
        "operator.read",
        ({ client: dispatchedClient, respond }) => {
          const authority = expectDefined(
            dispatchedClient?.internal?.operatorRunAuthority,
            "dispatched operator authority",
          );
          respond(true, { profileId: authority.profileId });
        },
      );
      const sql = observeHostDataSql();
      try {
        if (entry === "capture") {
          const retained = await capture({ client, context });
          const { authority } = retained;
          using _ = { [Symbol.dispose]: retained.release };

          expect(authority.modelPolicy?.allows(modelRef("a"))).toBe(true);
          cfg = {
            ...cfg,
            agents: { defaults: { model: { primary: "fixture/b", fallbacks: ["fixture/a"] } } },
          };
          publishOperatorRoleConfigChange(context);
          expect(authority.modelPolicy?.models).toEqual([modelRef("a"), modelRef("b")]);
          cfg = structuredClone(cfg);
          expectDefined(cfg.gateway?.roles?.definitions.reader, "reader role").modelPolicy = {
            allow: ["fixture/b", "fixture/c"],
          };
          publishOperatorRoleConfigChange(context);
          expect(authority.signal?.aborted).not.toBe(true);
          expectModels(authority, [true, true, false]);
          const release = expectDefined(authority.retain, "operator retention")();
          retained.release();
          release();
          expect(authority.retain).toThrow("Operator execution ended.");
        } else {
          await scoped({ profile, client, context }, () =>
            withOperatorToolGatewayAuthority({ scopes: ["operator.read"] }, async () => {
              const authority = toolAuthority();
              expect(authority.profileId).toBe(profile.id);
              await withOperatorToolGatewayAuthority(
                { scopes: ["operator.read"], operatorRunAuthority: authority },
                async () => {
                  const narrowed = toolAuthority();
                  expect(narrowed.scopes).toEqual(["operator.read"]);
                  await expect(dispatch("profileProof.current")).resolves.toEqual({
                    profileId: profile.id,
                  });
                },
              );
            }),
          );
        }
        expect(sql.queries).toEqual([]);
      } finally {
        sql.restore();
      }
    }),
);

it.each([
  "client",
  "gateway",
  "source",
  "invocation",
  "profile",
  "role",
  "role restored",
  "policy downgraded",
  "policy restored",
  "unrelated policy",
  "target alias",
  "model policy widened",
  "model policy narrowed",
  "model policy restored",
] as const)(
  "keeps current authority through %s while operator source preparation is pending",
  (revocation) =>
    withOperator(async ({ profile, client, context }) => {
      const target = ensureProfileForEmail("preparing-target@example.test");
      setUserProfileRole(profile.id, "reader");
      const cfg = readerConfig(["operator.read"], true);
      let currentConfig = cfg;
      context.getRuntimeConfig = () => currentConfig;
      let currentGateway = context;
      context.resolveGatewayContext = () => currentGateway;
      let connected = true;
      const source = new AbortController();
      const invocation = new AbortController();
      const entered = createDeferredCore();
      const resume = createDeferredCore();
      const prepare = profileReader.prepareUserProfileIdentity;
      const spy = vi
        .spyOn(profileReader, "prepareUserProfileIdentity")
        .mockImplementation(async (...args) => {
          const prepared = await prepare(...args);
          entered.resolve();
          await resume.promise;
          return prepared;
        });
      const sideEffect = vi.fn();
      const pending = prepareGatewayOperatorRunAuthority({
        client,
        context,
        hasCurrentClientAuthority: () => connected,
        sourceAuthority: abortAuthority(source),
        invocationAuthority: abortAuthority(invocation),
      }).then((captured) => {
        using _ = captured ? { [Symbol.dispose]: captured.release } : undefined;

        if (revocation.startsWith("model policy")) {
          const authority = expectDefined(captured, "prepared model authority").authority;
          expect(authority.signal?.aborted).not.toBe(true);
          expectModels(authority, [
            revocation !== "model policy narrowed",
            true,
            revocation !== "model policy restored",
          ]);
        }
        sideEffect();
      });
      const allowed =
        ["role restored", "policy restored", "unrelated policy", "target alias"].includes(
          revocation,
        ) || revocation.startsWith("model policy");
      const checked = allowed
        ? expect(pending).resolves.toBeUndefined()
        : expect(pending).rejects.toThrow();
      try {
        await entered.promise;
        const changePolicy = () => {
          currentConfig = structuredClone(cfg);
          const roles = currentConfig.gateway.roles.definitions;
          if (revocation.startsWith("model policy")) {
            roles.reader.modelPolicy = {
              allow:
                revocation === "model policy widened"
                  ? ["fixture/a", "fixture/b", "fixture/c"]
                  : ["fixture/b", "fixture/c"],
            };
          } else {
            roles[revocation === "unrelated policy" ? "denied" : "reader"] = {
              agents: [],
              scopes: [],
              sessions: { others: "none" },
              sandbox: "required",
            };
          }
          publishOperatorRoleConfigChange(context);
          if (revocation.endsWith("restored")) {
            currentConfig = cfg;
            publishOperatorRoleConfigChange(context);
          }
        };
        const mutations = {
          client: () => (connected = false),
          gateway: () => (currentGateway = createContext()),
          source: () => source.abort(new Error("source ended")),
          invocation: () => invocation.abort(new Error("invocation ended")),
          profile: () => linkEmail("operator@example.test", target.id),
          role: () => setUserProfileRole(profile.id, "denied"),
          "target alias": () => linkEmail("preparing-target@example.test", profile.id),
          "role restored": async () => {
            for (const role of ["denied", "reader"]) {
              await setCanonicalUserProfileRole(profile.id, role, {
                onCommitted: invalidateOperatorRolePolicy,
              });
            }
          },
          "policy downgraded": changePolicy,
          "policy restored": changePolicy,
          "unrelated policy": changePolicy,
          "model policy widened": changePolicy,
          "model policy narrowed": changePolicy,
          "model policy restored": changePolicy,
        };
        if (revocation === "role restored") {
          await mutations[revocation]();
        } else {
          mutations[revocation]();
        }
        resume.resolve();
        await checked;
        expect(sideEffect).toHaveBeenCalledTimes(allowed ? 1 : 0);
      } finally {
        resume.resolve();
        await pending.catch(() => {});
        spy.mockRestore();
      }
    }),
);

it("keeps admitted sources across alias additions and source merges", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const source = ensureProfileForEmail("alias-source@example.test");
    const target = ensureProfileForEmail("alias-target@example.test");
    const other = ensureProfileForEmail("alias-other@example.test");
    const context = createContext();
    const captures = await Promise.all(
      [source, target, other].map((profile) =>
        prepareGatewayOperatorRunAuthority({
          client: createOperatorClient({ profileId: profile.id, scopes: ["operator.read"] }),
          context,
        }),
      ),
    );
    try {
      linkEmail("alias-source@example.test", target.id);
      await expect(
        prepareGatewayOperatorRunAuthority({
          client: createOperatorClient({ profileId: source.id, scopes: ["operator.read"] }),
          context,
        }),
      ).rejects.toThrow();
    } finally {
      captures.forEach((captured) => captured?.release());
    }
  }));

it("uses the profile grant independently of membership role labels", async () => {
  await withOperator(
    async ({ profile, client, context }) => {
      const cfg: OpenClawConfig = {
        gateway: {
          roles: {
            default: "reader",
            definitions: {
              reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "view" } },
            },
          },
        },
      };
      cfg.gateway!.roles!.definitions = {
        ...cfg.gateway!.roles!.definitions,
        ...MEMBER_ROLE_PRESETS,
      };
      setUserProfileRole(profile.id, "operator");
      setRuntimeConfigSnapshot(cfg);
      context.getRuntimeConfig = () => cfg;
      const admitted: OpenClawIdTunnelPrincipal = {
        kind: "member",
        peerKey: "iroh:run-member",
        accountId: "acct_op",
        role: "operator",
      };
      let current = admitted;
      client.internal = {
        ...client.internal,
        authenticatedOperator: true,
        openclawIdPrincipal: admitted,
      };
      client.authPolicy = captureGatewayAuthPolicy(cfg, {
        role: "operator",
        authMethod: "trusted-proxy",
      });
      setOpenClawIdTunnelPrincipalLookup(() => current);
      try {
        const accepted = await capture({ client, context });
        try {
          const retained = { ...client, internal: { operatorRunAuthority: accepted.authority } };
          expect(resolveOperatorRolePolicy(retained, cfg)?.scopes).toContain("operator.write");
          current = { ...admitted, role: "viewer" };
          expect(resolveOperatorRolePolicy(retained, cfg)?.scopes).toContain("operator.write");
          const fresh = await capture({ client, context });
          fresh.release();
        } finally {
          accepted.release();
        }
      } finally {
        setOpenClawIdTunnelPrincipalLookup(undefined);
      }
    },
    ["operator.read", "operator.write"],
  );
});

it("retains a verified owner channel through HTTP, WS and live operator admission without peer lookup", async () => {
  await withOperator(
    async ({ client, context }) => {
      const peerKey = `iroh:${"ab".repeat(32)}` as const;
      const channel = createTunnelChannelOwner(
        async () => ({
          challenge: new Uint8Array(4659),
          finish: async () => ({
            receipt: new Uint8Array(4627),
            isCurrent: () => true,
            grant: {
              v: 2,
              role: "owner",
              clawId: "studio",
              generation: "g1",
              grantId: "owner-1",
              scopeDigest: "scope",
              bindingDigest: "binding",
              accountId: "owner",
            },
          }),
        }),
        vi.fn(),
      );
      await channel.receive({
        type: "channel-hello",
        id: 1,
        clientKey: peerKey,
        serverKey: `iroh:${"cd".repeat(32)}`,
        channelBinding: new Uint8Array(32),
        hello: new Uint8Array(32),
      });
      await channel.receive({ type: "channel-response", id: 1, response: new Uint8Array(4691) });
      const principal = expectDefined(channel.resolve(1, peerKey), "verified owner");
      const request = () => {
        const req = new IncomingMessage(new Socket());
        req.headers.host = "studio.example.test";
        markGatewayIngressTransport(req, {
          kind: "openclaw-id-tunnel",
          peerKey,
          clientIp: "fd69::1",
          resolveChannel: () => channel.resolve(1, peerKey),
        });
        return {
          req,
          auth: { mode: "token" as const, token: "synthetic", allowTailscale: false },
          connectAuth: null,
        };
      };
      for (const authorize of [
        authorizeControlUiReadHttpGatewayConnect,
        authorizeWsControlUiGatewayConnect,
      ]) {
        expect((await authorize(request())).openclawId).toBe(principal);
      }
      const cfg: OpenClawConfig = { gateway: { openclawId: { enabled: true } } };
      setRuntimeConfigSnapshot(cfg);
      context.getRuntimeConfig = () => cfg;
      client.authenticatedUserId = undefined;
      client.internal = {
        authenticatedOperator: true,
        operatorRoleActor: { kind: "system" },
        openclawIdPrincipal: principal,
      };
      client.authPolicy = captureGatewayAuthPolicy(cfg, {
        role: "operator",
        authMethod: "trusted-proxy",
      });
      const history = vi.fn();
      const harness = createDispatchTestHarness({
        buildRequestContext: () => context,
        extraHandlers: {
          "chat.history": ({ respond }) => {
            history();
            respond(true, { messages: [] });
          },
        },
      });
      const socket = createOperatorWsClient({ scopes: ["operator.read"] });
      socket.internal = client.internal;
      await harness.dispatcher.dispatch(
        requestFrame("read", "chat.history", { sessionKey: "main" }),
        socket,
      );
      expect(await harness.awaitResponseFrame("read")).toMatchObject({ ok: true });
      expect(history).toHaveBeenCalledOnce();
      const held = await capture({ client, context });
      try {
        expect(held.authority.scopes).toEqual(["operator.read", "operator.write"]);
        expect(held.authority.openclawIdPrincipal).toBe(principal);
        const facts = { kind: "live" as const, authority: held.authority };
        const next = decideOperatorAdmission(facts, await prepareOperatorAdmission(facts, context));
        try {
          expect(next.authority.openclawIdPrincipal).toBe(principal);
          expect(next.authority.scopes).toEqual(["operator.read", "operator.write"]);
        } finally {
          next.release();
        }
        const pending = await prepareOperatorAdmission(facts, context);
        await channel.receive({ type: "channel-cancel", id: 1 });
        expect(() => decideOperatorAdmission(facts, pending)).toThrow();
        await harness.dispatcher.dispatch(
          requestFrame("retired", "chat.history", { sessionKey: "main" }),
          socket,
        );
        expect(harness.close).toHaveBeenCalledWith(4001, "OpenClaw ID membership changed");
        expect(history).toHaveBeenCalledOnce();
        expect(isOpenClawIdTunnelPrincipalCurrent(held.authority.openclawIdPrincipal!)).toBe(false);
        expect((await authorizeWsControlUiGatewayConnect(request())).ok).toBe(false);
      } finally {
        held.release();
      }
    },
    ["operator.read", "operator.write"],
  );
});
