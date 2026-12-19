import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";
import { containerHasTerminated, containerState } from "./container-inspect.js";
import { getSandboxHostPathPolicyKey } from "./host-paths.js";
import type { SharedWorkspaceMigration } from "./shared-workspace-migration.types.js";

function retainedName(id: string): string {
  return `openclaw-recovery-${id.slice(0, 40)}`;
}

function explicitRecoveryRequired(
  migration: SharedWorkspaceMigration,
  reason: string,
  cause?: unknown,
): Error {
  return new Error(
    `Legacy sandbox ${migration.containerName} ${reason}. Recover any needed data from immutable container ${migration.id} through its original ${migration.engineId} engine, then remove that exact container and run openclaw sandbox recreate --runtime ${migration.containerName}${migration.kind === "browser" ? " --browser" : ""} to reconcile its registry entry.`,
    { cause },
  );
}

async function retentionState(engine: SandboxContainerEngine, id: string, signal?: AbortSignal) {
  const inspected = await execContainer(
    engine,
    [
      "inspect",
      "-f",
      '{"Name":{{json .Name}},"AutoRemove":{{json .HostConfig.AutoRemove}},"RestartPolicy":{{json .HostConfig.RestartPolicy}}}',
      id,
    ],
    { signal },
  );
  const value: unknown = JSON.parse(inspected.stdout);
  if (
    !isRecord(value) ||
    typeof value.Name !== "string" ||
    typeof value.AutoRemove !== "boolean" ||
    !isRecord(value.RestartPolicy) ||
    typeof value.RestartPolicy.Name !== "string"
  ) {
    throw new Error("Container inspect did not return its retention policy");
  }
  return {
    name: value.Name.replace(/^\//u, ""),
    autoRemove: value.AutoRemove,
    restart: value.RestartPolicy.Name || "no",
  };
}

export async function assertRetainedSharedWorkspaceRuntimeStopped(params: {
  engine: SandboxContainerEngine;
  migration: SharedWorkspaceMigration;
  signal?: AbortSignal;
}): Promise<void> {
  const state = await containerState(params.engine, params.migration.id, {
    strict: true,
    includePaused: true,
    signal: params.signal,
  });
  if (!state.exists) {
    return;
  }
  const policy = await retentionState(params.engine, params.migration.id, params.signal);
  if (
    state.running ||
    state.paused ||
    policy.name !== params.migration.retainedName ||
    policy.autoRemove ||
    policy.restart !== "no" ||
    !(await containerHasTerminated(params.engine, params.migration.id, params.signal))
  ) {
    throw new Error(
      `Retained sandbox ${params.migration.id} is not safely stopped; inspect it on its original engine`,
    );
  }
}

export async function retainSharedWorkspaceRuntime(params: {
  engine: SandboxContainerEngine;
  migration: SharedWorkspaceMigration;
  assertCurrent: () => void;
  signal?: AbortSignal;
  recovered: (migration: SharedWorkspaceMigration) => Promise<void>;
}): Promise<void> {
  const { engine, migration, assertCurrent, signal } = params;
  if (!/^[a-f0-9]{64}$/u.test(migration.id) || !migration.runtime) {
    throw new Error("Invalid retained sandbox identity");
  }
  assertCurrent();
  const state = await containerState(engine, migration.id, {
    strict: true,
    includePaused: true,
    signal,
  });
  if (!state.exists) {
    throw new Error("Legacy sandbox disappeared before its writable layer was retained");
  }
  const policy = await retentionState(engine, migration.id, signal);
  const name = retainedName(migration.id);
  if (policy.name !== migration.containerName && policy.name !== name) {
    throw new Error("Legacy sandbox does not have its recorded name");
  }
  if (policy.autoRemove) {
    throw explicitRecoveryRequired(migration, "removes itself when stopped");
  }
  if (policy.restart !== "no") {
    try {
      await execContainer(engine, ["update", "--restart=no", migration.id], {
        assertCurrent,
        signal,
      });
      if ((await retentionState(engine, migration.id, signal)).restart !== "no") {
        throw new Error("The container engine did not disable its restart policy");
      }
    } catch (cause) {
      signal?.throwIfAborted();
      assertCurrent();
      throw explicitRecoveryRequired(migration, "could not disable automatic restart", cause);
    }
  }
  if (state.paused) {
    await execContainer(engine, ["unpause", migration.id], { assertCurrent, signal });
  }
  if (state.running || state.paused) {
    await execContainer(engine, ["stop", "--time", "10", migration.id], { assertCurrent, signal });
  }
  assertCurrent();
  if (!(await containerHasTerminated(engine, migration.id, signal))) {
    throw new Error("Legacy sandbox did not stop; its workspace remains unavailable");
  }
  if (policy.name !== name) {
    await execContainer(engine, ["rename", migration.id, name], { assertCurrent, signal });
  }
  const recovered = {
    ...migration,
    phase: "recovered" as const,
    retainedName: name,
    retainedAtMs: migration.retainedAtMs ?? Date.now(),
    mountSources: state.mounts
      .filter((mount) => mount.type === "bind")
      .map((mount) => getSandboxHostPathPolicyKey(mount.source)),
  };
  await assertRetainedSharedWorkspaceRuntimeStopped({ engine, migration: recovered, signal });
  assertCurrent();
  await params.recovered(recovered);
}
