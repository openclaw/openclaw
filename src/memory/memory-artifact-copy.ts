import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  prepareAgentWorkspaceMemoryHostResources,
  prepareAgentWorkspaceMemoryHostTargets,
  prepareAgentWorkspaceMemoryLocalHostTargets,
  prepareAgentWorkspaceMemoryResourceById,
  WorkspaceAccessUnavailableError,
} from "../agents/workspace-access.js";
import type { AgentWorkspaceMemoryCopyV1 } from "../agents/workspace-memory-copy.js";
import { resourceWorkspaceKey } from "./memory-artifact-identity.js";
import { normalizeMemoryArtifactRelativePath } from "./memory-artifact-path.js";
import {
  createMemoryArtifactRemovalContext,
  prepareMemoryArtifactProvenanceAbsence,
  prepareMemoryArtifactMutation,
  readMemoryArtifactProvenanceObservation,
  recordMemoryArtifactWriteProvenance,
  reserveMemoryArtifactWriteProvenance,
} from "./memory-artifact-provenance.js";

export async function withMemoryArtifactCopy(params: AgentWorkspaceMemoryCopyV1): Promise<void> {
  if (params.version !== 1) {
    throw new Error("Unsupported workspace memory copy version");
  }
  const publish = await prepareMemoryArtifactMutation(
    params.copies.map((copy) => ({
      workspaceDir: copy.sourceWorkspaceDir,
      resourceId: copy.destination.id,
      relativePath: copy.destination.relativePath,
    })),
  );
  await publish(() => publishMemoryArtifactCopy(params));
}

async function publishMemoryArtifactCopy(params: AgentWorkspaceMemoryCopyV1): Promise<void> {
  const absenceContext = createMemoryArtifactRemovalContext();
  const reservations: Array<{
    copy: AgentWorkspaceMemoryCopyV1["copies"][number];
    before: Uint8Array | undefined;
    reservation: NonNullable<Awaited<ReturnType<typeof reserveMemoryArtifactWriteProvenance>>>;
  }> = [];
  const destinations = new Set<string>();
  type Target = { workspaceDir: string; resourceId: string | null; relativePath: string };
  const planned: Array<{
    copy: AgentWorkspaceMemoryCopyV1["copies"][number];
    before: Uint8Array | undefined;
    target: Target;
    provenance: NonNullable<Awaited<ReturnType<typeof readMemoryArtifactProvenanceObservation>>>;
  }> = [];
  const settle = async (operations: Array<Promise<unknown>>) => {
    const failures = (await Promise.allSettled(operations)).flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length) {
      throw new AggregateError(failures, "Workspace memory copy provenance settlement failed");
    }
  };
  try {
    for (const copy of params.copies) {
      const relativePath = normalizeMemoryArtifactRelativePath(copy.destination.relativePath);
      if (copy.destination.version !== 1 || !relativePath) {
        throw new Error("Invalid workspace memory copy destination");
      }
      const resource = await prepareAgentWorkspaceMemoryResourceById(
        copy.destination.id,
        copy.sourceWorkspaceDir,
      );
      if (!resource) {
        throw new WorkspaceAccessUnavailableError(
          "Canonical workspace memory resource is not admitted; start its workspace provider first",
        );
      }
      const sourcePath = path.resolve(copy.sourceWorkspaceDir, copy.sourceRelativePath);
      const sourceHash = sha256Hex(copy.content);
      let source: Awaited<ReturnType<typeof readMemoryArtifactProvenanceObservation>>;
      for (const address of [
        { workspaceDir: copy.sourceWorkspaceDir, relativePath: copy.sourceRelativePath },
        ...(await prepareAgentWorkspaceMemoryLocalHostTargets(sourcePath)),
      ]) {
        const observed = await readMemoryArtifactProvenanceObservation({
          ...address,
          resourceId: null,
          fileHash: sourceHash,
        });
        if (
          observed?.originClass === "untrusted" &&
          (!source || observed.quarantineMatchScope === "path")
        ) {
          source = observed;
        }
      }
      const targets = new Map<string, Target>();
      const addTarget = (target: Target) =>
        targets.set(
          JSON.stringify([
            resourceWorkspaceKey(target.workspaceDir, target.resourceId),
            target.relativePath,
          ]),
          target,
        );
      addTarget({
        workspaceDir: resource.workspaceDir,
        resourceId: resource.resourceId,
        relativePath,
      });
      if (resource.hostRoot) {
        const hostPath = path.join(resource.hostRoot, relativePath);
        await prepareAgentWorkspaceMemoryHostResources(resource.hostRoot, hostPath);
        addTarget({ workspaceDir: resource.hostRoot, resourceId: null, relativePath });
        for (const target of await prepareAgentWorkspaceMemoryLocalHostTargets(hostPath)) {
          addTarget({ ...target, resourceId: null });
        }
        for (const target of await prepareAgentWorkspaceMemoryHostTargets(hostPath)) {
          addTarget(target);
          addTarget({
            workspaceDir: target.hostRoot,
            resourceId: null,
            relativePath: target.relativePath,
          });
        }
      }
      const recoverAbsent = await Promise.all(
        [...targets.values()].map((target) =>
          prepareMemoryArtifactProvenanceAbsence(target, absenceContext),
        ),
      );
      const before = await copy.readDestination();
      if (before === undefined) {
        await settle(recoverAbsent.map((recover) => Promise.resolve(recover?.())));
      }
      let provenance = source?.originClass === "untrusted" ? source : undefined;
      for (const [key, target] of targets) {
        if (destinations.has(key)) {
          throw new Error("Duplicate workspace memory copy destination");
        }
        destinations.add(key);
        const previous =
          before === undefined
            ? undefined
            : await readMemoryArtifactProvenanceObservation({
                ...target,
                fileHash: sha256Hex(before),
              });
        if (
          previous?.originClass === "untrusted" &&
          (!provenance || previous.quarantineMatchScope === "path")
        ) {
          provenance = previous;
        }
      }
      if (provenance) {
        for (const target of targets.values()) {
          planned.push({ copy, before, target, provenance });
        }
      }
    }
    for (const { copy, before, target, provenance } of planned) {
      const write = {
        ...target,
        contentBefore: before ?? new Uint8Array(),
        contentBeforeExists: before !== undefined,
        contentAfter: copy.content,
        originClass: "untrusted" as const,
        quarantineMatchScope: provenance.quarantineMatchScope,
        observedAt: provenance.observedAt,
        sessionId: provenance.sessionId,
        sessionKey: provenance.sessionKey,
      };
      if (before !== undefined && Buffer.from(before).equals(copy.content)) {
        await recordMemoryArtifactWriteProvenance(write);
      }
      const reservation = await reserveMemoryArtifactWriteProvenance(write);
      if (reservation) {
        reservations.push({ copy, before, reservation });
      }
    }
  } catch (error) {
    await settle(reservations.map(({ reservation }) => reservation.rollback()));
    throw error;
  }
  try {
    await params.publish();
  } finally {
    await settle(
      reservations.map(async ({ copy, before, reservation }) => {
        const after = await copy.readDestination();
        if (
          after !== undefined &&
          (Buffer.from(copy.content).equals(after) ||
            before === undefined ||
            !Buffer.from(before).equals(after))
        ) {
          await reservation.commit(after);
        } else {
          await reservation.rollback();
        }
      }),
    );
  }
}
