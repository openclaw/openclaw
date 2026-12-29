import { afterEach, expect, it, vi } from "vitest";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { SandboxBackendHandle } from "../agents/sandbox/backend-handle.types.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { bindSandboxPersistentExecCapability } from "../agents/sandbox/persistent-exec.types.js";
import {
  bindStreamSandboxContext,
  captureCronStreamSandboxTarget,
} from "../agents/sandbox/stream-context.js";
import type { SandboxContext } from "../agents/sandbox/types.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  loadTranscriptEvents,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { createAccountCronScheduledToolPolicy } from "../cron/scheduled-tool-policy.js";
import { loadCronJobsStore, saveCronJobsStore } from "../cron/store.js";
import { parseCronStreamSandboxTarget } from "../cron/stream-sandbox-target.js";
import {
  makeCronStreamSandboxTarget,
  makeCronStreamOperatorSnapshot,
} from "../cron/stream-sandbox.test-support.js";
import type { CronStoredJob } from "../cron/types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { getPluginRegistryState } from "../plugins/runtime-state.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { commitBackgroundResultToSession } from "../sessions/background-session-result.js";
import { runSessionMutation } from "../sessions/session-controller.lifecycle.js";
import { createDeferredCore } from "../shared/deferred.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { linkCanonicalOpenClawIdUserProfile } from "../state/user-profile-openclaw-id.js";
import {
  linkCanonicalUserProfileEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import { prepareCronStreamSandboxAuthority } from "./cron-stream-sandbox-authority.js";
import { MEMBER_ROLE_PRESETS } from "./openclaw-id/member-role-presets.test-support.js";
import { migrateSharedOpenClawIdMemberSources } from "./openclaw-id/member-source-role-import-shared.js";
import {
  setOpenClawIdTunnelPrincipalLookup,
  setOpenClawIdMemberAccountLookup,
} from "./openclaw-id/tunnel-principal.js";
import {
  invalidateOperatorRolePolicy,
  publishOperatorRoleConfigChange,
} from "./operator-role-policy.js";
import { prepareSessionMutationFacts } from "./session-sharing-preparation.js";

const mocks = vi.hoisted(() => ({
  afterSessionEntryResult: undefined as (() => void) | undefined,
  sandbox:
    vi.fn<
      typeof import("../agents/sandbox/context.js").resolveSandboxContextForPersistentExecution
    >(),
}));
vi.mock("../state/openclaw-agent-execution.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/openclaw-agent-execution.js")>();
  return {
    ...actual,
    captureOpenClawAgentDatabaseExecutionAsync: async (
      ...args: Parameters<typeof actual.captureOpenClawAgentDatabaseExecutionAsync>
    ): ReturnType<typeof actual.captureOpenClawAgentDatabaseExecutionAsync> => {
      const owned = await actual.captureOpenClawAgentDatabaseExecutionAsync(...args);
      return {
        ...owned,
        get fileIdentity() {
          return owned.fileIdentity;
        },
        runExisting: (source, operation, options) =>
          owned.runExisting(
            source,
            (scope) =>
              operation({
                execute: async (command, commandOptions) => {
                  const result = await scope.execute(command, commandOptions);
                  if (command.type === "session.entries.replace") {
                    mocks.afterSessionEntryResult?.();
                  }
                  return result;
                },
              }),
            options,
          ),
      };
    },
  };
});
// mock-isolation: The fixture supplies sandbox identity without provisioning a real container.
vi.mock("../agents/sandbox/context.js", () => ({
  resolveSandboxContextForPersistentExecution: mocks.sandbox,
}));
// mock-isolation: Authority tests retain fixture skill revisions without loading installed skills.
vi.mock("../skills/runtime/cron-snapshot.js", () => ({
  resolveCronSkillsSnapshot: async (params: { librarySelections?: unknown }) => ({
    prompt: "",
    skills: [],
    librarySelections: params.librarySelections,
  }),
}));

afterEach(() => {
  mocks.afterSessionEntryResult = undefined;
  mocks.sandbox.mockReset();
});

function sandboxFixture(
  target: ReturnType<typeof makeCronStreamSandboxTarget>,
  config: OpenClawConfig,
  authority?: AdmittedRunOperatorAuthority,
): SandboxContext {
  const unexpectedExecution = async () => {
    throw new Error("unexpected shell execution");
  };
  const backend: SandboxBackendHandle = {
    id: "docker",
    runtimeId: "sandbox",
    runtimeLabel: "sandbox",
    workdir: target.containerWorkdir,
    buildExecSpec: unexpectedExecution,
    runShellCommand: unexpectedExecution,
  };
  bindSandboxPersistentExecCapability(backend, {
    target: { kind: "docker", endpoint: "unix:///fixture/docker.sock", daemonId: "fixture" },
    containerId: "a".repeat(64),
    containerName: "sandbox",
    containerStartedAt: "2026-01-01T00:00:00.000Z",
    workdir: target.containerWorkdir,
    configHash: target.configLabel,
    imageReference: resolveSandboxConfigForAgent(config, target.agentId).docker.image,
    resolveImage: async () => `sha256:${"b".repeat(64)}`,
    prepare: async () => {
      throw new Error("unexpected persistent execution");
    },
  });
  const sandbox: SandboxContext = {
    [Symbol.dispose]: vi.fn(),
    enabled: true,
    backendId: "docker",
    backend,
    sessionKey: target.sessionKey,
    workspaceDir: target.workspaceDir,
    agentWorkspaceDir: target.agentWorkspaceDir,
    workspaceAccess: target.workspaceAccess,
    runtimeId: "sandbox",
    runtimeLabel: "sandbox",
    containerName: "sandbox",
    containerWorkdir: target.containerWorkdir,
    docker: resolveSandboxConfigForAgent(config, target.agentId).docker,
    tools: {},
    browserAllowHostControl: false,
  };
  bindStreamSandboxContext(sandbox, {
    agentId: target.agentId,
    scopeKey: target.scopeKey,
    operatorAuthority: authority,
  });
  return sandbox;
}

async function withAuthorityFixture(
  run: (fixture: {
    job: CronStoredJob;
    storePath: string;
    config: OpenClawConfig;
    profileId: string;
    grant: AbortController;
    target: ReturnType<typeof makeCronStreamSandboxTarget>;
    replaceSession: (patch: Partial<SessionEntry>) => void;
    prepare: () => ReturnType<typeof prepareCronStreamSandboxAuthority>;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const profile = ensureProfileForEmail("sandbox-stream@example.test");
    const config: OpenClawConfig = {
      gateway: {
        auth: {
          mode: "trusted-proxy",
          trustedProxy: {
            userHeader: "x-forwarded-user",
            allowUsers: ["sandbox-stream@example.test"],
          },
          identityScopes: { "sandbox-stream@example.test": ["operator.write"] },
        },
        roles: {
          default: "operator",
          definitions: {
            operator: {
              scopes: ["operator.write"],
              agents: "*",
              sessions: { others: "none" },
            },
          },
        },
      },
      agents: {
        defaults: {
          workspace: state.workspaceDir,
          model: { primary: "openai/fixture-model" },
          sandbox: { mode: "all", backend: "docker" },
        },
      },
    };
    const session: SessionEntry = {
      sessionId: "creator-session",
      lifecycleRevision: "creator-generation",
      updatedAt: 1,
      createdActor: { type: "human", id: profile.id, source: "profile" },
    };
    const target = makeCronStreamSandboxTarget({
      agentWorkspaceDir: state.workspaceDir,
      operatorSource: {
        kind: "gateway",
        snapshot: makeCronStreamOperatorSnapshot({
          profileId: profile.id,
          grant: { pluginId: "stream-access", grantId: "original-grant" },
          authPolicy: {
            grantGeneration: captureGatewayAuthPolicy(config, {
              role: "operator",
              authMethod: "trusted-proxy",
              verifiedIdentity: "sandbox-stream@example.test",
            }).grantGeneration,
            generation: "",
            role: "operator",
            authMethod: "trusted-proxy",
            verifiedIdentity: "sandbox-stream@example.test",
          },
        }),
      },
    });
    const job: CronStoredJob = {
      ...makeCronJob({ schedule: { kind: "stream", command: ["watch-source"] } }),
      streamSandbox: target,
    };
    replaceSessionEntrySync({ agentId: target.agentId, sessionKey: target.sessionKey }, session);
    const grant = new AbortController();
    const access = {
      grantId: "original-grant",
      signal: grant.signal,
      assertCurrent: () => grant.signal.throwIfAborted(),
    };
    const authorize = vi.fn(() => access);
    const registry = createEmptyPluginRegistry();
    registry.plugins.push(createPluginRecord({ id: "stream-access" }));
    registry.gatewayAccessPolicies.push({
      pluginId: "stream-access",
      source: "/fixture/stream-access",
      policy: { authorize },
    });
    const previousRegistry =
      getPluginRegistryState()?.activeRegistry ?? createEmptyPluginRegistry();
    const retained: Awaited<ReturnType<typeof prepareCronStreamSandboxAuthority>>[] = [];
    setActivePluginRegistry(registry);
    mocks.sandbox.mockImplementation(async (_params, authority) =>
      sandboxFixture(target, config, authority),
    );
    try {
      await run({
        job,
        storePath: state.statePath("cron", "jobs.json"),
        config,
        profileId: profile.id,
        grant,
        target,
        replaceSession: (patch) =>
          replaceSessionEntrySync(
            { agentId: target.agentId, sessionKey: target.sessionKey },
            { ...session, ...patch },
          ),
        prepare: async () => {
          const authority = await prepareCronStreamSandboxAuthority({
            job,
            context: { getRuntimeConfig: () => config },
            assertCurrent: () => {},
          });
          retained.push(authority);
          return authority;
        },
      });
    } finally {
      for (const authority of retained.toReversed()) {
        authority.release();
      }
      setActivePluginRegistry(previousRegistry);
    }
  });
}

it.each([
  "grant",
  "role",
  "email binding",
  "skills",
  "sandbox mode",
  "sandbox default allow provenance",
  "permission mode",
  "exec host",
] as const)(
  "keeps started sandbox work after a %s edit until its data owner retires",
  async (change) => {
    await withAuthorityFixture(async (fixture) => {
      const retained = await fixture.prepare();
      retained.assertCurrent();
      if (change === "grant") {
        fixture.grant.abort(new Error("original grant revoked"));
      } else if (change === "role") {
        fixture.config.gateway!.roles!.definitions.changed = {
          scopes: ["operator.read"],
          agents: "*",
          sessions: { others: "none" },
        };
        await setCanonicalUserProfileRole(fixture.profileId, "changed");
        invalidateOperatorRolePolicy(fixture.profileId);
      } else if (change === "email binding") {
        const other = ensureProfileForEmail("other-stream@example.test");
        await linkCanonicalUserProfileEmail("sandbox-stream@example.test", other.id);
        await linkCanonicalUserProfileEmail("sandbox-stream@example.test", fixture.profileId);
      } else if (change === "sandbox default allow provenance") {
        const { allow, deny } = resolveSandboxConfigForAgent(fixture.config, "main").tools;
        fixture.config.tools = {
          sandbox: { tools: { allow: [...(allow ?? [])], deny: [...(deny ?? [])] } },
        };
      } else {
        const patches: Record<typeof change, Partial<SessionEntry>> = {
          skills: {
            skillLibrarySelections: [
              {
                skillId: "changed-skill",
                revision: "a".repeat(64),
                name: "changed",
                ownerProfileId: fixture.profileId,
              },
            ],
          },
          "permission mode": { permissionMode: "read-only" },
          "exec host": { execHost: "gateway" },
          "sandbox mode": { sandboxMode: "off" },
        };
        fixture.replaceSession(patches[change]);
      }
      if (change === "skills") {
        expect(retained.signal.aborted).toBe(true);
        expect(retained.assertCurrent).toThrow();
      } else {
        expect(retained.signal.aborted).toBe(false);
        expect(retained.assertCurrent).not.toThrow();
        if (change !== "email binding" && change !== "sandbox default allow provenance") {
          await expect(fixture.prepare()).rejects.toThrow();
        }
      }
      retained.release();
      retained.release();
      expect(retained.sandbox[Symbol.dispose]).toHaveBeenCalledOnce();
      expect(retained.assertCurrent).toThrow();
    });
  },
);

it.each<[string, NonNullable<OpenClawConfig["tools"]>]>([
  ["explicit deny", { exec: { mode: "deny" } }],
  ["node placement", { exec: { host: "node" } }],
  ["tool allowlist", { allow: ["read"] }],
  ["tool profile", { profile: "minimal" }],
  ["provider policy", { byProvider: { openai: { deny: ["exec"] } } }],
])(
  "applies current %s at the next sandbox start, not to admitted work",
  async (_restriction, tools) => {
    await withAuthorityFixture(async (fixture) => {
      const retained = await fixture.prepare();
      retained.assertCurrent();
      fixture.config.tools = tools;
      expect(retained.assertCurrent).not.toThrow();
      expect(retained.signal.aborted).toBe(false);
      await expect(fixture.prepare()).rejects.toThrow();
      expect(mocks.sandbox).toHaveBeenCalledOnce();
    });
  },
);

it.each(["reset", "compaction"] as const)(
  "checks the active session %s fence before retained execution and fresh preparation",
  async (mutationKind) => {
    await withAuthorityFixture(async (fixture) => {
      const { target } = fixture;
      const session = await prepareSessionMutationFacts({
        cfg: fixture.config,
        agentId: target.agentId,
        sessionKey: target.sessionKey,
      });
      const retained = await fixture.prepare();
      const entered = createDeferredCore();
      const release = createDeferredCore();
      const mutation = runSessionMutation({
        scope: session.storageTarget.storePath,
        identities: [target.sessionKey, target.sessionId],
        kind: mutationKind,
        policy: "allow-live",

        run: async () => {
          entered.resolve();
          await release.promise;
        },
      });
      try {
        await entered.promise;
        expect(session.readCurrent(fixture.config).target.entry).toMatchObject({
          sessionId: target.sessionId,
          lifecycleRevision: target.lifecycleRevision,
        });
        if (mutationKind === "reset") {
          expect(retained.assertCurrent).toThrow("Sandbox stream session or resource changed");
          expect(retained.signal.aborted).toBe(true);
          await expect(fixture.prepare()).rejects.toThrow(
            "Sandbox stream session or resource changed",
          );
          expect(mocks.sandbox).toHaveBeenCalledOnce();
        } else {
          retained.assertCurrent();
          expect(retained.signal.aborted).toBe(false);
          const fresh = await fixture.prepare();
          fresh.assertCurrent();
          expect(fresh.signal.aborted).toBe(false);
          fresh.release();
        }
      } finally {
        release.resolve();
        await mutation;
        retained.release();
        session.release();
      }
    });
  },
);

it("keeps sandbox source authority through a real background notification commit", async () => {
  await withAuthorityFixture(async (fixture) => {
    const { target } = fixture;
    const retained = await fixture.prepare();
    const result = await commitBackgroundResultToSession({
      agentId: target.agentId,
      sessionKey: target.sessionKey,
      text: "Watcher found a new error.",
      idempotencyKey: "watcher-result:1",
      provenance: { kind: "cron", jobId: fixture.job.id, runId: "watcher-run:1" },
      config: fixture.config,
    });
    expect(result).toMatchObject({ ok: true });
    expect(
      await loadTranscriptEvents({
        agentId: target.agentId,
        sessionKey: target.sessionKey,
        sessionId: target.sessionId,
      }),
    ).toContainEqual(
      expect.objectContaining({
        type: "message",
        message: expect.objectContaining({
          content: [{ type: "text", text: "Watcher found a new error." }],
        }),
      }),
    );
    expect(retained.signal.aborted).toBe(false);
    retained.assertCurrent();
  });
});

it("preserves admitted sandbox streams across read markers, projections and later permission edits", async () => {
  await withAuthorityFixture(async (fixture) => {
    const { target } = fixture;
    const { sessionMutationHandlers } = await import("./server-methods/sessions-mutations.js");
    const { createSessionMutationTestClient, createSessionMutationTestContext } =
      await import("./server-methods/sessions-mutations.owner.test-support.js");
    const { registerAgentRunContext, clearAgentRunContext } =
      await import("../infra/agent-run-registry.js");
    const retained = await fixture.prepare();
    const client = createSessionMutationTestClient(fixture.profileId);
    const context = createSessionMutationTestContext(fixture.config);
    const patch = async (
      params: {
        key: string;
        unread: boolean;
        expectedMarkedUnreadAt?: null;
        permissionMode?: "read-only";
      },
      entry: Record<string, unknown>,
    ) => {
      const respond = vi.fn();
      await sessionMutationHandlers["sessions.patch"]!({
        req: { type: "req", id: "patch", method: "sessions.patch", params },
        params,
        isWebchatConnect: () => true,
        client,
        context,
        respond,
      });
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ entry: expect.objectContaining(entry) }),
        undefined,
      );
    };
    try {
      for (const unread of [false, true]) {
        const params = {
          key: target.sessionKey,
          unread,
          ...(unread ? {} : { expectedMarkedUnreadAt: null }),
        };
        let registrationObserved = false;
        mocks.afterSessionEntryResult = () => {
          mocks.afterSessionEntryResult = undefined;
          expect(retained.signal.aborted).toBe(false);
          registerAgentRunContext("read-marker-next-turn", {
            agentId: target.agentId,
            sessionKey: target.sessionKey,
            sessionId: target.sessionId,
          });
          registrationObserved = true;
        };
        await patch(params, {
          sessionId: target.sessionId,
          lifecycleRevision: target.lifecycleRevision,
          ...(unread ? { markedUnreadAt: expect.any(Number) } : { lastReadAt: expect.any(Number) }),
        });
        expect(retained.signal.aborted).toBe(false);
        expect(registrationObserved).toBe(true);
        retained.assertCurrent();
        clearAgentRunContext("read-marker-next-turn");
      }
      await patch(
        { key: target.sessionKey, unread: false, permissionMode: "read-only" },
        { permissionMode: "read-only" },
      );
      expect(retained.signal.aborted).toBe(false);
      expect(retained.assertCurrent).not.toThrow();
      await expect(fixture.prepare()).rejects.toThrow();
    } finally {
      mocks.afterSessionEntryResult = undefined;
      retained.release();
      clearAgentRunContext("read-marker-next-turn");
    }
  });
});

it("retains saved sandbox consent with guarded execution and an independently restricted event payload", async () => {
  await withAuthorityFixture(async (fixture) => {
    fixture.config.tools = { exec: { ask: "always" } };
    fixture.job.payload.toolsAllow = ["read"];
    fixture.job.scheduledToolPolicy = { version: 1, mode: "trusted" };
    fixture.replaceSession({ permissionMode: "guarded" });
    const retained = await fixture.prepare();
    retained.assertCurrent();
    expect(retained.signal.aborted).toBe(false);
    retained.release();
    const restarted = await fixture.prepare();
    restarted.assertCurrent();
    expect(mocks.sandbox).toHaveBeenCalledTimes(2);
  });
});

it("uses the original sign-in policy on a new sandbox process start", async () => {
  await withAuthorityFixture(async (fixture) => {
    fixture.config.gateway!.auth = {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "x-forwarded-user",
        allowUsers: ["sandbox-stream@example.test"],
      },
      identityScopes: { "sandbox-stream@example.test": ["operator.write"] },
    };
    setRuntimeConfigSnapshot(fixture.config);
    const admitted = await fixture.prepare();
    fixture.config.gateway!.auth!.trustedProxy!.allowUsers = ["other@example.test"];
    setRuntimeConfigSnapshot(fixture.config);
    expect(admitted.assertCurrent).not.toThrow();
    await expect(fixture.prepare()).rejects.toThrow();
    expect(mocks.sandbox).toHaveBeenCalledOnce();
  });
});

it("applies the owner's per-person limit to a stream whose payload has no tool list", async () => {
  await withAuthorityFixture(async (fixture) => {
    fixture.job.payload = { kind: "systemEvent", text: "watch" };
    (await fixture.prepare()).release();
    fixture.config.tools = { toolsBySender: { [`id:${fixture.profileId}`]: { deny: ["exec"] } } };
    await expect(fixture.prepare()).rejects.toThrow("owner isn't allowed to run commands");
  });
});

it("denies exec to a stream that runs in a fork of a restricted room", async () => {
  await withAuthorityFixture(async (fixture) => {
    const ownerSessionKey = fixture.target.sessionKey;
    fixture.config.channels = { telegram: { groups: { dev: { tools: { deny: ["exec"] } } } } };
    Object.assign(fixture.job, {
      owner: { sessionKey: ownerSessionKey, accountId: "default" },
      scheduledToolPolicy: createAccountCronScheduledToolPolicy({
        ownerSessionKey,
        ownerAccountId: "default",
      }),
    });
    fixture.job.payload = { kind: "agentTurn", message: "watch", toolsAllow: ["exec"] };

    (await fixture.prepare()).release();
    fixture.replaceSession({
      forkSource: {
        sessionKey: "agent:main:telegram:group:dev",
        sessionId: "room-session",
        conversationScope: { channel: "telegram", kind: "group", id: "dev" },
      },
    });

    await expect(fixture.prepare()).rejects.toThrow("Sandbox stream session or resource changed");
  });
});

it("uses the config selected by requester admission for sandbox start policy", async () => {
  await withAuthorityFixture(async (fixture) => {
    const admittedConfig = structuredClone(fixture.config);
    admittedConfig.tools = { deny: ["exec"] };
    setRuntimeConfigSnapshot(admittedConfig);
    let reads = 0;
    await expect(
      prepareCronStreamSandboxAuthority({
        job: fixture.job,
        context: {
          getRuntimeConfig: () => (++reads === 1 ? fixture.config : admittedConfig),
        },
        assertCurrent() {},
      }),
    ).rejects.toThrow();
    expect(mocks.sandbox).not.toHaveBeenCalled();
  });
});

it("retains a historical target without inventing requester custody", async () => {
  await withAuthorityFixture(async (fixture) => {
    const { operatorSource: _source, ...target } = fixture.target;
    const historical = parseCronStreamSandboxTarget({
      ...target,
      operator: { profileId: fixture.profileId, scopes: ["operator.write"] },
    });
    expect(historical).toMatchObject({ operatorSource: { kind: "unavailable" } });
    fixture.job.streamSandbox = historical;
    await expect(fixture.prepare()).rejects.toThrow();
    expect(mocks.sandbox).not.toHaveBeenCalled();
  });
});

it("admits current access independently of the historical grant and rejects an incomplete target", async () => {
  await withAuthorityFixture(async (fixture) => {
    const source = fixture.target.operatorSource;
    if (source.kind !== "gateway") {
      throw new Error("missing fixture operator");
    }
    const operator = source.snapshot;
    operator.grant = null;
    const retained = await fixture.prepare();
    retained.assertCurrent();
    retained.release();
    Reflect.deleteProperty(operator, "grant");
    await expect(fixture.prepare()).rejects.toThrow("target is unavailable");
    expect(mocks.sandbox).toHaveBeenCalledOnce();
  });
});

it.each(["grant revocation", "target replacement"] as const)(
  "retains admitted policy but fences target identity during provisioning: %s",
  async (change) => {
    await withAuthorityFixture(async (fixture) => {
      const entered = createDeferredCore();
      const resume = createDeferredCore();
      let authority: AdmittedRunOperatorAuthority | undefined;
      let sandbox: SandboxContext | undefined;
      mocks.sandbox.mockImplementation(async (_params, captured) => {
        authority = captured;
        entered.resolve();
        await resume.promise;
        sandbox = sandboxFixture(
          change === "target replacement"
            ? { ...fixture.target, configLabel: "different-config" }
            : fixture.target,
          fixture.config,
          captured,
        );
        return sandbox;
      });
      const pending = fixture.prepare();
      const rejection =
        change === "target replacement" ? expect(pending).rejects.toThrow() : undefined;
      await entered.promise;
      if (change === "grant revocation") {
        fixture.grant.abort(new Error("original grant revoked"));
      }
      resume.resolve();
      if (rejection) {
        await rejection;
        expect(sandbox?.[Symbol.dispose]).toHaveBeenCalledOnce();
        expect(authority?.signal?.aborted).toBe(true);
      } else {
        const retained = await pending;
        expect(retained.signal.aborted).toBe(false);
        expect(retained.assertCurrent).not.toThrow();
        await expect(fixture.prepare()).rejects.toThrow();
      }
    });
  },
);

it.each(["member", "owner", "definition", "legacy member", "catalog member"] as const)(
  "restores a serialized OCID %s sandbox stream with its original peer dependency",
  async (scenario) => {
    const kind = scenario === "owner" ? "owner" : "member";
    await withAuthorityFixture(async (fixture) => {
      const source = fixture.target.operatorSource;
      if (source.kind !== "gateway") {
        throw new Error("expected Gateway source");
      }
      const snapshot = source.snapshot;
      let principal: typeof snapshot.openclawIdPrincipal = {
        ...(kind === "member"
          ? { kind, accountId: "stream-member", role: "operator" as const }
          : { kind }),
        peerKey: `iroh:${"cd".repeat(32)}`,
        authority: {
          clawId: "stream-claw",
          rootPub: "stream-root",
          listedSeq: 3,
          ...(kind === "owner" ? { ownerDevice: "stream-owner" } : {}),
        },
      };
      snapshot.openclawIdPrincipal = principal;
      if (kind === "member") {
        await linkCanonicalOpenClawIdUserProfile({
          profileId: fixture.profileId,
          accountId: "stream-member",
          email: null,
        });
        setOpenClawIdMemberAccountLookup(
          (accountId) => principal?.kind === "member" && principal.accountId === accountId,
        );
        await setCanonicalUserProfileRole(fixture.profileId, "operator");
        if (scenario !== "legacy member") {
          snapshot.assignedRole = "operator";
        } else {
          snapshot.rolePolicy = MEMBER_ROLE_PRESETS.operator;
        }
        fixture.config.gateway = {
          ...fixture.config.gateway,
          openclawId: { enabled: true },
          roles: {
            ...(scenario === "catalog member" ? {} : { default: "reader" }),
            definitions: {
              ...MEMBER_ROLE_PRESETS,
              reader: { sessions: { others: "view" }, agents: "*", scopes: ["operator.read"] },
            },
          },
        };
      }
      setRuntimeConfigSnapshot(fixture.config);
      if (scenario === "legacy member") {
        await saveCronJobsStore(fixture.storePath, { version: 1, jobs: [fixture.job] });
        await migrateSharedOpenClawIdMemberSources(
          {
            profileId: fixture.profileId,
            accountId: "stream-member",
            role: "operator",
            policy: MEMBER_ROLE_PRESETS.operator,
          },
          () => {},
        );
        await closeOpenClawStateDatabaseAsync();
        const restored = (await loadCronJobsStore(fixture.storePath)).jobs[0]!;
        expect(restored.streamSandbox).toEqual({
          ...fixture.target,
          operatorSource: { kind: "gateway", snapshot: { ...snapshot, assignedRole: "operator" } },
        });
        Object.assign(fixture.job, restored);
      }
      const savedTarget = JSON.stringify(fixture.target);
      const serialized = JSON.parse(savedTarget);
      expect(parseCronStreamSandboxTarget(serialized)).toEqual(fixture.target);
      if (scenario !== "legacy member") {
        fixture.job.streamSandbox = serialized;
      }
      setOpenClawIdTunnelPrincipalLookup(() => principal);
      try {
        const retained = await fixture.prepare();
        retained.assertCurrent();
        const authority = mocks.sandbox.mock.lastCall?.[1];
        expect(authority?.openclawIdPrincipal).toEqual(principal);
        const captured = captureCronStreamSandboxTarget({
          sandbox: retained.sandbox,
          agentId: fixture.target.agentId,
          sessionKey: fixture.target.sessionKey,
          entry: {
            sessionId: fixture.target.sessionId,
            updatedAt: 1,
            lifecycleRevision: fixture.target.lifecycleRevision,
          },
        });
        expect(captured.operatorSource).toMatchObject({
          kind: "gateway",
          snapshot: { openclawIdPrincipal: principal },
        });
        if (scenario === "definition") {
          fixture.config.gateway!.roles!.definitions.operator = MEMBER_ROLE_PRESETS.viewer;
          setRuntimeConfigSnapshot(fixture.config);
          publishOperatorRoleConfigChange({});
          expect(retained.signal.aborted).toBe(false);
          expect(retained.assertCurrent).not.toThrow();
          await expect(fixture.prepare()).rejects.toThrow();
          return;
        }
        const original = structuredClone(principal);
        principal = undefined;
        setOpenClawIdTunnelPrincipalLookup(() => principal);
        expect(retained.signal.aborted).toBe(false);
        expect(retained.assertCurrent).not.toThrow();
        const calls = mocks.sandbox.mock.calls.length;
        await expect(fixture.prepare()).rejects.toThrow();
        expect(mocks.sandbox.mock.calls.length).toBe(calls);
        principal = { ...original, authority: { ...original.authority!, listedSeq: 4 } };
        await expect(fixture.prepare()).rejects.toThrow();
        principal = original;
        const recovered = await fixture.prepare();
        recovered.assertCurrent();
        expect(retained.assertCurrent).not.toThrow();
      } finally {
        setOpenClawIdTunnelPrincipalLookup(undefined);
        setOpenClawIdMemberAccountLookup(undefined);
      }
    });
  },
);
