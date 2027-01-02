import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { PATH_ALIAS_POLICIES, type PathAliasPolicy } from "@openclaw/fs-safe/advanced";
import { Type } from "typebox";
import { createAbortError } from "../infra/abort-signal.js";
import { lstatIfExists } from "../infra/path-existence.js";
import {
  type ApplyPatchContainmentSource,
  withApplyPatchContainmentHint,
} from "./apply-patch-containment-hint.js";
import {
  type ApplyPatchFileOptions,
  createPatchTarget,
  patchTargetExistsError,
  type PatchFileOps,
  resolvePatchFileOps,
  type SandboxApplyPatchConfig,
} from "./apply-patch-file-ops.js";
import { type Hunk, parsePatchText } from "./apply-patch-parse.js";
import { resolveApplyPatchInputPath, toDisplayPath } from "./apply-patch-paths.js";
import { applyUpdateHunk } from "./apply-patch-update.js";
import { normalizeNewFileLineEndings } from "./line-endings.js";
import {
  preserveAtPrefixedRelativePath,
  resolvePathFromInput,
  resolveSandboxPathMapping,
} from "./path-policy.js";
import type { AgentTool } from "./runtime/index.js";
import { assertSandboxPath, markHostRootEscape } from "./sandbox-paths.js";
import {
  hasSandboxRemovalCheck,
  resolveSandboxFileMutationQueueKey,
  SANDBOX_REMOVE_TARGET_EXISTS,
} from "./sandbox/file-mutation-identity.js";
import {
  resolveFileMutationQueueKey,
  withFileMutationQueueKeysResolution,
} from "./sessions/tools/file-mutation-queue.js";
import { fileWriteObserver } from "./sessions/tools/file-write-verification.js";
import { ToolInputError } from "./tool-input-error.js";
import { assertNoGitPathSegment, resolveHostRootAsync } from "./workspace-write-scope.js";

export type ApplyPatchSummary = {
  added: string[];
  modified: string[];
  deleted: string[];
};

type ApplyPatchResult = {
  summary: ApplyPatchSummary;
  text: string;
};

type ApplyPatchToolDetails = {
  summary: ApplyPatchSummary;
};

function normalizeUpdateComparison(content: string): string {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.length === 0 || normalized.endsWith("\n")) {
    return normalized;
  }
  return `${normalized}\n`;
}

type ApplyPatchOptions = ApplyPatchFileOptions & {
  patchInputPaths?: ReadonlyMap<string, string>;
};

const applyPatchSchema = Type.Object({
  input: Type.String({
    description: "Patch content using the *** Begin Patch/End Patch format.",
  }),
});

const ApplyPatchToolOutputSchema = Type.Object(
  {
    summary: Type.Object(
      {
        added: Type.Array(Type.String()),
        modified: Type.Array(Type.String()),
        deleted: Type.Array(Type.String()),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export function createApplyPatchTool(
  options: {
    cwd?: string;
    root?: string;
    sandbox?: SandboxApplyPatchConfig;
    workspaceOnly?: boolean;
    strictWorkspaceRoot?: boolean;
    containmentSource?: ApplyPatchContainmentSource;
    abortSignal?: AbortSignal;
    prepareHostFileMutation?: ApplyPatchFileOptions["prepareHostFileMutation"];
  } = {},
): AgentTool<typeof applyPatchSchema, ApplyPatchToolDetails> {
  const cwd = options.cwd ?? process.cwd();
  const root = options.root ?? cwd;
  const sandbox = options.sandbox;
  const workspaceOnly = options.workspaceOnly ?? Boolean(sandbox);

  return {
    name: "apply_patch",
    label: "apply_patch",
    description: "Patch one/many files. Input requires *** Begin Patch and *** End Patch.",
    parameters: applyPatchSchema,
    outputSchema: ApplyPatchToolOutputSchema,
    execute: async (_toolCallId, args, signal) => {
      const executionSignal = options.abortSignal
        ? AbortSignal.any(signal ? [signal, options.abortSignal] : [options.abortSignal])
        : signal;
      const params = args as { input?: string };
      const input = typeof params.input === "string" ? params.input : "";
      if (!input.trim()) {
        throw new ToolInputError("Provide a patch input.");
      }
      if (executionSignal?.aborted) {
        throw createAbortError("Aborted");
      }

      let result: Awaited<ReturnType<typeof applyPatch>>;
      try {
        result = await applyPatch(input, {
          cwd,
          root,
          sandbox,
          workspaceOnly,
          strictWorkspaceRoot: options.strictWorkspaceRoot,
          prepareHostFileMutation: options.prepareHostFileMutation,
          signal: executionSignal,
        });
      } catch (error) {
        throw withApplyPatchContainmentHint(
          error,
          workspaceOnly ? options.containmentSource : undefined,
          !sandbox,
        );
      }

      return {
        content: [{ type: "text", text: result.text }],
        details: { summary: result.summary },
      };
    },
  };
}

async function applyPatch(input: string, options: ApplyPatchOptions): Promise<ApplyPatchResult> {
  const parsedHunks = parsePatchText(input);
  if (parsedHunks.length === 0) {
    throw new ToolInputError("No files were modified.");
  }

  const patchOptions = {
    ...options,
    patchInputPaths: await resolvePatchInputPaths(parsedHunks, options),
  };
  const resolution = resolvePatchHunks(parsedHunks, patchOptions);
  return await withFileMutationQueueKeysResolution(
    resolution.then((hunks) => hunks.flatMap(({ keys }) => keys)),
    async () => {
      const hunks = await resolution;
      const fileOps = await resolvePatchFileOps(patchOptions);
      await preflightPatchHunks(hunks, fileOps, patchOptions);
      return await commitPatchHunks(hunks, fileOps, patchOptions);
    },
    options.signal,
  );
}

type PatchTarget = Awaited<ReturnType<typeof resolvePatchPath>>;
type ResolvedHunk = {
  hunk: Hunk;
  target: PatchTarget;
  moveTarget?: PatchTarget;
  stage: string;
  moveStage?: string;
  keys: string[];
  removesContents: boolean;
  readmit?: true;
  unread?: true;
  contentStage?: string;
};

type OrderedTarget = Pick<ResolvedHunk, "target" | "stage" | "keys" | "readmit" | "unread"> & {
  removed?: UnlinkedPath;
};

type UnlinkedPath = {
  path: string;
  key: string;
  stage: string;
  link: boolean;
  inode?: string;
  entry?: string;
};

async function resolvePatchHunks(
  hunks: Hunk[],
  options: ApplyPatchOptions,
): Promise<ResolvedHunk[]> {
  const resolved: ResolvedHunk[] = [];
  const unlinked: UnlinkedPath[] = [];
  for (const hunk of hunks) {
    throwIfPatchAborted(options.signal);
    if (hunk.kind === "delete") {
      const target = await resolveOrderedPatchPath(
        hunk.path,
        options,
        unlinked,
        PATH_ALIAS_POLICIES.unlinkTarget,
      );
      const removed =
        target.removed && (target.removed.link || target.readmit)
          ? target.removed
          : await resolveUnlinkedPath(hunk.path, target.target, target.stage, options);
      unlinked.push(removed);
      resolved.push({
        hunk,
        target: target.target,
        stage: removed.stage,
        keys: [...target.keys, removed.key],
        removesContents: true,
        ...(target.readmit ? { readmit: true } : {}),
      });
      continue;
    }
    const target = await resolveOrderedPatchPath(hunk.path, options, unlinked);
    const moveTarget =
      hunk.kind === "update" && hunk.movePath
        ? await resolveOrderedPatchPath(hunk.movePath, options, unlinked)
        : undefined;
    let removesContents = true;
    if (moveTarget && moveTarget.stage !== target.stage) {
      const source = await resolveUnlinkedPath(hunk.path, target.target, target.stage, options);
      removesContents = !source.link || target.stage !== target.target.queueKey;
      unlinked.push(source);
      target.keys.push(source.key);
    }
    const inode =
      hunk.kind === "update" && !options.sandbox && options.workspaceOnly === false
        ? hardlinkInode(await fs.stat(target.target.resolved).catch(() => undefined))
        : undefined;
    resolved.push({
      hunk:
        hunk.kind === "add"
          ? {
              ...hunk,
              contents: normalizeNewFileLineEndings(target.target.resolved, hunk.contents),
            }
          : hunk,
      target: target.target,
      stage: target.stage,
      keys: moveTarget ? [...target.keys, ...moveTarget.keys] : target.keys,
      removesContents,
      ...(moveTarget ? { moveTarget: moveTarget.target, moveStage: moveTarget.stage } : {}),
      ...(target.readmit || moveTarget?.readmit ? { readmit: true } : {}),
      ...(target.unread ? { unread: true } : {}),
      ...(inode ? { contentStage: INODE_STAGE + inode } : {}),
    });
  }
  return resolved;
}

const PATH_STAGE = "\0path\0";
const INODE_STAGE = "\0inode\0";

async function resolveUnlinkedPath(
  rawFilePath: string,
  target: PatchTarget,
  stage: string,
  options: ApplyPatchOptions,
): Promise<UnlinkedPath> {
  const key = await resolvePathKey(target, options);
  const stat = options.sandbox ? undefined : await lstatHostPath(target.resolved);
  const link = options.sandbox ? key !== target.queueKey : stat?.isSymbolicLink() === true;
  const lexical = await resolveLexicalPatchPath(rawFilePath, options);
  const inode = hardlinkInode(stat);
  return {
    path: lexical,
    key,
    stage: link ? PATH_STAGE + lexical : stage,
    link,
    ...(inode ? { inode } : {}),
    ...(stat?.isSymbolicLink() && stat.nlink === 1 ? { entry: `${stat.dev}:${stat.ino}` } : {}),
  };
}

async function resolvePathKey(
  target: Pick<PatchTarget, "resolved">,
  options: ApplyPatchOptions,
): Promise<string> {
  const paths = options.sandbox ? path.posix : path;
  const parent = paths.dirname(target.resolved);
  const parentKey = options.sandbox
    ? await resolveSandboxFileMutationQueueKey({
        bridge: options.sandbox.bridge,
        root: options.sandbox.root,
        filePath: parent,
        cwd: options.cwd,
        signal: options.signal,
      })
    : await resolveFileMutationQueueKey(parent);
  return paths.join(parentKey, paths.basename(target.resolved));
}

async function resolvePatchFilePath(rawFilePath: string, options: ApplyPatchOptions) {
  return (
    options.patchInputPaths?.get(rawFilePath) ??
    (options.sandbox
      ? await resolveApplyPatchInputPath(rawFilePath, options)
      : preserveAtPrefixedRelativePath(rawFilePath, options.cwd))
  );
}

async function resolveLexicalPatchPath(
  rawFilePath: string,
  options: ApplyPatchOptions,
): Promise<string> {
  const filePath = await resolvePatchFilePath(rawFilePath, options);
  return options.sandbox
    ? options.sandbox.bridge.resolvePath({ filePath, cwd: options.cwd }).containerPath
    : resolvePathFromInput(filePath, options.cwd);
}

async function resolveOrderedPatchPath(
  rawFilePath: string,
  options: ApplyPatchOptions,
  unlinked: readonly UnlinkedPath[],
  aliasPolicy: PathAliasPolicy = PATH_ALIAS_POLICIES.strict,
): Promise<OrderedTarget> {
  if (unlinked.length === 0) {
    const target = await resolvePatchPath(rawFilePath, options, aliasPolicy);
    return { target, stage: target.queueKey, keys: [target.queueKey] };
  }
  const lexical = await spellLikeRemovedLink(
    await resolveLexicalPatchPath(rawFilePath, options),
    unlinked,
    options,
  );
  let target: PatchTarget;
  try {
    target = await resolvePatchPath(rawFilePath, options, aliasPolicy);
  } catch (error) {
    const removed = findUnlinkedPath(unlinked, { lexical }, options);
    if (removed) {
      if (!options.sandbox && options.workspaceOnly !== false) {
        assertNoGitPathSegment(lexical);
      }
      const queueKey = removed.key;
      return {
        target: { resolved: lexical, display: rawFilePath, queueKey },
        stage: removed.stage,
        keys: [queueKey],
        readmit: true,
        removed,
      };
    }
    const freed = await resolveFreedHardlink(rawFilePath, options, unlinked);
    if (!freed) {
      throw error;
    }
    return {
      target: freed,
      stage: freed.queueKey,
      keys: [freed.queueKey],
      readmit: true,
      unread: true,
    };
  }
  const removed = findUnlinkedPath(
    unlinked,
    {
      lexical,
      key: unlinked.some((entry) => entry.link) ? await resolvePathKey(target, options) : undefined,
    },
    options,
  );
  return removed?.link
    ? { target, stage: removed.stage, keys: [target.queueKey, removed.key], removed }
    : { target, stage: target.queueKey, keys: [target.queueKey] };
}

async function spellLikeRemovedLink(
  lexical: string,
  unlinked: readonly UnlinkedPath[],
  options: ApplyPatchOptions,
): Promise<string> {
  const removedLinks = new Map<string, string>();
  for (const entry of unlinked) {
    if (entry.entry) {
      removedLinks.set(entry.entry, entry.path);
    }
  }
  if (options.sandbox || removedLinks.size === 0) {
    return lexical;
  }
  for (let dir = lexical; ; dir = path.dirname(dir)) {
    const stat = await lstatHostPath(dir);
    const removed = stat?.isSymbolicLink() && removedLinks.get(`${stat.dev}:${stat.ino}`);
    if (removed) {
      return path.join(removed, path.relative(dir, lexical));
    }
    if (path.dirname(dir) === dir) {
      return lexical;
    }
  }
}

async function resolveFreedHardlink(
  rawFilePath: string,
  options: ApplyPatchOptions,
  unlinked: readonly UnlinkedPath[],
): Promise<PatchTarget | undefined> {
  if (options.sandbox || !unlinked.some((entry) => entry.inode)) {
    return undefined;
  }
  const target = await resolvePatchPath(
    rawFilePath,
    options,
    PATH_ALIAS_POLICIES.unlinkTarget,
  ).catch(() => undefined);
  const stat = target && (await lstatHostPath(target.resolved));
  const inode = hardlinkInode(stat);
  const removedNames = unlinked.filter((entry) => inode && entry.inode === inode).length;
  return stat && removedNames > 0 && stat.nlink - removedNames === 1 ? target : undefined;
}

async function lstatHostPath(filePath: string) {
  return await fs.lstat(filePath).catch(() => undefined);
}

function hardlinkInode(stat: Stats | undefined): string | undefined {
  return stat?.isFile() && stat.nlink > 1 ? `${stat.dev}:${stat.ino}` : undefined;
}

function findUnlinkedPath(
  unlinked: readonly UnlinkedPath[],
  entryPath: { lexical: string; key?: string },
  options: ApplyPatchOptions,
): UnlinkedPath | undefined {
  const paths = options.sandbox ? path.posix : path;
  for (const entry of unlinked.toReversed()) {
    const relative = paths.relative(entry.path, entryPath.lexical);
    if (relative === "" || entry.key === entryPath.key) {
      return entry;
    }
    const outside =
      relative === ".." || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative);
    if (!outside) {
      return {
        path: entryPath.lexical,
        key: paths.join(entry.key, relative),
        stage: PATH_STAGE + entryPath.lexical,
        link: true,
      };
    }
  }
  return undefined;
}

const REMOVED = Symbol("removed");

async function preflightPatchHunks(
  hunks: ResolvedHunk[],
  fileOps: PatchFileOps,
  options: ApplyPatchOptions,
): Promise<void> {
  const staged = new Map<string, string | null | typeof REMOVED>();
  async function entryExists(target: PatchTarget, operation: "add" | "move" | "delete") {
    if (options.sandbox) {
      const { bridge, root } = options.sandbox;
      const request = { filePath: target.resolved, cwd: root, signal: options.signal };
      if (operation === "delete" && hasSandboxRemovalCheck(bridge)) {
        return bridge[SANDBOX_REMOVE_TARGET_EXISTS](request);
      }
      const expectedPolicyPath = await bridge.resolveReadPolicyPath?.(request);
      const entry = await bridge.stat({ ...request, expectedPolicyPath });
      return entry !== null;
    }
    const entry = await lstatIfExists(target.resolved);
    if (options.workspaceOnly === false && operation === "delete" && entry?.isDirectory()) {
      throw new Error(`Cannot delete ${target.display}: expected a file, found a directory.`);
    }
    return entry !== undefined;
  }
  async function checkEntry(
    target: PatchTarget,
    stage: string,
    operation: "add" | "move" | "delete",
    readmit?: boolean,
  ) {
    if (staged.size === 0) {
      return;
    }
    const planned = staged.get(stage);
    if (planned === null || (planned === undefined && (readmit || stage.startsWith(PATH_STAGE)))) {
      return;
    }
    const exists =
      planned === undefined ? await entryExists(target, operation) : planned !== REMOVED;
    if (exists === (operation === "delete") || hasCaseVariant(staged, stage)) {
      return;
    }
    if (operation === "delete") {
      throw new Error(`Cannot delete ${target.display}: file not found.`);
    }
    throw patchTargetExistsError(target.display, operation);
  }
  for (const entry of hunks) {
    throwIfPatchAborted(options.signal);
    const { hunk, target, moveStage, removesContents, unread } = entry;
    if (hunk.kind !== "update") {
      await checkEntry(target, entry.stage, hunk.kind, entry.readmit);
      staged.set(entry.stage, hunk.kind === "add" ? hunk.contents : REMOVED);
      continue;
    }
    const stage =
      entry.contentStage && !staged.has(entry.stage) && !entry.stage.startsWith(PATH_STAGE)
        ? entry.contentStage
        : entry.stage;
    const current = staged.has(stage)
      ? staged.get(stage)
      : stage.startsWith(PATH_STAGE)
        ? REMOVED
        : unread
          ? null
          : undefined;
    let unreadable = false;
    const applied =
      current === null
        ? null
        : await applyUpdateHunk(target.resolved, hunk.chunks, {
            readFile:
              current === undefined
                ? (filePath) =>
                    fileOps.readFile(filePath).catch((error: unknown) => {
                      unreadable = true;
                      throw error;
                    })
                : async () => readStaged(current),
            staged: current !== undefined,
          }).catch((error: unknown) => {
            if (unreadable && hasCaseVariant(staged, stage)) {
              return null;
            }
            throw error;
          });
    if (moveStage !== undefined && moveStage !== entry.stage) {
      if (entry.moveTarget) {
        await checkEntry(entry.moveTarget, moveStage, "move", entry.readmit);
      }
      if (removesContents) {
        staged.set(entry.stage, REMOVED);
      }
      staged.set(moveStage, applied);
    } else {
      staged.set(stage, applied);
    }
  }
}

function hasCaseVariant(staged: ReadonlyMap<string, unknown>, stage: string): boolean {
  const folded = stage.toLowerCase();
  for (const key of staged.keys()) {
    if (key !== stage && key.toLowerCase() === folded) {
      return true;
    }
  }
  return false;
}

function readStaged(current: string | typeof REMOVED): string {
  if (current === REMOVED) {
    throw new Error("an earlier hunk in this patch removes it");
  }
  return current;
}

function throwIfPatchAborted(signal: AbortSignal | undefined) {
  if (signal?.aborted) {
    throw createAbortError("Aborted", { cause: signal.reason });
  }
}

async function commitPatchHunks(
  hunks: ResolvedHunk[],
  fileOps: PatchFileOps,
  options: ApplyPatchOptions,
): Promise<ApplyPatchResult> {
  const changedPaths = {
    added: new Set<string>(),
    modified: new Set<string>(),
    deleted: new Set<string>(),
  };
  const noOpPaths = new Set<string>();
  const remove = async (filePath: string) => {
    const observer = fileWriteObserver.getStore()?.(filePath);
    const before = observer && (await observer.readBefore());
    await fileOps.remove(filePath);
    observer?.record(before, "");
  };

  for (const entry of hunks) {
    throwIfPatchAborted(options.signal);
    const { hunk } = entry;
    const { target, moveTarget } = entry.readmit ? await readmitPatchHunk(hunk, options) : entry;

    if (hunk.kind === "add") {
      await ensureDir(target.resolved, fileOps);
      await createPatchTarget({
        target,
        contents: hunk.contents,
        ops: fileOps,
        operation: "add",
      });
      fileWriteObserver.getStore()?.(target.resolved)?.record("", hunk.contents);
      changedPaths.added.add(target.display);
      continue;
    }

    if (hunk.kind === "delete") {
      await remove(target.resolved);
      changedPaths.deleted.add(target.display);
      continue;
    }

    const applied = await applyUpdateHunk(target.resolved, hunk.chunks, fileOps);
    if (moveTarget) {
      await ensureDir(moveTarget.resolved, fileOps);
    }
    if (moveTarget && entry.moveStage !== entry.stage) {
      noOpPaths.delete(target.display);
      await createPatchTarget({
        target: moveTarget,
        contents: applied,
        ops: fileOps,
        operation: "move",
        sourcePath: target.resolved,
      });
      await remove(target.resolved);
      fileWriteObserver.getStore()?.(moveTarget.resolved)?.record("", applied);
      changedPaths.modified.add(moveTarget.display);
      continue;
    }
    const existing = await fileOps.readFile(target.resolved);
    if (normalizeUpdateComparison(existing) === normalizeUpdateComparison(applied)) {
      fileWriteObserver.getStore()?.(target.resolved)?.record(existing, existing);
      noOpPaths.add(target.display);
    } else {
      noOpPaths.delete(target.display);
      await fileOps.writeFile(target.resolved, applied);
      fileWriteObserver.getStore()?.(target.resolved)?.record(existing, applied);
      changedPaths.modified.add(target.display);
    }
  }

  const summary: ApplyPatchSummary = {
    added: [...changedPaths.added],
    modified: [...changedPaths.modified],
    deleted: [...changedPaths.deleted],
  };
  const noOp = noOpPaths.size > 0 && Object.values(summary).every((paths) => paths.length === 0);
  return {
    summary,
    text: noOp ? `No changes made to ${Array.from(noOpPaths).join(", ")}.` : formatSummary(summary),
  };
}

async function readmitPatchHunk(
  hunk: Hunk,
  options: ApplyPatchOptions,
): Promise<{ target: PatchTarget; moveTarget?: PatchTarget }> {
  return {
    target: await resolvePatchPath(
      hunk.path,
      options,
      hunk.kind === "delete" ? PATH_ALIAS_POLICIES.unlinkTarget : PATH_ALIAS_POLICIES.strict,
    ),
    ...(hunk.kind === "update" && hunk.movePath
      ? { moveTarget: await resolvePatchPath(hunk.movePath, options) }
      : {}),
  };
}

async function resolvePatchInputPaths(
  hunks: Hunk[],
  options: ApplyPatchOptions,
): Promise<Map<string, string>> {
  const rawPaths = new Set<string>();
  for (const hunk of hunks) {
    rawPaths.add(hunk.path);
    if (hunk.kind === "update" && hunk.movePath) {
      rawPaths.add(hunk.movePath);
    }
  }
  const resolved = new Map<string, string>();
  for (const rawPath of rawPaths) {
    resolved.set(
      rawPath,
      options.sandbox
        ? await resolveApplyPatchInputPath(rawPath, options)
        : preserveAtPrefixedRelativePath(rawPath, options.cwd),
    );
  }
  return resolved;
}

function formatSummary(summary: ApplyPatchSummary): string {
  const lines = ["Success. Updated the following files:"];
  const filesByMarker = { A: summary.added, M: summary.modified, D: summary.deleted };
  for (const [marker, files] of Object.entries(filesByMarker)) {
    for (const file of files) {
      lines.push(`${marker} ${file}`);
    }
  }
  return lines.join("\n");
}

async function ensureDir(filePath: string, ops: PatchFileOps) {
  const parent = path.dirname(filePath);
  if (!parent || parent === ".") {
    return;
  }
  await ops.mkdirp?.(parent);
}

async function resolvePatchPath(
  rawFilePath: string,
  options: ApplyPatchOptions,
  aliasPolicy: PathAliasPolicy = PATH_ALIAS_POLICIES.strict,
): Promise<{ resolved: string; queueKey: string; display: string }> {
  const filePath = await resolvePatchFilePath(rawFilePath, options);
  if (options.sandbox) {
    const resolved = options.sandbox.bridge.resolvePath({
      filePath,
      cwd: options.cwd,
    });
    if (options.workspaceOnly !== false) {
      const legacyBridge = options.sandbox.bridge.pathMappings === undefined;
      const workspaceMapping = resolveSandboxPathMapping(
        options.sandbox.workspaceMounts ?? [],
        resolved.containerPath,
      );
      if (!legacyBridge && !workspaceMapping) {
        throw markHostRootEscape(
          new Error(`Path escapes sandbox root (${options.sandbox.root}): ${filePath}`),
        );
      }
      if (resolved.hostPath) {
        const root = legacyBridge ? options.sandbox.root : workspaceMapping!.mapping.hostRoot;
        await assertSandboxPath({
          filePath: resolved.hostPath,
          cwd: root,
          root,
          allowFinalSymlinkForUnlink: aliasPolicy.allowFinalSymlinkForUnlink,
          allowFinalHardlinkForUnlink: aliasPolicy.allowFinalHardlinkForUnlink,
        });
      }
    }
    return {
      resolved: resolved.containerPath,
      queueKey: await resolveSandboxFileMutationQueueKey({
        bridge: options.sandbox.bridge,
        root: options.sandbox.root,
        filePath,
        cwd: options.cwd,
        signal: options.signal,
      }),
      display: resolved.relativePath || resolved.containerPath,
    };
  }

  const workspaceOnly = options.workspaceOnly !== false;
  const root = options.root ?? options.cwd;
  const resolved = workspaceOnly
    ? (
        await assertSandboxPath({
          filePath,
          cwd: options.cwd,
          root,
          allowLinkedWorktrees: !options.strictWorkspaceRoot,
          allowFinalSymlinkForUnlink: aliasPolicy.allowFinalSymlinkForUnlink,
          allowFinalHardlinkForUnlink: aliasPolicy.allowFinalHardlinkForUnlink,
        })
      ).resolved
    : resolvePathFromInput(filePath, options.cwd);
  if (workspaceOnly && options.strictWorkspaceRoot) {
    await resolveHostRootAsync(root, resolved, options.strictWorkspaceRoot);
  }
  return {
    resolved,
    queueKey: await resolveFileMutationQueueKey(resolved),
    display: toDisplayPath(resolved, options.cwd),
  };
}
