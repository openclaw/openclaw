import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  parseUpdateRecoveryBackupManifest,
  type UpdateRecoveryBackupManifest,
} from "../commands/backup-verify-manifest.js";
import {
  isNamedProfile,
  resolveCanonicalConfigPath,
  resolveConfigPath,
  resolveDefaultConfigCandidates,
  resolveStateDir,
} from "../config/paths.js";
import { resolvePathViaExistingAncestorSync } from "./boundary-path.js";
import { sha256Hex } from "./crypto-digest.js";
import { pinDirectory, sha256File } from "./directory-durability.js";
import { formatErrorMessage } from "./errors.js";
import { sameFileMutationFingerprint } from "./file-descriptor.js";
import { root as safeRoot } from "./fs-safe.js";
import { StateDatabaseOfflineMaintenanceError } from "./gateway-state-owner-errors.js";
import { resolveRequiredHomeDir } from "./home-dir.js";
import { lstatIfExists } from "./path-existence.js";
import { SQLITE_SIDECAR_SUFFIXES } from "./sqlite-files.js";
import { resolveLegacyStateDirMigrationCandidates } from "./state-migrations.state-dir.js";
import { resolveUpdateCaptureRoot } from "./update-capture-paths.js";
import {
  assertUpdateRecoverySealComplete,
  hasPendingUpdateRecoverySeal,
} from "./update-recovery-capture-seal.js";
import { canonicalEntryPath } from "./update-recovery-path.js";
import { recordedUpdateRunDrivers } from "./update-run-activity.js";
import { inspectUpdateRunDriver, sameUpdateRunDriver } from "./update-run-driver.js";
import { getUpdateRunAsync } from "./update-run-reader.js";
import type { UpdateRunRecord } from "./update-run-record.js";

const updateRecoveryBackupRefSchema = z.strictObject({
  directory: z.string().min(1),
  manifestPath: z.string().min(1),
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/u),
});

type UpdateRecoveryBackupRef = z.infer<typeof updateRecoveryBackupRefSchema>;

/** Inspection derives evidence from the sealed original, never from today's inventory. */
export async function withVerifiedUpdateRecoveryBackup<T>(
  ref: UpdateRecoveryBackupRef,
  inspect: (manifest: UpdateRecoveryBackupManifest) => Promise<T>,
): Promise<T> {
  return withRecoveryMetadata(ref, async ({ manifest, pin }) => {
    if (manifest.schemaVersion !== 2) {
      throw new Error("Preservation inspection requires a versioned recovery inventory.");
    }
    // Bound the projection, not the amount of retained history streamed by its owners.
    if (manifest.entries.length > 4096) {
      throw new Error("Preservation inspection exceeds its 4096-resource bound.");
    }
    for (const entry of manifest.entries) {
      if (entry.kind !== "file") {
        continue;
      }
      const pathname = path.join(ref.directory, entry.archivePath);
      if (entry.sqlite) {
        for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
          if (await lstatIfExists(`${pathname}${suffix}`, "ENOENT")) {
            throw new Error(
              `Preservation requires a consolidated SQLite payload: ${entry.sourcePath}`,
            );
          }
        }
      }
      await verifyRecoveryFile(pathname, entry);
    }
    await pin.assertCurrent();
    return await inspect(manifest);
  });
}

const recordedOutcomeSchema = z.strictObject({
  status: z.enum(["restored", "committed"]),
  error: z.string().max(4096).optional(),
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/u),
});

type Outcome = {
  status: "pending" | "restored" | "committed" | "restore-failed";
  error?: string;
};

async function fileDigest(pathname: string): Promise<{ size: number; sha256: string }> {
  const source = await (
    await safeRoot(path.dirname(pathname))
  ).open(path.basename(pathname), { symlinks: "reject", hardlinks: "reject" });
  try {
    const before = await source.handle.stat({ bigint: true });
    const hashed = await sha256File(source.handle);
    if (!sameFileMutationFingerprint(before, await source.handle.stat({ bigint: true }))) {
      throw new Error(`Update recovery payload changed while reading: ${pathname}`);
    }
    return { size: hashed.bytes, sha256: hashed.digest };
  } finally {
    await source.handle.close();
  }
}

async function verifyRecoveryFile(
  pathname: string,
  entry: Extract<UpdateRecoveryBackupManifest["entries"][number], { kind: "file" }>,
) {
  const actual = await fileDigest(pathname);
  if (actual.sha256 !== entry.sha256 || actual.size !== entry.size) {
    throw new Error(`Preservation payload does not match its manifest: ${entry.sourcePath}`);
  }
  return pathname;
}

/** Verify only the authored file that Doctor changed, using the paths in the sealed capture. */
export function readVerifiedOriginalConfigPath(
  ref: UpdateRecoveryBackupRef,
  writtenIncludePath?: string,
): Promise<string | undefined> {
  return withRecoveryMetadata(ref, async ({ manifest }) => {
    const sourcePath = writtenIncludePath
      ? path.resolve(path.dirname(manifest.configPath), writtenIncludePath)
      : manifest.configPath;
    if (!manifest.configPaths.includes(sourcePath)) {
      return undefined;
    }
    const source = manifest.entries.find((entry) => entry.sourcePath === sourcePath);
    const file =
      source?.kind === "symlink"
        ? manifest.entries.find((entry) => entry.sourcePath === source.contentPath)
        : source;
    return file?.kind === "file"
      ? verifyRecoveryFile(path.join(ref.directory, file.archivePath), file)
      : undefined;
  });
}

const MAX_MANIFEST_BYTES = 128 * 1024 * 1024;

export function captureScopes(env: NodeJS.ProcessEnv): Map<string, Set<string>> {
  const selectedStateDir = resolvePathViaExistingAncestorSync(resolveStateDir(env));
  const selectedConfigPath = canonicalEntryPath(resolveConfigPath(env));
  const scopes = new Map([[selectedStateDir, new Set([selectedConfigPath])]]);
  if (isNamedProfile(env)) {
    return scopes;
  }
  const homedir = () => resolveRequiredHomeDir(env, os.homedir);
  const migrations = resolveLegacyStateDirMigrationCandidates({ env, homedir })
    .map(({ source, target }) => ({
      source: canonicalEntryPath(source),
      target: canonicalEntryPath(target),
    }))
    .filter(({ source, target }) => selectedStateDir === source || selectedStateDir === target);
  for (const { source, target } of migrations) {
    if (selectedStateDir !== target) {
      continue;
    }
    const relative = path.relative(target, selectedConfigPath);
    const movedConfig =
      !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)
        ? path.join(source, relative)
        : selectedConfigPath;
    scopes.set(source, new Set([movedConfig]));
  }
  if (
    migrations.length > 0 &&
    !env.OPENCLAW_CONFIG_PATH?.trim() &&
    selectedConfigPath === canonicalEntryPath(resolveCanonicalConfigPath(env, selectedStateDir))
  ) {
    // Doctor may copy the legacy config to the canonical filename after relocating its directory.
    for (const candidate of resolveDefaultConfigCandidates(env, homedir)) {
      const stateDir = canonicalEntryPath(path.dirname(candidate));
      scopes.get(stateDir)?.add(path.join(stateDir, path.basename(candidate)));
    }
  }
  return scopes;
}

/**
 * How a capture that cannot be projected differs from a damaged one: it was
 * read, but belongs elsewhere ("foreign"), or its check could not finish and
 * can be retried ("unverified").
 */
export type UpdateRecoveryCaptureFault = "foreign" | "unverified";

class UpdateRecoveryCaptureFaultError extends Error {
  constructor(
    message: string,
    readonly fault: UpdateRecoveryCaptureFault,
    readonly detail?: string,
  ) {
    super(message);
  }
}

function assertManifestSelectedScope(
  manifest: UpdateRecoveryBackupManifest,
  scopes: Map<string, Set<string>>,
) {
  // Resolve directory aliases without rewriting sealed provenance or following the config entry.
  const stateDir = resolvePathViaExistingAncestorSync(manifest.stateDir);
  const configPath = canonicalEntryPath(manifest.configPath);
  if (!scopes.get(stateDir)?.has(configPath)) {
    throw new UpdateRecoveryCaptureFaultError(
      "Update recovery backup belongs to another selected state or configuration",
      "foreign",
      `it records state directory ${manifest.stateDir} with configuration ${manifest.configPath}, which are not the selected ones`,
    );
  }
}

function captureDirectory(runId: string, stateDir: string): string {
  // This is capture-time provenance: resolving today's legacy symlink would move its sibling.
  return path.join(resolveUpdateCaptureRoot(stateDir), runId);
}
const MAX_UPDATE_RECOVERY_OUTCOME_BYTES = 16 * 1024;
type RecordedOutcome = z.infer<typeof recordedOutcomeSchema>;

function assertManifestLocation(
  ref: UpdateRecoveryBackupRef,
  manifest: UpdateRecoveryBackupManifest,
) {
  if (
    ref.directory !==
    (manifest.generation && manifest.generation.kind !== "baseline"
      ? path.join(captureDirectory(manifest.runId, manifest.stateDir), manifest.generation.kind)
      : captureDirectory(manifest.runId, manifest.stateDir))
  ) {
    throw new UpdateRecoveryCaptureFaultError(
      "Update recovery backup belongs to another state directory or update run",
      "foreign",
      `it records run ${manifest.runId} for state directory ${manifest.stateDir}, which does not match where it is stored`,
    );
  }
}

/**
 * The recorded locator must name the pinned directory itself, not a link to it.
 * pinDirectory opened this exact locator, and the pin revalidates its retained
 * exact identity, so no realpath spelling comparison is needed: Windows short
 * (8.3) names, letter case, and symlinked ancestors spell one directory
 * differently.
 */
async function assertPinnedDirectoryAt(
  pin: Awaited<ReturnType<typeof pinDirectory>>,
  directory: string,
  message: string,
): Promise<void> {
  if (!(await fs.lstat(directory)).isDirectory()) {
    throw new Error(message);
  }
  await pin.assertCurrent();
}

async function withRecoveryMetadata<T>(
  location: Omit<UpdateRecoveryBackupRef, "manifestSha256"> & { manifestSha256?: string },
  run: (state: {
    ref: UpdateRecoveryBackupRef;
    manifest: UpdateRecoveryBackupManifest;
    outcome?: RecordedOutcome;
    pin: Awaited<ReturnType<typeof pinDirectory>>;
  }) => Promise<T>,
  assertOwned?: () => void,
): Promise<T> {
  assertOwned?.();
  updateRecoveryBackupRefSchema.partial({ manifestSha256: true }).parse(location);
  if (
    path.resolve(location.directory) !== location.directory ||
    location.manifestPath !== path.join(location.directory, "manifest.json")
  ) {
    throw new Error("Invalid update recovery manifest locator.");
  }
  const pin = await pinDirectory(location.directory);
  try {
    assertOwned?.();
    await assertPinnedDirectoryAt(
      pin,
      location.directory,
      "Update recovery capture changed location.",
    );
    await assertUpdateRecoverySealComplete(location.directory);
    const source = await safeRoot(location.directory, { symlinks: "reject", hardlinks: "reject" });
    assertOwned?.();
    const bytes = await source.readBytes("manifest.json", {
      maxBytes: MAX_MANIFEST_BYTES,
    });
    assertOwned?.();
    const ref = { ...location, manifestSha256: sha256Hex(bytes) };
    if (location.manifestSha256 !== undefined && ref.manifestSha256 !== location.manifestSha256) {
      throw new Error("Update recovery manifest changed before metadata access.");
    }
    const manifest = parseUpdateRecoveryBackupManifest(bytes.toString("utf8"));
    assertManifestLocation(ref, manifest);
    let outcome: RecordedOutcome | undefined;
    const outcomeEntry = await lstatIfExists(path.join(ref.directory, "outcome.json"), "ENOENT");
    assertOwned?.();
    if (outcomeEntry) {
      outcome = recordedOutcomeSchema.parse(
        await source.readJson("outcome.json", {
          maxBytes: MAX_UPDATE_RECOVERY_OUTCOME_BYTES,
        }),
      );
      assertOwned?.();
      if (outcome.manifestSha256 !== ref.manifestSha256) {
        throw new Error("Update recovery outcome refers to another manifest.");
      }
    }
    await pin.assertCurrent();
    await assertUpdateRecoverySealComplete(location.directory);
    assertOwned?.();
    return await run({ ref, manifest, outcome, pin });
  } finally {
    await pin.close();
  }
}

/** Bind retained crash/refusal evidence without claiming it is a sealed or restorable generation. */
async function fingerprintIncompleteRecoveryGeneration(directory: string): Promise<string> {
  const observed = new Map<string, BigIntStats>();
  const inventory: unknown[] = [];
  const walk = async (current: string): Promise<void> => {
    const pin = await pinDirectory(current);
    try {
      await assertPinnedDirectoryAt(
        pin,
        current,
        "Incomplete recovery generation changed location.",
      );
      const before = await fs.lstat(current, { bigint: true });
      observed.set(current, before);
      const source = await safeRoot(current);
      const entries = (await source.list("", { withFileTypes: true })).toSorted((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const entry of entries) {
        const pathname = path.join(current, entry.name);
        if (entry.isDirectory) {
          await walk(pathname);
        } else if (entry.isFile) {
          const identity = await fs.lstat(pathname, { bigint: true });
          observed.set(pathname, identity);
          inventory.push([path.relative(directory, pathname), await fileDigest(pathname)]);
        } else {
          throw new Error("Incomplete recovery generation contains an unsupported file kind.");
        }
      }
      await pin.assertCurrent();
    } finally {
      await pin.close();
    }
  };
  await walk(directory);
  for (const [pathname, before] of observed) {
    const after = await fs.lstat(pathname, { bigint: true });
    if (!sameFileMutationFingerprint(before, after) || before.mode !== after.mode) {
      throw new Error("Incomplete recovery generation changed while binding its evidence.");
    }
    inventory.push([
      path.relative(directory, pathname),
      [
        before.dev,
        before.ino,
        before.mode,
        before.size,
        before.birthtimeNs,
        before.mtimeNs,
        before.ctimeNs,
      ].map(String),
    ]);
  }
  return sha256Hex(JSON.stringify(inventory));
}
/** This records repair of current state, never reverse publication or permission to delete B/C/T. */
async function readBinding(ref: UpdateRecoveryBackupRef, run: UpdateRunRecord | undefined) {
  return withRecoveryMetadata(ref, async ({ manifest, outcome, pin }) => {
    const capture = run?.origin.updateRecoveryCapture;
    if (
      outcome ||
      run?.status !== "failed" ||
      run.finishedAtMs === null ||
      !capture ||
      capture.manifestSha256 !== ref.manifestSha256 ||
      capture.restored ||
      capture.retirement ||
      manifest.schemaVersion !== 2 ||
      manifest.generation?.kind !== "baseline"
    ) {
      throw new Error("Forward recovery requires the same failed run and unresolved baseline.");
    }
    const generations: { candidateSha256: string | null; preparedSha256: string | null } = {
      candidateSha256: null,
      preparedSha256: null,
    };
    const incompleteGenerations: Partial<Record<"candidate" | "prepared", string>> = {};
    for (const kind of ["candidate", "prepared"] as const) {
      const directory = path.join(ref.directory, kind);
      if (!(await lstatIfExists(directory, "ENOENT"))) {
        continue;
      }
      await assertUpdateRecoverySealComplete(directory);
      if (!(await lstatIfExists(path.join(directory, "manifest.json"), "ENOENT"))) {
        // Preparation can stop before the final seal. Retain and bind all of
        // those bytes, but never label them a verified rollback generation.
        incompleteGenerations[kind] = await fingerprintIncompleteRecoveryGeneration(directory);
        continue;
      }
      const source = await safeRoot(directory);
      const raw = await source.readBytes("manifest.json", {
        maxBytes: MAX_MANIFEST_BYTES,
        symlinks: "reject",
        hardlinks: "reject",
      });
      let generation;
      try {
        generation = parseUpdateRecoveryBackupManifest(raw.toString("utf8"));
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          throw error;
        }
        // The seal file itself is created before its write completes. A
        // truncated JSON prefix is evidence, not a published generation.
        incompleteGenerations[kind] = await fingerprintIncompleteRecoveryGeneration(directory);
        continue;
      }
      if (
        generation.runId !== manifest.runId ||
        generation.installRoot !== manifest.installRoot ||
        generation.stateDir !== manifest.stateDir ||
        generation.configPath !== manifest.configPath ||
        generation.generation?.kind !== kind ||
        generation.generation.baselineSha256 !== ref.manifestSha256 ||
        (generation.generation.kind === "prepared" &&
          generation.generation.candidateSha256 !== generations.candidateSha256)
      ) {
        throw new Error("Forward recovery generation identity changed.");
      }
      generations[`${kind}Sha256`] = sha256Hex(raw);
    }
    await pin.assertCurrent();
    return {
      runId: manifest.runId,
      failedAtMs: run.finishedAtMs,
      manifestSha256: ref.manifestSha256,
      installRoot: manifest.installRoot,
      stateDir: manifest.stateDir,
      configPath: manifest.configPath,
      ...generations,
      ...(Object.keys(incompleteGenerations).length > 0 ? { incompleteGenerations } : {}),
    };
  });
}

/** Missing receipt keeps admission closed. Malformed or contradictory receipts fail closed. */
export async function hasUpdateRecoveryForwardResolution(
  ref: UpdateRecoveryBackupRef,
  run: UpdateRunRecord | undefined,
): Promise<boolean> {
  return withRecoveryMetadata(ref, async ({ outcome }) => {
    const receipt = run?.origin.updateRecoveryCapture?.forwardResolution;
    if (!receipt) {
      return false;
    }
    if (outcome || !isDeepStrictEqual(receipt.binding, await readBinding(ref, run))) {
      throw new Error("Forward recovery receipt is stale or contradicts its failed capture.");
    }
    return true;
  });
}

/** Read original capture identity only; payload validity and restoration authority are separate. */
export async function readUpdateRecoveryBaselineIdentity(params: {
  runId: string;
  env: NodeJS.ProcessEnv;
  ref?: UpdateRecoveryBackupRef;
  installRoot?: string;
  readContinuation: () => UpdateRunRecord | undefined;
  assertCurrent: () => void;
}): Promise<{ ref: UpdateRecoveryBackupRef; manifest: UpdateRecoveryBackupManifest } | undefined> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(params.runId)) {
    throw new Error("Invalid original update capture run identity.");
  }
  const expectedRef = params.ref ? updateRecoveryBackupRefSchema.parse(params.ref) : undefined;
  if (expectedRef && !params.installRoot?.trim()) {
    throw new Error("An explicit original capture requires its admitted installation root.");
  }
  params.assertCurrent();
  const scopes = captureScopes(params.env);
  const candidates = expectedRef
    ? [expectedRef.directory]
    : [...scopes.keys()].map((stateDir) => captureDirectory(params.runId, stateDir));
  const present: string[] = [];
  for (const directory of candidates) {
    const entry = await lstatIfExists(directory, "ENOENT");
    params.assertCurrent();
    if (!entry) {
      continue;
    }
    if (!entry.isDirectory()) {
      throw new Error(`Original update capture is not a retained directory: ${directory}`);
    }
    present.push(directory);
  }
  const [directory] = present;
  if (directory === undefined) {
    if (expectedRef) {
      throw new Error("The admitted original update capture is unavailable.");
    }
    return undefined;
  }
  if (present.length !== 1) {
    throw new Error("Multiple original update captures belong to this run; preserve all evidence.");
  }
  if (
    !expectedRef &&
    !(await lstatIfExists(path.join(directory, "manifest.json"), "ENOENT")) &&
    !(await hasPendingUpdateRecoverySeal(directory))
  ) {
    // Failed best-effort capture keeps unsealed evidence without a manifest.
    // The updater already reported it; there is no baseline to reuse.
    params.assertCurrent();
    return undefined;
  }
  let identity:
    | { ref: UpdateRecoveryBackupRef; manifest: UpdateRecoveryBackupManifest }
    | undefined;
  const assertReuseCurrent = () => {
    params.assertCurrent();
    const run = params.readContinuation();
    if (
      (!expectedRef && !run) ||
      (run && (run.runId !== params.runId || run.status !== "running" || run.finishedAtMs !== null))
    ) {
      throw new Error("Original capture reuse requires the same live update continuation.");
    }
    if (!identity) {
      return;
    }
    const { manifest, ref } = identity;
    assertManifestSelectedScope(manifest, scopes);
    const capture = run?.origin.updateRecoveryCapture;
    if (
      manifest.runId !== params.runId ||
      manifest.schemaVersion !== 2 ||
      manifest.generation?.kind !== "baseline" ||
      (params.installRoot !== undefined &&
        manifest.installRoot !== path.resolve(params.installRoot)) ||
      (capture &&
        (capture.manifestSha256 !== ref.manifestSha256 ||
          capture.status !== "pending" ||
          capture.restored ||
          capture.retirement ||
          capture.forwardResolution))
    ) {
      throw new Error("Original update capture identity or pending state changed.");
    }
    if (!expectedRef && run) {
      const recorded = recordedUpdateRunDrivers(run);
      if (
        inspectUpdateRunDriver(manifest.creator) !== "dead" ||
        manifest.drivers.some(
          (driver) => !recorded.some((current) => sameUpdateRunDriver(driver, current)),
        ) ||
        !manifest.drivers.some((driver) => inspectUpdateRunDriver(driver) === "alive")
      ) {
        throw new Error("Original update capture does not share its admitted live driver lineage.");
      }
    }
  };
  const result = await withRecoveryMetadata(
    expectedRef ?? { directory, manifestPath: path.join(directory, "manifest.json") },
    async ({ ref, manifest, outcome, pin }) => {
      identity = { ref, manifest };
      assertReuseCurrent();
      if (outcome) {
        throw new Error("A terminal update capture cannot be reused as the original baseline.");
      }
      for (const kind of ["candidate", "prepared"] as const) {
        const entry = await lstatIfExists(path.join(directory, kind), "ENOENT");
        assertReuseCurrent();
        if (entry) {
          throw new Error("Original update capture already has later recovery generations.");
        }
      }
      await pin.assertCurrent();
      assertReuseCurrent();
      return identity;
    },
    assertReuseCurrent,
  );
  assertReuseCurrent();
  return result;
}

export type UpdateRecoveryBackupRead =
  | {
      kind: "sealed";
      ref: UpdateRecoveryBackupRef;
      manifest: UpdateRecoveryBackupManifest;
      outcome: Outcome;
      run: UpdateRunRecord | undefined;
    }
  | { kind: "incomplete"; directory: string }
  | {
      kind: "unreadable";
      directory: string;
      error: unknown;
      fault?: UpdateRecoveryCaptureFault;
      detail?: string;
    };

export async function readUpdateRecoveryBackups(
  readRun: typeof getUpdateRunAsync,
  directories: readonly string[],
): Promise<UpdateRecoveryBackupRead[]> {
  const result: UpdateRecoveryBackupRead[] = [];
  const scopes = captureScopes(process.env);
  for (const directory of directories) {
    const captureId = path.basename(directory);
    try {
      const manifestPath = path.join(directory, "manifest.json");
      const manifestEntry = await lstatIfExists(manifestPath, "ENOENT");
      if (
        /^[a-zA-Z0-9_-]{1,128}$/u.test(captureId) &&
        (!manifestEntry || (await hasPendingUpdateRecoverySeal(directory)))
      ) {
        result.push({ kind: "incomplete", directory });
        continue;
      }
      if (!manifestEntry?.isFile()) {
        throw new Error(
          `Unresolved update capture ${directory} has incomplete publication. Inspection only: openclaw update status --json; npx openclaw@latest doctor --fix. Earlier captures are retained.`,
        );
      }
      const source = await safeRoot(directory, { symlinks: "reject", hardlinks: "reject" });
      const raw = await source.readText("manifest.json", {
        maxBytes: MAX_MANIFEST_BYTES,
      });
      const manifest = parseUpdateRecoveryBackupManifest(raw);
      const ref = { directory, manifestPath, manifestSha256: sha256Hex(raw) };
      assertManifestLocation(ref, manifest);
      assertManifestSelectedScope(manifest, scopes);
      let run: UpdateRunRecord | undefined;
      try {
        run = await readRun(manifest.runId);
      } catch (error) {
        // Offline SQLite maintenance has its own status wording and retry guidance.
        if (error instanceof StateDatabaseOfflineMaintenanceError) {
          throw error;
        }
        throw new UpdateRecoveryCaptureFaultError(
          `The update ledger could not be read: ${formatErrorMessage(error)}`,
          "unverified",
        );
      }
      const capture = run?.origin.updateRecoveryCapture;
      if (capture && capture.manifestSha256 !== ref.manifestSha256) {
        throw new Error(
          `Update capture identity changed: ${manifestPath}. Inspect with openclaw update status --json; npx openclaw@latest doctor --fix.`,
        );
      }
      const terminalPath = path.join(directory, "outcome.json");
      let outcome: Outcome;
      if (await lstatIfExists(terminalPath, "ENOENT")) {
        const terminal = recordedOutcomeSchema.parse(
          await source.readJson("outcome.json", {
            maxBytes: MAX_UPDATE_RECOVERY_OUTCOME_BYTES,
          }),
        );
        if (terminal.manifestSha256 !== ref.manifestSha256) {
          throw new Error(`Update recovery outcome refers to another manifest: ${manifestPath}`);
        }
        outcome = terminal;
      } else {
        outcome = { status: capture?.status ?? "pending", error: capture?.error };
      }
      // One ledger observation owns this projection; known absence is not a reason to reread.
      result.push({ kind: "sealed", ref, manifest, outcome, run });
    } catch (error) {
      // A damaged marked capture remains evidence; it cannot hide verified neighbors.
      result.push({
        kind: "unreadable",
        directory,
        error,
        ...(error instanceof UpdateRecoveryCaptureFaultError
          ? { fault: error.fault, detail: error.detail }
          : {}),
      });
    }
  }
  return result.toSorted((a, b) => {
    if (a.kind !== "sealed") {
      return b.kind !== "sealed" ? a.directory.localeCompare(b.directory) : 1;
    }
    return b.kind !== "sealed" ? -1 : b.manifest.createdAt.localeCompare(a.manifest.createdAt);
  });
}
