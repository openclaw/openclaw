import {
  mkdir as fsMkdir,
  readFile as fsReadFile,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import { isMissingPathError } from "../../../infra/errors.js";
import type { AgentTool } from "../../runtime/index.js";
import { textResult } from "../../tools/tool-results.js";
import {
  resolveFileMutationQueueKey,
  withFileMutationQueueKeyResolution,
} from "./file-mutation-queue.js";
import { assertFileToolNotAborted } from "./file-tool-abort.js";
import { planFileWriteDiff } from "./file-tool-planning.js";
import {
  type PersistedFileStat,
  readPersistedFileStat,
  verifyPersistedUtf8File,
} from "./file-write-verification.js";
import { WRITE_APPEND_MAX_BYTES, WRITE_DIFF_MAX_BYTES } from "./limits.js";
import { resolveLocalPathToCwd, resolveToCwd } from "./path-utils.js";
import type { WriteToolDetails } from "./tool-contracts.js";
import { wrapToolDefinition } from "./tool-definition-wrapper.js";
import { writeSchema, WriteToolOutputSchema } from "./tool-schemas.js";

interface WriteOperations {
  resolveQueueKey?: (absolutePath: string, signal?: AbortSignal) => string | Promise<string>;
  writeFile: (absolutePath: string, content: string, signal?: AbortSignal) => Promise<void>;
  mkdir?: (dir: string) => Promise<void>;
  readFile: (absolutePath: string, signal?: AbortSignal) => Promise<Buffer | string>;
  statFile: (absolutePath: string, signal?: AbortSignal) => Promise<PersistedFileStat | null>;
}

const defaultWriteOperations: WriteOperations = {
  writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
  mkdir: (dir) => fsMkdir(dir, { recursive: true }).then(() => {}),
  readFile: (path) => fsReadFile(path),
  statFile: (path) => readPersistedFileStat(path, isMissingPathError),
};

export interface WriteToolOptions {
  operations?: WriteOperations;
}

type WriteToolPrecheck = {
  state: "different" | "same" | "unknown";
  beforeStat?: PersistedFileStat | null;
  beforeText?: string;
  readAttempted?: boolean;
};

function isMissingFileError(error: unknown): boolean {
  if (isMissingPathError(error)) {
    return true;
  }
  return error instanceof Error && error.message.includes("No such file or directory");
}

async function readOriginalWriteState(
  absolutePath: string,
  content: string,
  ops: WriteOperations,
  signal?: AbortSignal,
): Promise<WriteToolPrecheck> {
  let stat: PersistedFileStat | null;
  try {
    stat = await ops.statFile(absolutePath, signal);
  } catch (error) {
    return isMissingFileError(error)
      ? { state: "different", beforeStat: null }
      : { state: "unknown" };
  }
  if (!stat) {
    return { state: "different", beforeStat: stat };
  }
  if (stat.type !== "file") {
    return { state: "unknown", beforeStat: stat };
  }
  if (stat.size !== Buffer.byteLength(content, "utf8")) {
    return { state: "different", beforeStat: stat };
  }
  if (stat.size > WRITE_DIFF_MAX_BYTES) {
    return { state: "unknown", beforeStat: stat };
  }

  try {
    const originalContent = await ops.readFile(absolutePath, signal);
    const originalBytes = Buffer.isBuffer(originalContent)
      ? originalContent
      : Buffer.from(originalContent, "utf8");
    const originalText = originalBytes.toString("utf8");
    if (Buffer.byteLength(originalText, "utf8") > WRITE_DIFF_MAX_BYTES) {
      return { state: "unknown", beforeStat: stat, readAttempted: true };
    }
    return {
      state: originalBytes.equals(Buffer.from(content, "utf8")) ? "same" : "different",
      beforeStat: stat,
      beforeText: originalText,
      readAttempted: true,
    };
  } catch {
    return { state: "unknown", beforeStat: stat, readAttempted: true };
  }
}

async function didWriteMetadataChange(
  absolutePath: string,
  beforeStat: PersistedFileStat | null | undefined,
  ops: WriteOperations,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!beforeStat) {
    return false;
  }
  const afterStat = await ops.statFile(absolutePath, signal).catch(() => null);
  if (!afterStat || afterStat.type !== "file") {
    return false;
  }
  return afterStat.size !== beforeStat.size || afterStat.mtimeMs !== beforeStat.mtimeMs;
}

function isWriteRecoveryCandidate(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (!(error instanceof Error)) {
    return false;
  }
  const message = error.message.toLowerCase();
  return (
    error.name === "AbortError" ||
    error.name === "TimeoutError" ||
    message.includes("timed out") ||
    message.includes("timeout")
  );
}

async function readAppendBase(
  absolutePath: string,
  path: string,
  addition: string,
  ops: WriteOperations,
  signal?: AbortSignal,
): Promise<string | null> {
  let stat: PersistedFileStat | null;
  try {
    stat = await ops.statFile(absolutePath, signal);
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
    stat = null;
  }
  if (!stat) {
    return null;
  }
  if (stat.type !== "file") {
    throw new Error(`Cannot append to ${path}: it is not a regular file. Nothing was written.`);
  }
  if (stat.size + Buffer.byteLength(addition, "utf8") >= WRITE_APPEND_MAX_BYTES) {
    throw new Error(
      `Cannot append to ${path}: the file would reach the ${WRITE_APPEND_MAX_BYTES / (1024 * 1024)} MiB append limit. Nothing was written. Start a new file.`,
    );
  }
  const original = await ops.readFile(absolutePath, signal);
  const text = Buffer.isBuffer(original) ? original.toString("utf8") : original;
  if (Buffer.isBuffer(original) && !Buffer.from(text, "utf8").equals(original)) {
    throw new Error(
      `Cannot append to ${path}: the existing file is not UTF-8 text. Nothing was written.`,
    );
  }
  return text;
}

function joinAppendedContent(existing: string, addition: string): string {
  const needsNewline =
    existing.length > 0 &&
    addition.length > 0 &&
    !existing.endsWith("\n") &&
    !addition.startsWith("\n");
  return `${existing}${needsNewline ? "\n" : ""}${addition}`;
}

export function createWriteTool(
  cwd: string,
  options?: WriteToolOptions,
): AgentTool<typeof writeSchema> {
  const ops = options?.operations ?? defaultWriteOperations;
  const resolvePath = options?.operations ? resolveToCwd : resolveLocalPathToCwd;
  return wrapToolDefinition<typeof writeSchema, WriteToolDetails>({
    name: "write",
    label: "write",
    description: "Write/overwrite file, or append to it; creates parent directories.",
    parameters: writeSchema,
    outputSchema: WriteToolOutputSchema,
    async execute(_toolCallId, { path, content: requested, append }, signal, _onUpdate, _ctx) {
      const absolutePath = resolvePath(path, cwd);
      const dir = dirname(absolutePath);
      const queueKey = resolveFileMutationQueueKey(absolutePath, ops.resolveQueueKey, signal);
      return withFileMutationQueueKeyResolution(
        queueKey,
        async () => {
          const appendBase = append
            ? await readAppendBase(absolutePath, path, requested, ops, signal)
            : undefined;
          const unchanged = () =>
            textResult(`No changes made to ${path}. The file already has identical content.`, {
              changed: false,
            } satisfies WriteToolDetails);
          if (typeof appendBase === "string" && requested === "") {
            return unchanged();
          }
          const content = append ? joinAppendedContent(appendBase ?? "", requested) : requested;
          const succeeded = (details: WriteToolDetails) =>
            textResult(
              `Successfully ${append ? "appended" : "wrote"} ${Buffer.byteLength(requested, "utf8")} bytes to ${path}`,
              details,
            );
          const precheck = await readOriginalWriteState(absolutePath, content, ops, signal);
          assertFileToolNotAborted(signal);
          if (precheck.state === "same") {
            return unchanged();
          }
          let details: WriteToolDetails;
          if (Buffer.byteLength(content, "utf8") > WRITE_DIFF_MAX_BYTES) {
            details =
              precheck.beforeStat === null
                ? { changed: true, created: true }
                : precheck.beforeStat
                  ? { changed: true, created: false }
                  : { changed: true };
          } else {
            const beforeStat = precheck.beforeStat;
            let beforeText = precheck.beforeText ?? appendBase ?? undefined;
            if (
              beforeText === undefined &&
              !precheck.readAttempted &&
              beforeStat?.type === "file" &&
              beforeStat.size <= WRITE_DIFF_MAX_BYTES
            ) {
              const originalContent = await ops
                .readFile(absolutePath, signal)
                .catch(() => undefined);
              const candidate = Buffer.isBuffer(originalContent)
                ? originalContent.toString("utf8")
                : originalContent;
              if (
                candidate !== undefined &&
                Buffer.byteLength(candidate, "utf8") <= WRITE_DIFF_MAX_BYTES
              ) {
                beforeText = candidate;
              }
            }
            const created = beforeStat === null ? true : beforeStat ? false : undefined;
            const receipt = created
              ? undefined
              : await planFileWriteDiff({ path, content, beforeText }, signal);
            details = { changed: true, ...(created === undefined ? {} : { created }), ...receipt };
          }
          assertFileToolNotAborted(signal);
          try {
            await ops.mkdir?.(dir);
            assertFileToolNotAborted(signal);
            await ops.writeFile(absolutePath, content, signal);
            assertFileToolNotAborted(signal);
            if (!(await verifyPersistedUtf8File(absolutePath, content, ops, signal))) {
              throw new Error(
                `Write verification failed for ${path}: the persisted regular file does not match the requested content. Inspect the target and retry.`,
              );
            }
            return succeeded(details);
          } catch (error: unknown) {
            if (isWriteRecoveryCandidate(error, signal)) {
              const verified = await verifyPersistedUtf8File(absolutePath, content, ops, signal);
              const changed =
                precheck.state === "different" ||
                (precheck.state === "unknown" &&
                  (await didWriteMetadataChange(absolutePath, precheck.beforeStat, ops, signal)));
              if (verified && changed) {
                return succeeded(details);
              }
            }
            throw error;
          }
        },
        signal,
      );
    },
  });
}
