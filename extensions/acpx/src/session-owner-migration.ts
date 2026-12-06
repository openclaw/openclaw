import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  archiveLegacyStateSource,
  asObjectRecord,
  decodeUtf8Input,
  Utf8InputError,
  type PluginDoctorStateMigration,
} from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { movePathWithCopyFallback } from "openclaw/plugin-sdk/security-runtime";
import { resolveAcpxPluginConfig } from "./config.js";
import {
  hashAcpxProcessCommand,
  normalizeAcpxProcessLease,
  openAcpxProcessLeaseStateStore,
  readAcpxProcessLeaseIdentity,
} from "./process-lease.js";

type MigrationInput = Parameters<PluginDoctorStateMigration["migrateLegacyState"]>[0];
type Claim = Awaited<
  ReturnType<NonNullable<MigrationInput["context"]["inspectAcpSessionClaims"]>>
>["claims"][number];

type StateDirectoryInput = {
  rawConfig: unknown;
  workspaceDir?: string;
  stateDir: string;
  openKeyedStore: MigrationInput["context"]["openPluginStateKeyedStore"];
  assertCurrent?: () => void;
};

function openStateDirectoryMarker(input: StateDirectoryInput) {
  return input.openKeyedStore<{ destination: string; completed: boolean }>({
    namespace: "state-directory-migration",
    maxEntries: 1,
  });
}

async function directoryContents(directory: string) {
  return fs.readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if (asObjectRecord(error)?.code === "ENOENT") {
      return [];
    }
    throw error;
  });
}

function legacyStateDirectory(input: StateDirectoryInput): string | undefined {
  const explicit = asObjectRecord(input.rawConfig)?.stateDir;
  return typeof explicit === "string" && explicit.trim()
    ? undefined
    : path.resolve(input.workspaceDir?.trim() || process.cwd(), "state");
}

async function inspectSessionDirectory(directory: string) {
  const root = await directoryContents(directory);
  const names: string[] = [];
  if (!root.some((entry) => entry.name === "sessions" && entry.isDirectory())) {
    return { names, exclusive: false };
  }
  const files = await directoryContents(path.join(directory, "sessions"));
  const records = files.filter((entry) => entry.isFile() && entry.name.endsWith(".json"));
  if (!records.length) {
    return { names, exclusive: false };
  }
  const { createFileSessionStore } = await import("acpx/runtime");
  const store = createFileSessionStore({ stateDir: directory });
  for (const { name } of records) {
    let id: string;
    try {
      id = decodeURIComponent(name.slice(0, -5));
    } catch {
      continue;
    }
    if (`${encodeURIComponent(id)}.json` === name && (await store.load(id))) {
      names.push(name);
    }
  }
  return { names, exclusive: root.length === 1 && names.length === files.length };
}

/** Startup and offline Doctor share this one-time relocation of the former default. */
export async function adoptAcpxStateDirectory(input: StateDirectoryInput) {
  const result: {
    stateDir: string;
    changes: string[];
    warnings: string[];
    sessionNames?: string[];
  } = {
    stateDir: input.stateDir,
    changes: [],
    warnings: [],
  };
  const source = legacyStateDirectory(input);
  if (!source || source === input.stateDir) {
    return result;
  }
  let published = false;
  let legacyFallback = false;
  try {
    const marker = openStateDirectoryMarker(input);
    const previous = await marker.lookup("workspace-state-v1");
    if (previous?.destination === input.stateDir && previous.completed) {
      return result;
    }
    if (previous?.destination === source && previous.completed) {
      legacyFallback = true;
      const { names } = await inspectSessionDirectory(source);
      return names.length ? { ...result, stateDir: source, sessionNames: names } : result;
    }
    const destinationEmpty = (await directoryContents(input.stateDir)).length === 0;
    if (!destinationEmpty) {
      if (previous?.destination !== input.stateDir) {
        return result;
      }
      if ((await inspectSessionDirectory(input.stateDir)).names.length) {
        published = true;
        await marker.register(
          "workspace-state-v1",
          { destination: input.stateDir, completed: true },
          { assertCurrent: input.assertCurrent },
        );
        result.changes.push(`Completed ACPX session state adoption at ${input.stateDir}.`);
        if ((await directoryContents(source)).length > 0) {
          result.warnings.push(
            `ACPX uses ${input.stateDir}. Files remain at ${source}; do not remove unrelated workspace data.`,
          );
        }
        return result;
      }
    }
    // An unreadable legacy directory still needs the documented override, not an empty store.
    legacyFallback = true;
    const { names, exclusive } = await inspectSessionDirectory(source);
    legacyFallback = names.length > 0;
    if (!legacyFallback) {
      return result;
    }
    if (!destinationEmpty) {
      throw new Error("Destination became occupied before ACPX state adoption completed");
    }
    if (
      !(await fs.lstat(source)).isDirectory() ||
      input.stateDir.startsWith(`${source}${path.sep}`)
    ) {
      throw new Error("Legacy state must be a directory outside the new state directory");
    }
    if (!exclusive) {
      await marker.register(
        "workspace-state-v1",
        { destination: source, completed: true },
        { assertCurrent: input.assertCurrent },
      );
      result.changes.push(
        `Keeping ACPX sessions at ${source}: the directory also contains unrecognized files. Nothing was moved.`,
      );
      return { ...result, stateDir: source, sessionNames: names };
    }
    input.assertCurrent?.();
    await marker.register(
      "workspace-state-v1",
      { destination: input.stateDir, completed: false },
      { assertCurrent: input.assertCurrent },
    );
    await fs.mkdir(input.stateDir, { recursive: true });
    await movePathWithCopyFallback({
      from: path.join(source, "sessions"),
      to: path.join(input.stateDir, "sessions"),
      assertBeforeMutation: input.assertCurrent,
      onDestinationPublished() {
        published = true;
      },
    });
    await fs.rmdir(source);
    result.changes.push(`Migrated ACPX session state from ${source} to ${input.stateDir}.`);
    await marker.register(
      "workspace-state-v1",
      { destination: input.stateDir, completed: true },
      {
        assertCurrent: input.assertCurrent,
      },
    );
  } catch (error) {
    // Once published, the destination owns the complete copy even if source cleanup fails.
    result.stateDir = !published && legacyFallback ? source : input.stateDir;
    result.warnings.push(
      published
        ? `ACPX state adopted at ${input.stateDir}; migration cleanup needs attention: ${String(error)}. Run openclaw doctor --fix.`
        : legacyFallback
          ? `ACPX state migration failed: ${String(error)}. Using ${source} for this process; set plugins.entries.acpx.config.stateDir to ${JSON.stringify(source)} to keep the old location.`
          : `ACPX state migration could not be inspected: ${String(error)}. Keeping ${input.stateDir}; run openclaw doctor --fix.`,
    );
  }
  return result;
}

function stateDirectoryInput(input: MigrationInput): StateDirectoryInput {
  return {
    rawConfig: input.config.plugins?.entries?.acpx?.config,
    workspaceDir: input.serviceWorkspaceDir,
    stateDir: path.dirname(sessionDirectory(input)),
    openKeyedStore: input.context.openPluginStateKeyedStore,
  };
}

function sessionDirectory(
  input: Pick<MigrationInput, "config" | "serviceWorkspaceDir" | "stateDir">,
): string {
  if (!input.serviceWorkspaceDir) {
    throw new Error(
      "ACP ownership repair requires the Gateway service workspace; upgrade OpenClaw Doctor.",
    );
  }
  return path.join(
    resolveAcpxPluginConfig({
      rawConfig: input.config.plugins?.entries?.acpx?.config,
      workspaceDir: input.serviceWorkspaceDir,
      stateDir: input.stateDir,
    }).stateDir,
    "sessions",
  );
}

async function legacyRecords(
  input: MigrationInput,
  directory = sessionDirectory(input),
  retainedNames?: string[],
): Promise<{ directory: string; ids: string[] }> {
  const names = retainedNames ?? (await directoryContents(directory)).map((entry) => entry.name);
  const ids = names
    .filter((name) => name.endsWith(".json"))
    .map((name) => decodeURIComponent(name.slice(0, -5)))
    .filter((id) => !id.startsWith("agent:") && !id.startsWith(".openclaw-owner-"));
  if (ids.length === 0) {
    return { directory, ids };
  }
  // Only legacy records need resource naming; empty directories must not load its runtime graph.
  const { resolveAcpxSessionResource } = await import("./session-resource.js");
  const evidence = await input.context.inspectAcpSessionClaims?.();
  const { decodeAcpxRuntimeHandleState } = await import("acpx/runtime");
  return {
    directory,
    ids: ids
      // Already-owned records are identified by canonical claims, never a prefix.
      .filter(
        (id) =>
          !evidence?.claims.some((claim) => {
            const locator = decodeAcpxRuntimeHandleState(claim.meta.runtimeSessionName);
            return (
              evidence.incomplete.length === 0 &&
              claim.meta.identity?.state === "resolved" &&
              claim.meta.identity.acpxRecordId === id &&
              locator?.acpxRecordId === id &&
              locator.name === resolveAcpxSessionResource(claim)
            );
          }),
      )
      .filter(
        (id) =>
          !id.includes(":oneshot:") ||
          evidence?.claims.some((claim) => {
            const locator = decodeAcpxRuntimeHandleState(claim.meta.runtimeSessionName);
            return (
              claim.meta.identity?.acpxRecordId === id &&
              locator?.name !== resolveAcpxSessionResource(claim)
            );
          }),
      )
      .toSorted(),
  };
}

function requireStoppedPid(pid: unknown): void {
  if (pid === undefined || pid === null) {
    return;
  }
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error("record process identity is uncertain");
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (asObjectRecord(error)?.code === "ESRCH") {
      return;
    }
    throw new Error("record process liveness cannot be verified", { cause: error });
  }
  throw new Error("record still has a live process; stop the harness before Doctor repair");
}

function recordPath(directory: string, recordId: string): string {
  return path.join(directory, `${encodeURIComponent(recordId)}.json`);
}

function matchesClaimRecord(
  claim: Claim,
  raw: Record<string, unknown>,
  oldId: string,
  resource: string,
  decode: (typeof import("acpx/runtime"))["decodeAcpxRuntimeHandleState"],
): boolean {
  const state = decode(claim.meta.runtimeSessionName);
  const identity = claim.meta.identity;
  if (
    !state ||
    !identity ||
    identity.state !== "resolved" ||
    (!identity.acpxSessionId && !identity.agentSessionId) ||
    state.mode !== claim.meta.mode
  ) {
    return false;
  }
  const recordId = claim.meta.mode === "oneshot" ? oldId : resource;
  const oldLocator =
    state.name === raw.name && identity.acpxRecordId === oldId && state.acpxRecordId === oldId;
  const newLocator =
    state.name === resource &&
    identity.acpxRecordId === recordId &&
    state.acpxRecordId === recordId;
  return (
    (oldLocator || newLocator) &&
    state.agent === claim.meta.agent &&
    (!identity.acpxSessionId || identity.acpxSessionId === raw.acp_session_id) &&
    (!identity.agentSessionId || identity.agentSessionId === raw.agent_session_id) &&
    (!state.backendSessionId || state.backendSessionId === raw.acp_session_id) &&
    (!state.agentSessionId || state.agentSessionId === raw.agent_session_id)
  );
}

async function migrateRecord(
  input: MigrationInput,
  directory: string,
  oldId: string,
  claims: Claim[],
  changes: string[],
  warnings: string[],
): Promise<void> {
  const sourcePath = recordPath(directory, oldId);
  const sourceBytes = await fs.readFile(sourcePath);
  const raw = asObjectRecord(JSON.parse(decodeUtf8Input(sourceBytes, `ACP record ${sourcePath}`)));
  if (
    !raw ||
    raw.acpx_record_id !== oldId ||
    typeof raw.name !== "string" ||
    !raw.name.trim() ||
    (raw.name !== oldId && !oldId.startsWith(`${raw.name}:oneshot:`))
  ) {
    throw new Error("record ID/name is not a recognized ACPX locator");
  }
  requireStoppedPid(raw.pid);
  const { resolveAcpxSessionResource } = await import("./session-resource.js");
  const { createFileSessionStore, decodeAcpxRuntimeHandleState, encodeAcpxRuntimeHandleState } =
    await import("acpx/runtime");
  // A roster match alone is never ownership evidence. Canonical metadata and its current
  // entry binding must claim this exact locator and all available upstream identifiers.
  const candidates = claims.filter((claim) =>
    matchesClaimRecord(
      claim,
      raw,
      oldId,
      resolveAcpxSessionResource(claim),
      decodeAcpxRuntimeHandleState,
    ),
  );
  if (candidates.length !== 1) {
    throw new Error("exactly one current owner claim is required");
  }
  const claim = candidates[0]!;
  const resource = resolveAcpxSessionResource(claim);
  const oneshot = claim.meta.mode === "oneshot";
  if (oneshot !== (raw.name !== oldId)) {
    throw new Error("current claim and backend record mode disagree");
  }
  // A preceding source repair can make its published destination current during
  // this pass. Its matching claim was verified above; never archive that resource.
  if (!oneshot && oldId === resource) {
    return;
  }
  const recordId = oneshot ? oldId : resource;
  const leaseStore = openAcpxProcessLeaseStateStore(input.context.openPluginStateKeyedStore);
  const leaseRows = await leaseStore.entries();
  const leases = leaseRows.map((row) => ({ row, lease: normalizeAcpxProcessLease(row.value) }));
  if (leases.some(({ lease }) => !lease)) {
    throw new Error("process lease evidence is incomplete");
  }
  const commandIdentity =
    typeof raw.agent_command === "string"
      ? readAcpxProcessLeaseIdentity(raw.agent_command)
      : undefined;
  const matchingLeases = leases.filter(
    ({ lease }) => lease!.sessionKey === raw.name || lease!.sessionKey === resource,
  );
  for (const { lease } of matchingLeases) {
    if (lease!.state === "open" || lease!.state === "closing") {
      throw new Error("record has a live or uncertain process lease");
    }
    requireStoppedPid(lease!.rootPid || undefined);
    if (
      !commandIdentity ||
      lease!.leaseId !== commandIdentity.leaseId ||
      lease!.gatewayInstanceId !== commandIdentity.gatewayInstanceId ||
      lease!.commandHash !== hashAcpxProcessCommand(String(raw.agent_command))
    ) {
      throw new Error("record lease association does not match its persisted command");
    }
  }
  const destinationPath = recordPath(directory, recordId);
  const candidate = oneshot ? raw : { ...raw, acpx_record_id: resource, name: resource };
  const candidateBytes = `${JSON.stringify(candidate, null, 2)}\n`;
  const store = createFileSessionStore({ stateDir: path.dirname(directory) });
  const source = await store.load(oldId);
  if (!source) {
    throw new Error("pinned ACPX reader rejected the source record");
  }
  // ACPX requires the filename to match the record ID. A private store on the
  // same filesystem validates the real locator before atomic publication.
  const temporaryDirectory = await fs.mkdtemp(path.join(directory, ".openclaw-owner-"));
  const temporarySessions = path.join(temporaryDirectory, "sessions");
  const temporaryPath = recordPath(temporarySessions, recordId);
  try {
    await fs.mkdir(temporarySessions, { mode: 0o700 });
    const file = await fs.open(temporaryPath, "wx", 0o600);
    try {
      await file.writeFile(candidateBytes);
      await file.sync();
    } finally {
      await file.close();
    }
    const interpreted = await createFileSessionStore({ stateDir: temporaryDirectory }).load(
      recordId,
    );
    if (
      !interpreted ||
      !isDeepStrictEqual(
        interpreted,
        oneshot ? source : { ...source, acpxRecordId: resource, name: resource },
      )
    ) {
      throw new Error("rekey would alter interpreted history/event references; source retained");
    }
    const existing = await fs.readFile(destinationPath).catch((error: unknown) => {
      if (asObjectRecord(error)?.code === "ENOENT") {
        return undefined;
      }
      throw error;
    });
    const originalLocator = decodeAcpxRuntimeHandleState(claim.meta.runtimeSessionName)!;
    if (!oneshot && originalLocator.name === resource && existing === undefined) {
      throw new Error("migrated metadata has no published destination; source retained");
    }
    if (
      existing !== undefined &&
      !isDeepStrictEqual(
        JSON.parse(decodeUtf8Input(existing, `ACP record ${destinationPath}`)),
        candidate,
      )
    ) {
      throw new Error("destination conflicts; no files were overwritten");
    }
    // The source remains the recovery record until both file publication and canonical
    // metadata verification finish. Link publishes atomically without overwriting.
    if (existing === undefined) {
      await fs.link(temporaryPath, destinationPath);
    }
    const publicationDirectory = await fs.open(directory, "r");
    try {
      await publicationDirectory.sync();
    } finally {
      await publicationDirectory.close();
    }
    if (!(await fs.readFile(sourcePath)).equals(sourceBytes)) {
      throw new Error("source changed during repair");
    }
    if (
      !isDeepStrictEqual(
        JSON.parse(
          decodeUtf8Input(await fs.readFile(destinationPath), `ACP record ${destinationPath}`),
        ),
        candidate,
      )
    ) {
      throw new Error("destination changed during repair");
    }
    for (const { row } of matchingLeases) {
      if (!isDeepStrictEqual(await leaseStore.lookup(row.key), row.value)) {
        throw new Error("lease changed during repair");
      }
      await leaseStore.register(row.key, { ...row.value, sessionKey: resource });
    }
    const state = decodeAcpxRuntimeHandleState(claim.meta.runtimeSessionName)!;
    input.context.updateAcpSessionIdentity!({
      claim,
      runtimeSessionName: encodeAcpxRuntimeHandleState({
        ...state,
        name: resource,
        acpxRecordId: recordId,
      }),
      acpxRecordId: recordId,
    });
    const verified = await input.context.inspectAcpSessionClaims!();
    if (
      verified.incomplete.length ||
      !verified.claims.some(
        (item) =>
          item.agentId === claim.agentId &&
          item.sessionKey === claim.sessionKey &&
          item.meta.identity?.acpxRecordId === recordId &&
          isDeepStrictEqual(item.binding, claim.binding),
      )
    ) {
      throw new Error("stored metadata verification failed; source retained for rerun");
    }
    changes.push(
      `Migrated ACP backend history for ${claim.agentId}/${claim.sessionKey} to its owner-qualified resource.`,
    );
    // Oneshot IDs are unique physical history locators. Keep their bytes and ID;
    // only the canonical handle and future ensures adopt the owner-qualified name.
    if (!oneshot) {
      await archiveLegacyStateSource({
        filePath: sourcePath,
        label: "ACP owner record",
        changes,
        warnings,
      });
    }
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
}

export const acpxSessionOwnerMigration: PluginDoctorStateMigration = {
  id: "acpx-session-owner-resources",
  label: "ACP session owners",
  doctorOnly: true,
  phase: "after-session-repair",
  collectBackupResources(input) {
    const destination = sessionDirectory(input);
    const explicit = asObjectRecord(input.config.plugins?.entries?.acpx?.config)?.stateDir;
    return [
      path.dirname(destination),
      ...(!explicit && input.serviceWorkspaceDir
        ? [path.join(input.serviceWorkspaceDir, "state")]
        : []),
    ].map((directory) => ({ path: directory, kind: "directory" as const }));
  },
  async detectLegacyState(input) {
    let retainedDirectory: string | undefined;
    let retainedNames: string[] | undefined;
    try {
      const directoryInput = stateDirectoryInput(input);
      const source = legacyStateDirectory(directoryInput);
      const marker = source
        ? await openStateDirectoryMarker(directoryInput).lookup("workspace-state-v1")
        : undefined;
      const matchingMarker = marker?.destination === directoryInput.stateDir;
      if (source && marker?.destination === source && marker.completed) {
        const { names } = await inspectSessionDirectory(source);
        if (names.length) {
          retainedDirectory = path.join(source, "sessions");
          retainedNames = names;
        }
      } else if (
        !(matchingMarker && marker.completed) &&
        ((matchingMarker && !marker.completed) ||
          (source &&
            source !== directoryInput.stateDir &&
            !(await directoryContents(directoryInput.stateDir)).length &&
            (await inspectSessionDirectory(source)).names.length > 0))
      ) {
        return {
          preview: [
            "ACPX will migrate sessions from <workspace>/state only if it contains nothing else.",
          ],
        };
      }
    } catch (error) {
      return {
        preview: [
          `ACPX legacy state could not be inspected: ${String(error)}. Run openclaw doctor --fix.`,
        ],
      };
    }
    const { ids } = await legacyRecords(input, retainedDirectory, retainedNames);
    return ids.length
      ? {
          preview: [
            `ACP backend has ${ids.length} unqualified record(s). Stop the Gateway and run openclaw doctor --fix; ambiguous histories remain intact.`,
          ],
        }
      : null;
  },
  async migrateLegacyState(input) {
    const { stateDir, changes, warnings, sessionNames } = await adoptAcpxStateDirectory(
      stateDirectoryInput(input),
    );
    if (warnings.length) {
      return { changes, warnings, warningDisposition: "recoverable" };
    }
    if (!input.context.inspectAcpSessionClaims || !input.context.updateAcpSessionIdentity) {
      return {
        changes,
        warnings: ["ACP owner repair requires current offline Doctor maintenance authority."],
      };
    }
    const { directory, ids } = await legacyRecords(
      input,
      path.join(stateDir, "sessions"),
      sessionNames,
    );
    const evidence = await input.context.inspectAcpSessionClaims();
    if (evidence.incomplete.length) {
      return {
        changes,
        warnings: [
          `ACP owner evidence is incomplete; all records retained: ${evidence.incomplete.join("; ")}`,
        ],
      };
    }
    let recoverableWarnings = 0;
    for (const oldId of ids) {
      try {
        const current = await input.context.inspectAcpSessionClaims();
        if (current.incomplete.length) {
          throw new Error("current ownership evidence became incomplete");
        }
        await migrateRecord(input, directory, oldId, current.claims, changes, warnings);
      } catch (error) {
        if (error instanceof Utf8InputError) {
          recoverableWarnings++;
        }
        warnings.push(`ACP record ${oldId} retained: ${String(error)}`);
      }
    }
    return {
      changes,
      warnings,
      ...(warnings.length > 0 && warnings.length === recoverableWarnings
        ? { warningDisposition: "recoverable" as const }
        : {}),
    };
  },
};
