import { afterEach, expect, it } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { assertAgentHarnessExecutionEnvironment } from "../harness/execution-environment.js";
import { readSessionRuntimeOwnership } from "../harness/session-runtime-ownership.js";
import type { AgentHarness } from "../harness/types.js";
import { resolveSandboxContext } from "./context.js";
import {
  resolveSandboxRuntimeStatus,
  readSandboxRuntimeStatusesForDelivery,
  resolvePreparedSandboxRuntimeStatus,
  resolveSandboxRuntimeStatusAsync,
  resolveSandboxRuntimeStatusesForPersistedSessions,
  type SandboxRuntimeStatusParams,
  withSandboxRuntimeStatusInWorker,
} from "./runtime-status.js";

const harness: AgentHarness = {
  id: "fixture",
  label: "Fixture",
  executionEnvironment: "host-only",
  supports: () => ({ supported: true }),
  async runAttempt() {
    throw new Error("unused");
  },
};
afterEach(() => memorySessionActorOwners.reset());
const enabledStatus = { sandboxed: true, sandboxRequired: false };
const defaultConfig: OpenClawConfig = {
  agents: { defaults: { sandbox: { mode: "all" } } },
};

function memoryPolicy(state: OpenClawTestState, suffix: string) {
  const sessionKey = `agent:main:dashboard:incognito-${suffix}`;
  const storePath = resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
  const request = { cfg: { ...defaultConfig, session: { store: storePath } }, sessionKey };
  const scope = { agentId: "main", sessionKey, storePath, env: state.env };
  const source = { env: state.env, cwd: state.env.OPENCLAW_STATE_DIR!, assertCurrent() {} };
  return {
    request,
    storePath,
    scope,
    source,
    classify: () => resolveSandboxRuntimeStatus(request),
    read: () => withSandboxRuntimeStatusInWorker(request, source, async (status) => status),
    update: (entry: Parameters<typeof upsertSessionEntryCore>[1]) =>
      upsertSessionEntryCore(scope, entry),
  };
}

it("classifies unbound memory policy and rejects execution after permission or sandbox changes", async () => {
  await withOpenClawTestState({ label: "memory-policy" }, async (state) => {
    const { request, scope, source, classify, read, update } = memoryPolicy(state, "policy");
    const observe = observeHostDataSql();
    try {
      await replaceSessionEntry(scope, {
        sessionId: "policy",
        updatedAt: 1,
        incognito: true,
        permissionMode: "full",
        sandboxMode: "off",
        agentRuntimeOverride: "fixture",
        nativeRuntimeConsent: "fixture",
      });
      const params = {
        config: request.cfg,
        agentId: "main",
        sessionKey: request.sessionKey,
        sessionId: "policy",
        permissionMode: "full" as const,
      };
      expect(classify().sandboxed).toBe(false);
      await expect(assertAgentHarnessExecutionEnvironment(harness, params)).resolves.toBe(true);
      const prepared = { ...request, preparedSessionEntry: { sandbox: "required" as const } };
      expect(resolveSandboxRuntimeStatus(prepared).sandboxRequired).toBe(true);
      await expect(read()).resolves.toMatchObject({ sandboxed: false });
      await update({ permissionMode: "workspace" });
      await expect(assertAgentHarnessExecutionEnvironment(harness, params)).rejects.toThrow(
        "requires Full access",
      );
      await expect(
        withSandboxRuntimeStatusInWorker(request, source, async () => {
          await update({ sandboxMode: undefined });
          return "prepared";
        }),
      ).rejects.toThrow("Session entry changed during read");
      expect(classify()).toMatchObject(enabledStatus);
      expect(observe.queries).toEqual([]);
    } finally {
      observe.restore();
    }
  });
});

it("classifies absent incognito sessions without allocating an owner", async () => {
  await withOpenClawTestState({ label: "memory-policy-absent" }, async (state) => {
    const { classify, read, storePath } = memoryPolicy(state, "absent");
    expect(classify()).toMatchObject(enabledStatus);
    await expect(read()).resolves.toMatchObject(enabledStatus);
    expect(memorySessionActorOwners.read({ agentId: "main", path: storePath })).toBeUndefined();
  });
});

it("reads current memory predecessor lineage and retires the scoped runtime reader", async () => {
  await withOpenClawTestState({ label: "memory-policy-lineage" }, async (state) => {
    const { scope } = memoryPolicy(state, "lineage");
    const entry = {
      sessionId: "lineage",
      updatedAt: 1,
      incognito: true as const,
      modelSelectionLocked: true,
      agentHarnessId: "fixture",
      previousSessionId: "predecessor-1",
    };
    await replaceSessionEntry(scope, entry);
    const registry = createEmptyPluginRegistry();
    let retainedRead: (() => string | undefined) | undefined;
    registry.agentHarnesses.push({
      pluginId: "fixture",
      source: "fixture",
      harness: {
        ...harness,
        resolveSessionRuntimeOwnership({ readPreviousSessionId }) {
          retainedRead = readPreviousSessionId;
          const previous = readPreviousSessionId?.();
          return previous
            ? {
                model: "native",
                auth: "native",
                modelRef: { provider: "fixture", model: previous },
              }
            : undefined;
        },
      },
    });
    await withPluginRuntimeRegistryScope(registry, async () => {
      const read = () => readSessionRuntimeOwnership({ ...scope, sessionEntry: entry });
      expect(read()?.modelRef?.model).toBe("predecessor-1");
      expect(() => retainedRead?.()).toThrow("ownership changed");
      await upsertSessionEntryCore(scope, { previousSessionId: "predecessor-2" });
      expect(read()?.modelRef?.model).toBe("predecessor-2");
    });
  });
});

const optionalStatus = { sandboxed: false, sandboxRequired: false };
const requiredStatus = { sandboxed: true, sandboxRequired: true };

it("uses canonical classification identity in exact, persisted, and context resolution", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg = defaultConfig;
    setRuntimeConfigSnapshot(cfg);
    const optional = "agent:main:optional";
    const required = "agent:main:required";
    const classify = (sessionKey: string, classificationSessionKey?: string) =>
      resolveSandboxRuntimeStatusAsync({ cfg, sessionKey, classificationSessionKey });
    for (const sessionKey of [optional, required]) {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        {
          sessionId: sessionKey,
          updatedAt: 1,
          sandboxMode: "off",
          ...(sessionKey === required ? { sandbox: "required" as const } : {}),
        },
      );
    }
    expect((await classify("optional")).sandboxed).toBe(false);
    expect(await classify(optional, required)).toMatchObject(requiredStatus);
    // A policy key never relaxes the run session's own required sandbox.
    expect(await classify(required, optional)).toMatchObject(requiredStatus);
    const [persisted] = await resolveSandboxRuntimeStatusesForPersistedSessions([
      { cfg, agentId: "main", env: state.env, sessionKeys: [optional, required] },
    ]);
    expect(persisted).toMatchObject([optionalStatus, requiredStatus]);
    const native = "agent:main:dashboard:incognito-batch";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: native },
      { sessionId: "native", updatedAt: 1, sandbox: "required", sandboxMode: "off" },
    );
    expect(await classify(native)).toMatchObject(requiredStatus);
    const delivery = await readSandboxRuntimeStatusesForDelivery(
      [required, optional, native].map((sessionKey) => ({
        cfg,
        sessionKey,
        classificationSessionKey: optional,
      })),
      state.env,
      () => {},
    );
    expect(delivery).toMatchObject([requiredStatus, optionalStatus, requiredStatus]);
    // An opted-out session must not start or prepare any sandbox backend.
    await expect(
      resolveSandboxContext({
        config: cfg,
        sessionKey: optional,
        agentId: "main",
        workspaceDir: state.workspaceDir,
      }),
    ).resolves.toBeNull();
  });
});

it("classifies a trusted patch candidate without using the old row", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg: OpenClawConfig = {
      agents: { defaults: { sandbox: { mode: "all", workspaceAccess: "rw" } } },
    };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = "agent:main:candidate";
    const prepared = (
      preparedSessionEntry: NonNullable<SandboxRuntimeStatusParams["preparedSessionEntry"]> | null,
    ) => resolvePreparedSandboxRuntimeStatus({ cfg, sessionKey, preparedSessionEntry });
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      { sessionId: "candidate", updatedAt: 1 },
    );
    expect((await resolveSandboxRuntimeStatusAsync({ cfg, sessionKey })).sandboxed).toBe(true);
    expect(prepared({ sandboxMode: "off" }).sandboxed).toBe(false);
    expect(prepared(null).sandboxed).toBe(true);
    expect(
      prepared({
        sandbox: "required",
        sandboxMode: "off",
        createdActor: { type: "human", source: "profile", id: "creator" },
      }),
    ).toMatchObject({
      ...requiredStatus,
      isolationSubject: { kind: "profile", profileId: "creator" },
      workspaceAccess: "ro",
    });
  });
});
