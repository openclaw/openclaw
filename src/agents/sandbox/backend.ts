import fs from "node:fs/promises";
import path from "node:path";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import type { PreparedGitHubToolEnvironment } from "../github-tool-identity.types.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import type {
  CreateSandboxBackendParams,
  RegisteredSandboxBackend,
  SandboxBackendFactory,
  SandboxBackendId,
  SandboxBackendManager,
  SandboxBackendRegistration,
  SandboxBackendWorkdirResolver,
} from "./backend.types.js";
import {
  createDockerSandboxBackend,
  createPodmanSandboxBackend,
  dockerSandboxBackendManager,
  podmanSandboxBackendManager,
} from "./docker-backend.js";
import { sharedSandboxSourcesOverlapPrivateRoots } from "./mount-plan.js";
import { SandboxRuntimeRetiredError } from "./provisioning-error.js";
import {
  assertSandboxRegistryEntryCurrent,
  completeSandboxRegistryReservation,
  readRegisteredSandboxRuntimeIds,
  readRegistryEntry,
  reserveSandboxRegistryEntry,
  updateRegistry,
  withSandboxRegistryEntryLock,
  type SandboxRegistryEntry,
} from "./registry.js";
import { sharedSandboxRecovery } from "./shared.js";
import {
  createSshSandboxBackend,
  resolveSshRuntimePaths,
  sshSandboxBackendManager,
} from "./ssh-backend.js";
import { assertSandboxStateOwnerPathCurrent } from "./state-owner-path.js";

export type {
  CreateSandboxBackendParams,
  CreateReservedSandboxBackendParamsV1,
  ReservedSandboxBackendFactoryV1,
  SandboxBackendFactory,
  SandboxBackendId,
  SandboxBackendManager,
  SandboxBackendRegistration,
  SandboxBackendRuntimeInfo,
  SandboxBackendWorkdirValidation,
  SandboxBackendWorkdirResolver,
} from "./backend.types.js";
export type {
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
  SandboxBackendExecSpec,
  SandboxBackendHandle,
  SandboxBackendPreparedWorkdirDiscarder,
  SandboxBackendWorkdirValidator,
} from "./backend-handle.types.js";

const SANDBOX_BACKEND_FACTORIES_STATE_KEY = Symbol.for("openclaw.sandboxBackendFactories");

type SandboxBackendRegistrationEntry = {
  registration: RegisteredSandboxBackend;
};

function getSandboxBackendFactories(): Map<SandboxBackendId, SandboxBackendRegistrationEntry[]> {
  return resolveGlobalMap(SANDBOX_BACKEND_FACTORIES_STATE_KEY);
}

function normalizeSandboxBackendId(id: string): SandboxBackendId {
  const normalized = normalizeOptionalLowercaseString(id);
  if (!normalized) {
    throw new Error("Sandbox backend id must not be empty.");
  }
  return normalized;
}

export function registerSandboxBackend(
  id: string,
  registration: SandboxBackendRegistration,
): () => void {
  const normalizedId = normalizeSandboxBackendId(id);
  const resolved = typeof registration === "function" ? { factory: registration } : registration;
  const factories = getSandboxBackendFactories();
  const registrations = factories.get(normalizedId) ?? [];
  const entry = { registration: resolved };
  registrations.push(entry);
  factories.set(normalizedId, registrations);
  return () => {
    const index = registrations.indexOf(entry);
    if (index < 0) {
      return;
    }
    registrations.splice(index, 1);
    if (registrations.length === 0) {
      factories.delete(normalizedId);
    }
  };
}

export function getSandboxBackendFactory(id: string): SandboxBackendFactory | null {
  const registration = resolveSandboxBackendRegistration(id);
  if (!registration) {
    return null;
  }
  if (!registration.reserveRuntimeId) {
    return registration.factory;
  }
  const factory = registration.factory;
  return async (params) => {
    const { runtimeId, assertRuntimeCurrent } = params;
    if (!runtimeId || !assertRuntimeCurrent) {
      throw new Error(
        `Sandbox backend "${id}" requires a registry-reserved runtime and its current owner.`,
      );
    }
    assertRuntimeCurrent();
    return factory({ ...params, runtimeId, assertRuntimeCurrent });
  };
}

export function getSandboxBackendManager(
  id: string,
  scopeKey?: string,
): SandboxBackendManager | null {
  const manager = resolveSandboxBackendRegistration(id)?.manager ?? null;
  if (
    scopeKey === "shared" &&
    normalizeSandboxBackendId(id) === "openshell" &&
    !manager?.sharedRuntimeIdV1
  ) {
    throw new Error(
      "Update the OpenShell plugin to match OpenClaw and restart the Gateway before using or managing shared sandboxes.",
    );
  }
  return manager;
}

export function usesSandboxRuntimeReservations(id: string): boolean {
  return resolveSandboxBackendRegistration(id)?.reserveRuntimeId !== undefined;
}

export function getSandboxBackendWorkdirResolver(id: string): SandboxBackendWorkdirResolver | null {
  return resolveSandboxBackendRegistration(id)?.resolveWorkdir ?? null;
}

export function getSandboxBackendCapabilities(
  id: string,
): RegisteredSandboxBackend["capabilities"] | undefined {
  return resolveSandboxBackendRegistration(id)?.capabilities;
}

export function requireSandboxBackendFactory(id: string): SandboxBackendFactory {
  const factory = getSandboxBackendFactory(id);
  if (factory) {
    return factory;
  }
  throw new Error(
    [
      `Sandbox backend "${id}" is not registered.`,
      "Load the plugin that provides it, or set agents.defaults.sandbox.backend=docker.",
    ].join("\n"),
  );
}

export async function createSandboxBackend(
  input: CreateSandboxBackendParams,
  operatorAuthority?: AdmittedRunOperatorAuthority,
  githubIdentity?: PreparedGitHubToolEnvironment,
  guard?: WorkspaceStateGuard,
): Promise<SandboxBackendHandle> {
  input.assertRuntimeCurrent?.();
  const params =
    normalizeSandboxBackendId(input.cfg.backend) === "openshell"
      ? { ...input, cfg: { ...input.cfg, backend: "openshell" } }
      : input;
  const name =
    params.scopeKey !== "shared"
      ? undefined
      : params.cfg.backend === "openshell"
        ? getSandboxBackendManager("openshell", "shared")?.sharedRuntimeIdV1
        : params.cfg.backend === "ssh"
          ? resolveSshRuntimePaths(params.cfg.ssh.workspaceRoot, "shared").runtimeId
          : undefined;
  if (name) {
    return withSandboxRegistryEntryLock({ containerName: name }, () =>
      prepareSandboxBackend(
        { ...params, registeredRuntimeIds: undefined },
        operatorAuthority,
        githubIdentity,
        guard,
        name,
      ),
    );
  }
  return prepareSandboxBackend(params, operatorAuthority, githubIdentity, guard);
}

async function prepareSandboxBackend(
  params: CreateSandboxBackendParams,
  operatorAuthority?: AdmittedRunOperatorAuthority,
  githubIdentity?: PreparedGitHubToolEnvironment,
  guard?: WorkspaceStateGuard,
  sharedRuntimeIdV1?: string,
): Promise<SandboxBackendHandle> {
  params.assertRuntimeCurrent?.();
  let factory = requireSandboxBackendFactory(params.cfg.backend);
  if (
    githubIdentity &&
    factory !== createDockerSandboxBackend &&
    factory !== createPodmanSandboxBackend
  ) {
    throw new Error("Sandbox GitHub identity requires the built-in Docker or Podman backend.");
  }
  let preparedParams = params;
  if (
    factory !== createDockerSandboxBackend &&
    factory !== createPodmanSandboxBackend &&
    params.registeredRuntimeIds === undefined
  ) {
    using _ = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.backend.runtime_ids");
    const registeredRuntimeIds = await readRegisteredSandboxRuntimeIds({
      backendId: params.cfg.backend,
      scopeKey: params.scopeKey,
    });
    params.assertRuntimeCurrent?.();
    if (registeredRuntimeIds.length > 0) {
      preparedParams = { ...params, registeredRuntimeIds };
    }
    factory = requireSandboxBackendFactory(params.cfg.backend);
  }
  if (factory === createDockerSandboxBackend) {
    return await createDockerSandboxBackend(
      preparedParams,
      operatorAuthority,
      githubIdentity,
      guard,
    );
  }
  if (factory === createPodmanSandboxBackend) {
    return await createPodmanSandboxBackend(
      preparedParams,
      operatorAuthority,
      githubIdentity,
      guard,
    );
  }
  if (preparedParams.cfg.additionalWorkspaceRoots) {
    const { additionalWorkspaceRoots: _privateRoots, ...cfg } = preparedParams.cfg;
    preparedParams = { ...preparedParams, cfg };
  }
  let assertRuntimeCurrent = params.assertRuntimeCurrent;
  if (guard?.stateOwnerPath && factory !== createSshSandboxBackend) {
    const stateOwnerPath = guard.stateOwnerPath;
    assertRuntimeCurrent = () => {
      assertSandboxStateOwnerPathCurrent(stateOwnerPath);
      params.assertRuntimeCurrent?.();
    };
    preparedParams = { ...preparedParams, assertRuntimeCurrent };
  }
  const registration = resolveSandboxBackendRegistration(params.cfg.backend);
  const reserveRuntimeId = registration?.reserveRuntimeId;
  const assertSelected = () => {
    assertRuntimeCurrent?.();
    if (registration !== resolveSandboxBackendRegistration(params.cfg.backend)) {
      throw new Error(
        "Sandbox backend registration changed during preparation. Retry with the current backend.",
      );
    }
  };
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.backend.factory");
  if (
    params.scopeKey === "shared" &&
    params.cfg.backend === "openshell" &&
    getSandboxBackendManager("openshell", "shared")?.sharedRuntimeIdV1 !== sharedRuntimeIdV1
  ) {
    throw new Error(
      "Shared OpenShell provider changed during setup. Retry with the current plugin.",
    );
  }
  const shared = params.scopeKey === "shared" && params.cfg.workspaceAccess !== "rw";
  const remote =
    params.scopeKey === "shared" &&
    (factory === createSshSandboxBackend || params.cfg.backend === "openshell");
  const checkSources = async (source: string) => {
    if (params.scopeKey !== "shared") {
      return;
    }
    const { workspaceAccess } = params.cfg;
    const sources = new Set([source]);
    if (workspaceAccess !== "none") {
      sources.add(params.agentWorkspaceDir);
    }
    if (workspaceAccess === "rw" && params.skillsWorkspaceDir) {
      sources.add(params.skillsWorkspaceDir);
    }
    if (await sharedSandboxSourcesOverlapPrivateRoots([...sources], params.cfg)) {
      throw new Error(
        "Keep shared sandbox uploads separate from private workspace roots. Move the overlapping source or workspaceRoot before retrying.",
      );
    }
  };
  await checkSources(params.workspaceDir);
  const verifySource = async (name: string, entry: SandboxRegistryEntry | null) => {
    if (!shared) {
      return;
    }
    if (
      entry?.workspaceDir &&
      entry.backendId === params.cfg.backend &&
      entry.sessionKey === params.scopeKey
    ) {
      if (entry.workspaceDir === params.workspaceDir) {
        return;
      }
      const paths = await Promise.all([
        fs.realpath(entry.workspaceDir),
        fs.realpath(params.workspaceDir),
      ]).catch(() => undefined);
      if (paths && path.relative(paths[0], paths[1]) === "") {
        return;
      }
    }
    throw new Error(
      `Cannot reuse shared ${params.cfg.backend} runtime "${name}" with this workspace. ${sharedSandboxRecovery()}`,
    );
  };
  const toEntry = (backend: SandboxBackendHandle): SandboxRegistryEntry => ({
    containerName: backend.runtimeId,
    backendId: backend.id,
    runtimeLabel: backend.runtimeLabel,
    sessionKey: params.scopeKey,
    createdAtMs: Date.now(),
    lastUsedAtMs: Date.now(),
    image: backend.configLabel ?? params.cfg.docker.image,
    configLabelKind: backend.configLabelKind ?? "Image",
  });
  if (!reserveRuntimeId) {
    let binding:
      | {
          runtimeId: string;
          identity: string;
          previous?: SandboxRegistryEntry;
          instanceId?: string;
          provisioned?: boolean;
        }
      | undefined;
    const publication = { ...guard, beforeLegacyApply: assertRuntimeCurrent };
    let prepared = false;
    let workspaceDir: string | undefined;
    if (shared || remote) {
      const prior = new Map<string, SandboxRegistryEntry>();
      for (const name of preparedParams.registeredRuntimeIds ?? []) {
        const row = await readRegistryEntry(name);
        assertSelected();
        if (remote && row?.sessionKey === "shared" && row.backendId === params.cfg.backend) {
          prior.set(name, row);
          if (!row.workspaceDir && !row.configHash) {
            continue;
          }
        }
        await verifySource(name, row);
      }
      workspaceDir = await fs.realpath(params.workspaceDir);
      if (remote) {
        preparedParams = {
          ...preparedParams,
          assertRuntimeCurrent: assertSelected,
          sharedWorkspaceV1: {
            bind(runtimeId, identity) {
              assertSelected();
              const row = prior.get(runtimeId);
              if (
                (!row && (runtimeId !== sharedRuntimeIdV1 || prior.size > 0)) ||
                (row?.configHash && (row.configHash !== identity || !row.workspaceDir)) ||
                (row && factory === createSshSandboxBackend && row.image !== params.cfg.ssh.target)
              ) {
                throw new Error(
                  "Cannot verify the shared " +
                    params.cfg.backend +
                    " workspace. Restore the original destination, workspace and access settings before retrying. Back up remote files before making changes.",
                );
              }
              const instanceId = row?.configHash ? row.instanceId : undefined;
              binding = { runtimeId, identity, previous: row, instanceId };
              return {
                registered: Boolean(row?.configHash) && row?.runtimeState !== "pending",
                instanceId,
              };
            },
            async provision(create, pendingInstanceId) {
              assertSelected();
              const owner = binding;
              if (!owner || owner.provisioned) {
                throw new Error("Shared workspace was not verified before setup.");
              }
              const previous = owner.previous;
              if (!prepared) {
                const target =
                  factory === createSshSandboxBackend ? params.cfg.ssh.target : undefined;
                owner.instanceId = target ? pendingInstanceId : await create();
                if (owner.instanceId) {
                  assertSelected();
                  const now = Date.now();
                  const created: SandboxRegistryEntry = {
                    containerName: owner.runtimeId,
                    sessionKey: params.scopeKey,
                    backendId: params.cfg.backend,
                    workspaceDir,
                    instanceId: owner.instanceId,
                    configHash: owner.identity,
                    createdAtMs: now,
                    lastUsedAtMs: now,
                    image: target ?? params.cfg.backend,
                    configLabelKind: target ? "Target" : "Backend",
                    runtimeState: target ? "pending" : undefined,
                  };
                  await updateRegistry(created, publication, previous ?? null);
                  owner.previous = created;
                }
                if (target) {
                  assertSelected();
                  await create();
                }
                owner.provisioned = true;
                return;
              }
              if (!previous?.configHash) {
                throw new Error("Shared workspace registration changed. Reopen this sandbox.");
              }
              await withSandboxRegistryEntryLock(previous, async () => {
                assertSelected();
                const pending = {
                  ...previous,
                  instanceId: pendingInstanceId ?? previous.instanceId,
                  runtimeState: "pending" as const,
                };
                await updateRegistry(pending, publication, previous);
                assertSelected();
                const instanceId = await create();
                assertSelected();
                const now = Date.now();
                await updateRegistry(
                  { ...previous, workspaceDir, instanceId, createdAtMs: now, lastUsedAtMs: now },
                  publication,
                  pending,
                );
                owner.provisioned = true;
              });
            },
          },
        };
      }
    }
    assertSelected();
    const backend =
      factory === createSshSandboxBackend
        ? await createSshSandboxBackend(preparedParams, guard)
        : await factory(preparedParams);
    phases.mark("attempt.setup.sandbox.backend.registry_publish");
    assertSelected();
    const entry = toEntry(backend);
    if (remote && (!binding || binding.runtimeId !== backend.runtimeId)) {
      throw new Error("The shared sandbox provider did not verify its workspace.");
    }
    if (workspaceDir) {
      entry.workspaceDir = workspaceDir;
      entry.configHash = binding?.identity;
      if (binding?.instanceId) {
        entry.instanceId = binding.instanceId;
      }
    }
    if (binding?.previous?.instanceId && binding.previous.instanceId === binding.instanceId) {
      entry.createdAtMs = binding.previous.createdAtMs;
    }
    await updateRegistry(
      entry,
      publication,
      binding?.provisioned || binding?.instanceId ? binding.previous : undefined,
    );
    prepared = true;
    return backend;
  }
  for (let attempt = 0; ; attempt++) {
    assertSelected();
    phases.mark("attempt.setup.sandbox.backend.reservation");
    const reservation = await reserveSandboxRegistryEntry(
      {
        containerName: reserveRuntimeId(preparedParams),
        requireKnownWorkspace: shared,
        backendId: params.cfg.backend,
        sessionKey: params.scopeKey,
        createdAtMs: Date.now(),
        lastUsedAtMs: Date.now(),
        image: params.cfg.docker.image,
        workspaceDir: params.workspaceDir,
      },
      { ...guard, beforeLegacyApply: assertRuntimeCurrent },
    );
    try {
      phases.mark("attempt.setup.sandbox.backend.registry_lock_wait");
      return await withSandboxRegistryEntryLock(reservation, async () => {
        phases.mark("attempt.setup.sandbox.backend.factory");
        const assertCurrent = () => {
          assertSelected();
          assertSandboxRegistryEntryCurrent(reservation);
        };
        try {
          await verifySource(reservation.containerName, reservation);
          const workspaceDir = reservation.workspaceDir ?? params.workspaceDir;
          await checkSources(workspaceDir);
          assertCurrent();
          const backend = await factory({
            ...preparedParams,
            workspaceDir,
            runtimeId: reservation.containerName,
            assertRuntimeCurrent: assertCurrent,
          });
          assertCurrent();
          if (
            backend.runtimeId !== reservation.containerName ||
            backend.id !== reservation.backendId
          ) {
            throw new Error("Sandbox backend returned a runtime outside its reserved generation.");
          }
          phases.mark("attempt.setup.sandbox.backend.reservation_complete");
          await completeSandboxRegistryReservation(
            { ...reservation, ...toEntry(backend), createdAtMs: reservation.createdAtMs },
            false,
            { ...guard, beforeLegacyApply: assertRuntimeCurrent },
          );
          return backend;
        } catch (error) {
          if (
            error instanceof SandboxRuntimeRetiredError &&
            error.runtimeId === reservation.containerName
          ) {
            phases.mark("attempt.setup.sandbox.backend.reservation_retire");
            await completeSandboxRegistryReservation(reservation, true, {
              ...guard,
              beforeLegacyApply: assertRuntimeCurrent,
            });
          }
          throw error;
        }
      });
    } catch (error) {
      if (
        !(error instanceof SandboxRuntimeRetiredError) ||
        error.runtimeId !== reservation.containerName ||
        attempt > 0
      ) {
        throw error;
      }
    }
  }
}

const builtinSandboxBackends = new Map<SandboxBackendId, RegisteredSandboxBackend>();
builtinSandboxBackends.set("docker", {
  factory: createDockerSandboxBackend,
  manager: dockerSandboxBackendManager,
  resolveWorkdir: ({ cfg }) => cfg.docker.workdir,
  capabilities: { readOnlyResourceMounts: true },
});
builtinSandboxBackends.set("podman", {
  factory: createPodmanSandboxBackend,
  manager: podmanSandboxBackendManager,
  resolveWorkdir: ({ cfg }) => cfg.docker.workdir,
  capabilities: { readOnlyResourceMounts: true },
});
builtinSandboxBackends.set("ssh", {
  factory: createSshSandboxBackend,
  manager: sshSandboxBackendManager,
  resolveWorkdir: ({ cfg, scopeKey }) =>
    resolveSshRuntimePaths(cfg.ssh.workspaceRoot, scopeKey).remoteWorkspaceDir,
});

export function usesBuiltinSandboxBackend(id: string): boolean {
  const registration = resolveSandboxBackendRegistration(id);
  return (
    registration !== undefined &&
    registration === builtinSandboxBackends.get(normalizeSandboxBackendId(id))
  );
}

function resolveSandboxBackendRegistration(id: string): RegisteredSandboxBackend | undefined {
  const normalizedId = normalizeSandboxBackendId(id);
  return (
    getSandboxBackendFactories().get(normalizedId)?.at(-1)?.registration ??
    builtinSandboxBackends.get(normalizedId)
  );
}
