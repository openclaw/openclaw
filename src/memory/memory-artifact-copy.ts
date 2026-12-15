import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  prepareAgentWorkspaceMemoryResourceById,
  WorkspaceAccessUnavailableError,
} from "../agents/workspace-access.js";
import type { AgentWorkspaceMemoryCopyV1 } from "../agents/workspace-memory-copy.js";
import { normalizeMemoryArtifactRelativePath } from "./memory-artifact-path.js";
import {
  readMemoryArtifactProvenanceObservation,
  reserveMemoryArtifactWriteProvenance,
} from "./memory-artifact-provenance.js";

export async function withMemoryArtifactCopy(params: AgentWorkspaceMemoryCopyV1): Promise<void> {
  if (params.version !== 1) {
    throw new Error("Unsupported workspace memory copy version");
  }
  const reservations: Array<{
    copy: AgentWorkspaceMemoryCopyV1["copies"][number];
    before: Uint8Array | undefined;
    reservation: NonNullable<Awaited<ReturnType<typeof reserveMemoryArtifactWriteProvenance>>>;
  }> = [];
  const destinations = new Set<string>();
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
      const destinationKey = JSON.stringify([copy.destination.id, relativePath]);
      if (destinations.has(destinationKey)) {
        throw new Error("Duplicate workspace memory copy destination");
      }
      destinations.add(destinationKey);
      const resource = await prepareAgentWorkspaceMemoryResourceById(
        copy.destination.id,
        copy.sourceWorkspaceDir,
      );
      if (!resource) {
        throw new WorkspaceAccessUnavailableError(
          "Canonical workspace memory resource is not admitted; start its workspace provider first",
        );
      }
      const source = await readMemoryArtifactProvenanceObservation({
        workspaceDir: copy.sourceWorkspaceDir,
        resourceId: null,
        relativePath: copy.sourceRelativePath,
        fileHash: sha256Hex(copy.content),
      });
      if (source?.originClass !== "untrusted") {
        continue;
      }
      const before = await copy.readDestination();
      const reservation = await reserveMemoryArtifactWriteProvenance({
        workspaceDir: resource.workspaceDir,
        resourceId: resource.resourceId,
        relativePath,
        contentBefore: before ?? new Uint8Array(),
        contentBeforeExists: before !== undefined,
        contentAfter: copy.content,
        originClass: "untrusted",
        quarantineMatchScope: source.quarantineMatchScope,
        observedAt: source.observedAt,
        sessionId: source.sessionId,
        sessionKey: source.sessionKey,
      });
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
