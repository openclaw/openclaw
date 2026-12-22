import { createHash } from "node:crypto";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import type { PluginDoctorStateMigrationContext } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { memoryCoreWorkspaceStateKey } from "../dreaming-state.js";
import { memoryNoteReader, type MemoryNoteReader } from "./doctor-retired-memory-files.js";

function missing(error: unknown) {
  if (
    ["ENOENT", "not-found", "symlink", "not-file", "ENOTDIR"].includes(
      extractErrorCode(error) ?? "",
    )
  ) {
    return undefined;
  }
  throw error;
}
const titles = { light: "Light Sleep", rem: "REM Sleep" };
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

const reportPath = /^memory\/dreaming\/(light|rem)\/(\d{4}-\d{2}-\d{2}\.md)$/u;
async function corroboratedHash(files: MemoryNoteReader, relative: string, recordedAt?: number) {
  const match = reportPath.exec(relative);
  const phase = match?.[1];
  if (!match || (phase !== "light" && phase !== "rem")) {
    return undefined;
  }
  const file = await files.read(relative).catch(missing);
  if (
    !file ||
    file.stat.nlink !== 1 ||
    (recordedAt !== undefined &&
      (!Number.isFinite(recordedAt) || file.stat.mtimeMs >= recordedAt + 1))
  ) {
    return undefined;
  }
  const daily = await files.readText(`memory/${match[2]}`).catch(missing);
  const title = titles[phase];
  const parts = daily?.split(`## ${title}\n<!-- openclaw:dreaming:${phase}:start -->\n`);
  if (parts?.length !== 2 || !parts[1]) {
    return undefined;
  }
  const block = parts[1].split(`\n<!-- openclaw:dreaming:${phase}:end -->`);
  if (block.length === 2 && file.buffer.equals(Buffer.from(`# ${title}\n\n${block[0]}\n`))) {
    return digest(file.buffer);
  }
  return undefined;
}

export function reportReview(
  workspaceDir: string,
  context: PluginDoctorStateMigrationContext,
  canonicalDir = workspaceDir,
) {
  const store = context.openPluginStateKeyedStore<string>({
    namespace: "memory-report-review",
    maxEntries: 10000,
    overflowPolicy: "reject-new",
  });
  const prefix = `${memoryCoreWorkspaceStateKey(workspaceDir)}:`;
  const readNotes = memoryNoteReader({ rootReal: canonicalDir });
  return {
    async matches(relative: string, hash: string) {
      return (await corroboratedHash(await readNotes(), relative)) === hash;
    },
    async capture(event: unknown, recordedAt?: number) {
      if (
        !isRecord(event) ||
        event.type !== "memory.dream.completed" ||
        event.outcome !== "completed" ||
        (event.phase !== "light" && event.phase !== "rem") ||
        event.storageTruncated ||
        typeof event.reportPath !== "string"
      ) {
        return;
      }
      const name = path.basename(event.reportPath);
      const relative = `memory/dreaming/${event.phase}/${name}`;
      if (
        !/^\d{4}-\d{2}-\d{2}\.md$/u.test(name) ||
        ![workspaceDir, canonicalDir].some(
          (dir) =>
            event.reportPath === path.join(dir, relative) &&
            event.inlinePath === path.join(dir, "memory", name),
        )
      ) {
        return;
      }
      const hash = await corroboratedHash(await readNotes(), relative, recordedAt);
      if (hash) {
        await store.registerIfAbsent(prefix + relative, hash);
      }
    },
    async pending() {
      const reports = new Map<string, string>();
      const entries = store.entriesInKeyRange
        ? await store.entriesInKeyRange({
            keyStartInclusive: prefix,
            keyEndExclusive: prefix.slice(0, -1) + ";",
            limit: 10000,
            order: "asc",
          })
        : await store.entries();
      for (const { key, value } of entries) {
        const relative = key.slice(prefix.length);
        if (key.startsWith(prefix) && reportPath.test(relative) && /^[a-f0-9]{64}$/u.test(value)) {
          reports.set(relative, value);
        }
      }
      return reports;
    },
    async settle(relative: string, hash: string) {
      if (!store.deleteIfEqual) {
        throw new Error("Report review requires conditional state deletion");
      }
      await store.deleteIfEqual(prefix + relative, hash);
    },
  };
}
