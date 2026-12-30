import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { root } from "openclaw/plugin-sdk/memory-core-host-engine-fs";
import {
  legacyMemoryHostEventParser,
  memoryHostGenerationKey,
} from "./doctor-host-event-sources.js";
import { retiredMemoryEvents } from "./retired-memory-events.js";

export type WorkspaceRoot = Awaited<ReturnType<typeof root>>;
export type MemoryNoteReader = Pick<WorkspaceRoot, "read" | "readText">;
export function memoryNoteReader(files: Pick<WorkspaceRoot, "rootReal">) {
  let reader: Promise<MemoryNoteReader> | undefined;
  return () =>
    (reader ??= root(files.rootReal, {
      mkdir: false,
      hardlinks: "allow",
      symlinks: "reject",
      maxBytes: Infinity,
    }));
}
export type RetiredFile = {
  relative: string;
  remove: () => Promise<void>;
  journal?: true;
  archive?: { generation: string; hash: string };
  corpus?: { day: string; lines: string[] };
};
const sources =
  /^(daily-ingestion|session-ingestion|short-term-recall|phase-signals)\.json(?:\.migrated(?:\.(?:[2-9]|[1-9]\d+))?)?$/u;
const parseEvent = legacyMemoryHostEventParser("events.jsonl");
const corpus = /^(\d{4}-\d{2}-\d{2})\.txt$/u;
export const corpusLine =
  /^\[([a-z0-9_-]+\/sessions\/[^\]\r\n]+)#L([1-9]\d*)\] ((?:User|Assistant): .+)$/iu;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export async function openWorkspace(dir: string) {
  return root(dir, {
    mkdir: false,
    maxBytes: Number.MAX_SAFE_INTEGER,
    hardlinks: "reject",
    symlinks: "reject",
    mutationSymlinks: "reject",
  }).catch((error: unknown) => {
    if (["ENOENT", "not-found"].includes(extractErrorCode(error) ?? "")) {
      return undefined;
    }
    throw error;
  });
}

export function skipLinkedFolder(error: unknown): undefined {
  if (!["path-alias", "symlink"].includes(extractErrorCode(error) ?? "")) {
    throw error;
  }
}

export async function retiredMemoryFiles(
  files: WorkspaceRoot,
  deferRead?: (error: unknown) => void,
) {
  const found: RetiredFile[] = [];
  for (const dir of ["memory/.dreams", "memory/.dreams/session-corpus"]) {
    const entries = await files.list(dir, { withFileTypes: true }).catch((error: unknown) => {
      if (["ENOENT", "not-found"].includes(extractErrorCode(error) ?? "")) {
        return [];
      }
      throw error;
    });
    for (const entry of entries) {
      const name = entry.name;
      const inCorpus = dir.endsWith("session-corpus");
      const day = inCorpus ? corpus.exec(name)?.[1] : undefined;
      const eventSource = inCorpus ? undefined : parseEvent(name);
      const source = inCorpus ? undefined : sources.exec(name)?.[1];
      if (
        !entry.isFile ||
        entry.isSymbolicLink ||
        entry.nlink !== 1 ||
        (!day && !source && !eventSource)
      ) {
        continue;
      }
      const relative = `${dir}/${name}`;
      const read = await files.read(relative).catch((error: unknown) => {
        if (!deferRead) {
          throw error;
        }
        deferRead(error);
        return undefined;
      });
      if (!read) {
        continue;
      }
      const { buffer } = read;
      const hash = digest(buffer);
      const file: RetiredFile = {
        relative,
        async remove() {
          const current = await files.read(relative);
          if (digest(current.buffer) !== hash) {
            throw new Error(`Memory file changed during retirement: ${relative}`);
          }
          await files.remove(relative, {
            recursive: false,
            assertBeforeMutation: () => {
              const stat = lstatSync(path.join(files.rootReal, relative));
              if (
                !stat.isFile() ||
                stat.nlink !== 1 ||
                stat.dev !== current.stat.dev ||
                stat.ino !== current.stat.ino ||
                stat.ctimeMs !== current.stat.ctimeMs
              ) {
                throw new Error(`Memory file changed during retirement: ${relative}`);
              }
            },
          });
        },
      };
      const text = buffer.toString("utf8");
      if (!Buffer.from(text).equals(buffer)) {
        continue;
      }
      try {
        if (day) {
          const lines = text.split(/\r?\n/u);
          if (!text.trim() || !lines.every((line) => !line.trim() || corpusLine.test(line))) {
            continue;
          }
          file.corpus = { day, lines };
        } else if (eventSource) {
          const records = text
            .split(/\r?\n/u)
            .filter(Boolean)
            .map((line): unknown => JSON.parse(line));
          const { normalizeMemoryHostEventRecordForStorage } =
            await import("openclaw/plugin-sdk/memory-host-events");
          if (
            !records.length ||
            retiredMemoryEvents(records).size !== records.length ||
            !records.every((event) =>
              isDeepStrictEqual(event, normalizeMemoryHostEventRecordForStorage(event)),
            )
          ) {
            continue;
          }
          file.journal = true;
          if (eventSource.storage === "archive") {
            file.archive = { generation: memoryHostGenerationKey(eventSource.generation), hash };
          }
        } else {
          const { recognizedJson } = await import("./retired-memory-json.js");
          if (!source || !recognizedJson(source, JSON.parse(text))) {
            continue;
          }
        }
      } catch (error) {
        if (error instanceof SyntaxError) {
          continue;
        }
        throw error;
      }
      found.push(file);
    }
  }
  return found;
}
