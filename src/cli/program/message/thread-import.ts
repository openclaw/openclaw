import fs from "node:fs";
import { z } from "zod";
import { readFileDescriptorBoundedSync } from "../../../infra/boundary-file-read.js";
import { throwExpectedCliError } from "../../expected-cli-error.js";

const entrySchema = z
  .object({
    id: z.union([z.string().trim().min(1).max(512), z.number().int().positive().transform(String)]),
    name: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const threads = z.array(entrySchema).min(1).max(100);
const snapshot = z
  .object({
    channel: z.string(),
    accountId: z.string(),
    parent: z.string(),
    threads,
  })
  .strict();

function readSnapshot(file: string) {
  let fd: number | undefined;
  let bytes: Buffer | undefined;
  try {
    fd = fs.openSync(
      file,
      process.platform === "win32" ? "r" : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
    );
    if (fs.fstatSync(fd).isFile()) {
      bytes = readFileDescriptorBoundedSync(fd, 256 * 1024);
    }
  } catch {
    throwExpectedCliError("Choose a readable regular JSON file up to 256 KiB for --snapshot.");
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
  if (!bytes) {
    throwExpectedCliError("Choose a regular JSON file for --snapshot.");
  }
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throwExpectedCliError("Save --snapshot as valid UTF-8 JSON.");
  }
  const result = snapshot.safeParse(data);
  if (!result.success) {
    const field = result.error.issues[0]?.path.join(".") || "root";
    throwExpectedCliError(
      `Check --snapshot (${field}). Include only channel, accountId, parent and threads with 1 to 100 entries. Each entry needs an id (a positive integer or 1 to 512 characters) and may include a name of 1 to 128 characters.`,
    );
  }
  return result.data;
}

export function resolveThreadImport(options: Record<string, unknown>): Record<string, unknown> {
  const { channel, account, target, topic, snapshot: file, apply, ...rest } = options;
  if (
    typeof channel !== "string" ||
    !channel.trim() ||
    typeof account !== "string" ||
    !account.trim() ||
    typeof target !== "string" ||
    !target.trim()
  ) {
    throwExpectedCliError(
      "Specify --channel, --account and the parent --target for a thread import.",
    );
  }
  if (rest.dryRun) {
    throwExpectedCliError("Omit both --apply and --dry-run to preview a thread import.");
  }
  const topics = Array.isArray(topic) ? topic : [];
  if (Boolean(file) === Boolean(topics.length)) {
    throwExpectedCliError("Choose either --topic (repeatable) or --snapshot.");
  }
  const data = typeof file === "string" ? readSnapshot(file) : undefined;
  if (data && (data.channel !== channel || data.accountId !== account || data.parent !== target)) {
    throwExpectedCliError(
      "The snapshot channel, account and parent must match the selected conversation.",
    );
  }
  let entries = data?.threads;
  if (!entries) {
    const result = threads.safeParse(topics.map((id: unknown) => ({ id })));
    if (!result.success) {
      throwExpectedCliError(
        "Supply 1 to 100 --topic values, each with an ID or link of 1 to 512 characters.",
      );
    }
    entries = result.data;
  }
  return { ...rest, channel, account, target, threadImport: { entries, apply: apply === true } };
}
