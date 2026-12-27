import type { DirectoryEntry } from "../../infra/directory-entries.js";

export type ReadOnlyWorkspaceSkillMount = {
  hostPath: string;
  containerPath: string;
};

export type SandboxFsMount = {
  hostRoot: string;
  canonicalHostRoot?: string;
  containerRoot: string;
  writable: boolean;
  source: "workspace" | "agent" | "bind" | "protectedSkill";
};

export type SandboxFsPreparation = {
  mounts: SandboxFsMount[];
  readOnlyWorkspaceSkillMounts: ReadOnlyWorkspaceSkillMount[];
  protectedSkills: Array<{ name: string; sourceFile: string; containerRoot: string }>;
};

export type SandboxResolvedPath = {
  hostPath?: string;
  relativePath: string;
  containerPath: string;
};

export type SandboxFsStat = {
  type: "file" | "directory" | "other";
  size: number;
  mtimeMs: number;
};

export type AdmittedDirectoryEntry = {
  name: string;
  isDirectory: boolean;
  isFile: boolean;
};

export type CopySourceAdmission = {
  resolvePolicyPaths(params: {
    filePath: string;
    cwd?: string;
    signal?: AbortSignal;
  }): Promise<[string, ...string[]]>;
  readDirectory(params: {
    filePath: string;
    cwd?: string;
    expectedPolicyPath: string;
    signal?: AbortSignal;
  }): Promise<AdmittedDirectoryEntry[]>;
};

export type SandboxFsBridge = {
  readonly pathMappings?: readonly { readonly hostRoot: string; readonly containerRoot: string }[];
  resolvePath(params: { filePath: string; cwd?: string }): SandboxResolvedPath;
  resolveReadPolicyPath?(params: {
    filePath: string;
    cwd?: string;
    signal?: AbortSignal;
  }): string | Promise<string>;
  /**
   * Opt-in contract for canonical copy source admission. Implementers supply a
   * non-empty policy path list and must honor `expectedPolicyPath` in streaming
   * `copyFile` and buffered `readFile` reads for admitted copies. Bridges that
   * omit this capability retain the legacy behavior, so callers must not assume
   * canonical copy-source enforcement unless the bridge opts in.
   */
  copySourceAdmission?: CopySourceAdmission;
  resolvePinnedMutationTarget?(params: {
    filePath: string;
    cwd?: string;
    action: "write" | "create" | "mkdir" | "remove" | "copy-destination";
    signal?: AbortSignal;
  }): Promise<{ policyPath: string; pinnedPath: string }>;
  readDirectory?(params: {
    filePath: string;
    cwd?: string;
    signal?: AbortSignal;
  }): Promise<DirectoryEntry[]>;
  readFile(params: {
    filePath: string;
    cwd?: string;
    signal?: AbortSignal;
    maxBytes?: number;
    expectedPolicyPath?: string;
  }): Promise<Buffer>;
  readFileWithSource?(params: Parameters<SandboxFsBridge["readFile"]>[0]): Promise<{
    data: Buffer;
    canonicalPath: string;
    workspaceRelativePath?: string;
  }>;
  copyFile?(params: {
    sourcePath: string;
    destinationPath: string;
    cwd?: string;
    expectedPolicyPath?: string;
    mkdir?: boolean;
    pinnedPath?: string;
    signal?: AbortSignal;
  }): Promise<void>;
  writeFile(params: {
    filePath: string;
    cwd?: string;
    data: Buffer | string;
    encoding?: BufferEncoding;
    mkdir?: boolean;
    pinnedPath?: string;
    signal?: AbortSignal;
  }): Promise<void>;
  createFileExclusive?(
    params: Parameters<SandboxFsBridge["writeFile"]>[0],
  ): Promise<"created" | "exists">;
  mkdirp(params: {
    filePath: string;
    cwd?: string;
    pinnedPath?: string;
    signal?: AbortSignal;
  }): Promise<void>;
  remove(params: {
    filePath: string;
    cwd?: string;
    recursive?: boolean;
    force?: boolean;
    pinnedPath?: string;
    signal?: AbortSignal;
  }): Promise<void>;
  rename(params: { from: string; to: string; cwd?: string; signal?: AbortSignal }): Promise<void>;
  stat(params: {
    filePath: string;
    cwd?: string;
    expectedPolicyPath?: string;
    signal?: AbortSignal;
  }): Promise<SandboxFsStat | null>;
  statCopySource?(params: Parameters<SandboxFsBridge["stat"]>[0]): Promise<SandboxFsStat | null>;
};
