import path from "node:path";
import { fileURLToPath } from "node:url";
import { retainPreparedSessionSharingFacts } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { projectSessionSharingEntry } from "../../config/sessions/session-accessor.sqlite-entry-cache.types.js";
import type { SessionEntryCurrentFacts } from "../../config/sessions/session-entry-current.types.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { captureSessionEntryMetadataRead } from "../../config/sessions/session-entry-source-authority.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import {
  captureSessionTarget,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import { assertRepositoryWorkspaceDiskIdentity } from "../../state/session-repository-workspaces.authority.js";
import { getSessionRepositoryWorkspaceStore } from "../../state/session-repository-workspaces.js";
import {
  parseWorkspaceInspectionResult,
  WORKSPACE_INSPECTION_COMMAND,
  type WorkspaceInspectionInput,
  type WorkspaceInspectionResult,
} from "../../worker/workspace-inspection-protocol.js";
import { captureSessionMutationRouting } from "../session-sharing-preparation.js";
import type { GatewaySessionEntryRead } from "../session-utils.js";
import type { WorkerSessionPlacementRecord } from "../worker-environments/placement-record.js";
import type { WorkerSessionPlacementStore } from "../worker-environments/placement-store.js";
import { isWorkerRetainedWindowOpen } from "../worker-environments/retained-work-window.js";
import { readSessionWorkerPlacementAsync } from "../worker-environments/session-placement-lifecycle.js";
import type { GatewayRequestContext } from "./types.js";

type LoadedSession = GatewaySessionEntryRead;
type Operation = WorkspaceInspectionInput["operation"];
type ActivePlacement = Extract<WorkerSessionPlacementRecord, { state: "active" }>;
type WorkspaceInspection = <T extends Operation>(
  operation: T,
  request: Omit<Extract<WorkspaceInspectionInput, { operation: T }>, "operation" | "sessionKey">,
  authorize?: () => void,
  signal?: AbortSignal,
) => Promise<WorkspaceInspectionResult<T>>;

/** Runs one inspection in the session's live placement through its own worker tunnel. */
async function runPlacementInspection<T extends Operation>(params: {
  environments: NonNullable<GatewayRequestContext["workerEnvironmentService"]>;
  placement: ActivePlacement;
  sessionKey: string;
  operation: T;
  request: Omit<Extract<WorkspaceInspectionInput, { operation: T }>, "operation" | "sessionKey">;
  assertCurrent: () => void;
  errors: { ownerChanged: string; failed: string };
  signal?: AbortSignal;
}): Promise<WorkspaceInspectionResult<T>> {
  const { environments, placement, operation, assertCurrent } = params;
  const tunnel = await environments.startTunnel({
    environmentId: placement.environmentId,
    ownerEpoch: placement.activeOwnerEpoch,
    authorize: assertCurrent,
  });
  assertCurrent();
  if (
    tunnel.environmentId !== placement.environmentId ||
    tunnel.ownerEpoch !== placement.activeOwnerEpoch
  ) {
    throw new Error(params.errors.ownerChanged);
  }
  const result = await tunnel.runWorkspaceCommand({
    argv: [WORKSPACE_INSPECTION_COMMAND],
    input: JSON.stringify({ ...params.request, operation, sessionKey: params.sessionKey }),
    transportRetry: operation === "set" ? "never" : "idempotent",
    assertCurrent,
    timeoutMs: 30_000,
    ...(params.signal && { signal: params.signal }),
  });
  assertCurrent();
  if (result.termination !== "exit" || result.code !== 0 || result.outputLimitExceeded) {
    throw new Error(params.errors.failed);
  }
  return parseWorkspaceInspectionResult(operation, result.stdout);
}

/** The folder's device is disconnected or no longer runs this session. */
export class DeviceFolderOfflineError extends Error {
  constructor() {
    super(
      "The device for this folder is offline or no longer runs this session; reconnect it and retry.",
    );
  }
}

/** The device opened another file than the literal @-prefixed selection; retrying cannot help. */
const LITERAL_NAME_REMEDIES = {
  "@": "rename the file without the leading @",
  "~": "rename the folder named ~",
  "\\": "rename the folder without the backslash",
} as const;

export class DeviceFolderLiteralNameError extends Error {
  constructor(name: string, marker: keyof typeof LITERAL_NAME_REMEDIES = "@") {
    super(
      `The device opened a different ${marker === "\\" ? "folder" : "file"} than ${name}. Update OpenClaw on the device, or ${LITERAL_NAME_REMEDIES[marker]}.`,
    );
  }
}

/**
 * An existing folder on a paired device is read only on that device, through the session's
 * own live placement. It has no stored copy and no Gateway path.
 */
export async function resolveDeviceFolderWorkspaceAccess(
  loaded: Pick<LoadedSession, "agentId" | "canonicalKey" | "entry">,
  context:
    | Pick<
        GatewayRequestContext,
        "workerSessionPlacementService" | "workerEnvironmentService" | "nodeRegistry"
      >
    | undefined,
  assertCallerCurrent: () => void,
) {
  const entry = loaded.entry;
  const folder = entry?.deviceFolder;
  if (!folder || !entry.sessionId) {
    return undefined;
  }
  const sessionId = entry.sessionId;
  const environments = context?.workerEnvironmentService;
  // A committed read; post-turn bookkeeping must not fail or hold this session's placement.
  const observed = context
    ? await readSessionWorkerPlacementAsync({ context, sessionId })
    : undefined;
  const placement = observed?.state === "active" ? observed : undefined;
  let active = true;
  const release = () => {
    active = false;
  };
  // The caller's admitted read owns the session and its folder; this fences the device only.
  const assertCurrent = () => {
    assertCallerCurrent();
    if (!active) {
      throw new Error("This device folder read has ended.");
    }
    // The session leaves this environment before it can run anywhere else.
    const environment = placement && environments?.get(placement.environmentId);
    if (
      !placement ||
      placement.remoteWorkspaceDir !== folder.path ||
      // A disconnected device fails now instead of waiting for the tunnel to reconnect.
      !context?.nodeRegistry.get(folder.deviceId) ||
      environment?.state !== "attached" ||
      environment.ownerEpoch !== placement.activeOwnerEpoch ||
      environment.attachedSessionIds.length !== 1 ||
      !environment.attachedSessionIds.includes(sessionId)
    ) {
      throw new DeviceFolderOfflineError();
    }
  };
  assertCurrent();
  const inspect: WorkspaceInspection = async (operation, request, authorize, signal) => {
    const assertOperation = () => {
      signal?.throwIfAborted();
      assertCurrent();
      authorize?.();
    };
    assertOperation();
    if (!placement || !environments) {
      throw new DeviceFolderOfflineError();
    }
    const run = <U extends Operation>(
      step: U,
      input: Omit<Extract<WorkspaceInspectionInput, { operation: U }>, "operation" | "sessionKey">,
    ) =>
      runPlacementInspection({
        environments,
        placement,
        sessionKey: loaded.canonicalKey,
        operation: step,
        request: input,
        assertCurrent: assertOperation,
        errors: {
          ownerChanged: "The device folder tunnel owner changed; retry.",
          failed: "Reading the device folder failed; reconnect the device and retry.",
        },
        signal,
      });
    // Device paths are literal selections; a top-level name's leading @ is part of the name,
    // however the caller spelled the path. Resolve it with the device's own path rules.
    const devicePaths = path.posix.isAbsolute(folder.path) ? path.posix : path.win32;
    const selection = (value: string) => {
      let text = value;
      if (/^file:/i.test(text)) {
        try {
          text = fileURLToPath(text, { windows: devicePaths === path.win32 });
        } catch {
          return undefined;
        }
      }
      if (devicePaths === path.win32 ? /^~(?:$|[\\/])/.test(text) : /^~(?:$|\/)/.test(text)) {
        // The device's home is unknown here; the opened path must end the requested one.
        const home = devicePaths === path.win32 ? text.replaceAll("\\", "/") : text;
        return home.split("/").some((segment) => segment.startsWith("@")) ? { home } : undefined;
      }
      const relative = devicePaths
        .relative(folder.path, devicePaths.resolve(folder.path, text))
        .split(devicePaths.sep)
        .join("/");
      // An in-folder name starting with ~ is a folder entry, not the device's home.
      return relative.startsWith("@")
        ? { relative }
        : /^~(?:$|\/)/.test(relative)
          ? { relative, marker: "~" as const }
          : undefined;
    };
    const openedRealPath = (identity: string) => {
      try {
        const [realPath] = JSON.parse(identity) as unknown[];
        return typeof realPath === "string"
          ? devicePaths === path.win32
            ? realPath.replaceAll("\\", "/")
            : realPath
          : undefined;
      } catch {
        return undefined;
      }
    };
    const requestedPath =
      "path" in request && typeof request.path === "string" ? request.path : undefined;
    const selected = requestedPath === undefined ? undefined : selection(requestedPath);
    const literalPath = selected?.relative ?? selected?.home;
    if (!literalPath) {
      const result = await run(operation, request);
      // Older device readers list `docs/archive` for a POSIX folder named `docs\archive`.
      if (
        operation === "list" &&
        devicePaths === path.posix &&
        requestedPath?.includes("\\") &&
        "browser" in result &&
        result.browser &&
        !result.browser.search
      ) {
        const expected = requestedPath
          .split("/")
          .filter((part) => part && part !== ".")
          .join("/");
        if (result.browser.path.replace(/^\.\//, "") !== expected) {
          throw new DeviceFolderLiteralNameError(requestedPath, "\\");
        }
      }
      if ("file" in result && result.file) {
        delete result.file.hash;
      }
      return result;
    }
    const literal = {
      ...request,
      path: selected?.relative ? `./${selected.relative}` : (requestedPath ?? literalPath),
    };
    // Older device readers drop the leading @ and open the unprefixed sibling. The opened
    // file's canonical path is the evidence; its echoed name is not.
    const assertOpened = (file: { missing?: boolean; workspacePath?: string } | undefined) => {
      const opened =
        devicePaths === path.win32
          ? file?.workspacePath?.replaceAll("\\", "/")
          : file?.workspacePath;
      // Equivalent spellings of the home-relative request compare by normalized components.
      const requested = selected?.relative ? literalPath : path.posix.normalize(literalPath);
      const matches = selected?.relative
        ? opened === literalPath
        : Boolean(opened && (requested === opened || requested.endsWith(`/${opened}`)));
      if (file && !file.missing && !matches) {
        throw new DeviceFolderLiteralNameError(literalPath);
      }
    };
    const preparing =
      operation === "download" && !("offset" in request && request.offset !== undefined);
    const marker = selected && "marker" in selected ? selected.marker : "@";
    if (preparing && marker === "@") {
      assertOpened((await run("get", { path: literal.path, files: [] })).file);
    }
    const result = await run(operation, literal);
    if (operation === "get" && "file" in result) {
      assertOpened(result.file);
    }
    // Older readers open a literal ~ folder entry correctly but reread it as home to download;
    // the opened file's real path is the device's own evidence of which file it prepared.
    if (preparing && marker === "~" && "status" in result) {
      if (result.status === "ok") {
        if (!openedRealPath(result.identity)?.endsWith(`/${literalPath}`)) {
          throw new DeviceFolderLiteralNameError(literalPath, "~");
        }
      } else if (!("reason" in result && result.reason)) {
        const found = (await run("get", { path: literal.path, files: [] })).file;
        if (found && !found.missing) {
          throw new DeviceFolderLiteralNameError(literalPath, "~");
        }
      }
    }
    // Device folders are read-only here; without an edit hash no client offers a save.
    if ("file" in result && result.file) {
      delete result.file.hash;
    }
    return result;
  };
  return {
    kind: "active" as const,
    assertCurrent,
    inspect,
    [Symbol.dispose]: release,
  };
}

/** Repository identity never resolves through the Gateway's local workspace defaults. */
export async function resolveRepositoryWorkspaceAccess(
  loaded: LoadedSession,
  context: GatewayRequestContext | undefined,
  assertCallerCurrent: () => void,
) {
  const entry = loaded.entry;
  const workspaceId = entry?.repositoryWorkspaceId;
  if (!workspaceId) {
    return undefined;
  }
  const scope = {
    agentId: loaded.agentId,
    sessionKey: loaded.canonicalKey,
    storePath: loaded.storePath,
  };
  const metadata = captureSessionEntryMetadataRead(scope, assertCallerCurrent);
  let facts: ReturnType<typeof retainPreparedSessionSharingFacts> | undefined;
  let placementRead:
    | Awaited<ReturnType<WorkerSessionPlacementStore["prepareSessionPlacement"]>>
    | undefined;
  let active = true;
  let unregister = () => {};
  const release = () => {
    active = false;
    facts?.release();
    placementRead?.release();
    unregister();
  };
  let readCurrent: () => SessionEntryCurrentFacts | undefined = () => metadata?.readCurrent();
  try {
    if (!metadata && !isIncognitoSessionKey(loaded.canonicalKey)) {
      await withSessionEntryReadOnlyInWorker(
        scope,
        assertCallerCurrent,
        async (read) => {
          if (!read.ok) {
            throw read.error;
          }
          if (!facts) {
            throw new Error("The cloud repository session source is unavailable.");
          }
          facts.initialize({
            entry: read.value && projectSessionSharingEntry(read.value),
            membership: new Set(),
          });
          readCurrent = () => facts?.readCurrent()?.entry;
        },
        (database, identity) => {
          facts = retainPreparedSessionSharingFacts({
            databaseIdentity: identity.key,
            sessionKey: loaded.canonicalKey,
            acquiring: true,
          });
          unregister = registerOpenClawAgentDatabaseAsyncResource({
            ...database,
            revoke: release,
            close: async () => release(),
          });
        },
      );
    }
    const store = getSessionRepositoryWorkspaceStore();
    const prepared = await store.prepare(workspaceId);
    const repository = prepared.current();
    if (
      !repository ||
      repository.agentId !== loaded.agentId ||
      repository.sessionKey !== loaded.canonicalKey
    ) {
      throw new Error("The cloud repository workspace is unavailable for this session.");
    }
    if (!entry?.sessionId) {
      throw new Error("The cloud repository session is unavailable.");
    }
    const sessionId = entry.sessionId;
    const assertRoutingCurrent = captureSessionMutationRouting(loaded.cfg, undefined, [
      { agentId: loaded.agentId, sessionKey: loaded.canonicalKey },
    ]);
    const assertSessionFacts = (
      current: SessionEntryCurrentFacts | undefined,
      expectedRevision?: number,
    ) => {
      const source = prepared.current();
      if (
        current?.sessionId !== sessionId ||
        current.repositoryWorkspaceId !== workspaceId ||
        (current.lifecycleRevision ?? null) !== (entry.lifecycleRevision ?? null) ||
        current.archivedAt !== entry.archivedAt ||
        source?.agentId !== repository.agentId ||
        source.sessionKey !== repository.sessionKey ||
        (expectedRevision !== undefined && source.revision !== expectedRevision)
      ) {
        throw new Error("The cloud repository workspace owner changed; refresh this session.");
      }
    };
    const assertSession = (expectedRevision?: number) => {
      assertCallerCurrent();
      if (!active) {
        throw new Error("The cloud repository session source is unavailable.");
      }
      assertSessionFacts(readCurrent(), expectedRevision);
    };
    const placements = context?.workerSessionPlacementService;
    const environments = context?.workerEnvironmentService;
    placementRead = await placements?.prepareSessionPlacement?.(sessionId);
    const placement = placementRead
      ? placementRead.current()
      : await readSessionWorkerPlacementAsync({ context: context ?? {}, sessionId });
    assertSession(repository.revision);
    if (placement?.state !== "active" || !environments) {
      if (repository.diskAuthority) {
        throw new Error(
          "The repository disk is unavailable; reconnect its original runner before accessing files.",
        );
      }
      return {
        kind: "stored" as const,
        repository,
        store,
        assertCurrent: () => assertSession(repository.revision),
        [Symbol.dispose]: release,
      };
    }
    const assertCurrent = (expectedRevision?: number) => {
      assertSession(expectedRevision);
      const current = placementRead
        ? placementRead.current()
        : placements?.getMany([sessionId]).get(sessionId);
      const environment = environments.get(placement.environmentId);
      if (repository.diskAuthority) {
        assertRepositoryWorkspaceDiskIdentity(repository.diskAuthority, environment);
      }
      if (
        current?.state !== "active" ||
        current.agentId !== repository.agentId ||
        current.sessionKey !== repository.sessionKey ||
        current.generation !== placement.generation ||
        current.environmentId !== placement.environmentId ||
        current.activeOwnerEpoch !== placement.activeOwnerEpoch ||
        current.remoteWorkspaceDir !== placement.remoteWorkspaceDir ||
        environment?.state !== "attached" ||
        environment.ownerEpoch !== placement.activeOwnerEpoch ||
        environment.attachedSessionIds.length !== 1 ||
        environment.attachedSessionIds[0] !== sessionId
      ) {
        throw new Error("The cloud workspace placement changed; refresh this session.");
      }
    };
    return {
      kind: "active" as const,
      assertCurrent: () => assertCurrent(repository.revision),
      repository,
      [Symbol.dispose]: release,
      async inspect<T extends Operation>(
        operation: T,
        request: Omit<
          Extract<WorkspaceInspectionInput, { operation: T }>,
          "operation" | "sessionKey"
        >,
        authorize?: () => void,
      ): Promise<WorkspaceInspectionResult<T>> {
        const assertAuthorized = () => {
          assertCurrent(operation === "set" ? undefined : repository.revision);
          authorize?.();
        };
        const run = async (assertOperation = assertAuthorized) => {
          assertOperation();
          // Editor wake belongs to the mutation owner, before its result/readiness gate.
          if (
            operation !== "set" &&
            repository.diskAuthority &&
            !isWorkerRetainedWindowOpen(environments.get(placement.environmentId))
          ) {
            await environments.ensureRetainedRunning({
              environmentId: placement.environmentId,
              expectedOwnerEpoch: placement.activeOwnerEpoch,
              assertCurrent: assertOperation,
            });
            assertOperation();
          }
          return runPlacementInspection({
            environments,
            placement,
            sessionKey: repository.sessionKey,
            operation,
            request,
            assertCurrent: assertOperation,
            errors: {
              ownerChanged: "The cloud workspace tunnel owner changed.",
              failed: "Cloud workspace inspection failed; reconnect the session runner and retry.",
            },
          });
        };
        // Stop, sharing changes, and identity rewrites use this same lifecycle owner.
        // They must not rotate authority while an admitted editor save is in flight.
        if (operation !== "set") {
          return await run();
        }
        const mutationService = context?.workerRepositoryWorkspaceMutationService;
        if (!mutationService) {
          throw new Error(
            "Cloud repository editing is unavailable; restart the Gateway and retry.",
          );
        }
        return await runSessionMutation({
          diagnosticLabel: "workspace-edit",
          target: captureSessionTarget({
            storeScope: loaded.storePath,
            sessionKey: loaded.canonicalKey,
            aliases: loaded.storeKeys,
            agentId: loaded.agentId,
            incarnation: sessionId,
          }),
          run: () => {
            assertAuthorized();
            return mutationService.mutate({
              sessionId,
              sessionKey: repository.sessionKey,
              agentId: repository.agentId,
              // Native grants retain caller lifetime without invoking host row readers.
              assertCurrent: () => {
                authorize?.();
                assertRoutingCurrent(
                  (context?.getCommittedRuntimeConfig ?? context?.getRuntimeConfig)?.() ??
                    loaded.cfg,
                );
              },
              assertEntryCurrent: (current) => assertSessionFacts(current),
              mutate: async (assertMutationCurrent) => {
                const value = await run(() => {
                  assertAuthorized();
                  assertMutationCurrent();
                });
                return { changed: "status" in value && value.status === "updated", value };
              },
            });
          },
        });
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

/** The Session files owner: device folders read on their device, repositories on their runner. */
export async function resolveSessionWorkspaceAccess(
  loaded: LoadedSession,
  context: GatewayRequestContext | undefined,
  assertCallerCurrent: () => void,
) {
  return loaded.entry?.deviceFolder
    ? await resolveDeviceFolderWorkspaceAccess(loaded, context, assertCallerCurrent)
    : await resolveRepositoryWorkspaceAccess(loaded, context, assertCallerCurrent);
}

export type SessionWorkspaceAccess = Awaited<ReturnType<typeof resolveSessionWorkspaceAccess>>;
