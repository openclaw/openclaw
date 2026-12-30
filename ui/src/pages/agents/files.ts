import { ErrorCodes, isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type {
  AgentsFilesGetResult,
  AgentsFilesListResult,
  AgentsFilesSetResult,
} from "../../api/types.ts";
import type { AgentCapability } from "../../lib/agents/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { showToast } from "../../lib/toast.ts";
import { detectLineSeparator } from "../chat/components/file-line-separator.ts";

type AgentFileVersion = { hash: string } | { missing: true };
type AgentFileDraftSource = { content: string; separator?: string };
type AgentFileWriteRevision = { submitted?: string; settled?: Promise<AgentFileOutcome> };

export type AgentFileOutcome =
  | { result: boolean; error?: never }
  | { error: string; result?: never };

type AgentFileEditor = {
  workspace?: string;
  baseWorkspace?: string;
  baseStale?: boolean;
  content?: string;
  draft?: string;
  draftSource?: AgentFileDraftSource;
  afterWrite?: Promise<AgentFileOutcome>;
  baseVersion?: AgentFileVersion;
  version?: AgentFileVersion;
};

export type AgentFilesState = {
  client: GatewayBrowserClient | null;
  connected: boolean;
  requestGeneration: number;
  agents: Pick<AgentCapability, "recordFile" | "files" | "ensureFiles" | "refreshFiles">;
  agentFileActive: string | null;
  agentFilesLoading: boolean;
  agentFileRead: Promise<AgentFileOutcome> | null;
  agentFileRestoring: string | null;
  agentFileOutcome: Promise<AgentFileOutcome> | null;
  agentFileEditors: Record<string, AgentFileEditor>;
  agentFileConflict: string | null;
  agentFileSaving: boolean;
  agentFileWriteRevisions: Map<string, AgentFileWriteRevision>;
};

export type AgentFilesViewState = Pick<
  AgentFilesState,
  | "agentFileActive"
  | "agentFilesLoading"
  | "agentFileRead"
  | "agentFileRestoring"
  | "agentFileOutcome"
  | "agentFileEditors"
  | "agentFileSaving"
  | "agentFileConflict"
> & {
  agentFilesList: AgentsFilesListResult | null;
};

export function hasAgentFileContent(
  state: Pick<AgentFilesState, "agentFileEditors">,
  name: string,
): boolean {
  const file = state.agentFileEditors[name];
  return Boolean(file && (Object.hasOwn(file, "content") || Object.hasOwn(file, "draft")));
}

function matchesTextareaInput(baseline: string, input: string): boolean {
  if (baseline === input) {
    return true;
  }
  if (input.length > baseline.length || !baseline.includes("\r")) {
    return false;
  }
  let baselineOffset = 0;
  let inputOffset = 0;
  while (inputOffset < input.length) {
    const char = baseline[baselineOffset++];
    if (char === "\r" && baseline[baselineOffset] === "\n") {
      baselineOffset++;
    }
    if (input[inputOffset++] !== (char === "\r" ? "\n" : char)) {
      return false;
    }
  }
  return baselineOffset === baseline.length;
}

function matchesAgentFileBase(
  file: AgentFileEditor,
  input: string | undefined,
  content = file.content,
  workspace = file.baseWorkspace,
): boolean {
  return (
    workspace !== undefined &&
    workspace === file.workspace &&
    content !== undefined &&
    (file.draft === content || (input !== undefined && matchesTextareaInput(content, input)))
  );
}

function agentFileDraftSource(content: string, pendingSeparator?: string): AgentFileDraftSource {
  return {
    content,
    separator:
      pendingSeparator && !/[\r\n]/.test(content) ? pendingSeparator : detectLineSeparator(content),
  };
}

function agentFileDraftFromInput(input: string, source: AgentFileDraftSource | undefined): string {
  const baseline = source?.content;
  if (baseline !== undefined && matchesTextareaInput(baseline, input)) {
    return baseline;
  }
  return source?.separator ? input.replaceAll("\n", source.separator) : input;
}

export function isAgentFileDirty(file: AgentFileEditor | undefined): boolean {
  return Boolean(
    file &&
    Object.hasOwn(file, "draft") &&
    (file.draft !== file.content || file.workspace !== file.baseWorkspace),
  );
}

function differsFromPendingWrite(
  file: AgentFileEditor,
  revision: AgentFileWriteRevision | undefined,
): boolean {
  return (
    file.draft !== undefined &&
    revision?.submitted !== undefined &&
    file.draft !== revision.submitted
  );
}

function retainAgentFileEditor(file: AgentFileEditor, revision?: AgentFileWriteRevision) {
  const { draft, draftSource, version, workspace } = file;
  return {
    draft,
    draftSource,
    version,
    workspace,
    afterWrite: revision?.settled ?? file.afterWrite,
  };
}

export type RetainedAgentFileDrafts = {
  editors: Record<string, ReturnType<typeof retainAgentFileEditor>>;
  active: string | null;
  conflict: string | null;
};

export function retainAgentFileDrafts(state: AgentFilesState): RetainedAgentFileDrafts | null {
  const entries = Object.entries(state.agentFileEditors).filter(
    ([name, file]) =>
      isAgentFileDirty(file) ||
      differsFromPendingWrite(file, state.agentFileWriteRevisions.get(name)) ||
      state.agentFileConflict === name,
  );
  if (entries.length === 0) {
    return null;
  }
  return {
    editors: Object.fromEntries(
      entries.map(([name, file]) => [
        name,
        retainAgentFileEditor(file, state.agentFileWriteRevisions.get(name)),
      ]),
    ),
    active: state.agentFileActive,
    conflict: state.agentFileConflict,
  };
}

async function requestAgentFile(
  state: AgentFilesState,
  agentId: string,
  name: string,
  operation:
    | {
        kind: "read";
        force?: boolean;
        resolution?: "draft" | "hash";
        onConflictResolved?: () => void;
      }
    | { kind: "write"; content: string; canToastStartTimeout?: () => boolean },
): Promise<boolean> {
  const saving = operation.kind === "write";
  const busy = saving ? "agentFileSaving" : "agentFilesLoading";
  const client = state.client;
  const agents = state.agents;
  if (
    !client ||
    !state.connected ||
    state[busy] ||
    state.agentFileRestoring === name ||
    (saving && !hasAgentFileContent(state, name))
  ) {
    return false;
  }
  if (
    operation.kind === "read" &&
    !operation.force &&
    Object.hasOwn(state.agentFileEditors[name] ?? {}, "content")
  ) {
    return true;
  }
  const generation = state.requestGeneration;
  const isConnected = () =>
    state.client === client &&
    state.agents === agents &&
    state.connected &&
    state.requestGeneration === generation;
  const afterWrite = state.agentFileEditors[name]?.afterWrite;
  const completion = Promise.withResolvers<AgentFileOutcome>();
  if (saving) {
    state.agentFileWriteRevisions.set(name, {
      submitted: operation.content,
      settled: completion.promise,
    });
  }
  const revision = state.agentFileWriteRevisions.get(name);
  const editor = state.agentFileEditors[name];
  const { version, workspace } = editor ?? {};
  const resolution = operation.kind === "read" ? operation.resolution : undefined;
  const ownsRead = () => state.agentFileRead === completion.promise;
  const isCurrent = () =>
    isConnected() &&
    (saving || (ownsRead() && state.agentFileWriteRevisions.get(name) === revision));
  state.agentFileOutcome = completion.promise;
  if (saving) {
    state.agentFileSaving = true;
  } else {
    state.agentFileRestoring = afterWrite ? name : null;
    state.agentFileRead = completion.promise;
  }
  try {
    if (afterWrite) {
      await afterWrite;
      if (
        !isCurrent() ||
        state.agentFileEditors[name]?.afterWrite !== afterWrite ||
        (!saving && state.agentFileActive !== name)
      ) {
        return false;
      }
    }
    if (!saving) {
      state.agentFilesLoading = true;
    }
    const res = await client.request<AgentsFilesGetResult | AgentsFilesSetResult | null>(
      saving ? "agents.files.set" : "agents.files.get",
      {
        agentId,
        name,
        ...(operation.kind === "write"
          ? {
              content: operation.content,
              ...(workspace ? { expectedWorkspace: workspace } : {}),
              ...(version &&
                ("hash" in version ? { expectedHash: version.hash } : { expectedMissing: true })),
            }
          : {}),
      },
    );
    if (
      res?.file &&
      isCurrent() &&
      (resolution !== "draft" || state.agentFileEditors[name] === editor)
    ) {
      const content = operation.kind === "write" ? operation.content : (res.file.content ?? "");
      const file = state.agentFileEditors[name] ?? {};
      const nextVersion: AgentFileVersion | undefined = res.file.missing
        ? { missing: true }
        : res.file.hash
          ? { hash: res.file.hash }
          : undefined;
      const rebasesDraft =
        resolution === "draft" ||
        !Object.hasOwn(file, "draft") ||
        (saving
          ? file.workspace === res.workspace && file.draft === content
          : !differsFromPendingWrite(file, revision) &&
            (!isAgentFileDirty(file) ||
              matchesAgentFileBase(
                file,
                file.draft?.replace(/\r\n?/g, "\n"),
                content,
                res.workspace,
              )));
      const rebasesVersion = saving || resolution !== undefined || rebasesDraft;
      const draftSource =
        rebasesDraft || saving
          ? agentFileDraftSource(content, rebasesDraft ? undefined : file.draftSource?.separator)
          : file.draftSource;
      let draft = rebasesDraft ? content : file.draft;
      if (saving && !rebasesDraft && draft !== undefined) {
        draft = agentFileDraftFromInput(draft.replace(/\r\n?/g, "\n"), draftSource);
      }
      state.agentFileEditors = {
        ...state.agentFileEditors,
        [name]: {
          content,
          baseWorkspace: res.workspace,
          workspace: rebasesVersion ? res.workspace : file.workspace,
          draft,
          draftSource,
          baseVersion: nextVersion,
          version: rebasesVersion ? nextVersion : file.version,
        },
      };
      if (rebasesVersion && state.agentFileConflict === name) {
        state.agentFileConflict = null;
        if (operation.kind === "read") {
          operation.onConflictResolved?.();
        }
      }
      state.agentFileOutcome = completion.promise;
      agents.recordFile(res);
      completion.resolve({ result: true });
      return true;
    }
  } catch (err) {
    if (isCurrent()) {
      state.agentFileOutcome = completion.promise;
      const message = formatUiError(err);
      if (
        operation.kind === "write" &&
        isGatewayProtocolResponseError(err) &&
        err.gatewayCode === ErrorCodes.UNAVAILABLE &&
        err.retryable &&
        isRecord(err.details) &&
        err.details.reason === "request-start-timeout" &&
        operation.canToastStartTimeout?.()
      ) {
        showToast({ severity: "error", message });
        return false;
      }
      completion.resolve({ error: message });
      if (
        err instanceof GatewayRequestError &&
        isRecord(err.details) &&
        err.details.type === "agent_file_conflict"
      ) {
        const file = state.agentFileEditors[name];
        state.agentFileEditors = {
          ...state.agentFileEditors,
          [name]: { ...file, baseStale: true },
        };
        state.agentFileConflict = name;
      }
    }
    return false;
  } finally {
    completion.resolve({ result: false });
    if (isConnected() && (saving || ownsRead())) {
      if (saving) {
        state.agentFileWriteRevisions.set(name, {});
      } else {
        state.agentFileRestoring = null;
      }
      state[busy] = false;
    }
  }
  return false;
}

function loadAgentFileContent(
  state: AgentFilesState,
  agentId: string,
  name: string,
  opts?: { force?: boolean },
): Promise<boolean> {
  return requestAgentFile(state, agentId, name, { kind: "read", force: opts?.force });
}

function resetAgentFile(state: AgentFilesState, name: string): void {
  const file = state.agentFileEditors[name];
  if (!file || !Object.hasOwn(file, "content")) {
    return;
  }
  state.agentFileEditors = {
    ...state.agentFileEditors,
    [name]: {
      ...file,
      draft: file.content ?? "",
      draftSource: agentFileDraftSource(file.content ?? ""),
      version: file.baseVersion,
      workspace: file.baseWorkspace,
    },
  };
  if (state.agentFileConflict === name) {
    state.agentFileConflict = null;
    state.agentFileOutcome = null;
  }
}

async function overwriteAgentFile(
  state: AgentFilesState,
  agentId: string,
  name: string,
  content: string,
  onConflictResolved?: () => void,
): Promise<boolean> {
  const client = state.client;
  const agents = state.agents;
  const generation = state.requestGeneration;
  const rebased = await requestAgentFile(state, agentId, name, {
    kind: "read",
    force: true,
    resolution: "hash",
    onConflictResolved,
  });
  if (
    !rebased ||
    !state.connected ||
    state.client !== client ||
    state.agents !== agents ||
    state.requestGeneration !== generation
  ) {
    return false;
  }
  return await requestAgentFile(state, agentId, name, { kind: "write", content });
}

export function createAgentFilePanel(
  state: AgentFilesState &
    AgentFilesViewState & {
      agentsSelectedId: string | null;
      agentsPanel: string;
    },
  options: {
    canWrite: () => boolean;
    isCurrent: (client: GatewayBrowserClient, generation: number, agentId: string) => boolean;
  },
) {
  function selectFile(name: string | null) {
    if (state.agentFileActive !== name) {
      if (state.agentFileOutcome === state.agentFileRead) {
        state.agentFileOutcome = null;
      }
      if (state.agentFileRestoring !== null) {
        state.agentFileRestoring = null;
        state.agentFileRead = null;
        state.agentFilesLoading = false;
      }
      state.agentFileActive = name;
    }
  }

  async function selectDefault(agentId: string, force = false) {
    const files = state.agentFilesList?.files ?? [];
    if (!state.agentFileActive || !files.some((file) => file.name === state.agentFileActive)) {
      selectFile(files.find((file) => file.name === "AGENTS.md")?.name ?? null);
    }
    if (state.agentFileActive && !state.agents.files(agentId).loading) {
      await loadAgentFileContent(state, agentId, state.agentFileActive, { force });
    }
  }

  function sync(agents = state.agents) {
    const agentId = state.agentsSelectedId;
    if (!agentId || state.agentsPanel !== "files") {
      return;
    }
    const status = agents.files(agentId);
    if (status.list) {
      state.agentFilesList = status.list;
      void selectDefault(agentId);
    }
  }

  async function load(agentId: string, force = false) {
    const { client, agents } = state;
    const cached = agents.files(agentId);
    if (
      !client ||
      !state.connected ||
      state.agentFilesLoading ||
      state.agentFileRestoring !== null ||
      cached.loading
    ) {
      return;
    }
    if (cached.list && !force) {
      sync(agents);
      return;
    }
    if (cached.read && !force) {
      return;
    }
    const generation = state.requestGeneration;
    state.agentFileOutcome = null;
    const list = force ? await agents.refreshFiles(agentId) : await agents.ensureFiles(agentId);
    if (state.agents !== agents || !options.isCurrent(client, generation, agentId)) {
      return;
    }
    state.agentFilesList = list ?? agents.files(agentId).list;
    if (list) {
      if (force) {
        const retained = Object.entries(state.agentFileEditors).filter(
          ([name, file]) =>
            name === state.agentFileActive ||
            name === state.agentFileConflict ||
            state.agentFileWriteRevisions.get(name)?.submitted !== undefined ||
            isAgentFileDirty(file),
        );
        state.agentFileEditors = Object.fromEntries(retained);
      }
      await selectDefault(agentId, force);
    }
  }

  function invalidate() {
    for (const [name, revision] of state.agentFileWriteRevisions) {
      const file = state.agentFileEditors[name];
      if (file && differsFromPendingWrite(file, revision)) {
        state.agentFileEditors = {
          ...state.agentFileEditors,
          [name]: retainAgentFileEditor(file, revision),
        };
      }
    }
    state.agentFileWriteRevisions.clear();
    state.agentFilesLoading = false;
    state.agentFileRead = null;
    state.agentFileRestoring = null;
    state.agentFileOutcome = null;
    state.agentFileSaving = false;
  }

  return {
    sync,
    load,
    invalidate,
    reset() {
      invalidate();
      state.agentFilesList = null;
      state.agentFileActive = null;
      state.agentFileEditors = {};
      state.agentFileConflict = null;
    },
    forAgent(selectedAgentId: string | null) {
      function save(name: string, overwrite?: { onConflictResolved?: () => void }) {
        if (!selectedAgentId || selectedAgentId !== state.agentsSelectedId || !options.canWrite()) {
          return undefined;
        }
        const content =
          state.agentFileEditors[name]?.draft ?? state.agentFileEditors[name]?.content ?? "";
        if (overwrite) {
          return overwriteAgentFile(
            state,
            selectedAgentId,
            name,
            content,
            overwrite.onConflictResolved,
          );
        }
        return requestAgentFile(state, selectedAgentId, name, {
          kind: "write",
          content,
          canToastStartTimeout:
            state.agentFileConflict === name
              ? undefined
              : () =>
                  state.agentsPanel === "files" &&
                  state.agentFileActive === name &&
                  state.agentFileConflict !== name &&
                  isAgentFileDirty(state.agentFileEditors[name]),
        });
      }
      const inventory = state.agents.files(selectedAgentId);
      return {
        listRead: inventory.read,
        listLoading: inventory.loading,
        onLoadFiles: (agentId: string) => void load(agentId, true),
        onSelectFile(this: void, name: string) {
          selectFile(name);
          return selectedAgentId ? loadAgentFileContent(state, selectedAgentId, name) : undefined;
        },
        onFileDraftChange(name: string, content: string) {
          if (selectedAgentId !== state.agentsSelectedId) {
            return;
          }
          const file = state.agentFileEditors[name];
          const next = { ...file, draft: agentFileDraftFromInput(content, file?.draftSource) };
          const input = next.draftSource?.content === next.content ? undefined : content;
          if (
            !next.baseStale &&
            !differsFromPendingWrite(next, state.agentFileWriteRevisions.get(name)) &&
            matchesAgentFileBase(next, input)
          ) {
            resetAgentFile(state, name);
            return;
          }
          state.agentFileEditors = {
            ...state.agentFileEditors,
            [name]: next,
          };
        },
        onFileReset(name: string) {
          if (selectedAgentId === state.agentsSelectedId) {
            resetAgentFile(state, name);
          }
        },
        onFileSave: (name: string) => save(name),
        onFileReload: (name: string, onConflictResolved?: () => void) =>
          selectedAgentId
            ? requestAgentFile(state, selectedAgentId, name, {
                kind: "read",
                force: true,
                resolution: "draft",
                onConflictResolved,
              })
            : undefined,
        onFileOverwrite: (name: string, onConflictResolved?: () => void) =>
          save(name, { onConflictResolved }),
      };
    },
  };
}
