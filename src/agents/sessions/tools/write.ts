import {
  mkdir as fsMkdir,
  readFile as fsReadFile,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import { isMissingPathError } from "../../../infra/errors.js";
import { normalizeNewFileLineEndings } from "../../line-endings.js";
import type { AgentTool } from "../../runtime/index.js";
import { textResult } from "../../tools/tool-results.js";
import {
  resolveFileMutationQueueKey,
  withFileMutationQueueKeyResolution,
} from "./file-mutation-queue.js";
import { assertFileToolNotAborted } from "./file-tool-abort.js";
import { planFileWriteDiff } from "./file-tool-planning.js";
import {
  fileWriteObserver,
  type PersistedFileStat,
  readPersistedFileStat,
  verifyPersistedUtf8File,
} from "./file-write-verification.js";
import { WRITE_DIFF_MAX_BYTES } from "./limits.js";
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

function countWhitespaceWords(path: string, content: string): number | undefined {
  if (!/\.(?:md|markdown)$/i.test(path) && !(content.length >= 1024 && /\.txt$/i.test(path))) {
    return undefined;
  }
  const word = /\S+/gu;
  let count = 0;
  while (word.test(content)) {
    count++;
  }
  return count;
}

function writeResult(
  path: string,
  absolutePath: string,
  content: string,
  details: WriteToolDetails,
) {
  const whitespaceWordCount = countWhitespaceWords(absolutePath, content);
  const target =
    whitespaceWordCount === undefined
      ? path
      : `${path} (${whitespaceWordCount} ${whitespaceWordCount === 1 ? "word" : "words"}) by whitespace`;
  const receipt = details.changed
    ? `Successfully wrote ${Buffer.byteLength(content, "utf8")} bytes to ${target}`
    : `No changes made to ${target}. The file already has identical content.`;
  return textResult(
    receipt,
    whitespaceWordCount === undefined ? details : { ...details, whitespaceWordCount },
  );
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
    description: "Write/overwrite file; creates parent directories.",
    parameters: writeSchema,
    outputSchema: WriteToolOutputSchema,
    async execute(_toolCallId, { path, content: requestedContent }, signal, _onUpdate, _ctx) {
      const absolutePath = resolvePath(path, cwd);
      const dir = dirname(absolutePath);
      const queueKey = resolveFileMutationQueueKey(absolutePath, ops.resolveQueueKey, signal);
      return withFileMutationQueueKeyResolution(
        queueKey,
        async () => {
          const precheck = await readOriginalWriteState(
            absolutePath,
            requestedContent,
            ops,
            signal,
          );
          assertFileToolNotAborted(signal);
          const observer = fileWriteObserver.getStore()?.(absolutePath);
          if (precheck.state === "same") {
            observer?.record(requestedContent, requestedContent);
            return writeResult(path, absolutePath, requestedContent, { changed: false });
          }
          const content =
            precheck.beforeStat === null
              ? normalizeNewFileLineEndings(absolutePath, requestedContent)
              : requestedContent;
          let beforeText = precheck.beforeStat === null ? "" : precheck.beforeText;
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
          if (observer && beforeText === undefined) {
            beforeText = await observer.readBefore();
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
            observer?.record(beforeText, content);
            return writeResult(path, absolutePath, content, details);
          } catch (error: unknown) {
            if (isWriteRecoveryCandidate(error, signal)) {
              const verified = await verifyPersistedUtf8File(absolutePath, content, ops, signal);
              const changed =
                precheck.state === "different" ||
                (precheck.state === "unknown" &&
                  (await didWriteMetadataChange(absolutePath, precheck.beforeStat, ops, signal)));
              if (verified && changed) {
                observer?.record(beforeText, content);
                return writeResult(path, absolutePath, content, details);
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
