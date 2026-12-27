import path from "node:path";
import { fileURLToPath } from "node:url";
import { literalAtPathCandidate } from "../../agents/path-policy.js";
import { retainPreparedSessionSharingFacts } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { projectSessionSharingEntry } from "../../config/sessions/session-accessor.sqlite-entry-cache.types.js";
import type { SessionEntryCurrentFacts } from "../../config/sessions/session-entry-current.types.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { captureSessionEntryMetadataRead } from "../../config/sessions/session-entry-source-authority.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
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
  projectWorkspaceInspectionActivity,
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
import { literalWorkspaceRelativePath } from "./workspace-fs.js";

type LoadedSession = GatewaySessionEntryRead;
type Operation = WorkspaceInspectionInput["operation"];
type ActivePlacement = Extract<WorkerSessionPlacementRecord, { state: "active" }>;
type WorkspaceInspection = <T extends Operation>(
  operation: T,
  request: Omit<Extract<WorkspaceInspectionInput, { operation: T }>, "operation" | "sessionKey">,
  authorize?: () => void,
  signal?: AbortSignal,
) => Promise<WorkspaceInspectionResult<T>>;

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
    timeoutMs: resolveTimeoutMs(
      "gateway.session-repository-workspace-access.placement-inspection",
      30_000,
    ),
    ...(params.signal && { signal: params.signal }),
  });
  assertCurrent();
  if (result.termination !== "exit" || result.code !== 0 || result.outputLimitExceeded) {
    throw new Error(params.errors.failed);
  }
  return parseWorkspaceInspectionResult(operation, result.stdout);
}

export class DeviceFolderOfflineError extends Error {
  constructor() {
    super(
      "The device for this folder is offline or no longer runs this session; reconnect it and retry.",
    );
  }
}

const LITERAL_NAME_REMEDIES = {
  "@": "rename the file without the leading @",
  "~": "rename the folder named ~",
  "\\": "rename the folder without the backslash",
} as const;

export function deviceFolderFileUrlPath(
  source: string,
  folder: { path: string },
): string | undefined {
  if (!/^file:/i.test(source)) {
    return source;
  }
  try {
    return fileURLToPath(source, { windows: !path.posix.isAbsolute(folder.path) });
  } catch {
    return undefined;
  }
}

export class DeviceFolderLiteralNameError extends Error {
  constructor(name: string, marker: keyof typeof LITERAL_NAME_REMEDIES = "@") {
    super(
      `The device opened a different ${marker === "\\" ? "folder" : "file"} than ${name}. Update OpenClaw on the device, or ${LITERAL_NAME_REMEDIES[marker]}.`,
    );
  }
}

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
  const observed = context
    ? await readSessionWorkerPlacementAsync({ context, sessionId })
    : undefined;
  const placement = observed?.state === "active" ? observed : undefined;
  let active = true;
  const release = () => {
    active = false;
  };
  const assertCurrent = () => {
    assertCallerCurrent();
    if (!active) {
      throw new Error("This device folder read has ended.");
    }
    const environment = placement && environments?.get(placement.environmentId);
    if (
      !placement ||
      placement.remoteWorkspaceDir !== folder.path ||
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
  const inspect: WorkspaceInspection = async (operation, query, authorize, signal) => {
    const request =
      "files" in query && Array.isArray(query.files)
        ? {
            ...query,
            files: operation === "list" ? projectWorkspaceInspectionActivity(query.files) : [],
          }
        : query;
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
    const devicePaths = path.posix.isAbsolute(folder.path) ? path.posix : path.win32;
    const selection = (value: string) => {
      const text = deviceFolderFileUrlPath(value, folder);
      if (text === undefined) {
        return undefined;
      }
      if (devicePaths === path.win32 ? /^~(?:$|[\\/])/.test(text) : /^~(?:$|\/)/.test(text)) {
        const home = devicePaths === path.win32 ? text.replaceAll("\\", "/") : text;
        const segments = home.split("/").slice(1);
        return segments.includes("~")
          ? { home, marker: "~" as const }
          : segments.some((segment) => segment.startsWith("@"))
            ? { home }
            : undefined;
      }
      const relative = devicePaths
        .relative(folder.path, devicePaths.resolve(folder.path, text))
        .split(devicePaths.sep)
        .join("/");
      return relative.startsWith("@")
        ? { relative }
        : /^~(?:$|\/)/.test(relative)
          ? { relative, marker: "~" as const }
          : undefined;
    };
    const openedRealPath = (identity: string) => {
      try {
        const parsed: unknown = JSON.parse(identity);
        const realPath: unknown = Array.isArray(parsed) ? parsed[0] : undefined;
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
    const requestedRelative =
      selected?.relative ??
      (requestedPath === undefined ||
      selected?.home ||
      (devicePaths === path.win32 ? /^~(?:$|[\\/])/ : /^~(?:$|\/)/).test(requestedPath)
        ? undefined
        : devicePaths
            .relative(folder.path, devicePaths.resolve(folder.path, requestedPath))
            .split(devicePaths.sep)
            .join("/"));
    const assertListed = (browser: { path: string; search?: string } | undefined) => {
      if (operation !== "list" || !browser || browser.search || requestedRelative === undefined) {
        return;
      }
      if (
        devicePaths === path.posix &&
        requestedRelative.includes("\\") &&
        browser.path.replace(/^\.\//, "") !== requestedRelative
      ) {
        throw new DeviceFolderLiteralNameError(requestedRelative, "\\");
      }
      if (/^~(?:$|\/)/.test(requestedRelative) && browser.path !== `./${requestedRelative}`) {
        throw new DeviceFolderLiteralNameError(requestedRelative, "~");
      }
    };
    const comparable = (value: string) =>
      devicePaths === path.win32 ? value.replaceAll("\\", "/").toLowerCase() : value;
    const literalName = (value: string) =>
      devicePaths.isAbsolute(value)
        ? value
        : literalWorkspaceRelativePath(
            value.replace(devicePaths === path.win32 ? /^\.[\\/]/ : /^\.\//, ""),
          );
    const reusableFile = (file: { hash?: string; workspacePath?: string }) => {
      delete file.hash;
      if (file.workspacePath) {
        file.workspacePath = literalName(file.workspacePath);
      }
    };
    const reusableEntries = (entries: { path: string }[]) => {
      for (const browserEntry of entries) {
        browserEntry.path = literalName(browserEntry.path);
      }
    };
    const droppedLiteralAt = async (requested: string, resolved: string) => {
      const literal = literalAtPathCandidate(requested)?.slice(2);
      if (!literal) {
        return false;
      }
      const opened = comparable(resolved).replace(/^\.\//, "");
      const named = comparable(literal);
      const plain = named.slice(1);
      if (
        opened === named ||
        opened.endsWith(`/${named}`) ||
        !(opened === plain || opened.endsWith(`/${plain}`))
      ) {
        return false;
      }
      if (devicePaths.isAbsolute(resolved)) {
        return true;
      }
      const prefix = resolved.slice(0, resolved.length - plain.length);
      // One exact lookup of the literal spelling, as the read tool would check it now; a large
      // parent folder cannot hide it. An older device that opens another file for it falls back
      // to the parent folder page.
      const found = (
        await run("get", { path: `./${prefix}@${resolved.slice(prefix.length)}`, files: [] })
      ).file;
      if (!found || found.missing || found.workspacePath === undefined) {
        return false;
      }
      const foundPath = comparable(found.workspacePath).replace(/^\.\//, "");
      if (foundPath === named || foundPath.endsWith(`/${named}`)) {
        return true;
      }
      const directory = prefix.replace(/[\\/]+$/, "");
      const entryName = comparable(`@${resolved.slice(prefix.length).split(/[\\/]/)[0]}`);
      const listed = await run("list", {
        ...(directory ? { path: `./${directory}` } : {}),
        files: [],
      });
      const browser = "browser" in listed ? listed.browser : undefined;
      if (!browser || browser.truncated) {
        return true;
      }
      return browser.entries.some(
        (browserEntry) =>
          comparable(browserEntry.path.replace(/^\.\//, "").split("/").at(-1) ?? "") === entryName,
      );
    };
    const reusableActivity = async (
      files: {
        path: string;
        name?: string;
        workspacePath?: string;
        missing?: boolean;
        size?: number;
        updatedAtMs?: number;
      }[],
    ) => {
      for (const file of files) {
        if (!file.workspacePath || file.missing) {
          continue;
        }
        const resolved = literalName(file.workspacePath);
        if (await droppedLiteralAt(file.path, resolved)) {
          file.missing = true;
          delete file.workspacePath;
          delete file.size;
          delete file.updatedAtMs;
          continue;
        }
        file.workspacePath = resolved;
        file.path = resolved;
        file.name = devicePaths.basename(resolved) || resolved;
      }
    };
    if (!literalPath) {
      const result = await run(operation, request);
      assertListed("browser" in result ? result.browser : undefined);
      if ("file" in result && result.file) {
        reusableFile(result.file);
      }
      if ("browser" in result && result.browser) {
        reusableEntries(result.browser.entries);
      }
      if (operation === "list" && "files" in result && Array.isArray(result.files)) {
        await reusableActivity(result.files);
      }
      return result;
    }
    const literal = {
      ...request,
      path: selected?.relative ? `./${selected.relative}` : (requestedPath ?? literalPath),
    };
    const expectedPath = selected?.relative
      ? literalPath
      : path.posix.normalize(literalPath.replace(/^~\/*/, "")).replace(/^(?:\.\.\/)+/, "");
    const marker = selected && "marker" in selected ? selected.marker : "@";
    const expected = comparable(expectedPath);
    const assertOpened = (file: { missing?: boolean; workspacePath?: string } | undefined) => {
      const opened =
        file?.workspacePath === undefined
          ? undefined
          : comparable(file.workspacePath).replace(/^\.\//, "");
      const folderPath = comparable(folder.path).replace(/\/+$/, "");
      const matches = selected?.relative
        ? opened === comparable(literalPath)
        : Boolean(
            opened &&
            (expected === opened ||
              opened.endsWith(`/${expected}`) ||
              (expected.endsWith(`/${opened}`) &&
                folderPath.endsWith(`/${expected.slice(0, -opened.length - 1)}`))),
          );
      if (file && !file.missing && !matches) {
        throw new DeviceFolderLiteralNameError(literalPath, marker);
      }
    };
    const preparing =
      operation === "download" && !("offset" in request && request.offset !== undefined);
    if (preparing && marker === "@") {
      assertOpened((await run("get", { path: literal.path, files: [] })).file);
    }
    const result = await run(operation, literal);
    assertListed("browser" in result ? result.browser : undefined);
    if (operation === "get" && "file" in result) {
      assertOpened(result.file);
    }
    if (preparing && marker === "~" && "status" in result) {
      if (result.status === "ok") {
        const realPath = openedRealPath(result.identity);
        if (!realPath || !comparable(realPath).endsWith(`/${expected}`)) {
          throw new DeviceFolderLiteralNameError(literalPath, "~");
        }
      } else if (!("reason" in result && result.reason)) {
        const found = (await run("get", { path: literal.path, files: [] })).file;
        if (found && !found.missing) {
          throw new DeviceFolderLiteralNameError(literalPath, "~");
        }
      }
    }
    if ("file" in result && result.file) {
      reusableFile(result.file);
    }
    if ("browser" in result && result.browser) {
      reusableEntries(result.browser.entries);
    }
    if (operation === "list" && "files" in result && Array.isArray(result.files)) {
      await reusableActivity(result.files);
    }
    return result;
  };
  return {
    kind: "active" as const,
    workspaceDir: folder.path,
    assertCurrent,
    inspect,
    [Symbol.dispose]: release,
  };
}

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
      workspaceDir: placement.remoteWorkspaceDir,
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
