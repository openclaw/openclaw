/** Serialized container admission, access custody, and physical retirement. */
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../admitted-run-context.js";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";
import { containerHasTerminated } from "./container-inspect.js";

const log = createSubsystemLogger("docker");

/** A removal refused before any runtime was removed: the registry restores the prior row state. */
export class SandboxRuntimeRemovalRefusedError extends Error {
  override name = "SandboxRuntimeRemovalRefusedError";
}

/** A removal the active-exec guard refused. */
export class SandboxRuntimeInUseError extends SandboxRuntimeRemovalRefusedError {
  override name = "SandboxRuntimeInUseError";
}
const sandboxContainerLifecycleQueue = new KeyedAsyncQueue();
// Matches the engine's stderr when the named container does not exist. Podman's absent-name line ends in
// `no such container`; its prefix alone is not matched, since a mixed failure line can carry that prefix too.
const absentContainerError = /no such (?:container|object)|does not exist/iu;
const pendingLifecycles = new Map<string, number>();
const activeExecs = new Map<string, number>();

export function isSandboxContainerLifecycleBusy(name: string): boolean {
  return pendingLifecycles.has(name);
}

/**
 * Exec admission runs under the name's lifecycle lock: it re-reads the container identity there
 * and registers the exec in the same step, so no removal can start between the check and the
 * registration. An aborted caller rejects at once; an admission that settles later releases itself.
 */
export async function admitSandboxContainerExec(params: {
  engine: SandboxContainerEngine;
  name: string;
  containerId: string;
  signal?: AbortSignal;
}): Promise<() => void> {
  const { engine, name, containerId, signal } = params;
  signal?.throwIfAborted();
  const admission = sandboxContainerLifecycleQueue.enqueue(name, async () => {
    signal?.throwIfAborted();
    const current = await execContainer(engine, ["inspect", "-f", "{{.Id}}", name], {
      allowFailure: true,
      signal,
    });
    if (current.code !== 0 && !absentContainerError.test(current.stderr)) {
      const detail = current.stderr.trim() || current.stdout.trim() || `exit ${current.code}`;
      throw new Error(
        `Could not confirm ${engine.displayName} sandbox ${name} before exec admission: ${detail}`,
      );
    }
    if (current.code !== 0 || current.stdout.trim() !== containerId) {
      throw new Error(
        `Sandbox ${name} was replaced before exec admission; refusing to run in generation ${containerId}`,
      );
    }
    signal?.throwIfAborted();
    return beginSandboxContainerExec(containerId);
  });
  try {
    return await racePromiseWithAbortSignal(admission, signal);
  } catch (error) {
    void admission.then(
      (release) => release(),
      () => undefined,
    );
    throw error;
  }
}

/** Ordinary exec keeps its container live until the returned release runs. Keyed by immutable container id. */
function beginSandboxContainerExec(containerId: string): () => void {
  activeExecs.set(containerId, (activeExecs.get(containerId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const remaining = (activeExecs.get(containerId) ?? 1) - 1;
    if (remaining > 0) {
      activeExecs.set(containerId, remaining);
    } else {
      activeExecs.delete(containerId);
    }
  };
}

export function hasActiveSandboxContainerExec(containerId: string): boolean {
  return activeExecs.has(containerId);
}

export type ContainerSourceLease = {
  authority: AdmittedRunOperatorAuthority;
  signal: AbortSignal;
  source: object;
  grant: NonNullable<AdmittedRunOperatorAuthority["gatewayAccessGrant"]>;
  release: () => void;
  adopted: boolean;
};

type ContainerProvenance = {
  id: string;
  profileId: string;
  grant: ContainerSourceLease["grant"];
};

type PrivateContainer = ContainerProvenance & {
  kind: "active";
  sources: Map<object, { lease: ContainerSourceLease; unsubscribe: () => void }>;
  revoked: boolean;
  terminated: boolean;
};

// Private history is established only at allocation. Registry rows and scope names
// cannot prove exclusive access, including after a Gateway restart.
const privateContainers = new Map<
  string,
  PrivateContainer | (ContainerProvenance & { kind: "stopped" })
>();

function containerAuthorityKey(engine: SandboxContainerEngine, name: string): string {
  return JSON.stringify([engine.command, ...(engine.globalArgs ?? []), name]);
}

function releasePrivateContainer(key: string): void {
  const container = privateContainers.get(key);
  if (container) {
    privateContainers.delete(key);
    if (container.kind === "active") {
      for (const { lease, unsubscribe } of container.sources.values()) {
        unsubscribe();
        lease.release();
      }
      container.sources.clear();
    }
  }
}

function retainContainerSource(
  authority: AdmittedRunOperatorAuthority | undefined,
): ContainerSourceLease | undefined {
  if (authority) {
    assertAdmittedRunOperatorAuthority(authority);
  }
  if (
    !authority?.gatewayAccessGrant ||
    !authority.source ||
    !authority.signal ||
    !authority.retain
  ) {
    return undefined;
  }
  return {
    authority,
    source: authority.source,
    signal: authority.signal,
    grant: authority.gatewayAccessGrant,
    release: authority.retain(),
    adopted: false,
  };
}

async function stopRevokedPrivateContainer(
  engine: SandboxContainerEngine,
  key: string,
  container: PrivateContainer,
): Promise<boolean> {
  if (privateContainers.get(key) !== container || !container.revoked) {
    return false;
  }
  const signal = AbortSignal.timeout(30_000);
  const killed = await execContainer(engine, ["kill", container.id], {
    allowFailure: true,
    signal,
  });
  if (killed.code === 0) {
    await execContainer(engine, ["wait", container.id], { signal });
  }
  if (!(await containerHasTerminated(engine, container.id, signal))) {
    throw new Error(
      `Could not verify revoked sandbox ${container.id} stopped: ${killed.stderr.trim() || "the generation is still active"}`,
    );
  }
  container.terminated = true;
  if (privateContainers.get(key) !== container) {
    return false;
  }
  releasePrivateContainer(key);
  // Preserve physical proof and original grant history without retaining ended
  // authority. A fresh record fences callbacks from the previous admission.
  privateContainers.set(key, {
    kind: "stopped",
    id: container.id,
    profileId: container.profileId,
    grant: container.grant,
  });
  log.info(
    `Stopped private ${engine.displayName} sandbox ${container.id} after access revocation.`,
  );
  return true;
}

function retainPrivateContainerSource(params: {
  engine: SandboxContainerEngine;
  name: string;
  container: PrivateContainer;
  owner: ContainerSourceLease;
}): void {
  const { container, owner } = params;
  if (container.sources.has(owner.source)) {
    return;
  }
  const key = containerAuthorityKey(params.engine, params.name);
  const onAbort = () => {
    const retained = container.sources.get(owner.source);
    if (retained?.lease !== owner) {
      return;
    }
    container.sources.delete(owner.source);
    retained.unsubscribe();
    owner.release();
    // Losing one device/source cannot stop another valid source using the same
    // invitation. Grant revocation reaches every retained original source.
    if (container.sources.size > 0) {
      return;
    }
    container.revoked = true;
    void sandboxContainerLifecycleQueue
      .enqueue(params.name, () => stopRevokedPrivateContainer(params.engine, key, container))
      .catch((error: unknown) =>
        log.error(`Private sandbox revocation cleanup failed: ${String(error)}`),
      );
  };
  owner.adopted = true;
  container.sources.set(owner.source, {
    lease: owner,
    unsubscribe: () => owner.signal.removeEventListener("abort", onAbort),
  });
  owner.signal.addEventListener("abort", onAbort, { once: true });
  if (owner.signal.aborted) {
    onAbort();
  }
}

export function bindSandboxContainerSource(params: {
  engine: SandboxContainerEngine;
  name: string;
  id: string;
  owner: ContainerSourceLease;
}): void {
  if (!/^[a-f0-9]{64}$/u.test(params.id)) {
    throw new Error("Container creation did not return an immutable container ID.");
  }
  const key = containerAuthorityKey(params.engine, params.name);
  releasePrivateContainer(key);
  const container: PrivateContainer = {
    kind: "active",
    id: params.id,
    profileId: params.owner.authority.profileId,
    grant: params.owner.grant,
    sources: new Map(),
    revoked: false,
    terminated: false,
  };
  privateContainers.set(key, container);
  retainPrivateContainerSource({ ...params, container });
}

/** Bound to one admitted lifetime; removal or a replacement never proves its termination. */
export function captureSandboxContainerTermination(
  engine: SandboxContainerEngine,
  name: string,
  id: string,
): () => boolean {
  const container = privateContainers.get(containerAuthorityKey(engine, name));
  return container?.kind === "active" && container.id === id
    ? () => container.terminated
    : () => false;
}

export async function withSandboxContainerLifecycle<T>(
  name: string,
  authority: AdmittedRunOperatorAuthority | undefined,
  operation: (source: ContainerSourceLease | undefined) => Promise<T>,
): Promise<T> {
  const source = retainContainerSource(authority);
  pendingLifecycles.set(name, (pendingLifecycles.get(name) ?? 0) + 1);
  try {
    return await sandboxContainerLifecycleQueue.enqueue(name, () => operation(source));
  } finally {
    const pending = pendingLifecycles.get(name)! - 1;
    if (pending) {
      pendingLifecycles.set(name, pending);
    } else {
      pendingLifecycles.delete(name);
    }
    if (source && !source.adopted) {
      source.release();
    }
  }
}

/** Called under the lifecycle lock after the incoming admission is revalidated. */
export async function admitSandboxContainerSource(params: {
  engine: SandboxContainerEngine;
  name: string;
  id: string;
  running: boolean;
  source: ContainerSourceLease | undefined;
}): Promise<boolean> {
  const key = containerAuthorityKey(params.engine, params.name);
  const container = privateContainers.get(key);
  if (!container) {
    return false;
  }
  if (container.id !== params.id) {
    releasePrivateContainer(key);
    return false;
  }
  const source = params.source;
  const sameGrant =
    source !== undefined &&
    source.authority.profileId === container.profileId &&
    source.grant.pluginId === container.grant.pluginId &&
    source.grant.grantId === container.grant.grantId;
  if (container.kind === "stopped") {
    if (
      !sameGrant ||
      params.running ||
      !(await containerHasTerminated(params.engine, container.id))
    ) {
      releasePrivateContainer(key);
      return false;
    }
    bindSandboxContainerSource({ ...params, owner: source });
    return true;
  }
  if (container.revoked) {
    // A request queued before revocation must settle the old lifetime before
    // reusing its name. Awaiting a later queued callback here would deadlock.
    if (!(await stopRevokedPrivateContainer(params.engine, key, container))) {
      return false;
    }
    if (sameGrant) {
      bindSandboxContainerSource({ ...params, owner: source });
    } else {
      releasePrivateContainer(key);
    }
    return true;
  } else if (!sameGrant) {
    // Mixed grants, staff, and unknown history permanently disqualify this
    // generation, even after their foreground work ends.
    releasePrivateContainer(key);
  } else {
    retainPrivateContainerSource({ ...params, container, owner: source });
  }
  return false;
}

export function releaseSandboxContainerSource(
  engine: SandboxContainerEngine,
  name: string,
  id: string,
): void {
  const key = containerAuthorityKey(engine, name);
  if (privateContainers.get(key)?.id === id) {
    releasePrivateContainer(key);
  }
}

/** Removal shares allocation's queue and releases retained source custody only after success. */
export async function removeSandboxContainerRuntime(
  engine: SandboxContainerEngine,
  name: string,
  generation?: { id: string | null; assertCurrent: () => void; signal?: AbortSignal },
): Promise<void> {
  await sandboxContainerLifecycleQueue.enqueue(name, async () => {
    generation?.assertCurrent();
    const key = containerAuthorityKey(engine, name);
    const retained = privateContainers.get(key);
    const target = generation ? generation.id : name;
    if (target === null) {
      if (retained) {
        const inspected = await execContainer(engine, ["inspect", "-f", "{{.Id}}", retained.id], {
          allowFailure: true,
        });
        generation?.assertCurrent();
        if (inspected.code === 0 || !absentContainerError.test(inspected.stderr)) {
          throw new Error("Sandbox generation absence is unconfirmed; custody retained");
        }
        releasePrivateContainer(key);
      }
      return;
    }
    if (!generation) {
      // A name can be rebound; check the generation that holds it now, under the same lock exec admission takes.
      const holder = await execContainer(engine, ["inspect", "-f", "{{.Id}}", name], {
        allowFailure: true,
      });
      if (holder.code !== 0 && !absentContainerError.test(holder.stderr)) {
        const detail = holder.stderr.trim() || holder.stdout.trim() || `exit ${holder.code}`;
        throw new SandboxRuntimeRemovalRefusedError(
          `Sandbox runtime ${name} owner could not be identified; refusing name-based removal: ${detail}`,
        );
      }
      if (holder.code === 0 && hasActiveSandboxContainerExec(holder.stdout.trim())) {
        throw new SandboxRuntimeInUseError(`Sandbox runtime ${name} still owns an active command`);
      }
    }
    const result = await execContainer(engine, ["rm", "-f", target], {
      allowFailure: true,
      signal: generation?.signal,
    });
    if (result.code !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
      if (!absentContainerError.test(detail)) {
        throw new Error(
          `Failed to remove ${engine.displayName} sandbox runtime ${name}: ${detail}`,
        );
      }
    }
    if (!generation || retained?.id === target) {
      releasePrivateContainer(key);
    }
    generation?.assertCurrent();
  });
}
