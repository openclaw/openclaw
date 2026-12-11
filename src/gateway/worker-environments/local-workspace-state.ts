import { randomUUID } from "node:crypto";
import path from "node:path";
import type { LocalWorkspacePauseReason } from "../../agents/sandbox/local-workspace-quiescence.js";
import type { LocalWorkspacePausePhase } from "../../agents/sandbox/types.js";
import { nativeWorktreeFilesystem } from "../../agents/worktrees/filesystem-native.js";
import { requireGit, runGit } from "../../agents/worktrees/git.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  assertLocalWorkspaceDirectory,
  initializeLocalWorkspaceProjection,
} from "./local-workspace-checkout.js";
import {
  recoverLocalWorkspaceCheckpoint,
  prepareLocalWorkspaceCheckpoint,
  prehashLocalWorkspaceCheckpoint,
  selectLocalWorkspaceCheckpoint,
  stageLocalWorkspaceCheckpoint,
  createLocalWorkspaceCheckpointRejection,
  applyLocalWorkspaceCheckpoint,
  type LocalWorkspaceSyncOptions,
  type LocalWorkspaceCheckpointUpdate,
  type LocalWorkspaceSyncTarget as Direction,
} from "./local-workspace-checkpoint.js";
import { LocalWorkspaceConflictError } from "./local-workspace-conflict-error.js";
import {
  admitLocalWorkspaceSourcePaths,
  createLocalWorkspaceManifestReader,
  captureLocalWorkspaceArchiveBaseline,
  parseLocalWorkspaceSourcePaths,
  prepareLocalWorkspaceBuildInputs,
  selectLocalWorkspaceCanonicalPaths,
  readLocalWorkspaceGitExclusions,
} from "./local-workspace-inventory.js";
import {
  assertLocalWorkspaceProjectionOwner,
  bindLocalWorkspaceAuthority,
} from "./local-workspace-owner-identity.js";
import type { LocalWorkspaceStore, LocalWorkspaceProjection } from "./local-workspace-store.js";
import type {
  LocalWorkspaceCapture,
  LocalWorkspacePreparedEntry,
  LocalWorkspaceManifestCheckpoint,
} from "./local-workspace-store.types.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";
import {
  loadStagedWorkspaceManifest,
  captureWorkspaceManifestDocument,
  workspaceManifestPaths,
} from "./workspace-manifest-worker.js";
import {
  parseWorkerWorkspaceManifest,
  serializeWorkerWorkspaceManifest,
} from "./workspace-manifest.js";
import { buildCacheInputPaths } from "./workspace-path-exclusions.js";
import { isLocalWorkspaceBaseRefreshRef } from "./workspace-result-inventory.js";
import {
  hasWorkerWorkspaceResultRef,
  workerWorkspaceResultRef,
  workerWorkspaceResultStaging,
  withStagedWorkerWorkspaceManifest,
  deleteStagedWorkerWorkspaceResult,
} from "./workspace-result-staging.js";

const log = createSubsystemLogger("agents/worktrees");

export function projectionOperations(
  owner: LocalWorkspaceOwner,
  store: LocalWorkspaceStore,
  initialRow: LocalWorkspaceProjection | undefined,
  projectionPath: string,
  quiescence?: {
    pause: () => Promise<void>;
    resume: () => Promise<void>;
    capture: NonNullable<LocalWorkspaceSyncOptions["capture"]>;
    markPhase: (phase: LocalWorkspacePausePhase) => void;
  },
  reason: LocalWorkspacePauseReason = "reconcile",
  markPhase = quiescence?.markPhase,
) {
  let checkpointPreparation: LocalWorkspacePreparedEntry[] | undefined;
  let checkpointObjects: Array<[string, string]> | undefined;
  let oversizedFiles: Map<string, boolean> | undefined;
  let omissionTarget: Direction | undefined;
  let refreshStartedHere = false;
  const signal = store.signal;
  let row = initialRow;
  const selectCurrent = (assertCurrent: (() => void) | undefined) => {
    if (!row) {
      throw new Error("Local workspace binding is missing");
    }
    assertCurrent?.();
    assertLocalWorkspaceProjectionOwner(row, owner);
    if (row.projection_path !== projectionPath || store.get()?.revision !== row.revision) {
      throw new Error("Local workspace binding changed");
    }
    return row;
  };
  const current = () => selectCurrent(owner.assertCurrent);
  // Subprocess input admission requires an undefined result.
  const assertCurrent = () => void current();
  const workerAuthority = bindLocalWorkspaceAuthority(owner, store.workerAuthority, selectCurrent);
  const update: LocalWorkspaceCheckpointUpdate = async (patch, manifest, publicationPack) => {
    row = await store.update(current(), patch, owner.workerAuthority, manifest, publicationPack);
  };
  const rejection = createLocalWorkspaceCheckpointRejection({
    current,
    update,
    removedAt: owner.worktree.removedAt,
    reject: async (selected, value) => {
      row = await store.reject(selected, value, owner.workerAuthority);
    },
  });
  const {
    read: readManifest,
    repair: repairBaseline,
    probeUnchanged: probeManifestUnchanged,
  } = createLocalWorkspaceManifestReader({
    store,
    current,
    owner,
    accept: async (prepared) => {
      return (row = await store.accept(prepared, owner.workerAuthority));
    },
  });
  const probeUnchanged = async (...args: Parameters<typeof probeManifestUnchanged>) => {
    const unchanged = await probeManifestUnchanged(...args);
    if (unchanged) {
      await owner.reportNote?.("", args[0]);
    }
    return unchanged;
  };
  const baselineDocument = async () => {
    const document = await readManifest({ kind: "materialize" });
    current();
    if (document.kind !== "materialize") {
      throw new Error("Local workspace baseline materialization is missing");
    }
    return document;
  };
  // Full documents cross this boundary only for initial creation and old receipts,
  // or when an archive/publication explicitly needs the complete inventory.
  const replaceBaseline = async (
    raw: string,
    ref: string,
    patch: Parameters<typeof store.update>[1] = {},
  ) => {
    await update(patch, {
      rawManifest: raw,
      manifestRef: ref,
      buildCacheInputs: await buildCacheInputs(),
    });
  };
  const sourcePath = (target: Direction) =>
    target === "canonical" ? current().projection_path : owner.worktree.path;
  let inputPaths: Promise<string[]> | undefined;
  let preparedInputPaths: Set<string> | undefined;
  const buildCacheInputs = () =>
    (inputPaths ??= prepareLocalWorkspaceBuildInputs({
      worktree: owner.worktree,
      projection: current(),
      signal,
      assertCurrent,
      retainSourcePaths: (sourcePaths) => update({ source_paths_json: sourcePaths }),
    }).then((inventory) => {
      preparedInputPaths = inventory.paths;
      return inventory.retained;
    }));
  const canonicalPaths = async () => {
    const retained = await buildCacheInputs();
    const selected = current();
    const document = selected.baseline_ref ? await baselineDocument() : undefined;
    return await selectLocalWorkspaceCanonicalPaths({
      root: owner.worktree.path,
      admittedPaths: preparedInputPaths
        ? undefined
        : parseLocalWorkspaceSourcePaths(selected.source_paths_json),
      preparedPaths: preparedInputPaths,
      signal,
      assertCurrent,
      baselinePaths: document
        ? await workspaceManifestPaths(document, retained, signal)
        : undefined,
    });
  };
  const capture = async (target: Direction, preserveDirectories?: ReadonlySet<string>) => {
    const root = sourcePath(target);
    await assertLocalWorkspaceDirectory(root);
    // The trusted host index owns source admission; never inspect guest Git metadata.
    const paths = await canonicalPaths();
    const snapshot = await captureWorkspaceManifestDocument({
      root,
      baseCommit: current().base_commit,
      includePaths: target === "projection" ? paths : undefined,
      // Archived projections are checked against their retained receipt without a live index.
      gitIgnore:
        target === "canonical" && owner.worktree.removedAt === undefined
          ? await readLocalWorkspaceGitExclusions(owner.worktree.path, root, paths)
          : undefined,
      buildCacheInputs: new Set(await buildCacheInputs()),
      preserveDirectories,
      signal,
    });
    current();
    return snapshot;
  };
  const scan = async (
    target: Direction,
    source?: LocalWorkspaceCapture,
  ): Promise<LocalWorkspaceManifestCheckpoint> => {
    if (target === "projection") {
      await quiescence?.resume();
    }
    markPhase?.("scan");
    await assertLocalWorkspaceDirectory(source?.root ?? sourcePath(target));
    const snapshot = await readManifest({
      kind: "scan",
      target,
      canonicalRoot: owner.worktree.path,
      capture: source,
      preparedEntries: target === "canonical" && !source ? checkpointPreparation : undefined,
    });
    current();
    if (snapshot.kind !== "scan") {
      throw new Error("Local workspace checkpoint scan is missing");
    }
    const {
      observation,
      preparedEntries: _preparedEntries,
      existingObjects,
      oversizedFiles: observedOversizedFiles,
      ...checkpoint
    } = snapshot;
    checkpointObjects = existingObjects;
    oversizedFiles = new Map(observedOversizedFiles);
    omissionTarget = target;
    if (observation) {
      // Admit host paths and unchanged-file identities without materializing the tree here.
      row = await store.accept(observation, owner.workerAuthority);
    }
    inputPaths = Promise.resolve(snapshot.buildCacheInputs);
    preparedInputPaths = undefined;
    return checkpoint;
  };
  const reportOmissions = async () => {
    if (!oversizedFiles) {
      return;
    }
    const paths = [...oversizedFiles.keys()].toSorted();
    const shown = paths
      .slice(0, 5)
      .map((entryPath) => JSON.stringify(entryPath))
      .join(", ");
    const more = paths.length > 5 ? ` and ${paths.length - 5} more` : "";
    await owner.reportNote?.(
      paths.length
        ? `Left out (larger than the 64 MiB limit): ${shown}${more}. ` +
            `${paths.length === 1 ? "The file is" : "These files are"} still in the original folder.`
        : "",
      omissionTarget && [omissionTarget],
    );
    oversizedFiles = undefined;
  };
  const recover = () =>
    recoverLocalWorkspaceCheckpoint({
      selected: current(),
      canonicalRoot: owner.worktree.path,
      buildCacheInputs,
      update,
      application: { assertCurrent, workerAuthority },
      quiescence,
      markPhase,
    });
  const cleanupAccepted = async () => {
    const selected = current();
    if (!selected.pending_ref || selected.pending_target) {
      return;
    }
    markPhase?.("cleanup");
    await deleteStagedWorkerWorkspaceResult({
      root: owner.worktree.repoRoot,
      stagedResultRef: selected.pending_ref,
      assertCurrent,
      workerAuthority,
    });
    await update({
      pending_ref: null,
      checkpoint_json: null,
      ...(selected.tree_root_digest ? { baseline_json: null } : {}),
    });
  };
  const settle = (
    retainAccepted = false,
    preparedSnapshot?: LocalWorkspaceManifestCheckpoint,
    afterCapture?: () => Promise<void>,
    source?: LocalWorkspaceCapture,
  ): Promise<void> =>
    rejection.settle(async () => {
      await recover();
      const conversionSource = current();
      if (conversionSource.baseline_ref && !conversionSource.tree_root_digest) {
        const prepared = await readManifest({ kind: "convert" });
        if (prepared.kind === "rescan") {
          log.warn(
            "Local workspace baseline conversion changed its reference; preserved source data and requesting full-scan baseline repair",
          );
          // The existing full-scan repair accepts only the exact saved baseline;
          // source data stays intact until that replacement is accepted.
          await repairBaseline();
        } else if (prepared.kind === "replace") {
          row = await store.accept(prepared.update, owner.workerAuthority);
        } else {
          throw new Error("Local workspace conversion preparation is missing");
        }
      }
      if (!retainAccepted) {
        await cleanupAccepted();
      }
      const selected = current();
      if (!selected.pending_ref) {
        return;
      }
      const { target, refresh } = selectLocalWorkspaceCheckpoint(selected, selected.pending_ref);
      // Reservation precedes staging. A crash before its Git effect leaves the
      // source bytes untouched and resumes capture into this exact reserved ref.
      if (
        !(await hasWorkerWorkspaceResultRef({
          root: owner.worktree.path,
          stagedResultRef: selected.pending_ref,
        }))
      ) {
        if (refresh) {
          throw new Error(
            "Workspace integration source is unavailable; retry github_publish prepare_pr for an imported PR, or refresh_base for the selected project. Saved work was preserved.",
          );
        }
        let snapshot = preparedSnapshot;
        if (!snapshot && (selected.checkpoint_json || owner.worktree.removedAt === undefined)) {
          // No Git receipt owns these bytes yet. After interruption, recapture the
          // still-owned source into the same reservation before staging its delta.
          snapshot = await scan(target);
          await update({ checkpoint_json: JSON.stringify(snapshot) });
        }
        const baseline = snapshot ? undefined : await baselineDocument();
        const baselineManifest =
          baseline &&
          parseWorkerWorkspaceManifest(
            baseline.rawManifest,
            baseline.manifestRef,
            await buildCacheInputs(),
          );
        const legacy =
          baselineManifest && (await capture(target, new Set(baselineManifest.directories)));
        // Eviction can retain an archive reservation after staging fails. The
        // restored Git snapshot omits the accepted overlay, unlike the saved baseline.
        const stagingBase =
          baselineManifest && owner.worktree.removedAt !== undefined && owner.worktree.snapshotRef
            ? await captureLocalWorkspaceArchiveBaseline({
                root: owner.worktree.repoRoot,
                snapshotCommit: await requireGit(
                  owner.worktree.repoRoot,
                  ["rev-parse", `${owner.worktree.snapshotRef}^{commit}`],
                  { signal, beforeRun: assertCurrent },
                ),
                manifest: baselineManifest,
                signal,
                assertCurrent,
              })
            : baseline;
        markPhase?.("staging");
        await stageLocalWorkspaceCheckpoint(
          {
            root: owner.worktree.path,
            stagingRoot: source?.root ?? sourcePath(target),
            existingObjects: checkpointObjects,
            stagedResultRef: selected.pending_ref,
            baseManifestRef: snapshot?.baseManifestRef ?? stagingBase!.manifestRef,
            currentManifestRef: snapshot?.currentManifestRef ?? legacy!.manifestRef,
            baseManifestRaw: snapshot?.baseManifestRaw ?? stagingBase!.rawManifest,
            currentManifestRaw: snapshot?.currentManifestRaw ?? legacy!.rawManifest,
            buildCacheInputs: snapshot?.buildCacheInputs ?? (await buildCacheInputs()),
            assertCurrent,
            workerAuthority,
          },
          { target, refresh, snapshot, current, signal },
        );
      }
      const checkpoint = current().checkpoint_json
        ? (JSON.parse(current().checkpoint_json!) as LocalWorkspaceManifestCheckpoint) // SAFETY: Owner-written checkpoint.
        : undefined;
      if (checkpoint && checkpoint.previousRoot !== selected.baseline_ref) {
        throw new Error("Local workspace checkpoint no longer matches its baseline");
      }
      // The Git result now owns the command's bytes. Canonical-only reconciliation
      // can run beside later guest writes; command completion still awaits acceptance.
      await afterCapture?.();
      // Fresh receipts have not changed guest files; prepare their immutable Git
      // input while it runs. A resumed refresh may already have partially applied
      // files, so recovery retains its freeze until settlement.
      if (!refresh || refreshStartedHere) {
        await quiescence?.resume();
      }
      markPhase?.("materialization");
      const refreshBaseline = refresh ? await baselineDocument() : undefined;
      await withStagedWorkerWorkspaceManifest(
        {
          root: owner.worktree.path,
          stagedResultRef: selected.pending_ref,
          buildCacheInputs: checkpoint?.buildCacheInputs ?? (await buildCacheInputs()),
        },
        async (snapshot) => {
          if (
            refresh &&
            (!snapshot.current.baseCommit ||
              snapshot.baseManifestRef !== refreshBaseline!.manifestRef)
          ) {
            throw new Error("Local workspace result no longer matches its accepted baseline");
          }
          if (
            checkpoint &&
            (snapshot.baseManifestRef !== checkpoint.baseManifestRef ||
              snapshot.currentManifestRef !== checkpoint.currentManifestRef)
          ) {
            throw new Error("Local workspace checkpoint payload changed");
          }
          await applyLocalWorkspaceCheckpoint({
            selected,
            reason,
            application: {
              root: target === "canonical" ? owner.worktree.path : current().projection_path,
              stagingRoot: snapshot.stagingRoot,
              baseManifestRef: snapshot.baseManifestRef,
              currentManifestRef: snapshot.currentManifestRef,
              reconciliation: snapshot.reconciliation,
              current: snapshot.current,
              assertCurrent,
              workerAuthority,
              freezeTarget: target === "projection" ? quiescence?.pause : undefined,
              onPhase: markPhase,
            },
            current,
            update,
            replaceBaseline,
            checkpoint,
            target,
            refreshBaseCommit: refresh ? snapshot.current.baseCommit! : undefined,
            rawManifest: snapshot.currentManifestRaw,
            manifestRef: snapshot.currentManifestRef,
            beforeCommit: () => markPhase?.("acceptance"),
          });
          if (!refresh || !current().pending_target) {
            await quiescence?.resume();
          }
          markPhase?.("cleanup");
        },
      );
      if (refresh && target === "canonical" && current().pending_target === "projection") {
        return await settle(retainAccepted);
      }
      if (current().pending_target) {
        throw new LocalWorkspaceConflictError();
      }
      if (!retainAccepted) {
        await cleanupAccepted();
      }
      await reportOmissions();
    }, preparedSnapshot?.currentManifestRef);
  const synchronize = async (target: Direction, options?: LocalWorkspaceSyncOptions) => {
    await rejection.synchronize({
      target,
      capture: target === "canonical" ? quiescence?.capture : undefined,
      ...options,
      settle,
      scan,
    });
    await reportOmissions();
    // Public operation callbacks retain their frozen-workspace contract.
    await quiescence?.pause();
  };
  const reserveInitialWorkspace = async () => {
    const phase = "attempt.setup.sandbox.workspace_selection.prepare.reconcile";
    using phases = observeDiagnosticsTimelinePhases(`${phase}.head`);
    if (!row) {
      const baseCommit = await requireGit(
        owner.worktree.path,
        ["rev-parse", "--verify", "HEAD^{commit}"],
        { signal, beforeRun: owner.assertCurrent },
      );
      phases.mark(`${phase}.sources`);
      const sourcePaths = await admitLocalWorkspaceSourcePaths({
        root: owner.worktree.path,
        signal,
        assertCurrent: owner.assertCurrent,
      });
      owner.assertCurrent();
      phases.mark(`${phase}.reservation`);
      row = await store.create(
        {
          worktree_id: owner.worktree.id,
          agent_id: owner.agentId,
          session_key: owner.sessionKey,
          session_id: owner.sessionId,
          lifecycle_revision: owner.lifecycleRevision,
          projection_path: projectionPath,
          base_commit: baseCommit,
          source_paths_json: sourcePaths,
          baseline_json: null,
          baseline_ref: null,
          tree_root_digest: null,
          source_paths_digest: null,
          canonical_fingerprints: null,
          projection_fingerprints: null,
          checkpoint_json: null,
          pending_ref: null,
          pending_target: null,
          journal_json: null,
          journal_pack: null,
          paused_runtimes_json: null,
          created_at_ms: Date.now(),
        },
        owner.workerAuthority,
      );
    }
    return current();
  };
  const initialTemplateInputs = async () => {
    const selected = await reserveInitialWorkspace();
    if (selected.baseline_ref) {
      return undefined;
    }
    return {
      baseCommit: selected.base_commit,
      buildCacheInputs: (await buildCacheInputs()).toSorted(),
    };
  };
  const prepare = async (
    dependencies?: Parameters<typeof initializeLocalWorkspaceProjection>[0]["dependencies"],
    operation: "prepare" | "reuse" = "prepare",
  ) => {
    const phase = `attempt.setup.sandbox.workspace_selection.${operation}.reconcile`;
    using phases = observeDiagnosticsTimelinePhases(`${phase}.state`);
    const selected = row ? current() : await reserveInitialWorkspace();
    if (!selected.baseline_ref) {
      phases.mark(`${phase}.initialization`);
      const initial = await initializeLocalWorkspaceProjection({
        owner,
        projectionPath: selected.projection_path,
        baseCommit: selected.base_commit,
        signal,
        assertCurrent,
        workerAuthority,
        buildCacheInputs,
        dependencies,
      });
      phases.mark(`${phase}.baseline`);
      await update({ projection_fingerprints: initial.projectionFingerprints ?? null }, initial);
    }
    phases.mark(`${phase}.checkpoint`);
    return await prepareLocalWorkspaceCheckpoint({
      operation,
      baselineRef: selected.baseline_ref,
      settle,
      probeUnchanged,
      quiescence,
      synchronize,
      current,
      signal,
    });
  };
  return {
    current,
    workerAuthority,
    canonicalPaths,
    prehash: async () => {
      current();
      checkpointPreparation = await prehashLocalWorkspaceCheckpoint(store, owner.worktree.path);
    },
    capture,
    inspectResult: () =>
      readManifest({ kind: "scan", target: "canonical", canonicalRoot: owner.worktree.path }),
    buildCacheInputs,
    oversizedFileIsCanonical: (entryPath: string) => oversizedFiles?.get(entryPath),
    baselineDocument,
    probeUnchanged,
    initialTemplateInputs,
    prepare,
    reuse: async () => (row?.baseline_ref ? await prepare(undefined, "reuse") : undefined),
    synchronize,
    settle: async () => {
      await settle();
      await quiescence?.pause();
    },
    recover,
    applyBaseRefresh: async (stagedResultRef: string) => {
      if (!isLocalWorkspaceBaseRefreshRef(stagedResultRef)) {
        throw new Error("Workspace base refresh requires its own source result");
      }
      await settle();
      // The host snapshot admits selected source and retained cache inputs, including unchanged files.
      const snapshot = await loadStagedWorkspaceManifest(owner.worktree.path, stagedResultRef);
      const incoming = buildCacheInputPaths(snapshot.current.entries.map((entry) => entry.path));
      const selected = current();
      const admitted = parseLocalWorkspaceSourcePaths(selected.source_paths_json);
      const sourcePaths = JSON.stringify([...new Set([...admitted, ...incoming])]);
      // Admission and its pending fence settle together, including after a restart.
      await update({
        pending_ref: stagedResultRef,
        pending_target: "canonical",
        ...(sourcePaths === selected.source_paths_json ? {} : { source_paths_json: sourcePaths }),
      });
      inputPaths = undefined;
      preparedInputPaths = undefined;
      refreshStartedHere = true;
      try {
        await settle();
      } finally {
        refreshStartedHere = false;
      }
    },
    restoreSnapshot: async () => {
      await buildCacheInputs();
      await recover();
      const selected = current();
      if (!selected.pending_ref) {
        return;
      }
      if (!selected.pending_target) {
        // A failed restore may have applied the overlay before its checkout was
        // rolled back. Retain and replay the same accepted receipt on retry.
        const receipt = await loadStagedWorkspaceManifest(
          owner.worktree.repoRoot,
          selected.pending_ref,
          undefined,
          await buildCacheInputs(),
        );
        current();
        const baseline = await baselineDocument();
        if (receipt.currentManifestRef !== baseline.manifestRef) {
          throw new Error("Archive restore receipt changed");
        }
        await replaceBaseline(receipt.baseManifestRaw, receipt.baseManifestRef, {
          pending_target: "canonical",
          checkpoint_json: null,
        });
      }
      await settle(true);
    },
    finishRestore: cleanupAccepted,
    assertArchiveReady: async () => {
      rejection.assertNotRejected();
      const merge = await runGit(
        owner.worktree.path,
        ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
        { signal, beforeRun: assertCurrent },
      );
      if (merge.code !== 1) {
        throw new Error(
          "Workspace integration is pending. Finish the original github_publish prepare_pr or refresh_base action before archiving this worktree. Saved files and merge state were preserved.",
        );
      }
    },
    archiveSnapshot: async (snapshotCommit: string) => {
      await assertLocalWorkspaceDirectory(sourcePath("canonical"));
      const archive = await readManifest({
        kind: "archive",
        canonicalRoot: owner.worktree.path,
        archiveRoot: owner.worktree.repoRoot,
        snapshotCommit,
      });
      if (archive.kind !== "archive") {
        throw new Error("Local workspace archive preparation is missing");
      }
      if (!archive.overlay) {
        return;
      }
      const { base: archiveBase, accepted } = archive.overlay;
      const resultRef = workerWorkspaceResultRef(randomUUID());
      // Keep accepted directory membership until the receipt owns it. Recovery
      // must not mistake derived children for deletion after interrupted staging.
      await update({
        pending_ref: resultRef,
        pending_target: "canonical",
        checkpoint_json: null,
      });
      await rejection.settle(async () => {
        await workerWorkspaceResultStaging.stageWorkerWorkspaceResult({
          root: owner.worktree.repoRoot,
          stagingRoot: current().projection_path,
          stagedResultRef: resultRef,
          baseManifestRaw: archiveBase.rawManifest,
          baseManifestRef: archiveBase.manifestRef,
          currentManifestRaw: accepted.rawManifest,
          currentManifestRef: accepted.manifestRef,
          buildCacheInputs: await buildCacheInputs(),
          assertCurrent,
          workerAuthority,
        });
      }, current().baseline_ref ?? undefined);
      current();
    },
    expire: async (retireSnapshot?: (assertCurrent: () => void) => Promise<void>) => {
      const selected = rejection.assertNotRejected();
      if (
        selected.journal_json ||
        (selected.pending_target && selected.pending_target !== "canonical")
      ) {
        throw new Error("Local sandbox has pending edits; restore its worktree before cleanup");
      }
      const baseline = selected.baseline_ref ? await baselineDocument() : undefined;
      let accepted = baseline
        ? { raw: baseline.rawManifest, ref: baseline.manifestRef }
        : undefined;
      if (selected.pending_ref) {
        if (!retireSnapshot || owner.worktree.removedAt === undefined) {
          throw new Error("Archive receipt still owns its restore data");
        }
        if (selected.pending_target) {
          const receipt = await loadStagedWorkspaceManifest(
            owner.worktree.repoRoot,
            selected.pending_ref,
            undefined,
            await buildCacheInputs(),
          );
          current();
          if (
            receipt.baseManifestRef !== baseline?.manifestRef &&
            receipt.currentManifestRef !== baseline?.manifestRef
          ) {
            throw new Error("Archive retention receipt changed");
          }
          accepted = {
            raw: receipt.currentManifestRaw,
            ref: receipt.currentManifestRef,
          };
        }
      }
      if (accepted) {
        // Authenticate the retained bytes, then compare eligible content under
        // today's exclusions without changing the immutable receipt identity.
        const acceptedManifest = parseWorkerWorkspaceManifest(
          accepted.raw,
          accepted.ref,
          await buildCacheInputs(),
        );
        const actual = await capture("canonical", new Set(acceptedManifest.directories));
        if (actual.rawManifest !== serializeWorkerWorkspaceManifest(acceptedManifest)) {
          throw new Error(
            "Local sandbox has unaccepted edits; restore its worktree before cleanup",
          );
        }
      }
      const { readLocalWorkspaceRuntimes } =
        await import("../../agents/sandbox/local-workspace-quiescence.js");
      if ((await readLocalWorkspaceRuntimes(selected.projection_path, { env: owner.env })).length) {
        throw new Error("Local sandbox runtime still owns its workspace; cleanup deferred");
      }
      const parent = path.dirname(selected.projection_path);
      await assertLocalWorkspaceDirectory(parent);
      current();
      // Once expiry starts, an older restore must not find a usable Git snapshot
      // after its accepted overlay has been retired.
      await retireSnapshot?.(assertCurrent);
      current();
      if (selected.pending_ref && accepted) {
        await replaceBaseline(accepted.raw, accepted.ref, {
          pending_target: null,
          checkpoint_json: null,
        });
        await cleanupAccepted();
      }
      await nativeWorktreeFilesystem.remove(parent, {
        commitGuard: composeSessionSourceAssertion([assertCurrent, workerAuthority.assertCurrent]),
        signal,
        workerAuthority,
      });
      await store.delete(current(), owner.workerAuthority);
    },
    rememberPaused: (value: string | null) => update({ paused_runtimes_json: value }),
  };
}
