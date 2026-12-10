import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { deserialize } from "node:v8";
import { zstdDecompressSync } from "node:zlib";
import { requestGitWorkerEffect } from "../../infra/git-worker-context.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import { decodeLocalWorkspaceTree } from "./local-workspace-cas.js";
import { prepareLocalWorkspaceFingerprints } from "./local-workspace-fingerprints.js";
import {
  createLocalWorkspaceManifestTree,
  type LocalWorkspaceManifestRecord,
} from "./local-workspace-manifest-tree.js";
import {
  pruneWorkspaceHashMemo,
  withWorkerWorkspaceHashMemo,
  withWorkspaceHashMemo,
  withoutWorkspaceHashContext,
  workspaceStatIdentity,
  type WorkspaceHashMetrics,
} from "./workspace-hash-memo.js";
import {
  manifestNodes,
  parseChangedWorkspaceResult,
  prepareWorkspaceReconciliation,
  sameEntry,
  type WorkspaceNode,
} from "./workspace-manifest-comparison.js";
import type {
  WorkspaceComputationHashes,
  WorkspaceComputationHashResult,
  WorkspaceManifestComputationCommand,
  WorkspaceManifestComputationResult,
  WorkspaceManifestComputationOperations,
  WorkspaceManifestValueInputs,
} from "./workspace-manifest-computation.js";
import { applyWorkspaceSourceOverlay } from "./workspace-manifest-overlay.js";
import {
  gitFileMode,
  parseWorkerWorkspaceManifest,
  serializeWorkerWorkspaceManifest,
} from "./workspace-manifest.js";

// One prepared tree per existing worker; another owner or root refills it.
let preparedLocalManifest:
  | { owner: string; records: Map<string, LocalWorkspaceManifestRecord> }
  | undefined;

function decodeUtf8(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
}

function decodeManifestValue<Type extends keyof WorkspaceManifestValueInputs>(command: {
  type: Type;
  input: { payload: Uint8Array<ArrayBuffer> };
}): WorkspaceManifestValueInputs[Type] {
  const parsed: unknown = JSON.parse(decodeUtf8(command.input.payload));
  // SAFETY: Only the private host adapter creates these typed serialized payloads.
  return parsed as WorkspaceManifestValueInputs[Type];
}

async function withHashes<T>(
  input: WorkspaceComputationHashes | undefined,
  run: () => Promise<T>,
): Promise<WorkspaceComputationHashResult<T>> {
  const metrics: WorkspaceHashMetrics = {
    contentHashCount: 0,
    memoHitCount: 0,
  };
  if (!input) {
    return { value: await withoutWorkspaceHashContext(run), hashes: [], metrics };
  }
  const initial = new Map(input.entries);
  const hashes = new Map(initial);
  const value = await (input.owner === "worker"
    ? withWorkerWorkspaceHashMemo(hashes, run, metrics)
    : withWorkspaceHashMemo(hashes, run, metrics));
  pruneWorkspaceHashMemo(hashes);
  return {
    value,
    hashes: [...hashes].filter(([identity, digest]) => initial.get(identity) !== digest),
    metrics,
  };
}

export function executeWorkspaceManifestComputation<
  Command extends WorkspaceManifestComputationCommand,
>(
  command: Command,
  assertBeforeMutation?: () => void,
): Promise<WorkspaceManifestComputationOperations[Command["type"]]["output"]>;
export async function executeWorkspaceManifestComputation(
  command: WorkspaceManifestComputationCommand,
  assertBeforeMutation?: () => void,
): Promise<WorkspaceManifestComputationResult> {
  switch (command.type) {
    case "workspace.manifest.template": {
      const { readActualWorkspaceManifestImpl } = await import("./workspace-actual-manifest.js");
      const input = decodeManifestValue(command);
      const previous = input.previous;
      const entries = new Map(
        previous
          ? parseWorkerWorkspaceManifest(previous.rawManifest, previous.manifestRef).entries.map(
              (entry) => [entry.path, entry] as const,
            )
          : [],
      );
      const changed = new Set(previous?.changedPaths);
      const fingerprints = input.captureFingerprints
        ? prepareLocalWorkspaceFingerprints(new Map<string, never>(), "", null, Date.now())
        : undefined;
      // Keep discovery: installers can create empty directories, and staged-input
      // markers can change eligibility. Only unchanged immutable file bytes are reused.
      const { manifest, rawManifest, manifestRef } = await readActualWorkspaceManifestImpl(
        { ...input, buildCacheInputs: new Set(input.buildCacheInputs) },
        previous
          ? (relative, stats) => {
              const entry = entries.get(relative);
              const reused =
                !changed.has(relative) &&
                // Installer-owned bytes can be retained by a staged-input marker.
                !/(?:^|\/)node_modules\//u.test(relative) &&
                entry?.type === "file" &&
                entry.size === Number(stats.size) &&
                entry.mode === gitFileMode(Number(stats.mode & 0o777n))
                  ? entry
                  : undefined;
              if (reused) {
                fingerprints?.observe(relative, workspaceStatIdentity("gateway", stats), true);
              }
              return reused;
            }
          : undefined,
        // The installer has stopped; these immutable files can retain their actual ctime.
        fingerprints && ((relative, identity) => fingerprints.observe(relative, identity, true)),
      );
      return {
        rawManifest,
        manifestRef,
        ...(fingerprints
          ? {
              projectionFingerprints: fingerprints.encode(
                new Map(manifest.entries.map((node) => [node.path, { node }])),
                manifestRef,
              ),
            }
          : {}),
      };
    }
    case "workspace.manifest.local": {
      const { executeLocalWorkspaceManifestRead } =
        await import("./local-workspace-manifest-scan.js");
      const owner = command.input.owner;
      let records =
        preparedLocalManifest?.owner === owner ? preparedLocalManifest.records : undefined;
      preparedLocalManifest = undefined;
      const bytes = await requestGitWorkerEffect({
        type: "workspace.manifest.read",
        input: { knownTreeRoot: records?.get("")?.treeRef },
      });
      // SAFETY: The state reader captures both arguments from the admitted request.
      const [snapshot, action] = deserialize(zstdDecompressSync(bytes)) as Parameters<
        typeof executeLocalWorkspaceManifestRead
      >;
      if (snapshot.records) {
        records = decodeLocalWorkspaceTree(snapshot.records, !snapshot.row.tree_root_digest);
      }
      const result = await executeLocalWorkspaceManifestRead(snapshot, action, records);
      if (
        records?.has("") &&
        snapshot.row.tree_root_digest &&
        (action.kind === "scan" ||
          action.kind === "probe" ||
          action.kind === "materialize" ||
          action.kind === "archive")
      ) {
        // A scan consumes this map. Its actual root may still await acceptance;
        // the next authoritative header must match it before any reuse.
        preparedLocalManifest = { owner, records };
      }
      return result;
    }
    case "workspace.manifest.base-refresh": {
      const { readWorkspaceBaseRefreshTrees } = await import("./workspace-base-refresh-trees.js");
      const input = command.input;
      return await withHashes(input.hashes, async () => {
        const accepted = parseWorkerWorkspaceManifest(
          decodeUtf8(input.baseRaw),
          input.baseRef,
          input.buildCacheInputs,
        );
        const [before, after] = await readWorkspaceBaseRefreshTrees(input, accepted);
        const current = applyWorkspaceSourceOverlay(before, accepted, after);
        current.buildCacheInputs = [
          ...new Set([...input.buildCacheInputs, ...after.entries.map((entry) => entry.path)]),
        ];
        const priorNodes = manifestNodes(before);
        const currentNodes = manifestNodes(current);
        for (const [file, entry] of manifestNodes(accepted)) {
          if (!priorNodes.has(file) && !sameEntry(entry, currentNodes.get(file))) {
            throw new Error(
              `The selected base conflicts with saved workspace data at ${file}; move that saved file before retrying ${input.action}.`,
            );
          }
        }
        const rawManifest = serializeWorkerWorkspaceManifest(current);
        return {
          rawManifest,
          manifestRef: `sha256:${createHash("sha256").update(rawManifest).digest("hex")}`,
          buildCacheInputs: current.buildCacheInputs,
        };
      });
    }
    case "workspace.manifest.equal": {
      const input = command.input;
      const left = manifestNodes(
        parseWorkerWorkspaceManifest(
          decodeUtf8(input.baseRaw),
          input.baseRef,
          input.buildCacheInputs,
        ),
      );
      const right = manifestNodes(
        parseWorkerWorkspaceManifest(
          decodeUtf8(input.currentRaw),
          input.currentRef,
          input.buildCacheInputs,
        ),
      );
      return (
        left.size === right.size &&
        [...left].every(([file, entry]) => sameEntry(entry, right.get(file)))
      );
    }
    case "workspace.manifest.remote-capture": {
      const { captureNodeWorkspaceManifestImpl } =
        await import("./workspace-manifest-script.runtime.js");
      return await captureNodeWorkspaceManifestImpl(command.input, assertBeforeMutation);
    }
    case "workspace.manifest.nodes": {
      const { localWorkspaceNode } = await import("./workspace-reconcile-fs.js");
      const input = decodeManifestValue(command);
      return await withHashes(input.hashes, async () => {
        const result = await runTasksWithConcurrency({
          tasks: input.paths.map((entryPath) => async (): Promise<[string, WorkspaceNode]> => [
            entryPath,
            await localWorkspaceNode(input.root, entryPath),
          ]),
          limit: 4,
          errorMode: "stop",
        });
        if (result.hasError) {
          throw result.firstError;
        }
        return result.results;
      });
    }
    case "workspace.manifest.result":
    case "workspace.manifest.staged": {
      const { loadStagedWorkerWorkspace, materializeStagedWorkerWorkspace } =
        await import("./workspace-result-inventory.runtime.js");
      const { nodes, ...snapshot } = await loadStagedWorkerWorkspace(
        command.input.root,
        command.input.ref,
        command.input.buildCacheInputs,
        command.input.reconciliation,
      );
      const reconciliation = command.input.reconciliation;
      if (
        command.input.verifyContents ||
        (command.input.stagingRoot &&
          (!reconciliation ||
            (!reconciliation.alreadyAccepted &&
              reconciliation.baseManifestRef === snapshot.baseManifestRef)))
      ) {
        await materializeStagedWorkerWorkspace(
          command.input.root,
          command.input.stagingRoot,
          snapshot,
        );
      }
      if (command.type === "workspace.manifest.result") {
        return {
          gitHistory: snapshot.gitHistory,
          baseManifestRef: snapshot.baseManifestRef,
          currentManifestRef: snapshot.currentManifestRef,
          base: { baseCommit: snapshot.base.baseCommit },
          current: { baseCommit: snapshot.current.baseCommit },
          changed: snapshot.changed,
          changedEntryCount: snapshot.changedEntries.length,
        };
      }
      return {
        ...snapshot,
        reconciliation: prepareWorkspaceReconciliation(snapshot.base, snapshot.current, nodes),
      };
    }
    case "workspace.manifest.stage-input": {
      const { buildWorkspaceStageInput } =
        await import("./workspace-result-preparation.runtime.js");
      return await buildWorkspaceStageInput(command.input, assertBeforeMutation);
    }
    case "workspace.manifest.tree-input": {
      const { buildWorkspaceTreeInput } = await import("./workspace-result-preparation.runtime.js");
      return await buildWorkspaceTreeInput(decodeManifestValue(command), assertBeforeMutation);
    }
    case "workspace.manifest.capture":
    case "workspace.manifest.snapshot":
    case "workspace.manifest.document":
    case "workspace.manifest.initial":
    case "workspace.manifest.reference": {
      const { readActualWorkspaceManifestImpl } = await import("./workspace-actual-manifest.js");
      const input = decodeManifestValue(command);
      const empty =
        command.type === "workspace.manifest.initial"
          ? createLocalWorkspaceManifestTree([])
          : undefined;
      const fingerprints = empty
        ? prepareLocalWorkspaceFingerprints(empty, empty.get("")!.treeRef, null, Date.now())
        : undefined;
      const result = await withHashes(input.hashes, () =>
        readActualWorkspaceManifestImpl(
          {
            ...input,
            includePaths: input.includePaths && new Set(input.includePaths),
            gitIgnore: input.gitIgnore && {
              paths: new Set(input.gitIgnore.paths),
              retainedPaths: new Set(input.gitIgnore.retainedPaths),
            },
            buildCacheInputs: input.buildCacheInputs && new Set(input.buildCacheInputs),
            preserveDirectories: input.preserveDirectories && new Set(input.preserveDirectories),
          },
          undefined,
          fingerprints?.observe,
        ),
      );
      if (fingerprints) {
        const { manifest, rawManifest, manifestRef } = result.value;
        const records = createLocalWorkspaceManifestTree([
          ...manifest.entries,
          ...(manifest.directories ?? []).map((path) => ({ path, type: "directory" as const })),
        ]);
        return {
          ...result,
          value: {
            rawManifest,
            manifestRef,
            projectionFingerprints: fingerprints.encode(records, records.get("")!.treeRef),
          },
        };
      }
      if (command.type === "workspace.manifest.document") {
        const { manifestRef, rawManifest } = result.value;
        return { ...result, value: { manifestRef, rawManifest } };
      }
      return command.type === "workspace.manifest.reference"
        ? { ...result, value: result.value.manifestRef }
        : command.type === "workspace.manifest.snapshot"
          ? result
          : {
              ...result,
              value: { manifest: result.value.manifest, manifestRef: result.value.manifestRef },
            };
    }
    case "workspace.manifest.file": {
      const { readWorkspaceFileSnapshotWithLimit } = await import("./workspace-actual-manifest.js");
      const input = decodeManifestValue(command);
      return await withHashes(input.hashes, () =>
        readWorkspaceFileSnapshotWithLimit(input.path, input.maxBytes, input.root),
      );
    }
    case "workspace.reconcile.temporary": {
      const { join } = await import("node:path");
      const { resolvePreferredOpenClawTmpDir } = await import("../../infra/tmp-openclaw-dir.js");
      return join(resolvePreferredOpenClawTmpDir(), command.input.prefix);
    }
    case "workspace.reconcile.ownership": {
      const { assertWorkspaceInputOwnership } = await import("./workspace-reconcile-core.js");
      return await assertWorkspaceInputOwnership(command.input);
    }
    case "workspace.reconcile.recover": {
      const { recoverWorkerWorkspaceReconciliation } =
        await import("./workspace-reconcile-recovery.js");
      return await recoverWorkerWorkspaceReconciliation({
        ...command.input,
        journal: {
          ...command.input.journal,
          basePack: await fs.readFile(command.input.basePackPath),
        },
        assertCurrent: assertBeforeMutation,
      });
    }
    case "workspace.reconcile.apply": {
      const { root, appliedEntries, buildCacheInputs, patchPath } = command.input;
      const { root: openRoot } = await import("../../infra/fs-safe.js");
      const { createStagedInputPathMatcher } = await import("../../media/staged-inputs.js");
      const { prepareNonDirectoryTargets } = await import("./workspace-reconcile-derived-paths.js");
      const { applyWorkspacePatch } = await import("./workspace-reconcile-recovery.js");
      const { applyWorkspaceDirectoryChanges } = await import("./workspace-reconcile-core.js");
      const staged = createStagedInputPathMatcher(await openRoot(root));
      await prepareNonDirectoryTargets(
        root,
        appliedEntries,
        async (entryPath) => Boolean(buildCacheInputs?.has(entryPath)) || (await staged(entryPath)),
        assertBeforeMutation,
        buildCacheInputs !== undefined,
      );
      await applyWorkspacePatch({
        root,
        patch: await fs.readFile(patchPath),
        assertCurrent: assertBeforeMutation,
      });
      return await applyWorkspaceDirectoryChanges({
        ...command.input,
        assertCurrent: assertBeforeMutation,
      });
    }
    case "workspace.reconcile.diff": {
      const { readWorkspacePatch } = await import("./workspace-reconcile-recovery.js");
      return await readWorkspacePatch(
        command.input.root,
        command.input.baseTree,
        command.input.currentTree,
      );
    }
    case "workspace.reconcile.patch": {
      const { createWorkspacePatch } = await import("./workspace-reconcile-recovery.js");
      return await createWorkspacePatch(decodeManifestValue(command));
    }
    case "workspace.reconcile.preflight": {
      const { preflightWorkspaceApplyImpl } = await import("./workspace-reconcile-preflight.js");
      const input = decodeManifestValue(command);
      return await withHashes(input.hashes, () => preflightWorkspaceApplyImpl(input));
    }
    case "workspace.manifest.paths": {
      const input = command.input;
      const manifest = parseWorkerWorkspaceManifest(
        decodeUtf8(input.raw),
        input.expectedRef,
        input.buildCacheInputs,
      );
      // Parsing already projects eligible entries; keep the directory-first path order.
      return new Set([
        ...(manifest.directories ?? []),
        ...manifest.entries.map((entry) => entry.path),
      ]);
    }
    case "workspace.manifest.parse": {
      const raw = decodeUtf8(command.input.raw);
      const manifestRef =
        command.input.expectedRef ?? `sha256:${createHash("sha256").update(raw).digest("hex")}`;
      return {
        manifest: parseWorkerWorkspaceManifest(raw, manifestRef),
        manifestRef,
      };
    }
    case "workspace.manifest.overlay": {
      const input = decodeManifestValue(command);
      const raw = serializeWorkerWorkspaceManifest(
        applyWorkspaceSourceOverlay(input.source, input.prepared, input.incoming),
      );
      const manifestRef = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
      return { manifest: parseWorkerWorkspaceManifest(raw, manifestRef), manifestRef };
    }
    case "workspace.manifest.serialize": {
      const input = decodeManifestValue(command);
      const raw = serializeWorkerWorkspaceManifest(input.manifest);
      return { raw, manifestRef: `sha256:${createHash("sha256").update(raw).digest("hex")}` };
    }
    case "workspace.manifest.pair": {
      const { baseRef, buildCacheInputs, enforceChangeLimit = false } = command.input;
      const baseRaw = decodeUtf8(command.input.baseRaw);
      const currentRaw = decodeUtf8(command.input.currentRaw);
      const base = parseWorkerWorkspaceManifest(baseRaw, baseRef, buildCacheInputs);
      const identical = baseRaw === currentRaw;
      const currentRef =
        command.input.currentRef ??
        (identical ? baseRef : `sha256:${createHash("sha256").update(currentRaw).digest("hex")}`);
      const current =
        identical && currentRef === baseRef
          ? base
          : parseWorkerWorkspaceManifest(currentRaw, currentRef, buildCacheInputs);
      return {
        base,
        current,
        currentRef,
        ...parseChangedWorkspaceResult(base, current, enforceChangeLimit),
      };
    }
  }
  command satisfies never;
  throw new Error("Unsupported workspace computation");
}
