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
  const fd = fs.openSync(
    file,
    process.platform === "win32" ? "r" : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
  );
  try {
    if (!fs.fstatSync(fd).isFile()) {
      throwExpectedCliError("Choose a regular JSON file for --snapshot.");
    }
    const bytes = readFileDescriptorBoundedSync(fd, 256 * 1024);
    const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return snapshot.parse(data);
  } finally {
    fs.closeSync(fd);
  }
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
  const entries = data?.threads ?? threads.parse(topics.map((id: unknown) => ({ id })));
  return { ...rest, channel, account, target, threadImport: { entries, apply: apply === true } };
}
