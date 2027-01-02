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

/**
 * Opt-in canonical source-admission contract for restricted Codex copies.
 * Bridges expose it only when they can resolve the source policy paths and
 * enforce the resulting `expectedPolicyPath` on later source reads/listings.
 */
export type CopySourceAdmission = {
  /** After source authorization, settle initial mirror publication and return
   * pinned guest membership, or undefined for a direct host mount. Reauthorize before consuming a published view. */
  readPublishedDirectory?(params: {
    filePath: string;
    signal?: AbortSignal;
  }): Promise<AdmittedDirectoryEntry[] | undefined>;
  /**
   * Resolve the non-empty ordered logical policy paths that identify the copy
   * source. The first entry is the primary required policy path: the caller
   * requires a positive read grant for it and passes it to the bridge as
   * `expectedPolicyPath`. Remaining entries are verified alternate source
   * policy paths; the caller checks only that no explicit read deny matches
   * them. Implementers must put the positively granted source identity first
   * and include every applicable alternate path so valid copies are not
   * denied. Paths use the same container policy namespace as the caller, and
   * the bridge's `statCopySource` hook must classify the same source view as
   * this admission, `expectedPolicyPath` reads, and admitted listings.
   */
  resolvePolicyPaths(params: {
    /** Caller will traverse admitted directories and authorize every child separately. */
    recursive?: boolean;
    /** Unique to a single copy operation, shared by its recursive descendants. */
    copyScope?: object;
    filePath: string;
    cwd?: string;
    signal?: AbortSignal;
  }): Promise<[string, ...string[]]>;
  /**
   * Enumerate a restricted recursive-copy directory from the admitted source
   * view. Implementations must fail if the directory or source changed after
   * authorization, reject entry names that cannot be represented losslessly in
   * UTF-8, and keep this view aligned with `expectedPolicyPath` reads.
   */
  readDirectory(params: {
    /** Restrict validation to these published names; membership never grants read access. */
    publishedNames?: ReadonlySet<string>;
    filePath: string;
    cwd?: string;
    expectedPolicyPath: string;
    expectedPolicyPaths?: readonly string[];
    signal?: AbortSignal;
  }): Promise<AdmittedDirectoryEntry[]>;
};

export type SandboxFsBridge = {
  readonly pathMappings?: readonly { readonly hostRoot: string; readonly containerRoot: string }[];
  resolvePath(params: { filePath: string; cwd?: string }): SandboxResolvedPath;
  /** Ordinary listings only. Primary policy path first, then alternate deny checks.
   * Call readEntries only after authorization, once per request. The bridge must
   * verify the guest directory before enumeration and filter protected names. */
  prepareDirectoryListing?(params: { filePath: string; signal?: AbortSignal }): Promise<{
    policyPaths: readonly [string, ...string[]];
    readEntries: () => Promise<AdmittedDirectoryEntry[]>;
  }>;
  resolveReadPolicyPath?(params: {
    filePath: string;
    cwd?: string;
    signal?: AbortSignal;
  }): string | Promise<string>;
  /**
   * Opt-in contract for canonical copy source admission. Implementers supply a
   * non-empty policy path list and must honor `expectedPolicyPath` in streaming
   * `copyFile`, buffered `readFile`, and admitted `readDirectory` reads for
   * restricted recursive copies. This capability is required for a bridge to
   * provide the canonical copy-source guarantee; bridges that omit it retain
   * legacy behavior, and callers must not assume enforcement unless the bridge
   * opts in. The hook is additive so existing bridge implementations remain
   * source-compatible.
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
    expectedPolicyPaths?: readonly string[];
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
