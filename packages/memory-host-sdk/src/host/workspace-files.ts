import type {
  buildFileEntry,
  buildMultimodalChunkForIndexing,
  listMemoryFiles,
} from "./internal.js";
import type { ResolvedMemorySearchConfig } from "./openclaw-runtime-agent.js";
import type { OpenClawConfig } from "./openclaw-runtime-config.js";
import type { readMemoryFile } from "./read-file.js";

type WorkspaceFileMode = NonNullable<
  NonNullable<OpenClawConfig["agents"]>["defaults"]
>["workspaceFileMode"];

type MemoryFileMetadata = {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  size: number;
  mtimeMs: number;
  mode: number;
};

type MemoryFileCommit = {
  filePath: string;
  workspaceFileMode?: WorkspaceFileMode;
  tempPrefix: string;
  expectedHash?: string;
  allowInPlaceFallback?: boolean;
  conflictMessage?: string;
} & ({ content: string; expectedContent?: string } | { content: null; expectedContent: string });

export type MemoryWorkspaceMaintenance = {
  readFile: (filePath: string) => Promise<Buffer>;
  stat: (filePath: string, followSymlinks: boolean) => Promise<MemoryFileMetadata>;
  listDirectory: (
    directory: string,
  ) => Promise<
    Array<Pick<MemoryFileMetadata, "isFile" | "isDirectory" | "isSymbolicLink"> & { name: string }>
  >;
  mkdir: (directory: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  resolveWritePath: (filePath: string) => Promise<string>;
  commitContent: (params: MemoryFileCommit) => Promise<void>;
  resolveDreamsPath: () => Promise<string>;
  readDreams: (filePath: string) => Promise<string>;
  writeDreams: (
    filePath: string,
    content: string,
    assertCurrent?: () => void,
    workspaceFileMode?: WorkspaceFileMode,
  ) => Promise<void>;
  replaceReport: (
    filePath: string,
    content: string,
    workspaceFileMode?: WorkspaceFileMode,
  ) => Promise<void>;
  appendCorpus: (filePath: string, content: string, assertCurrent?: () => void) => Promise<number>;
};

export type MemoryWorkspaceWatchRequest = {
  agentId: string;
  settings: Pick<ResolvedMemorySearchConfig, "extraPaths" | "multimodal"> & {
    excludePaths?: readonly string[];
    sync: Pick<ResolvedMemorySearchConfig["sync"], "watchDebounceMs">;
  };
};

export type MemoryWorkspaceFiles = {
  maintenance?: MemoryWorkspaceMaintenance;
  listFiles: typeof listMemoryFiles;
  inspectFile: typeof buildFileEntry;
  readFile: typeof readMemoryFile;
  readForIndexing: (filePath: string) => Promise<{
    content: string;
    canonicalRelativePath?: string;
  }>;
  buildMultimodalChunk: (entry: Parameters<typeof buildMultimodalChunkForIndexing>[0]) => Promise<
    | (NonNullable<Awaited<ReturnType<typeof buildMultimodalChunkForIndexing>>> & {
        canonicalRelativePath?: string;
      })
    | null
  >;
  watch: (
    request: MemoryWorkspaceWatchRequest,
    onChange: (event: "change" | "unavailable") => void,
    signal: AbortSignal,
  ) => Promise<void>;
  assertCurrent: () => void;
};
