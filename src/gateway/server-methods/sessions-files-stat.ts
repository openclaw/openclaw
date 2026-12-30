import { resolve as resolvePath } from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import type {
  SessionsFilesStatParams,
  SessionsFilesStatResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { getAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { hasSessionReadAccessChanged } from "../session-sharing-policy.js";
import {
  createSessionFileReadAuthority,
  sessionFileWorkspaceMatches,
} from "./session-file-read-authority.js";
import { prepareSessionFileReadPath } from "./session-file-read.js";
import {
  loadSessionFiles,
  requireSessionFilesAgentId,
  withSessionFileRoot,
} from "./session-files-root.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import { retainSessionScopedRead } from "./session-scoped-read.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import {
  createWorkspaceFileSearchBudget,
  getSessionWorkspaceFile,
  searchWorkspaceFileNames,
} from "./workspace-files.js";

type SessionFileStatStatus = SessionsFilesStatResult["files"][number]["status"];
type SessionFileStatAnswer = {
  status: SessionFileStatStatus;
  retryable?: true;
};
type SessionFileStatReference = SessionsFilesStatParams["files"][number];
type LoadedSessionFileRoot = Parameters<Parameters<typeof withSessionFileRoot>[2]>[0];

function mayResolveHistoricalWorkspace(entry: LoadedSessionFileRoot["entry"]) {
  return Boolean(
    entry?.sessionId &&
    entry.priorWorkspace &&
    entry.priorWorkspace.worktreeId === entry.worktree?.id,
  );
}

export async function handleSessionFilesStat(
  options: GatewayRequestHandlerOptions & { params: SessionsFilesStatParams },
): Promise<void> {
  const { respond, context, params } = options;
  const agentId = requireSessionFilesAgentId({
    cfg: context.getRuntimeConfig(),
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    respond,
  });
  if (!agentId) {
    return;
  }
  const read = await retainSessionScopedRead(options, params.sessionKey, agentId, {
    requireMaterialized: true,
    projection: ["skillsSnapshot"],
    entryMatches: (previous, current) =>
      !hasSessionReadAccessChanged(previous, current) &&
      sessionFileWorkspaceMatches(previous, current),
  });
  const answers = params.files.map((): SessionFileStatAnswer => ({ status: "unknown" }));
  const searchBudget = createWorkspaceFileSearchBudget();
  const probeDeadline =
    performance.timeOrigin +
    performance.now() +
    resolveTimeoutMs("gateway.session-file-stat-probe", 2_000, context.getRuntimeConfig());
  const supportsRetry = hasGatewayClientCap(
    options.client?.connect.caps,
    GATEWAY_CLIENT_CAPS.SESSION_FILE_STAT_RETRY,
  );

  const statWorkspace = (messageEntryId: string | undefined, indices: number[]) =>
    withSessionFileRoot(
      {
        sessionKey: params.sessionKey,
        agentId,
        messageEntryId,
        getRuntimeConfig: context.getRuntimeConfig,
        projection: "list",
        retained: read?.prepared,
      },
      context.getRuntimeConfig(),
      async (source, assertSourceCurrent, readEntry) => {
        const deferred = new Map<string, number[]>();
        const hostRead = createSessionFileReadAuthority(options, {
          ...source,
          agentId,
          readEntry: read?.prepared.readRetainedEntry ?? readEntry,
          assertSourceCurrent: read?.assertCurrent ?? assertSourceCurrent,
        });
        const authority = readGatewayRequestMutationAuthority(options);
        const assertReaderCurrent = () => {
          authority.assertCurrent();
          read?.assertCurrent();
          hostRead.assertCurrent();
        };
        const assertCurrent = () => {
          assertSourceCurrent();
          assertReaderCurrent();
        };
        let repository: Awaited<ReturnType<typeof loadSessionFiles>>["repository"];
        try {
          assertCurrent();
          if (source.entry?.deviceFolder) {
            return deferred;
          }
          const syntaxSensitive = (path: string) => /[@~]|file:/u.test(path);
          const touchedFiles =
            Boolean(
              source.root &&
              source.fileRoot &&
              resolvePath(source.fileRoot) !== resolvePath(source.root),
            ) || indices.some((index) => syntaxSensitive(params.files[index]!.path));
          const loaded = await loadSessionFiles(
            source,
            context,
            assertSourceCurrent,
            assertReaderCurrent,
            undefined,
            { touchedFiles },
          );
          repository = loaded.repository;
          assertCurrent();
          const statPath = async (path: string): Promise<SessionFileStatAnswer> => {
            if (repository || (source.root && getAgentWorkspaceAccess(source.root))) {
              return { status: "unknown" };
            }
            const prepared = await prepareSessionFileReadPath({
              root: source.root,
              fileRoot: source.fileRoot,
              filePath: path,
              sandboxWorkspace: source.fileWorkspace?.sandboxWorkspace,
              historical: source.fileWorkspace?.historical,
              worktreeId: source.entry?.worktree?.id,
              assertCurrent: assertSourceCurrent,
              assertReadCurrent: assertReaderCurrent,
            });
            if (prepared.path === null) {
              return { status: "missing" };
            }
            const result = await getSessionWorkspaceFile({
              ...loaded,
              readRoot: prepared.readRoot ?? loaded.readRoot,
              path: prepared.path ?? path,
              includeContent: false,
              admitRead: true,
              probeDeadline,
              assertCurrent: () => {
                assertCurrent();
                prepared.assertCurrent?.();
              },
              authorizeHostRead: hostRead.authorizeHostRead,
            });
            if (result.reason === "probe_retry") {
              return { status: "unknown", retryable: true };
            }
            if (result.reason === "probe_unknown") {
              return { status: "unknown" };
            }
            const { file } = result;
            return { status: file && !file.missing ? "file" : "missing" };
          };
          const splitByMessage =
            messageEntryId === undefined && mayResolveHistoricalWorkspace(source.entry);
          const answered = new Map<string, SessionFileStatAnswer>();
          for (const index of indices) {
            const reference: SessionFileStatReference = params.files[index]!;
            if (splitByMessage && reference.messageEntryId) {
              const group = deferred.get(reference.messageEntryId) ?? [];
              group.push(index);
              deferred.set(reference.messageEntryId, group);
              continue;
            }
            if (!answered.has(reference.path)) {
              answered.set(reference.path, await statPath(reference.path));
            }
          }
          const bareMisses = [...answered]
            .filter(([path, answer]) => answer.status === "missing" && /^[^\\/]+$/u.test(path))
            .map(([path]) => path);
          if (source.fileWorkspace?.historical) {
            for (const name of bareMisses) {
              answered.set(name, { status: "unknown" });
            }
          } else if (loaded.root && bareMisses.length > 0) {
            const names = new Set(bareMisses.filter((name) => normalizeOptionalString(name)));
            const rootDir = loaded.readRoot ?? loaded.root;
            const matches =
              names.size > 0 && !getAgentWorkspaceAccess(rootDir)
                ? await searchWorkspaceFileNames({
                    rootDir,
                    names,
                    budget: searchBudget,
                    assertCurrent,
                  })
                : undefined;
            for (const name of names) {
              if (!matches) {
                answered.set(name, { status: "unknown" });
                continue;
              }
              const match = matches.get(name);
              if (!match) {
                continue;
              }
              if (!touchedFiles && syntaxSensitive(match)) {
                answered.set(name, { status: "unknown" });
                continue;
              }
              const result = await getSessionWorkspaceFile({
                ...loaded,
                path: resolvePath(loaded.root, match),
                includeContent: false,
                admitRead: true,
                probeDeadline,
                assertCurrent,
                authorizeHostRead: hostRead.authorizeHostRead,
              });
              if (result.reason === "probe_retry") {
                answered.set(name, { status: "unknown", retryable: true });
                continue;
              }
              if (result.reason === "probe_unknown") {
                answered.set(name, { status: "unknown" });
                continue;
              }
              const { file } = result;
              if (file && !file.missing) {
                answered.set(name, { status: "file" });
              }
            }
          }
          assertCurrent();
          if (hostRead.hasHostRead()) {
            await hostRead.withCurrent(assertSourceCurrent);
          }
          for (const index of indices) {
            const reference = params.files[index]!;
            if (!splitByMessage || !reference.messageEntryId) {
              answers[index] = answered.get(reference.path) ?? { status: "unknown" };
            }
          }
          return deferred;
        } finally {
          repository?.[Symbol.dispose]();
          hostRead.release();
        }
      },
    );

  try {
    const deferred = await statWorkspace(
      undefined,
      params.files.map((_, index) => index),
    );
    if (!deferred) {
      return;
    }
    for (const [messageEntryId, indices] of deferred) {
      await statWorkspace(messageEntryId, indices).catch((error: unknown) => {
        if (!(error instanceof SessionMutationAuthorizationChangedError)) {
          throw error;
        }
      });
    }
    respond(true, {
      sessionKey: params.sessionKey,
      files: params.files.map(({ path }, index) => {
        const answer = answers[index]!;
        return answer.retryable && supportsRetry
          ? { path, status: answer.status, retryable: true }
          : { path, status: answer.status };
      }),
    });
  } catch (error) {
    if (!(error instanceof SessionMutationAuthorizationChangedError)) {
      throw error;
    }
    respond(false, undefined, error.error);
  } finally {
    read?.release();
  }
}
